#!/usr/bin/env bash
set -euo pipefail
set +x
umask 077
unset HISTFILE
die() { echo "STOP: $1" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "First login must use the provider administrator."
[[ -n "${PROVISION_DECISION:-}" && -n "${PAID_HOST_DECISION:-}" && -n "${FIREWALL_VERIFICATION:-}" ]] || die "Missing private approvals."
[[ "${QA_HOST:-}" == contabo-eu && "${QA_HOSTNAME:-}" =~ ^[a-zA-Z0-9-]+$ && "$(hostname -s)" == "$QA_HOSTNAME" ]] || die "Review the assigned host in the provider panel."
[[ "${OPERATOR_CIDR:-}" =~ ^[0-9.]+/32$ && "${PUBLIC_IP:-}" =~ ^[0-9.]+$ ]] || die "Invalid network parameters."
python3 - "$OPERATOR_CIDR" "$PUBLIC_IP" <<'PY'
import ipaddress, sys
operator = ipaddress.IPv4Network(sys.argv[1]).network_address
instance = ipaddress.IPv4Address(sys.argv[2])
if not operator.is_global or not instance.is_global or instance == operator:
    sys.exit("Unexpected SSH network")
PY
read -r algorithm key extra < /run/alvillas-qa/operator.pub
[[ "$algorithm" == ssh-ed25519 && "$key" =~ ^[a-zA-Z0-9+/]{68}$ ]] || die "Expected a single Ed25519 operator key."
[[ "$(wc -l < /run/alvillas-qa/operator.pub)" == 1 ]] || die "Verify the operator key."
[[ "${OPERATOR_KEY_FINGERPRINT:-}" =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]] || die "Missing operator key fingerprint."
[[ "$(printf '%s %s\n' "$algorithm" "$key" | ssh-keygen -lf - | awk '{print $2}')" == "$OPERATOR_KEY_FINGERPRINT" ]] || die "Operator key mismatch."
. /etc/os-release
[[ "$ID" == ubuntu && "$VERSION_ID" == 24.04 && "$(uname -m)" == x86_64 ]] || die "Unexpected OS or architecture."
read -r source s_port dest d_port <<< "$SSH_CONNECTION"
[[ "$source" == "${OPERATOR_CIDR%/32}" && "$dest" == "$PUBLIC_IP" && "$d_port" == 22 ]] || die "Unverified network endpoint."
ip -o -4 addr show scope global | awk '{print $4}' | cut -d/ -f1 | grep -Fxq "$PUBLIC_IP" || die "Server IPv4 mismatch."
for f in /etc/alvillas /srv/alvillas /opt/alvillas /var/lib/docker/containers /var/lib/postgresql /etc/sudoers.d/90-alvillas-qa-host; do
 [ ! -e "$f" ] || die "Prior service or operator setup detected."
done
test ! -s /root/.ssh/authorized_keys || die "Existing root key detected. Review first."
command -v visudo >/dev/null && command -v sudo >/dev/null || die "sudo is not installed."
sshd -t
mem=$(awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo)
total=$(awk '/^MemTotal:/{print int($2/1024)}' /proc/meminfo)
free=$(df --output=avail -B1 /srv | tail -1 | tr -d ' ')
disk=$(lsblk -bdn -o TYPE,SIZE | awk '$1=="disk"&&$2>m{m=$2}END{printf "%.0f",m}')
cpu=$(nproc)
printf 'Ubuntu %s CPU=%s MemTotalMiB=%s MemAvailableMiB=%s DiskBytes=%s FreeSrvBytes=%s\n' "$VERSION_ID" "$cpu" "$total" "$mem" "$disk" "$free"
[[ "$cpu" == 8 && "$mem" -ge 11764 && "$disk" -ge 300000000000 && "$free" -ge 60000000000 ]] || die "Check the allocated resources."
if id ubuntu >/dev/null 2>&1; then
 [[ "$(getent passwd ubuntu | cut -d: -f6)" == /home/ubuntu && "$(id -u ubuntu)" -ge 1000 ]] || die "Unexpected ubuntu identity."
 passwd -S ubuntu | awk '$2=="L"{ok=1} END{exit !ok}' || die "Review existing password authentication."
else
 [[ ! -e /home/ubuntu && ! -L /home/ubuntu ]] || die "Existing home directory."
 useradd --create-home --shell /bin/bash ubuntu
fi
[[ ! -L /home/ubuntu && ! -L /home/ubuntu/.ssh && ! -L /home/ubuntu/.ssh/authorized_keys && ! -s /home/ubuntu/.ssh/authorized_keys ]] || die "Existing administration keys or links require review."
install -d -o ubuntu -g "$(id -gn ubuntu)" -m 700 /home/ubuntu/.ssh
printf '%s\n' "from=\"$OPERATOR_CIDR\",no-agent-forwarding,no-X11-forwarding,no-user-rc $algorithm $key" > /home/ubuntu/.ssh/authorized_keys
chown ubuntu:"$(id -gn ubuntu)" /home/ubuntu/.ssh/authorized_keys
chmod 600 /home/ubuntu/.ssh/authorized_keys
if ! sudo -u ubuntu sudo -n true 2>/dev/null; then
 printf 'ubuntu ALL=(root) NOPASSWD: ALL\n' | visudo -cf - >/dev/null
 printf 'ubuntu ALL=(root) NOPASSWD: ALL\n' > /etc/sudoers.d/90-alvillas-qa-host
 chmod 440 /etc/sudoers.d/90-alvillas-qa-host
 visudo -c >/dev/null
fi
sudo -u ubuntu sudo -n true
echo 'Verified bootstrap identity. Keep the Contabo console available.'
