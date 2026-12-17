"""Read-only verification of an exported Documenso archive against independent pins."""
import hashlib
import json
import logging
import re
import sys
from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path

from asn1crypto import crl, x509
from pyhanko.pdf_utils.reader import PdfFileReader
from pyhanko.sign.validation import validate_pdf_signature
from pyhanko_certvalidator import ValidationContext


def require(condition):
    if not condition:
        raise ValueError("unconfirmed archive")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def bounded(path):
    with path.open("rb") as source:
        data = source.read(10 * 1024 * 1024 + 1)
    require(0 < len(data) <= 10 * 1024 * 1024)
    return data


def verify(folder, pins, now):
    # Pins come from separately authenticated records, never the presented PDF.
    keys = {"signedSha256", "certificateSha256", "signerSha256", "rootSha256"}
    require(set(pins) == keys and all(re.fullmatch(r"[0-9a-f]{64}", pins[k]) for k in keys))
    signed = bounded(folder / "signed.pdf")
    certificate = bounded(folder / "completion.pdf")
    root_der = bounded(folder / "root.der")
    require(digest(signed) == pins["signedSha256"])
    require(digest(certificate) == pins["certificateSha256"] and signed != certificate)
    require(digest(root_der) == pins["rootSha256"])
    root = x509.Certificate.load(root_der, strict=True)
    require(root.ca and root_der == root.dump())
    require(root.not_valid_before <= now <= root.not_valid_after)
    require(PdfFileReader(BytesIO(certificate), strict=True).root["/Pages"]["/Count"] > 0)
    lists = []
    for path in sorted(folder.glob("*.crl")):
        value = crl.CertificateList.load(bounded(path), strict=True)
        body = value["tbs_cert_list"]
        require(body["this_update"].native <= now < body["next_update"].native)
        lists.append(value)
    require(lists)
    reader = PdfFileReader(BytesIO(signed), strict=True)
    signatures = reader.embedded_signatures
    # One provider seal covering the entire returned file. Escalate other
    # profiles for independent review rather than accepting a partial revision.
    require(len(signatures) == 1)
    seal = signatures[0]
    require(digest(seal.signer_cert.dump()) == pins["signerSha256"])
    require(not seal.signer_cert.ca)
    context = ValidationContext(trust_roots=[root], crls=lists, moment=now,
                                allow_fetching=False, revocation_mode="require")
    status = validate_pdf_signature(seal, signer_validation_context=context,
                                    ts_validation_context=context)
    require(status.bottom_line and status.intact and status.trusted and not status.revoked)
    require(status.coverage.name == "ENTIRE_FILE")
    return {**pins, "verifiedAt": now.isoformat(), "crls": [digest(item.dump()) for item in lists],
            "fullFileSeal": True, "trustedTimestamp": bool(status.timestamp_validity and
                                                           status.timestamp_validity.bottom_line)}


if __name__ == "__main__":
    logging.disable(logging.CRITICAL)
    try:
        require(len(sys.argv) == 3)
        directory, record = map(Path, sys.argv[1:])
        require(not record.resolve().is_relative_to(directory.resolve()))
        evidence = verify(directory, json.loads(bounded(record)), datetime.now(timezone.utc))
    except Exception:
        sys.exit("Archive verification failed. Keep the original files and refer for independent review.")
    print(json.dumps(evidence, sort_keys=True))
