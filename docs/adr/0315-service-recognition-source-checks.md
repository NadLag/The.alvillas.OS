# 0315. Recheck service evidence within the financial transaction

## Context

Recognizing an admitted service with a native employee cost exceeded the protected
database transaction deadline. The journal, allocation and audit must commit
together. Each checkpoint must detect revoked authority and changed source data.

## Decision

Read the current collection and property scope once at each allocation authority
checkpoint. Evaluate every required action at both the source and posting dates
against the same fresh account permissions. Keep the checks before writing, after
the audit and after deferred database guards.

Before reading the typed collection and work evidence, capture a tenant-scoped
ordered list of PostgreSQL tuple identities. Do the same under the existing run
and submission locks for inspected employee claims. Each checkpoint compares a
fresh list, including related records and any new withdrawals or reversals.
Table, row, transaction and physical tuple identity distinguish inserts, removals,
replacements and repeated updates within the transaction. These values stay
inside the transaction and never become receipt or replay identifiers.

Missing or different identities require the full typed read and original business
comparison. Hourly and percentage witnesses always take that path. Changes to
the typed relations require corresponding coverage in the repository queries or
the full read. Independently reload the beneficiary, payment journals, native
order evidence and current authorization. Keep all stored amounts, allocations,
approval checks, replay keys and timeouts.

## Consequences

The PostgreSQL regression measures the complete monthly provider transaction
under the restricted role. It checks cross-tenant denial, late salary access
revocation, a property change after the deferred guards, and rollback of the
journal and audit. The original posting and reversal tests remain in place.
