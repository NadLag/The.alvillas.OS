#!/usr/bin/env bash
set -euo pipefail

evidence="$RUNNER_TEMP/alvillas-capacity-evidence"
mkdir "$evidence"
rehearsal="$GITHUB_WORKSPACE/rehearsal/scripts/load/isolated-qualification"
application="$GITHUB_WORKSPACE/application"
database=alvillas_load_hosted_qa_dec11
container=alvillas-500-synthetic-db
mount_path="$RUNNER_TEMP/alvillas-compressed-fixture"
mount_image="$RUNNER_TEMP/alvillas-compressed-fixture.img"
capacity_reserve=4600
profile=500
mode="$1"
[[ "$mode" == generate || "$mode" == extend || "$mode" == qualify ]]
test "$ALVILLAS_LOAD_EXPECTED_SHA" = "4e7f7c1bce36721c61278a05d8447b6d2fde0380"
test "$ALVILLAS_LOAD_PROJECTION_MIGRATION" = "20261211191700_company_posting_daily_projection"
checkpoint="$RUNNER_TEMP/alvillas-demo"

observer_pid=
app_pid=
database_started=false
report_phase() {
  phase="$1"
  printf '%ss %s\n' "$SECONDS" "$phase" | tee -a "$evidence/phase-timings.txt"
}
report_phase capacity

cleanup() {
  if [[ -n "$observer_pid" ]]; then kill "$observer_pid" 2>/dev/null || true; fi
  if [[ -n "$app_pid" ]]; then kill "$app_pid" 2>/dev/null || true; wait "$app_pid" || true; fi
  if [[ "$database_started" == true ]]; then docker rm --force "$container" >/dev/null; fi
  if mountpoint -q "$mount_path"; then
    sudo btrfs filesystem usage "$mount_path" > "$evidence/storage-final.txt"
    sudo umount "$mount_path"
  fi
}
trap cleanup EXIT
trap 'printf "The %s step failed at line %s.\n" "$phase" "$LINENO" > "$evidence/failure.txt"' ERR

test "$(git -C "$application" rev-parse HEAD)" = "$ALVILLAS_LOAD_EXPECTED_SHA"
test "$(git -C "$application" rev-parse 'HEAD^{tree}')" = "8d38f2e834ec5a7a66c0cf5005326bd8b71e046a"
grep -Fqx "assert os.environ[\"ALVILLAS_LOAD_EXPECTED_SHA\"] == \"$ALVILLAS_LOAD_EXPECTED_SHA\"" "$rehearsal/report-plans.py"
printf '%s\n' "$ALVILLAS_LOAD_EXPECTED_SHA" > "$evidence/application-revision.txt"
df -h "$RUNNER_TEMP" > "$evidence/storage-initial.txt"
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
if ! command -v mkfs.btrfs >/dev/null || ! command -v psql >/dev/null; then
  ubuntu_packages sudo apt-get update -qq
  ubuntu_packages sudo apt-get install -y --no-install-recommends btrfs-progs postgresql-client
fi
free_mib=$(df -BM --output=avail "$RUNNER_TEMP" | awk 'NR==2{sub(/M$/, ""); print $1}')
fixture_mib=$((free_mib - capacity_reserve))
if ((fixture_mib < 8500)); then
  printf 'The standard runner has %s MiB free. The complete 500-property fixture requires additional isolated capacity.\n' "$free_mib" | tee "$evidence/storage-capacity.txt"
  exit 1
fi
if ((fixture_mib > 15000)); then fixture_mib=15000; fi
mkdir "$mount_path"
if [[ "$mode" == qualify ]] && ((free_mib >= 49000)); then
  # Use the runner's native disk when it fits the entire uncompressed database.
  printf 'Native storage\n' > "$evidence/storage-mode.txt"
else
  printf 'Compressed storage\n' > "$evidence/storage-mode.txt"
  fallocate -l "${fixture_mib}M" "$mount_image"
  mkfs.btrfs -q "$mount_image"
  sudo mount -o loop,compress-force=zstd:3,noatime "$mount_image" "$mount_path"
fi
sudo mkdir "$mount_path/postgres"
sudo chown "$USER" "$mount_path/postgres"
PGPASSWORD=$(openssl rand -hex 24)
AUTH_SECRET=$(openssl rand -hex 32)
ENCRYPTION_KEYS="isolated-load:$(openssl rand -base64 32)"
printf '::add-mask::%s\n' "$PGPASSWORD" "$AUTH_SECRET" "$ENCRYPTION_KEYS"
export PGPASSWORD AUTH_SECRET ENCRYPTION_KEYS
export PGHOST=127.0.0.1 PGPORT=55550 PGUSER=postgres PGDATABASE="$database"

report_phase postgresql
docker run --rm --detach --name "$container" --network host \
  --env "POSTGRES_PASSWORD=$PGPASSWORD" --env "POSTGRES_DB=$database" \
  --mount "type=bind,src=$mount_path/postgres,dst=/var/lib/postgresql/data" \
  --shm-size 1g postgres:17-alpine -p "$PGPORT" -c listen_addresses=127.0.0.1 \
  -c shared_preload_libraries=pg_stat_statements -c maintenance_work_mem=192MB \
  -c max_wal_size=512MB -c shared_buffers=512MB -c checkpoint_timeout=10min >/dev/null
database_started=true
for attempt in $(seq 1 45); do
  if psql -XqAtw -c 'SELECT 1' >/dev/null 2>&1; then break; fi
  sleep 2
done
test "$(psql -XqAtw -c 'SELECT current_database()')" = "$database"
test "$(psql -XqAtw -c 'SHOW port')" = "$PGPORT"
psql -XqAtw -c 'SHOW server_version' > "$evidence/postgresql-version.txt"

# docker exec does not inherit the host client's PGPORT. Use the same
# PostgreSQL 17 utilities and socket for the rehearsal and both job boundaries.
dump_demo() {
  docker exec -u postgres "$container" pg_dump --port="$PGPORT" --no-password \
    --format=custom --compress=3 --dbname="$database"
}
restore_demo() {
  docker exec -i -u postgres "$container" pg_restore --port="$PGPORT" --no-password \
    --exit-on-error --dbname="$1"
}

cd "$application"
report_phase dependencies
npm ci --no-audit --no-fund > "$evidence/install.log" 2>&1
node node_modules/prisma/build/index.js generate > "$evidence/prisma-generation.log" 2>&1
export DATABASE_URL="postgresql://postgres:$PGPASSWORD@127.0.0.1:55550/$database?schema=public"
export DIRECT_DATABASE_URL="$DATABASE_URL" TEST_DATABASE_URL="$DATABASE_URL"
export AUTH_URL=http://localhost:55515 APP_URL=http://localhost:55515 AUTH_TRUST_HOST=true
export PLAYWRIGHT_TEST_BASE_URL="$AUTH_URL" VERCEL_GIT_COMMIT_SHA="$ALVILLAS_LOAD_EXPECTED_SHA"
export RESERVATION_ADAPTER_MODE=none NEXT_TELEMETRY_DISABLED=1
projection_migration="${ALVILLAS_LOAD_PROJECTION_MIGRATION:-}"
if [[ "$mode" == generate ]]; then
  mkdir "$checkpoint"
if [[ -n "$projection_migration" ]]; then
  test "$projection_migration" = "20261211191700_company_posting_daily_projection"
  test -f "prisma/migrations/$projection_migration/migration.sql"
  projection_permissions=20261212000500_restrict_company_posting_day_runtime_writes
  test -f "prisma/migrations/$projection_permissions/migration.sql"
  mkdir -p .tmp/held-migration-schema/migrations
  cp prisma/schema.prisma .tmp/held-migration-schema/schema.prisma
  for original_migration in prisma/migrations/*; do
    if [[ "${original_migration##*/}" != "$projection_migration" && "${original_migration##*/}" != "$projection_permissions" ]]; then
      cp -a "$original_migration" .tmp/held-migration-schema/migrations/
    fi
  done
  node node_modules/prisma/build/index.js migrate deploy --schema .tmp/held-migration-schema/schema.prisma > "$evidence/migrations.log" 2>&1
else
  node node_modules/prisma/build/index.js migrate deploy > "$evidence/migrations.log" 2>&1
fi
else
  report_phase verified-restore
  [[ "$ALVILLAS_FIXTURE_SHA" =~ ^[a-f0-9]{64}$ ]]
  printf '%s  %s\n' "$ALVILLAS_FIXTURE_SHA" "$checkpoint/demo.dump" | sha256sum --check --strict
  restore_demo "$database" < "$checkpoint/demo.dump"
  restored_sql="$rehearsal/checkpoint.sql"
  if [[ "$mode" == qualify ]]; then restored_sql="$rehearsal/checkpoint-full.sql"; fi
  psql -XqAtw --file "$restored_sql" > "$evidence/restored-trigger-count.txt"
  cmp "$checkpoint/initial-trigger-count.txt" "$evidence/restored-trigger-count.txt"
  cp "$checkpoint/history-progress.txt" "$evidence/history-progress.txt"
  mkdir -p .tmp
fi
balance_scope=$(psql -XqAtw -c "SELECT position('organization_id = checked_organization_id' IN pg_get_functiondef('public.app_assert_financial_transaction_balanced()'::regprocedure)) > 0")
test "$balance_scope" = t
printf 'The tenant-and-journal predicate is active before fixture loading.\n' > "$evidence/journal-balance-scope.txt"
if [[ "$mode" == generate ]]; then
  report_phase bootstrap
mkdir -p .tmp
node --input-type=module <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
const original = readFileSync('prisma/seed.ts', 'utf8');
const scoped = original.replace('000000000100";', '000000000001";');
if (original === scoped) throw new Error('The existing fictional bootstrap seed changed');
writeFileSync('.tmp/hosted-load-bootstrap.ts', scoped, { flag: 'wx' });
NODE
node --import tsx .tmp/hosted-load-bootstrap.ts > "$evidence/bootstrap.log" 2>&1
  report_phase checkpoint-rehearsal
  probe=alvillas_demo_roundtrip
  docker exec -u postgres "$container" createdb --port="$PGPORT" --no-password "$probe"
  dump_demo | restore_demo "$probe"
  proof="SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL"
  test "$(psql -XqAtw --dbname="$probe" -c "$proof")" = 348
  test "$(psql -XqAtw --dbname="$probe" -c "SELECT count(*) FROM organization WHERE name = 'ALVILLAS Demo'")" = 1
  printf 'Native demo export and restore passed before generating history.\n'
  begin=0
  end=29
elif [[ "$mode" == extend ]]; then
  begin=30
  end=59
else
ubuntu_packages npx playwright install --with-deps chromium > "$evidence/browser-install.log" 2>&1

curl --fail --silent --show-error --location \
  https://github.com/grafana/k6/releases/download/v2.4.0/k6-v2.4.0-linux-amd64.tar.gz \
  --output "$RUNNER_TEMP/k6-v2.4.0-linux-amd64.tar.gz"
printf '%s  %s\n' 5a5ecf23529ccf93135bc7e5b0c1cd5126ecf5f2672e22eed1556a0ab74abb87 \
  "$RUNNER_TEMP/k6-v2.4.0-linux-amd64.tar.gz" | sha256sum --check --strict
tar -xzf "$RUNNER_TEMP/k6-v2.4.0-linux-amd64.tar.gz" -C "$RUNNER_TEMP"
export ALVILLAS_LOAD_K6="$RUNNER_TEMP/k6-v2.4.0-linux-amd64/k6"

export NODE_OPTIONS=--max-old-space-size=6144
report_phase production-build
node --import tsx scripts/build-field-worker.ts > "$evidence/worker-build.log" 2>&1
plan=$(node scripts/prepare-build-typecheck.mjs)
export ALVILLAS_BUILD_TSCONFIG
ALVILLAS_BUILD_TSCONFIG=$(node --input-type=module - "$plan" <<'NODE'
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
const plan = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const compiler = plan.projects.find(project => project.name === 'application');
process.stdout.write(relative(plan.root, compiler.path));
NODE
)
# Use the same Next build command and unmodified config as the staged release.
# The independent production compiler and browser gates are retained in main CI.
git diff --exit-code -- next.config.mjs
if ! node node_modules/next/dist/bin/next build > "$evidence/production-build.log" 2>&1; then
  echo 'Production build failed' > "$evidence/failure.txt"
  grep -E 'Failed to compile|^Error: |out of memory|Build error' "$evidence/production-build.log" | cut -c1-100 | tail -5 || true
  exit 1
fi
git diff --exit-code -- next.config.mjs
grep -Fq 'Turbopack' "$evidence/production-build.log"
printf 'Turbopack\n' > "$evidence/compiler.txt"
cp .next/BUILD_ID "$evidence/build-id.txt"

  begin=60
  end=59
fi

report_phase fixture-history
load_months() {
  local first="$1" last="$2"
  if ! psql -Xw --set first_month="$first" --set last_month="$last" \
      --file "$rehearsal/history.sql" > "$evidence/history-$first-$last.log" 2>&1; then
    printf 'The native seed failed in months %s through %s.\n' "$first" "$last" >> "$evidence/seed-failure.txt"
    tail -12 "$evidence/history-$first-$last.log"
    return 1
  fi
}
for ((first=begin; first<=end; first+=5)); do
  last=$((first+4))
  load_months "$first" "$last"
  bytes=$(psql -XqwAt -c 'SELECT pg_database_size(current_database())')
  printf 'Loaded %s of 60 months, %s logical PostgreSQL bytes\n' "$((last+1))" "$bytes" | tee -a "$evidence/history-progress.txt"
done
if [[ "$mode" == generate || "$mode" == extend ]]; then
  report_phase export-demo-only
  proof_sql="$rehearsal/checkpoint.sql"
  if [[ "$mode" == extend ]]; then
    proof_sql="$rehearsal/checkpoint-full.sql"
    checkpoint="$RUNNER_TEMP/alvillas-demo-full"
    mkdir "$checkpoint"
  fi
  psql -XqAtw --file "$proof_sql" > "$checkpoint/initial-trigger-count.txt"
  if [[ "$mode" == extend ]]; then cmp "$evidence/restored-trigger-count.txt" "$checkpoint/initial-trigger-count.txt"; fi
  cp "$evidence/history-progress.txt" "$checkpoint/history-progress.txt"
  # This process has only run public migrations and the public demo seed.
  # The logical export includes no roles, runtime identities or database credentials.
  dump_demo > "$checkpoint/demo.dump"
  digest=$(sha256sum "$checkpoint/demo.dump" | cut -d' ' -f1)
  printf 'fixture_sha=%s\n' "$digest" >> "$GITHUB_OUTPUT"
  exit 0
fi
if [[ -n "$projection_migration" ]]; then
  # PostgreSQL 17 logical backups omit the optimizer's column statistics.
  # Gather them before the unchanged production migration reads the populated journals.
  report_phase restored-planner-statistics
  psql -XqAtw -v ON_ERROR_STOP=1 -c 'ANALYZE organization, financial_transaction, posting, ledger_account'
  psql -XqAtw -v ON_ERROR_STOP=1 -c "SELECT relname, n_live_tup, last_analyze IS NOT NULL FROM pg_stat_user_tables WHERE relname IN ('financial_transaction','posting') ORDER BY relname" > "$evidence/restored-statistics.txt"
  test "$(grep -Ec '^(posting|financial_transaction)\|[1-9][0-9]*\|t$' "$evidence/restored-statistics.txt")" = 2
  report_phase populated-projection-migration
  snapshot_sql="SELECT relname, pg_relation_filenode(oid) FROM pg_class WHERE oid IN ('posting'::regclass, 'financial_transaction'::regclass, 'audit_log'::regclass) ORDER BY relname"
  psql -XqAtw -c "$snapshot_sql" > "$evidence/original-relations-before.txt"
  node node_modules/prisma/build/index.js migrate deploy > "$evidence/projection-migration.log" 2>&1
  psql -XqAtw -c "$snapshot_sql" > "$evidence/original-relations-after.txt"
  cmp "$evidence/original-relations-before.txt" "$evidence/original-relations-after.txt"
  psql -XqAtw -v ON_ERROR_STOP=1 -c "SELECT count(*) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL), count(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL) FROM _prisma_migrations" > "$evidence/applied-migrations.txt"
  test "$(cat "$evidence/applied-migrations.txt")" = '353|0'
  report_phase verify-projection
  psql -XqAtw -c "SELECT count(*) FROM company_posting_day" > "$evidence/projection-row-count.txt"
  test "$(cat "$evidence/projection-row-count.txt")" -gt 0
fi
report_phase analyze-restored-application
psql -XqAtw -v ON_ERROR_STOP=1 -c 'ANALYZE'

report_phase native-service-ledger
cp "$rehearsal/native-service-capacity.test.ts" "$rehearsal/native-service-capacity.config.ts" .tmp/
node node_modules/vitest/vitest.mjs run --config .tmp/native-service-capacity.config.ts --maxWorkers 1 \
  > "$evidence/native-service-ledger.txt" 2>&1
psql -XqAtw --file "$rehearsal/service-history.sql" > "$evidence/service-history.json"
node --input-type=module - "$evidence/service-history.json" <<'NODE'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const report = JSON.parse(readFileSync(process.argv[2], 'utf8'));
assert.deepEqual(report, { servicePropertyMonths: 3, properties: 3, months: 3, creditedPeriods: 3 });
NODE

export ALVILLAS_LOAD_PROFILE="$profile" ALVILLAS_LOAD_THROUGH_ON=2026-11-30
export ALVILLAS_LOAD_ORGANIZATION_ID=018f0a0b-0000-7000-9000-000000000001
export ALVILLAS_LOAD_DB_URL="$DATABASE_URL"
report_phase volume-verification
node --import tsx scripts/load/verify-dataset.ts > "$evidence/volume.attestation.json"

report_phase authentication-and-workload
node --import tsx --input-type=module <<'NODE'
import { PrismaClient } from '@prisma/client';
import { provisionIntegrationRole } from './tests/integration/support/database-role.ts';
const db = new PrismaClient();
try { await provisionIntegrationRole(db, 'alvillas_ops_tests'); }
finally { await db.$disconnect(); }
NODE
runtime="postgresql://alvillas_ops_tests:alvillas_ops_tests@127.0.0.1:55550/$database?schema=public"
# Verify the original role defaults. The application scopes its own report transactions.
test "$PGHOST" = '127.0.0.1' && test "$PGPORT" = '55550' || exit 60
test "$PGDATABASE" = 'alvillas_load_hosted_qa_dec11'
psql -XqAtw --dbname="${runtime%%\?*}" -v ON_ERROR_STOP=1 -c "SELECT current_setting('jit'), current_setting('row_security'), current_user, current_database();" > "$evidence/workload-planner.txt"
grep -Fxq 'on|on|alvillas_ops_tests|alvillas_load_hosted_qa_dec11' "$evidence/workload-planner.txt"
awk -F: '/^model name/ {print $2; exit}' /proc/cpuinfo > "$evidence/processor.txt"
DATABASE_URL="$runtime" DIRECT_DATABASE_URL="$runtime" NODE_ENV=production \
  node "$rehearsal/serve.cjs" "$evidence/worker-counts.json" > "$evidence/runtime.log" 2>&1 &
app_pid=$!
for attempt in $(seq 1 30); do
  if test -s "$evidence/worker-counts.json" && curl --fail --silent http://127.0.0.1:55515/api/version > "$evidence/running-application.json"; then break; fi
  sleep 2
done
node -e 'if (require(process.argv[1]).version !== process.env.ALVILLAS_LOAD_EXPECTED_SHA) process.exit(1)' "$evidence/running-application.json"
cp "$rehearsal/replicas.cjs" .tmp/replicas.cjs
cp "$rehearsal/authenticated.ts" .tmp/hosted-load-authenticated.ts
test -s "$evidence/worker-counts.json"
psql -XqAtw -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION pg_stat_statements; SELECT pg_stat_statements_reset()' >/dev/null
python3 "$rehearsal/cpu.py" &
observer_pid=$!
workload_status=0
report_phase authenticated-measurement
node --import tsx .tmp/hosted-load-authenticated.ts "$evidence/volume.attestation.json" "$evidence/authenticated-summary.json" | tee "$evidence/authenticated.log" || workload_status=$?

# Measure only after the timed application workload so EXPLAIN cannot warm its cache.
report_phase workload-diagnostics
kill "$observer_pid" 2>/dev/null || true
wait "$observer_pid" || true
observer_pid=
psql -XqAtw --file "$rehearsal/statement-costs.sql" > "$evidence/statement-costs.json"
df -h "$RUNNER_TEMP" > "$evidence/storage-after.txt"
# Keep only aggregate times and counts per surface. Never upload raw samples or request metadata.
python3 - "$RUNNER_TEMP/workload-timings.csv" "$evidence/windows.json" <<'PY'
import csv, json, math, sys
from collections import defaultdict

signals = {"property_directory_ms": "directory", "company_report_ms": "report", "field_sync_pull_ms": "field"}
scenarios = {"property_directory": "directory", "company_report": "report", "field_sync_pull": "field"}
rows = []
with open(sys.argv[1], newline="", encoding="utf-8") as stream:
    for row in csv.DictReader(stream):
        key = row["metric_name"]
        if key in signals or key == "dropped_iterations":
            value = float(row["metric_value"])
            assert math.isfinite(value) and value >= 0
            label = signals[key] if key in signals else "drop_" + scenarios.get(row.get("scenario"), "unknown")
            rows.append((int(row["timestamp"]), label, value))

def summarize(values):
    values.sort()
    return {"samples": len(values), "p95": values[math.ceil(.95*len(values))-1], "max": values[-1]}

assert rows
start = min(t for t, _, _ in rows)
windows = defaultdict(lambda: defaultdict(list))
for timestamp, label, value in rows:
    windows[((timestamp-start)//5000)*5][label].append(value)
safe = [{"offsetSeconds": offset, **{name: sum(values) if name.startswith("drop_") else summarize(values)
                                     for name, values in buckets.items()}}
        for offset, buckets in sorted(windows.items())]
with open(sys.argv[2], "x", encoding="utf-8") as output:
    json.dump(safe, output)
PY
report_phase report-plans
python3 "$rehearsal/report-plans.py" > "$evidence/company-posting-plans.json"
if ((workload_status)); then
  printf 'The authenticated workload failed with status %s. Query plans were retained.\n' "$workload_status" > "$evidence/failure.txt"
  exit "$workload_status"
fi
