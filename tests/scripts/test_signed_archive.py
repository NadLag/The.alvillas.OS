"""Disposable offline fixtures only. No real agreements or provider requests."""
import logging
import runpy
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from io import BytesIO
from pathlib import Path

from asn1crypto import keys, x509
from cryptography import x509 as crypto
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter
from pyhanko.sign import signers
from pyhanko_certvalidator.registry import SimpleCertificateStore
from pypdf import PdfWriter

verify = runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/verify-signed-archive.py"))["verify"]
now = datetime.now(timezone.utc).replace(microsecond=0)
day = timedelta(days=1)
der = serialization.Encoding.DER


def name(value):
    return crypto.Name([crypto.NameAttribute(crypto.NameOID.COMMON_NAME, "Local test " + value)])


def issue(key, issuer, ca):
    builder = (crypto.CertificateBuilder().issuer_name(name("root"))
               .subject_name(name("root" if ca else "seal"))
               .serial_number(crypto.random_serial_number())
               .not_valid_before(now - day).not_valid_after(now + (10 if ca else 2) * day)
               .public_key(key.public_key())
               .add_extension(crypto.BasicConstraints(ca=ca, path_length=0 if ca else None), True)
               .add_extension(crypto.SubjectKeyIdentifier.from_public_key(key.public_key()), False)
               .add_extension(crypto.AuthorityKeyIdentifier.from_issuer_public_key(issuer.public_key()), False)
               .add_extension(crypto.KeyUsage(True, not ca, False, False, False, ca, ca, False, False), True))
    return x509.Certificate.load(builder.sign(issuer, hashes.SHA256()).public_bytes(der))


class SealVerification(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        logging.disable(logging.CRITICAL)
        ca, leaf = [rsa.generate_private_key(65537, 3072) for _ in range(2)]
        root = issue(ca, ca, True)
        signer = issue(leaf, ca, False)
        builder = (crypto.CertificateRevocationListBuilder().issuer_name(name("root"))
                   .last_update(now - day).next_update(now + 4 * day)
                   .add_extension(crypto.AuthorityKeyIdentifier.from_issuer_public_key(ca.public_key()), False))
        cls.good = builder.sign(ca, hashes.SHA256()).public_bytes(der)
        revoked = (crypto.RevokedCertificateBuilder().serial_number(signer.serial_number)
                   .revocation_date(now - timedelta(minutes=10)).build())
        cls.bad = builder.add_revoked_certificate(revoked).sign(ca, hashes.SHA256()).public_bytes(der)
        blank, output = PdfWriter(), BytesIO()
        blank.add_blank_page(width=100, height=100)
        blank.add_metadata({"/Title": "TestOnly"})
        blank.write(output)
        cls.blank = output.getvalue()
        seal = signers.SimpleSigner(signing_cert=signer, cert_registry=SimpleCertificateStore(),
                                    signing_key=keys.PrivateKeyInfo.load(leaf.private_bytes(
                                        der, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())))
        cls.signed = signers.sign_pdf(IncrementalPdfFileWriter(BytesIO(cls.blank)),
                                      signers.PdfSignatureMetadata(field_name="Test"), signer=seal).getvalue()
        cls.root = root.dump()
        cls.pins = dict(signedSha256=sha256(cls.signed).hexdigest(), certificateSha256=sha256(cls.blank).hexdigest(),
                        signerSha256=sha256(signer.dump()).hexdigest(), rootSha256=sha256(cls.root).hexdigest())

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        for filename, data in [("signed.pdf", self.signed), ("completion.pdf", self.blank), ("root.der", self.root)]:
            (self.folder / filename).write_bytes(data)

    def test_requires_current_revocation_evidence_and_full_coverage(self):
        with self.assertRaises(ValueError):
            verify(self.folder, self.pins, now)
        (self.folder / "issuer.crl").write_bytes(self.good)
        receipt = verify(self.folder, self.pins, now)
        self.assertTrue(receipt["fullFileSeal"])
        self.assertFalse(receipt["trustedTimestamp"])
        with self.assertRaises(ValueError):
            verify(self.folder, self.pins, now + 3 * day)
        with self.assertRaises(ValueError):
            verify(self.folder, self.pins, now + 5 * day)
        (self.folder / "issuer.crl").write_bytes(self.bad)
        with self.assertRaises(ValueError):
            verify(self.folder, self.pins, now)

    def test_rejects_changed_control_or_pdf_even_with_new_file_hash(self):
        (self.folder / "issuer.crl").write_bytes(self.good)
        for key in self.pins:
            with self.subTest(key=key), self.assertRaises(ValueError):
                verify(self.folder, {**self.pins, key: "0" * 64}, now)
        for changed in [self.signed.replace(b"TestOnly", b"Modified", 1), self.signed + b"\\n"]:
            self.assertNotEqual(changed, self.signed)
            (self.folder / "signed.pdf").write_bytes(changed)
            with self.assertRaises(ValueError):
                verify(self.folder, {**self.pins, "signedSha256": sha256(changed).hexdigest()}, now)


if __name__ == "__main__":
    unittest.main()
