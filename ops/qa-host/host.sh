#!/bin/bash
# Fresh dedicated Ubuntu 24.04 image, after provider firewall and key verification.
set -euo pipefail
set +x
umask 077
[[ $(id -u) == 0 && ${SUDO_USER:-} == ubuntu && -s /home/ubuntu/.ssh/authorized_keys ]]
case "${QA_HOST:?required}:$(uname -m)" in
  oracle-a1:aarch64) platform=arm64 ;;
  contabo-eu:x86_64)
    [[ -n "${PAID_HOST_DECISION:-}" && -n "${FIREWALL_VERIFICATION:-}" ]] || exit 1
    platform=amd64 ;;
  *) echo 'Unexpected host and architecture' >&2; exit 1 ;;
esac
[[ -n "$PROVISION_DECISION" && "$QUALIFICATION_SHA" == e2d735195cdb84f9664be8cad59999ae402f24cb ]]
. /etc/os-release
[[ "$ID" == ubuntu && "$VERSION_ID" == 24.04 ]]
# Accept only the exact private Preview pair already bound to this release.
# Keep both keys out of arguments, diagnostics, and the global environment.
worker_config=$(python3 - "${EXPECTED_WORKER_BINDING:?required}" <<'PY'
import hashlib, hmac, json, os, re, stat, sys
def verify(snapshot, expected):
    rows = snapshot.splitlines()
    fields = dict(line.split('=',1) for line in rows)
    if len(rows) != 4 or set(fields) != {'INNGEST_BASE_URL','ALVILLAS_INNGEST_BINDING_SHA256','INNGEST_EVENT_KEY','INNGEST_SIGNING_KEY'}:
        raise ValueError()
    url = fields['INNGEST_BASE_URL']
    event, signing = fields['INNGEST_EVENT_KEY'], fields['INNGEST_SIGNING_KEY']
    if url != 'https://inngest.qa.alvillas.com' or not re.fullmatch('[a-f0-9]{64}',event) or not re.fullmatch('signkey-test-[a-f0-9]{64}',signing):
        raise ValueError()
    raw = signing.removeprefix('signkey-test-')
    digest = hashlib.sha256(json.dumps(['staging',url,event,signing],separators=(',',':')).encode()).hexdigest()
    if event == raw or not hmac.compare_digest(digest,expected) or not hmac.compare_digest(digest,fields['ALVILLAS_INNGEST_BINDING_SHA256']):
        raise ValueError()
    return event,raw
try:
    with os.fdopen(os.open('/run/alvillas-qa/worker-preview.env',os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'r',encoding='ascii') as f:
        meta = os.fstat(f.fileno())
        if not stat.S_ISREG(meta.st_mode) or meta.st_uid or meta.st_mode & 0o077 or meta.st_nlink != 1 or meta.st_size > 1024:
            raise ValueError()
        event, signing = verify(f.read(),sys.argv[1])
    print('INNGEST_EVENT_KEY='+event+'\nINNGEST_SIGNING_KEY='+signing)
except Exception:
    sys.exit('STOP private staging worker binding unavailable or invalid')
PY
)
python3 - "$OPERATOR_CIDR" "$SSH_CONNECTION" <<'PY'
from ipaddress import IPv4Network, IPv4Address
import sys
net = IPv4Network(sys.argv[1])
if net.prefixlen != 32 or not net.is_global or IPv4Address(sys.argv[2].split()[0]) not in net:
    sys.exit("STOP unexpected administration source")
PY
[[ ! -e /etc/alvillas && ! -e /srv/alvillas && ! -e /opt/alvillas && ! -e /etc/ssh/sshd_config.d/00-qa.conf ]]
# Never alter the Oracle image's preconfigured link-local or iSCSI rules.
cat >/etc/ssh/sshd_config.d/00-qa.conf <<EOF
PermitRootLogin no
KbdInteractiveAuthentication no
PasswordAuthentication no
AuthenticationMethods publickey
AllowUsers ubuntu
AllowAgentForwarding no
AllowTcpForwarding local
GatewayPorts no
X11Forwarding no
MaxAuthTries 3
EOF
sshd -t
sshd -T | grep -qx 'passwordauthentication no'
systemctl reload ssh
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y --no-install-recommends docker.io docker-compose-v2 ca-certificates openssl age unattended-upgrades
systemctl enable --now docker
[[ -z "$(docker ps -aq)" ]]
[[ $(df --output=avail -B1 /srv | tail -1) -ge 60000000000 ]]
# Block access from containers to OCI metadata and host services even after a reboot.
cat >/usr/local/sbin/qa-filter <<'FILTER'
#!/bin/sh
set -eu
iptables -w -C DOCKER-USER -d 169.254.0.0/16 -j DROP 2>/dev/null ||
  iptables -w -I DOCKER-USER 1 -d 169.254.0.0/16 -j DROP
# Docker can forward DNS from inside the bridge to the VCN resolver.
for proto in udp tcp; do
  iptables -w -C DOCKER-USER -d 169.254.169.254/32 -p "$proto" --dport 53 -j RETURN 2>/dev/null ||
    iptables -w -I DOCKER-USER 1 -d 169.254.169.254/32 -p "$proto" --dport 53 -j RETURN
done
for iface in br+ docker+; do
  iptables -w -C INPUT -i "$iface" -m conntrack --ctstate NEW -j DROP 2>/dev/null ||
    iptables -w -I INPUT 1 -i "$iface" -m conntrack --ctstate NEW -j DROP
done
FILTER
chmod 700 /usr/local/sbin/qa-filter
install -d /etc/systemd/system/docker.service.d
printf '%s\n' '[Service]' 'ExecStartPost=/usr/local/sbin/qa-filter' >/etc/systemd/system/docker.service.d/qa.conf
systemctl daemon-reload
/usr/local/sbin/qa-filter
install -d -m 700 /etc/alvillas /srv/alvillas /opt/alvillas
# Render one platform-specific manifest. All later overlays use the same immutable images.
python3 - "$platform" <<'PY'
from pathlib import Path
import re, sys
arch = sys.argv[1]
pins = {
    "sha256:7030a6a7c7ce22ba0da890425566a5b0a7555a07dde9c212716c7a81a56e218b": "sha256:03cfbd82a3f4ce5d46d629fe10e77e2ec73bda73e347877f678f78186f7f6118",
    "sha256:18fb2e4e5bf3f6bfc26e794a9c90c33fe816e0b7ab969f1f9126c59f201b7ad7": "sha256:3f474b8c4cbe102ecdd2c4b682f8ad04e9932673ca59f42ac3413a50326128e3",
    "sha256:b9b4c4309aca6f72bd8a820ebfd61a03fe45a1362d54c79e79aa11145ecf1fd1": "sha256:e36f9d7e8a6e720033ec2c0e2592d0bcbdd805a9dc76f03345ff107388c4af79",
    "sha256:52d1ea8a654b10f06af3ecda4e9dbcd035c7868b5c49ee7975de917f81de13db": "sha256:e4ee3e03ce8f75471f40937a7c6b2b0e500390b6812fcdf5cb32c01295ded446",
    "sha256:9ee998103a2bc0d4392bbe9738b4069da1562d6920b3cd8088cfd098a8270120": "sha256:fc9cbc100585871d18d4e451cca7021785c90a7006087427ae5ceb3e4efe6424",
    "sha256:355d64f177084899473ceab987c08ba954639612ebb88dd593438e933154d0f9": "sha256:c77114b22db59fa1ce39612a85f000fd078fc518d8f75283310b7b08a54ade77",
}
source = Path("compose.yaml").read_text()
refs = re.findall(r"@([a-z0-9]+:[0-9a-f]+)",source)
if set(refs) != set(pins) or len(refs) != 6 or source.count('platform: linux/arm64') != 1:
    sys.exit('Unknown container digest or architecture')
if arch == "amd64":
    source = source.replace('platform: linux/arm64','platform: linux/amd64')
    for arm, amd in pins.items():
        source = source.replace(arm,amd)
elif arch != "arm64":
    sys.exit("Unsupported architecture")
with Path("/opt/alvillas/compose.yaml").open("x") as manifest:
    manifest.write(source)
PY
printf '%s\n' "$platform" >/etc/alvillas/platform
install -m 600 register.yaml bootstrap.yaml /opt/alvillas/
install -m 600 footprint.py /opt/alvillas/
install -m 644 Caddyfile init-db.sh /opt/alvillas/
chmod 755 /opt/alvillas/init-db.sh
for db in jobdb signdb; do
  install -d -m 700 -o 70 -g 70 "/srv/alvillas/$db" "/etc/alvillas/$db"
  for f in admin app; do
    openssl rand -hex 32 > "/etc/alvillas/$db/$f"
    chown 70:70 "/etc/alvillas/$db/$f"
  done
done
for service in queue:999 worker:1101 tls:1103 edge:1103 mail:1102; do
  install -d -m 700 -o "$(echo "$service" | cut -d: -f2)" "/srv/alvillas/$(echo "$service" | cut -d: -f1)"
done
cd /etc/alvillas
echo "$OPERATOR_CIDR" >operator
redis_pass=$(openssl rand -hex 32)
cat >queue.conf <<EOF
dir /data
bind 0.0.0.0
protected-mode yes
requirepass $redis_pass
appendonly yes
appendfsync always
maxmemory 900mb
maxmemory-policy noeviction
EOF
chown 999:999 queue.conf
printf '%s\n' "$worker_config" >worker.env
unset worker_config
cat >>worker.env <<EOF
INNGEST_POSTGRES_URI=postgresql://qa_app:$(cat jobdb/app)@jobdb:5432/qa?sslmode=disable
INNGEST_REDIS_URI=redis://:$redis_pass@queue:6379/0
HOME=/state
EOF
echo "Base installed. Verify SSH in a second session. Nothing registered or dispatched."
