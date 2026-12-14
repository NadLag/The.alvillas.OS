# Incident response

## Release monitor

Run the monitor from a trusted operator host outside the deployment. Set the expected full commit from the approved release record and choose time limits in milliseconds for the probe and clock skew. Use an independent scheduler at the agreed interval. Keep the previous expected commit until promotion is authorized.

```sh
npm run ops:monitor -- --target staging --expected "$RELEASE_SHA" --timeout-ms "$PROBE_TIMEOUT_MS" --freshness-ms "$FRESHNESS_MS"
```

The command accepts only the pinned staging and production origins. For a protected origin, inject its own `VERCEL_AUTOMATION_BYPASS_SECRET` from the scheduler's secret store. Redirects fail the probe. Health, version and readiness must each return a fresh timestamp and a no-store cache directive. A cache finding warrants checking both the origin headers and the delivery network before treating a heartbeat as current. Repeat `--require email` with each provider name required by the release. The monitor checks the database, time zone data and all required dependencies even without these flags.

Exit 0 means all three probes agree. Exit 1 indicates a failed probe. Exit 2 indicates an invalid invocation or unavailable alert delivery. Route both nonzero exits and a missing scheduler heartbeat to the on-call operator. Preserve the request ID and endpoint findings in the private incident record.

Enable `--alert` only for an approved destination with `SENTRY_DSN` injected for that environment. One failed run attempts one redacted event. During the supervised drill, use a deliberately different expected commit on staging, correlate the event with its request ID, record human acknowledgment, restore the correct commit and check that the next invocation exits 0. Confirm escalation separately if the provider cannot accept an event.

## Open and contain

Assign one incident lead and one evidence keeper. Record the environment, deployment SHA, first observed time in UTC, affected functions and request or run IDs in the private incident record. Keep guest details, credentials and raw financial data in their existing access-controlled systems.

Check `/api/version`, `/api/health` and `/api/readiness` against the affected deployment. Use readiness to confirm that the environment can serve its required dependencies. Review the same request in the deployment logs and the relevant provider or job system. For a suspected financial integrity failure, notify the owner through the approved incident channel and follow [Ledger integrity failure](ledger-integrity-failure.md).

Contain the smallest affected workload. Preserve the original requests, approvals, outbox records, journals and audit history. Production traffic, binding and migration changes require owner authorization. Follow the approved [deploy](deploy.md), [rollback](rollback.md) and [restore](restore.md) procedures for those changes.

## Provider outage or quota exhaustion

1. Identify which dependency failed and which environment sent the request. Record the last accepted provider receipt, last completed operation and current outbox status using their original references.
2. Pause affected execution or scheduled admission through the approved controls. Keep other environments and unrelated workflows isolated. Send event or signed-worker test traffic only from the dedicated synthetic environment.
3. For every ambiguous command, compare its original application record with the provider outcome before deciding recovery. A receipt may establish delivery without proving the business effect. Expense, payout, refund and settlement effects require exact source and journal verification.
4. Resume only with verified capacity, a signed registered consumer for the intended environment and an authorized disposition of ambiguous commands. Start with one agreed synthetic or reviewed original reference and check its durable outcome and idempotency before widening admission. Keep historical reconciliation and ordinary retry scheduling intact.

## Stuck payout

1. Open the original payout using a currently authorized Finance session. Confirm its owner, property scope, amount, currency, approval history and funding account.
2. Compare the original command state, bank evidence and any sealed posting. Investigate the original response or bank receipt when transfer status is uncertain. Use the workflow’s existing authorized recovery actions.
3. A confirmed payment requires the original reconciliation evidence. A required correction follows the existing cancellation or exact opposite posting path for the original state. Verify the final audit entry, derived balance and bank match under current scope.

## Field synchronization storm

1. Compare Field retry and error rates with database connections, API readiness and recent session or device changes. Identify whether failures affect one device, a property or the whole environment.
2. Preserve original device queues, operation keys and server receipts while investigating. Apply the existing server limits and allow ordinary client backoff. A server-reported session or device revocation follows the existing private cache-clearing behavior. Keep active users on their authorized devices and record any work they must re-enter through the normal workflow.
3. On a dedicated staging device, verify one existing queued operation reaches its expected server receipt. Confirm that redisplaying or recovering the receipt leaves one resulting business mutation. Resume the affected scope when sync failure and queue age recover.

## Locked-out administrator

1. Identify the organization, account and affected credential through the approved identity verification process. Route production recovery to the owner or designated authorized administrator.
2. Use the native recovery-code and password recovery flows where eligible. Confirm the recovery action in the private audit history. Revoke a suspected session, device or credential at its actual scope through Identity administration.
3. Re-establish required MFA enrollment and sign in again through the official application. Verify the expected role and tenant scope and that previous affected sessions can no longer reach protected screens. If no authorized recovery actor is available, follow the owner’s approved access recovery process.

## Close the incident

Record the affected period, original evidence identifiers, decisions and authorizations. Recheck the exact deployment and affected authenticated workflow with appropriate scoped access. Where applicable, verify Finance or field convergence and record the measured recovery time. Hand outstanding approvals and follow-up regression coverage to the assigned owner before closing the incident.
