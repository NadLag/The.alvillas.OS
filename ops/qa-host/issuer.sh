#!/bin/bash
# Run on the isolated custodian machine only. Never transfer the issuer key.
set -euo pipefail
set +x
umask 077
[[ $# == 1 && "$1" == /* && ! -e "$1" && -n "${TEST_CERT_DECISION:-}" ]]
mkdir -m 700 "$1"
cd "$1"
mkdir -m 700 transfer
openssl rand -hex 32 > issuer-pass
openssl rand -hex 32 > transfer/leaf-pass
openssl req -x509 -newkey rsa:3072 -sha256 -days 14 -subj '/CN=ALVILLAS synthetic test issuer ONLY' \
  -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout issuer.key -passout file:issuer-pass -out issuer.pem
openssl req -newkey rsa:3072 -sha256 -subj '/CN=ALVILLAS TEST ONLY - NO LEGAL EFFECT' \
  -keyout leaf.key -passout file:transfer/leaf-pass -out leaf.csr
touch index
openssl rand -hex 16 > serial
echo 01 > crlnumber
cat > ca.conf <<'EOF'
[ca]
default_ca = test
[test]
database = index
new_certs_dir = .
serial = serial
certificate = issuer.pem
private_key = issuer.key
default_md = sha256
default_days = 7
crlnumber = crlnumber
default_crl_days = 8
policy = subjects
x509_extensions = leaf
[subjects]
commonName = supplied
[leaf]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,nonRepudiation
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid,issuer
EOF
openssl ca -config ca.conf -batch -notext -passin file:issuer-pass -in leaf.csr -out leaf.pem
openssl ca -config ca.conf -gencrl -passin file:issuer-pass -out test.crl
openssl verify -CAfile issuer.pem -crl_check -CRLfile test.crl leaf.pem
openssl crl -in test.crl -outform DER -out issuer.crl
openssl x509 -in issuer.pem -outform DER -out root.der
openssl x509 -in leaf.pem -outform DER -out seal.der
openssl pkcs12 -export -inkey leaf.key -passin file:transfer/leaf-pass -in leaf.pem -certfile issuer.pem \
  -out transfer/test.p12 -passout file:transfer/leaf-pass
sha256sum root.der seal.der issuer.crl transfer/test.p12 > test.sha256
