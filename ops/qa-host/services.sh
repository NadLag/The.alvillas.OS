#!/bin/bash
# Worker startup requires approved DNS. Signing also requires the approved test certificate.
set -euo pipefail
set +x
umask 077
[[ $(id -u) == 0 && -n "$PROVISION_DECISION" ]]
mode=${QUALIFICATION_MODE:-all}
case "$mode" in
  worker) [[ -z "${SIGN_FQDN:-}" ]] || exit 1 ;;
  all) [[ -n "$TEST_CERT_DECISION" && "$SIGN_FQDN" == signing.qa.alvillas.com ]] || exit 1 ;;
  *) exit 1 ;;
esac
platform=$(cat /etc/alvillas/platform)
case "$platform:$(uname -m)" in
  arm64:aarch64) ;;
  amd64:x86_64) [[ -n "${PAID_HOST_DECISION:-}" && -n "${FIREWALL_VERIFICATION:-}" ]] || exit 1 ;;
  *) exit 1 ;;
esac
grep -Fxq "  platform: linux/$platform" /opt/alvillas/compose.yaml
[[ "$QUALIFICATION_SHA" == e2d735195cdb84f9664be8cad59999ae402f24cb ]]
[[ "$JOBS_FQDN" == inngest.qa.alvillas.com ]]
cd /etc/alvillas
[[ -f worker.env && ! -e sign.env && ! -e test.p12 ]]
running=$(docker ps --filter label=com.docker.compose.project=alvillas-qualification -q)
[[ -z "$running" ]]
if [[ -e edge.env ]]; then
  [[ "$mode" == all && -f /opt/alvillas/worker.json && -n "${QUIESCENT_CUTOFF:-}" ]]
  [[ -f sync.env && -f preview.env ]]
  cmp -s edge.env <(printf 'OPERATOR_CIDR=%s\nJOBS_FQDN=%s\n' "$(cat operator)" "$JOBS_FQDN")
else
  [[ ! -e sync.env && ! -e preview.env ]]
fi
if [[ "$mode" == all ]]; then
  [[ -d /root/transfer && -f /root/transfer/leaf-pass && -f /root/transfer/test.p12 ]]
  [[ $(sha256sum /root/transfer/test.p12 | cut -d' ' -f1) == "$APPROVED_P12_SHA256" ]]
  openssl pkcs12 -in /root/transfer/test.p12 -passin file:/root/transfer/leaf-pass -clcerts -nokeys |
    openssl x509 -noout -checkend 86400
fi
python3 - "$JOBS_FQDN" "${SIGN_FQDN:-}" "$PUBLIC_IP" <<'PY'
import ipaddress, re, socket, sys
jobs,sign,ip = sys.argv[1:]
if jobs == sign or not ipaddress.IPv4Address(ip).is_global:
    sys.exit("STOP public address")
for host in ([jobs,sign] if sign else [jobs]):
    if not re.fullmatch(r"(?:[a-z0-9][a-z0-9-]{0,61}[a-z0-9][.]){2,}[a-z]{2,24}",host):
        sys.exit("STOP hostname")
    if {i[4][0] for i in socket.getaddrinfo(host,443)} != {ip}:
        sys.exit("STOP DNS mismatch")
PY
(cd /opt/alvillas && python3 -I -B footprint.py "$mode")
if [[ ! -e edge.env ]]; then
cat > edge.env <<EOF
OPERATOR_CIDR=$(cat operator)
JOBS_FQDN=$JOBS_FQDN
EOF
fi
if [[ "$mode" == all ]]; then
install -m 0400 -o 1001 /root/transfer/test.p12 test.p12
echo "SIGN_FQDN=$SIGN_FQDN" >>edge.env
cat > sign.env <<EOF
NODE_ENV=production
HOSTNAME=0.0.0.0
PORT=3000
NEXTAUTH_SECRET=$(openssl rand -hex 32)
NEXT_PRIVATE_ENCRYPTION_KEY=$(openssl rand -hex 32)
NEXT_PRIVATE_ENCRYPTION_SECONDARY_KEY=$(openssl rand -hex 32)
NEXT_PUBLIC_WEBAPP_URL=https://$SIGN_FQDN
NEXT_PRIVATE_INTERNAL_WEBAPP_URL=http://127.0.0.1:3000
NEXT_PUBLIC_UPLOAD_TRANSPORT=database
NEXT_PRIVATE_DATABASE_URL=postgresql://qa_app:$(cat signdb/app)@signdb:5432/qa
NEXT_PRIVATE_DIRECT_DATABASE_URL=postgresql://qa_app:$(cat signdb/app)@signdb:5432/qa
NEXT_PRIVATE_JOBS_PROVIDER=local
NEXT_PRIVATE_SMTP_TRANSPORT=smtp-auth
NEXT_PRIVATE_SMTP_HOST=mail
NEXT_PRIVATE_SMTP_PORT=1025
NEXT_PRIVATE_SMTP_SECURE=false
NEXT_PRIVATE_SMTP_FROM_NAME=ALVILLAS TEST ONLY
NEXT_PRIVATE_SMTP_FROM_ADDRESS=qa@alvillas.invalid
NEXT_PRIVATE_SIGNING_TRANSPORT=local
NEXT_PRIVATE_SIGNING_PASSPHRASE=$(cat /root/transfer/leaf-pass)
NEXT_PRIVATE_SIGNING_LOCAL_FILE_PATH=/opt/documenso/cert.p12
NEXT_PUBLIC_DISABLE_GOOGLE_SIGNUP=true
NEXT_PUBLIC_DISABLE_GOOGLE_SIGNIN=true
NEXT_PUBLIC_DISABLE_MICROSOFT_SIGNUP=true
NEXT_PUBLIC_DISABLE_MICROSOFT_SIGNIN=true
NEXT_PUBLIC_DISABLE_OIDC_SIGNUP=true
NEXT_PUBLIC_DISABLE_SIGNUP=true
NEXT_PRIVATE_TELEMETRY_KEY=
NEXT_PRIVATE_TELEMETRY_HOST=
EOF
fi
# Private material stays here until the operator transfers directly into scoped secret stores.
python3 - <<'PY'
from pathlib import Path
import hashlib, json, secrets
def read(path):
    return dict(line.split('=',1) for line in Path(path).read_text().splitlines())
worker, edge = read("worker.env"), read("edge.env")
url="https://"+edge["JOBS_FQDN"]
keys = [worker[x] for x in ("INNGEST_EVENT_KEY","INNGEST_SIGNING_KEY")]
# The server takes raw hex. CI and the SDK require the prefixed app representation.
keys[1]="signkey-test-"+keys[1]
sync = "SYNC_BEARER=signkey-test-"+hashlib.sha256(bytes.fromhex(worker["INNGEST_SIGNING_KEY"])).hexdigest()+"\nSYNC_WINDOW=open\n"
digest=hashlib.sha256(json.dumps(["staging",url,*keys],separators=(",",":")).encode()).hexdigest()
preview = "INNGEST_BASE_URL="+url+"\nALVILLAS_INNGEST_BINDING_SHA256="+digest+"\n"
preview += "INNGEST_EVENT_KEY="+keys[0]+"\nINNGEST_SIGNING_KEY="+keys[1]+"\n"
for name,body in (("sync.env",sync),("preview.env",preview)):
    if Path(name).is_file():
        if Path(name).read_text()!=body:
            raise SystemExit("STOP existing binding differs")
    else:
        with Path(name).open("x") as f:
            f.write(body)
if "SIGN_FQDN" in edge:
    with Path("preview.env").open("a") as f:
        f.write("DOCUMENSO_URL=https://"+edge["SIGN_FQDN"]+"\nDOCUMENSO_WEBHOOK_SECRET="+secrets.token_hex(36)+"\n")
PY
cd /opt/alvillas
if [[ "$mode" == worker ]]; then
  docker compose -f worker.json config -q
  docker compose -f worker.json pull --quiet
  docker compose -f worker.json up --detach --wait --wait-timeout 180
  echo "Worker containers started. Verify TLS and persistence. Signing, registration and delivery remain closed."
  exit 0
fi
docker compose config -q
docker compose pull --quiet
docker compose up --detach --wait --wait-timeout 180
for attempt in $(seq 1 45); do
  if docker compose exec -T signing node -e 'fetch("http://127.0.0.1:3000/api/health",{signal:AbortSignal.timeout(10000)}).then(r=>{if(!r.ok)process.exit(1)})' 2>/dev/null; then break; fi
  if [[ "$attempt" == 45 ]]; then echo 'Hold. Verify Documenso health before opening the account window.'; exit 1; fi
  sleep 3
done
echo "Registration, schedules, outbound delivery and application bindings remain on hold."
