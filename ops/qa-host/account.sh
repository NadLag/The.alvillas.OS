#!/bin/bash
# Attended CE bootstrap for the administrator only. Never expose signup to the Internet.
set -euo pipefail
set +x
umask 077
[[ $(id -u) == 0 && -n "$ACCOUNT_DECISION" && -t 0 ]]
read -rs -p 'Approved fictional administrator local part: ' alias
printf '\n'
[[ "$alias" =~ ^qa-[a-z0-9-]{1,40}$ ]] || exit 1
cd /opt/alvillas
e=/etc/alvillas/sign.env
grep -qx 'NEXT_PUBLIC_DISABLE_SIGNUP=true' "$e"
[[ "$SSH_CONNECTION" == "$(cut -d/ -f1 /etc/alvillas/operator) "* ]]
# Prevent a stale open override from surviving a lost SSH connection or VM restart.
# 2.23.1 initializes two non-login principals using the configured host.
# Keep the original empty operator rule. Match both principals and absence of external activity.
docker compose exec -T signdb psql -X -U postgres -d qa -v ON_ERROR_STOP=1 -Atq <<'PG' | grep -x t >/dev/null
BEGIN READ ONLY;
WITH builtins AS (
 SELECT u.* FROM "User" u JOIN (VALUES
 (1,'serviceaccount@signing.qa.alvillas.com','DOCUMENSO','Service Account'),
 (2,'deleted-account@signing.qa.alvillas.com','GOOGLE',null)
 ) AS b(id,email,provider,name)
 ON b.id=u.id and b.email=u.email and u."identityProvider"::text=b.provider AND b.name IS NOT DISTINCT FROM u.name
 WHERE u.password IS NULL AND u."twoFactorSecret" IS NULL AND u."twoFactorBackupCodes" IS NULL
 AND NOT u."twoFactorEnabled" AND u."emailVerified" IS NOT NULL AND u.roles::text='{USER}' AND NOT u.disabled
 AND u."createdAt" between (select min(started_at) from _prisma_migrations) and (select max(finished_at) from _prisma_migrations)
), people AS (SELECT * FROM "User" WHERE id NOT IN (SELECT id FROM builtins))
SELECT (SELECT count(*) FROM builtins)=2 AND (SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL)=173
 AND (SELECT count(*) FROM "ApiToken")=0 AND (SELECT count(*) FROM "Webhook")=0 AND (SELECT count(*) FROM "Envelope")=0 AND (SELECT count(*) FROM "Recipient")=0 AND (SELECT count(*) FROM people)=0 AND (SELECT count(*) FROM "Account")=0 AND (SELECT count(*) FROM "UserSecurityAuditLog")=0;
ROLLBACK;
PG
close_window() {
  docker compose -f compose.yaml -f bootstrap.yaml stop signup || { echo 'Check the non-restarting signup timeout and restore signing.' >&2; return 1; }
  docker compose up -d --no-deps signing
}
# A separate, non-restarting container with an absolute lifetime replaces the stopped
# service on its private network alias. The stored configuration always disables signup.
trap close_window EXIT
docker compose stop signing
docker compose -f compose.yaml -f bootstrap.yaml up -d --no-deps signup
echo "Create only the isolated administrator at the approved QA address from the approved IP. Finish MFA and press Enter."
read -r -t 600 || exit 1
docker compose exec -T -e "APPROVED_ADMIN=$alias@signing.qa.alvillas.com" signdb psql -X -U postgres -d qa -v ON_ERROR_STOP=1 -Atq <<'PG' | grep -x t >/dev/null
\getenv approved_admin APPROVED_ADMIN
BEGIN READ ONLY;
WITH builtins AS (
 SELECT u.* FROM "User" u JOIN (VALUES
 (1,'serviceaccount@signing.qa.alvillas.com','DOCUMENSO','Service Account'),
 (2,'deleted-account@signing.qa.alvillas.com','GOOGLE',null)
 ) AS b(id,email,provider,name)
 ON b.id=u.id and b.email=u.email and u."identityProvider"::text=b.provider AND b.name IS NOT DISTINCT FROM u.name
 WHERE u.password IS NULL AND u."twoFactorSecret" IS NULL AND u."twoFactorBackupCodes" IS NULL
 AND NOT u."twoFactorEnabled" AND u."emailVerified" IS NOT NULL AND u.roles::text='{USER}' AND NOT u.disabled
 AND u."createdAt" between (select min(started_at) from _prisma_migrations) and (select max(finished_at) from _prisma_migrations)
), people AS (SELECT * FROM "User" WHERE id NOT IN (SELECT id FROM builtins))
SELECT (SELECT count(*) FROM builtins)=2 AND (SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL)=173
 AND (SELECT count(*) FROM "ApiToken")=0 AND (SELECT count(*) FROM "Webhook")=0 AND (SELECT count(*) FROM "Envelope")=0 AND (SELECT count(*) FROM "Recipient")=0 AND (SELECT count(*)=1 AND bool_and("twoFactorEnabled" AND "emailVerified" IS NOT NULL AND "twoFactorSecret" IS NOT NULL AND NOT disabled AND password IS NOT NULL AND "identityProvider"='DOCUMENSO' AND email=:'approved_admin') FROM people);
ROLLBACK;
PG
