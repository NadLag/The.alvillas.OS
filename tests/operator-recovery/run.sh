#!/usr/bin/env bash
set -euo pipefail
umask 077
test "$REHEARSAL_HOST" = github-hosted
test "$GITHUB_REPOSITORY" = NadLag/The.alvillas.OS
test "$GITHUB_REF" = "refs/heads/work/F-SEC-06-OPR-02-isolated-recovery-dec13"
test "$APPLICATION_REVISION" = "e8acee067f88b85078bdfacd290cd27983e0a617"
test -z "${VERCEL:-}${DATABASE_URL:-}${DIRECT_DATABASE_URL:-}${TEST_DATABASE_URL:-}${PGHOST:-}"
cd "$GITHUB_WORKSPACE/application"
test "$(git rev-parse HEAD)" = "$APPLICATION_REVISION"
test -z "$(git status --porcelain)"
ubuntu_packages() (
  # Isolate this command from optional third-party package feeds.
  test -s /etc/apt/sources.list.d/ubuntu.sources
  config=$(sudo mktemp /etc/apt/apt.conf.d/99alvillasXXXXXX)
  trap 'sudo rm -f -- "$config"' EXIT
  sudo tee "$config" >/dev/null <<'APT'
Dir::Etc::sourcelist "/etc/apt/sources.list.d/ubuntu.sources";
Dir::Etc::sourceparts "-";
APT::Update::Error-Mode "any";
APT
  "$@"
)

echo "Build the pinned revision without operator credentials"
export RESERVATION_ADAPTER_MODE=none
export DATABASE_URL=postgresql://localhost:55743/alvillas_automation_rotation_hosted
npm ci --no-audit --no-fund > "$RUNNER_TEMP/operator-install.log" 2>&1
ubuntu_packages npx playwright install --with-deps chromium > "$RUNNER_TEMP/operator-browser.log" 2>&1
npm run build > "$RUNNER_TEMP/operator-build.log" 2>&1
test -s .next/BUILD_ID
mkdir -p .tmp
cp "$GITHUB_WORKSPACE/rehearsal/tests/operator-recovery/operator-recovery.mjs" .tmp/
node --check .tmp/operator-recovery.mjs
test -z "$(git status --porcelain)"
echo "Start a new loopback-only PostgreSQL instance with fictional data"
export PGHOST=127.0.0.1 PGPORT=55743 POSTGRES_DB=alvillas_automation_rotation_hosted
POSTGRES_PASSWORD=$(openssl rand -hex 32)
export POSTGRES_PASSWORD PGPASSWORD="$POSTGRES_PASSWORD"
docker run --rm --detach --name operator-recovery --network host \
  --env POSTGRES_PASSWORD --env POSTGRES_DB --env PGPORT \
  postgres:17-alpine -p "$PGPORT" -c listen_addresses=127.0.0.1 -c log_statement=none \
  -c log_parameter_max_length=0 -c log_parameter_max_length_on_error=0 >/dev/null
trap 'docker stop operator-recovery >/dev/null' EXIT
ready() {
  docker exec --env PGPASSWORD operator-recovery psql -XqAtw -h 127.0.0.1 -U postgres -p "$PGPORT" -d "$POSTGRES_DB" -c "select 1" 2>/dev/null
}
for i in {1..60}; do
  if [[ "$(ready)" = 1 ]]; then break; fi
  sleep 2
done
test "$(ready)" = 1
export DATABASE_URL="postgresql://postgres:$PGPASSWORD@$PGHOST:$PGPORT/$POSTGRES_DB?schema=public"
export DIRECT_DATABASE_URL="$DATABASE_URL" TEST_DATABASE_URL="$DATABASE_URL"
node node_modules/prisma/build/index.js migrate deploy > "$RUNNER_TEMP/operator-migration.log" 2>&1
echo "Exercise API, worker, restore and reauthentication"
# A restricted evidence stream excludes database diagnostics and browser error text.
if ! node --import tsx --dns-result-order=ipv4first .tmp/operator-recovery.mjs > "$RUNNER_TEMP/operator-output.log" 2>&1; then
  grep -E '^\{"stage":"[a-zA-Z ,.-]+"(,"location":"operator-recovery.mjs:[0-9]+:[0-9]+")?\}$' "$RUNNER_TEMP/operator-output.log" || true
  exit 1
fi
test -s "$RUNNER_TEMP/operator-recovery/verified.json"
cat "$RUNNER_TEMP/operator-recovery/verified.json"
