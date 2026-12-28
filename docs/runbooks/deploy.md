# Deploy and Promotion Runbook

Use [Incident response](incident-response.md) when a deployment, dependency or protected business operation fails.

For the development workflow and the read-only check between releases, see [cloud development](cloud-development.md). For a separately authorized QA service installation, see [QA host](qa-host.md).

## Scope

ALVILLAS OS uses its own Vercel project and database. Never deploy this repository to the legacy `alvillas.com` project.

CI builds the application before browser acceptance and runs `next start` with `PLAYWRIGHT_PRODUCTION=1` and `NODE_ENV=production`. The test job generates isolated authentication, encryption and signing keys; real password, passkey and MFA flows remain required. The complete desktop/mobile suite runs against PostgreSQL with zero retries. Local browser development keeps `next dev` as its default; use the production flag after a build to reproduce the CI runtime with private local test credentials.

## Staging

Use [historical migration verification](historical-migration-verification.md) for the two known historical source differences. Preserve the original migration records.

The Preview workflow selects `RESERVATION_ADAPTER_MODE=ical` for the existing adapter. A feed still needs its own property configuration and authority. PayPal is optional. Only bind sandbox credentials to the protected Preview branch, with `PAYPAL_BASE_URL=https://api-m.sandbox.paypal.com`. A configured adapter alone proves neither external delivery nor a transaction.

For a review made before background activation was configured, publish a new organization version of `onboarding.wizard` in the authorized configuration editor. Preserve existing settings and supply the approved activation modes, full effect order and retry policy. Refresh the activation workspace, open configuration review and save a new validated revision. Review and confirm that revision only after its workflow and package sources and isolated worker are ready. Never resend an old event to validate a new worker. Use the isolated PostgreSQL onboarding activation request and job tests with loopback delivery for rehearsal.

The staging project is `the-alvillas-os`.

### Supervised event-only dispatch

Keep `ALVILLAS_INNGEST_SCHEDULES=event-only` for protected acceptance. The staging workflow supplies `ALVILLAS_INNGEST_RELEASE_AT` at upload. Check the alias, deployment, private worker binding and signing configuration again before dispatch. Verify the synthetic source and any external recipient against the approved exercise. Never run a broad drain or send a historical reference.

For one newly created, independently approved source, send an authenticated POST to `/api/jobs/outbox` through protected access. Use the existing job credential in a private header. Supply exactly `deploymentId` from the verified release and `organizationId`, `outboxEventId`, `eventType` from the original row. Keep payloads, provider URLs and credentials out of the body and logs. Match the accepted event to its native worker result. Confirm the next document, callback, archive or activation continuation against the original run and wait for its due time before selecting it separately.

HTTP 200 confirms dispatch only. Require downstream receipts and audit evidence before acceptance. A 409 means no eligible new row. On 502, timeout or an uncertain response, stop that chain and reconcile the row with the provider before any retry. Retain the original nonce, delivery and failure history. Leave scheduled recovery off.

### Release controls

`main` supplies the source for the GitHub `deploy-staging` job and the permanent `https://the-alvillas-os-staging.vercel.app` Preview alias. Leave `STAGING_DEPLOYMENTS_PAUSED=true` and Vercel automatic Preview deployments disabled during a spending hold. Each control covers a different deployment path. Existing Previews can still serve requests and incur storage costs.

Use the protected `alvillas-staging` branch for Vercel credential selection. Keep GitHub's staging environment on main and preserve the production branch and QA resources. Configure Documenso, Resend, Sentry and Inngest only on this branch in Preview. Store the staging origin as Config, the other eight values as Secrets. Do not copy these into build logs or Preview defaults. See [ADR 0333](../adr/0333-protected-staging-credentials.md).

Before a release, verify that main passed all application checks. The repository owner can advance the protected ref by fast-forward to that exact SHA with automatic Preview deployment disabled. Run the staging authentication workflow on main. Verify the spending authorization and provider capacity before enabling a supervised release. Recheck the release and credential scopes before changing the alias. A stale ref, missing key, duplicate scope, wrong team, failed readiness check or exhausted service must halt the affected operation. Never dispatch held events automatically.

If the main push already passed CI during a hold, use the [GitHub workflow rerun](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs) for that exact current main push within 30 days. Confirm both refs match and that the original workflow contains the protected staging checks. Confirm Actions capacity first. Keep Vercel automatic Previews off. Once the hold is cleared, set the GitHub staging pause to false for the supervised window and rerun all jobs on the original push. The authentication workflow alone cannot deploy. Restore the pause after the attempt, including on failure. If deployment remains skipped or the run has expired, retain the pause and use the next qualified main push. Never bypass compiler evidence, manufacture a commit or rerun a partial deployment without reconciling its effects.

The GitHub `staging` environment requires variables `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` and `STAGING_DATABASE_IDENTITY`, and secrets `VERCEL_TOKEN` and `STAGING_MIGRATION_DATABASE_URL`. Configure secrets privately; never paste them into chat, logs or Git. The migration secret is the dedicated private preview migration credential, never the application's restricted runtime role. `STAGING_DATABASE_IDENTITY` is the SHA-256 of the preview hostname (without `-pooler`) followed by the URL pathname. Independently compare that identity with the private runtime connection before configuring it. A database move requires updating both entries deliberately.

The migration guard requires this repository's merged main ref, the independent project/team and the approved preview database identity. The CI runner builds the Preview artifact. Vercel supplies write-only Preview Secrets to its runtime. The migration credential is never added to application runtime variables. Missing configuration fails deployment visibly. Deployments run serially and recheck current main before migrations and alias assignment. Health and readiness must match the approved SHA on both the new deployment and the permanent alias. Both must identify the same Preview deployment ID and main source, with exactly one successful readiness check for each required staging provider. An older deployment of the same commit can have different bindings. Stop if the alias does not converge to the tested ID. Record the ID and signed Inngest discovery result with the run.

Before a staging deployment is accepted:

1. Confirm the Vercel project is `the-alvillas-os`.
2. Confirm `DATABASE_URL` and `DIRECT_DATABASE_URL` point to the independent staging database.
3. Run `prisma migrate deploy` against that database.
4. Run first-admin bootstrap only for a new database; preserve existing account credentials.
5. Verify `/api/health`, login, tenant isolation, RLS, structured logging, and staging Playwright smoke tests.

For Operations acceptance, refresh the owner's real administrator session interactively and save Playwright state outside Git with a user-only ACL. Do not log passwords, cookies, tokens or MFA codes. Set `STAGING_EXPECTED_SHA`, `STAGING_STORAGE_STATE_FILE`, `STAGING_OPERATIONS_FIXTURE_FILE` and `STAGING_EVIDENCE_FILE` to the verified merged commit and private local files, then run `scripts/staging-operations-verify.ts` or `scripts/staging-operations-management-verify.ts` with `tsx`. The prepared fixture must belong to the independent preview database and an authorized tenant. Exercise actual private R2 photo upload/download, denied unauthenticated download, field checklist completion, separate proxy performer/validator identities, recurrence replay and pause, bulk actions, saved views and EN/FR/RTL desktop/mobile accessibility. Retain business history and evidence; do not delete completed acceptance tasks or uploaded evidence as cleanup.

### Inngest background execution

Use the `ALVILLAS OS Staging` environment in Inngest. Store its `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY` in the GitHub `staging` environment, restricted to the `main` branch. The staging job passes the two secrets and `INNGEST_ENV=staging` only to the exact tested deployment. Once that deployment verifies its signed worker, remove the old project-wide Preview variables from Vercel. Keep the QA and Development targets free of hosted keys.

Run `npm run dev` and `npm run inngest:dev` for a local app and Dev Server. The dispatcher sends only to an HTTP loopback origin outside the approved hosted deployments. Local tests that check signature verification retain their random test signing key. The QA custom environment and PR previews reject hosted execution.

Sync the permanent `/api/inngest` staging endpoint after deployment. Confirm the registered event consumers within `alvillas-os`. Event-only Preview substitutes a supervised calendar consumer for the disabled tenant dispatcher. The staging workflow defaults to `ALVILLAS_INNGEST_SCHEDULES=event-only` with 19 functions and no timers. Always specify the mode for manual deployments. The legacy `off` mode and an unset runtime variable retain a 15-minute recovery poll with 20 functions. Both `off` and `on` can drain pending rows. Review the original authorization, receipts and effects before enabling either. Never enable them to retry a paused receipt.

Set `ALVILLAS_INNGEST_SCHEDULES=on` in the GitHub `staging` environment for approved scheduled acceptance with verified provider capacity, then deploy and sync. In this mode, 21 functions include outbox and due-feed recovery every five minutes, business schedules every 15 minutes, operation property batches every 30 minutes, and temporary photo parts hourly. Existing due times and permissions still govern each action. Verify signed discovery, signed execution, and denial of unsigned or expired requests.

For an approved [self-hosted Inngest](https://www.inngest.com/docs/self-hosting) environment use separate instances and keys for staging and production. The protected Preview branch additionally needs `INNGEST_BASE_URL` as encrypted Config and `ALVILLAS_INNGEST_BINDING_SHA256` as a Secret. Set both or neither. Use an HTTPS origin with no trailing slash. Generate the lowercase SHA-256 of the UTF-8 bytes of `JSON.stringify([INNGEST_ENV, INNGEST_BASE_URL, INNGEST_EVENT_KEY, INNGEST_SIGNING_KEY])` inside the private provisioner. Use the actual values in that order. Never log the inputs. Leave event and API URL overrides unset. The SDK and dispatcher share this origin. Require signed discovery, unsigned denial, fresh tenant-scoped execution, a durable queue restart, backup restoration and monitored capacity before routing any real work. For Cloud leave both private settings unset. Follow [ADR 0335](../adr/0335-isolated-inngest-workers.md) for rollback.

Automation consumers request concurrency five, within the existing staging plan limit verified on 2026-10-20; the dispatcher retains concurrency one. Cloud synchronization rejects the entire application when any function exceeds that limit. Verify the cloud function catalogue after synchronization, since signed SDK discovery alone does not prove cloud registration. Do not raise concurrency without checking the account's current limit.

For Automation acceptance, set `STAGING_EXPECTED_SHA`, `STAGING_STORAGE_STATE_FILE` and `STAGING_EVIDENCE_FILE` to the merged commit and private local paths, then run `scripts/staging-automation-verify.ts` with `tsx`. It creates labeled acceptance records through authenticated screens, installs editable standard drafts, activates an inspection rule, creates a native reservation, and waits for cloud execution. It never invokes a worker directly. Verify one task and one attempt, dry run, pause/resume, and EN/FR/RTL desktop/mobile keyboard and accessibility. Retain acceptance history. A restricted runtime role requires SELECT/INSERT on the three automation tables and UPDATE on `automation_run`; attempts remain append-only and RLS remains forced. Verify these grants on the runtime role configured in the current Preview deployment.

If acceptance stopped before creating its reservation, set `STAGING_RESUME_PROPERTY_ID` and `STAGING_RESUME_RUN` together to reuse the labeled property and its existing rule. After reservation creation, supply `STAGING_RESUME_RESERVATION_ID` as well. The script verifies the unique labeled guest/property row, its reservation link and CONFIRMED state, then continues without submitting another reservation. Its browser deadline includes the action queue and destination render; the business transaction timeout is unchanged.

On 2026-10-15 the owner approved a Deployment Protection Exception confined to `the-alvillas-os-staging.vercel.app`. Use the plain permanent `/api/inngest` URL for synchronization; ALVILLAS authentication and SDK signatures remain mandatory. Production and other previews retain their protection. Alias share links redirect to establish a browser cookie and do not authenticate Inngest's cloud HTTP callbacks. Check JSON content and the expected application response, since a followed Vercel login redirect can return HTTP 200. Do not configure a share token as `VERCEL_AUTOMATION_BYPASS_SECRET`, or broaden the exception. Confirm consecutive cron runs after deployment: timer events have no `event.id`, so a function-wide event-ID admission limit would block future ticks.

The dispatcher executes the existing consumers and returns dispatched, failed and skipped counts. Delivery failures remain in the tenant outbox with retry timestamps and safe diagnostics; the cron recovers due rows. Inspect both the Inngest run and the corresponding outbox/device history before reporting success. An API acknowledgement does not prove browser display or record opening. Keep external delivery IDs IN-PROGRESS until their real provider journey passes.

After an execution pause, inventory provider receipts and match them to tenant outbox IDs. Keep pending events in the ordinary dispatcher. For accepted events without a completed run, inspect the original command and domain outcome before recovering the source. Use the original tenant and outbox reference, and verify the original command or provider receipt before any financial retry. External captures and refunds with an unknown outcome require provider readback through their existing reconcile action. Preserve original journals, claims, notification occurrences and approval records. Confirm one durable outcome for a single reviewed source before processing further batches. Never bulk-replay skipped cron ticks.

### Scheduled email digests

Use a Resend sending-only key restricted to the verified ALVILLAS sending domain. Configure `RESEND_API_KEY`, `EMAIL_FROM` and `RESEND_WEBHOOK_SECRET` privately in this project's Preview environment; create a dedicated staging webhook for `email.delivered`, `email.failed` and `email.bounced` at the permanent `/api/webhooks/resend` endpoint. No production DNS changes are authorized by staging setup. The endpoint verifies Svix signatures and timestamps against the raw body, then matches the tenant, digest and provider references. Provider acceptance and confirmed delivery are separate history states; unsigned requests must fail.

The scheduled business worker finds due digests. User schedules, locale, IANA timezone and quiet hours live in notification preferences. `notification.digest.delivery_policy` controls batch size, defaults and retry limits through the config editor. Account email and channel consent and current record access are rechecked before sending. Empty batches send nothing. A preference or content change cancels an immutable pending request. Terminal failures require investigation. Preserve the original notification claims and retry window.

Use the runtime in `.nvmrc` for local verification and deployment builds. The `timezone_data` readiness check must pass with IANA 2026c or later. Older Node/ICU databases use Morocco's former offset; digest consent, scheduling and sending refuse those databases. Upgrade the runtime instead of changing the user's timezone or substituting a fixed UTC offset.

For acceptance, use an existing authorized account with an owner-controlled real inbox, save a future schedule, let cron deliver exactly one digest, and verify its signed delivery receipt, localized body, authorized record links and unchanged history after duplicate replay. Restore the original account preferences after the staging exercise. Keep F-NTF-07 IN-PROGRESS until real delivery is verified. Never use a simulated provider response as staging evidence.

## Team Management

Apply the forward-only Team migration to Preview after a verified backup. The runtime database role needs SELECT and INSERT on `team_compensation`, `team_availability`, `team_document` and `team_wallet`, plus UPDATE on availability and document rows. Revoke UPDATE and DELETE on compensation and wallet links. Forced RLS and database triggers protect tenant references, immutable history, leave conflicts and offboarding. A new `STAFF_WALLET` account represents staff cash custody; organization bank and ownership accounts cannot be linked as staff wallets.

Open Team with the existing administrator to initialize the canonical permission catalog and configurable staff policy. Compensation changes use Team; assignment compensation is excluded from the general configuration editor. Historical versions and financial movements are retained.

Configure `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and `R2_BUCKET` in Preview using a dedicated private ALVILLAS OS bucket and bucket-scoped Object Read & Write credentials. Uploads pass through the server, validate file signatures and configured limits, then use the existing `ENCRYPTION_KEYS` ring to encrypt the bytes with AES-256-GCM and tenant-bound authenticated context. Keep older key versions for existing documents. R2 stores ciphertext; downloads authorize the current session and decrypt on the server, returning a non-cacheable attachment without exposing storage URLs. Archiving blocks future downloads immediately and retains encrypted history. Do not remove stored business documents as cleanup. The configurable default limit is three million bytes, with a four-million-byte technical ceiling for the hosting request limit.

`staff.management_policy` controls upload limits, private link duration and expiry thresholds. Configure recipients and channels for `staff_document_expiring` in Notification Settings. Recipients require current document access and channel consent. The signed business worker uses durable per-document, expiry and threshold deduplication for reminders.

Acceptance must exercise an actual private upload and download, unauthorized access, an expiry reminder and duplicate replay. Keep F-TEM-07 IN-PROGRESS while storage credentials or real provider acceptance are missing. For other Team workflows use labeled staging records, append reversals for any acceptance movements, offboard temporary accounts and verify every original financial row is unchanged.

## Reservations

Apply the additive Reservations migration to Preview after a verified backup. Grant the runtime role SELECT and INSERT on `guest`, `reservation_feed`, `reservation_feed_entry`, `feed_sync_run`, `reservation_revision`, `reservation_financial_snapshot`, `calendar_block`, `reservation_import_batch` and `reservation_exception`. Grant UPDATE only on guest, feed, feed-entry, block and exception tables. Revoke UPDATE and DELETE on revision, financial-snapshot, sync-run and import-batch history. Verify forced RLS and the runtime role's non-bypass attributes.

Reservation calendar feeds reuse each property's encrypted booking channel. The signed dispatcher checks for due feeds every five minutes when schedules are enabled. `reservation.sync_policy` controls earliest sync dates, missing-UID review thresholds and stale-health thresholds at organization or property scope. Review failed syncs and suspected cancellations in the calendar or Command Center. Failed and conditional requests never count as missing entries. Pause the feed when retiring an integration and retain its import and sync history.

For F-RES-02 on an authorized scheduled environment, compare due feeds and sync receipts against recovery output. A feed-only first page can share discovery. Each subsequent page has an independent step. Check `feeds.pages`, `attempted`, `failed` and `deferred` against the oldest due timestamp. Deferred counts organizations reaching the 20-page bound with work remaining. Reconcile repeat deferrals, errors and stale feeds before increasing load. Follow [worker rollback](rollback.md) if required. Preserve leases, due dates, sync history and outbox rows. Never wake a held environment for this check.

Use `node scripts/inngest-execution-budget.mjs --json` offline. Set `--feed-pages-per-wake` to mean pages including short continuations and `--feed-only-fraction` to the measured share of feed wakes that successfully share discovery (default zero). No discount is modeled across multiple organizations. Set `--events-per-drain`, `--executions-per-event` including run and action steps, and `--retry-attempts-per-event` from separate counts. Include additional attempts, partial work, other environments and bursts once under `--other-executions`. Use actual billed totals for authorization.

For acceptance, use labeled properties, import reservation CSV twice, modify dates and confirm preserved revisions, check overlapping dates and same-day turnovers, then cancel with a reason. Verify separate financial and guest permissions. Use an actual HTTPS calendar feed for transport verification and leave amounts and guest identity unknown. Keep any acceptance feed paused afterward. Existing payout imports remain in Reservations and use the finance reconciliation service; financial corrections append reversals.

## Production

Production promotion is manual and requires owner approval.

### PostgreSQL and restore qualification

Obtain provider approval, the recovery window, and the accepted recovery objectives before binding production. The handbook proposes an RPO of at most 15 minutes and an RTO of at most four hours. Keep the approved provider and database identity, the private runner identity, the restore timestamp and the drill result with the production approval.

1. Provision an independent production PostgreSQL database with PITR after owner approval. Use an encrypted connection and compare both production endpoints against the approved provider database identity. Confirm that neither endpoint identifies the staging database.
2. Bind `DATABASE_URL` privately in the Vercel Production environment to the restricted application login. Store `DIRECT_DATABASE_URL` for the approved direct endpoint and migration login in the protected production migration environment. For the approved migration subprocess, supply that direct binding as Prisma's `DATABASE_URL`. Confirm both logins connect to the same production database through their intended network paths. Verify the runtime role is non-owner, has no `BYPASSRLS`, and cannot mutate retained financial or audit history.
3. Rehearse provider PITR into a fresh isolated recovery database. Record the selected point, measured data loss and elapsed recovery time. Run the checks in [Restore](restore.md) and verify preserved migration, ledger, audit and inventory history. Pair the approved private object snapshot and verify restricted downloads against the isolated application.
4. Confirm the owner approved the exact tested revision, the restore result and the migration window. Keep staging, synthetic QA and the real-villa pilot evidence independently identifiable. Keep all credentials and connection URLs out of evidence output.

### Offline check for the proposed Neon endpoints

Only use this check if the owner selects Neon. Keep the approved roles and target identities separate from the connection strings. Set `PRODUCTION_DATABASE_IDENTITY` from the independently confirmed direct host and database name using the same SHA-256 format as `STAGING_DATABASE_IDENTITY` (direct hostname followed by a slash and the database name). Supply both digests, `PRODUCTION_RUNTIME_ROLE` and `PRODUCTION_MIGRATION_ROLE` to each private provisioning step. Keep passwords and URLs out of command arguments, console history and receipts.

- With only the proposed runtime `DATABASE_URL` available, run `node --import tsx scripts/check-production-binding.ts runtime`.
- With only the protected `DIRECT_DATABASE_URL` available, run `node --import tsx scripts/check-production-binding.ts migration`.

The check expects a pooled runtime host, direct migration host, distinct logins, the public schema and [Prisma 6 TLS verification](https://www.prisma.io/docs/orm/v6/overview/databases/postgresql) with `sslmode=require&sslaccept=strict`. It refuses ambiguous parameters and alternate targets. A nonzero exit stops binding. Neither command opens a database connection. Verify live role privileges, server identity, recovery and authorization separately before cutover.

Before production promotion:

1. Confirm the target is the ALVILLAS OS production project, not `alvillas.com`.
2. Confirm a fresh database backup or restore point exists.
3. Apply forward-only migrations with production approval.
4. Exercise the tested staging build.
5. Verify health, readiness and exact version on the candidate before promotion and on the production domain after promotion. Readiness requires HTTP 200 and every required service check to pass.

Run `Promote Production` from the exact approved main commit with the approval reference. The repository owner approves the run in GitHub's protected `Production` environment. Administrator bypass is disabled. The workflow verifies the recorded approval, all required main CI jobs and the permanent staging deployment before it builds. It stages the production artifact without assigning the production domain, then checks the candidate's health, readiness and exact production revision before promotion. If a check fails, investigate the candidate without moving the production alias. The database migration, restore evidence and approval remain part of the release procedure.

Rollback follows [rollback.md](rollback.md).

### One supervised calendar synchronization

Use [ADR 0342](../adr/0342-supervised-calendar.md) only on an approved release. Check the private provider registration for `alvillas-os-preview-feed-occurrence`, its sole event trigger and zero timers. Keep both deployment holds active. Use a private, authorized synthetic HTTPS calendar on the original villa and verify the server clock, villa timezone, external ID, reservation version and complete expected body before connecting. Do not use an OTA URL or real guest data.

After the authorized operator connects the feed, use the private staging event API to send one `reservations.feed.occurrence_requested` event with the strict reference in `preview-feed.ts`. Use the original connection audit ID for event deduplication. Supply the deployment, tenant, villa, reservation and feed IDs, the current reservation version, and the SHA-256 digests of the stored URL and full UTF-8 calendar. Keep endpoints, credentials and calendar text out of event data and logs. The worker expects a full 200 response with one matching event.

Compare the provider run, claim and sync audits under `scheduled-feed:<connection audit ID>` with the original lease, entry, operational history and conflict state. Verify a single application, unchanged completed work, financial history and held events. Disconnect the feed and the synthetic channel. A failed or uncertain occurrence requires reconciliation and fresh authorization before a new connection.
