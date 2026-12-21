# ADR 0339 | F-FND-10, F-INV-05, F-ONB-04, F-DOC-06, F-DOC-07, F-GST-15

## Decision

The Preview has due events that predate the approved exercise. Disabling schedules still left two ways to drain them. The authenticated job route selected the oldest rows even with a limit of one. A signed dispatcher wake-up could drain the same tenant.

In event-only Preview, reject broad wake-ups. Require the existing authenticated job route to match one reviewed source to the running deployment, tenant, event ID and supported type. The deployment workflow supplies a UTC lower bound at upload. Under the existing tenant lock, require creation and occurrence within the release window, a due time, pending status and no processing history. Preserve the existing handler, original authorization, delivery checks, provider idempotency and failure record. A failed or uncertain send requires reconciliation. The operator must verify the synthetic source, recipient, release and authorization for each step.

Production and scheduled dispatch retain their batch processing. Reject unknown request fields in all modes to prevent a scoped request from falling back to a batch. The schema and stored events are unchanged.

## Verification and rollback

Exercise the authenticated route in `preview-dispatch.test.ts` and concurrent selection under PostgreSQL in `postgres-migration.test.ts`. Keep schedules and dispatch suspended during rollback. Reconcile each attempted source with its worker and provider receipts before further action. An older deployment cannot safely process scoped requests.
