# 0346. Separate event time from database recording order

## Decision

Keep the source time in `occurred_at` when an action has a native timestamp. Preserve the original provider time, receipt time, and worker observation as distinct facts. For an action with no source timestamp the writer omits that field so PostgreSQL uses its clock. A host's wall clock, a policy lookup, and transaction start can all precede evidence the operation actually read.

For each new audit row PostgreSQL stamps the transaction identity, statement start, recording position and insertion time in a before-insert trigger. The sequence uses a cache of one. The function has a fixed search path, accepts only the two specific tables and grants no sequence privilege to the application. Household data stays in its own protected table. The viewer orders new records by recording position and keeps legacy records in their existing event-time order. Internal ordering and worker identifiers stay out of the viewer and CSV. Date filtering still refers to event time.

## Interpreting the evidence

Use the tenant, native identity, predecessor, request and version to establish a dependency first. A request can span more than one transaction. A shared request ID by itself proves no dependency. Compare recording positions for established edges. The sequence records the order in which the database assigned tickets, can have gaps on rollback and cannot establish commit order across independent transactions. A visible committed parent and its foreign key establish the asynchronous link. Never infer causation by sorting concurrent requests or by comparing provider wall clocks.

CRM uses the same request ID for evidence and decisions. It samples the database clock after prerequisite reads and before final rechecks. Revision, audit and outbox keep the same native movement time. Original callback claims remain in the sealed provider evidence. A worker scopes its native outbox reference to the asynchronous invocation. A composite foreign key rejects an absent or foreign parent. Existing authorization, signature, idempotency and source checks still apply.

The recurring expense schedulers use tick time for eligibility. Each occurrence and its audit share a database time sampled after the original draft or plan exists. In a correction the original void and replacement posting share a request. The posting audit follows the reversal and transition while the journal retains its accounting date. Approval stages and the decision share a request even when a caller supplies no request ID.

The closed-period service adjustment names the original posting. The posting audit must carry the exact native posting time. Both identities exist before the transaction records the posting first, then its adjustment. Deferred guards still require both records. A new database sample on the posting would violate the original-source invariant.

Commands that append multiple related records allocate one fallback request ID at the command boundary. This covers signature preparation, provider observations, inventory purchases, invitation activation, imports, payments, submissions and allocations. Native identifiers still distinguish the records. The static check rejects multiple inline request generators in one audit-writing callback.

For CRM and template reads the audit states the operation's purpose. A read has no previous mutation state. Its result identifies the source version or reviewed evidence. Never attribute an invented explanation to an operator. A transition still requires its original reason and retains the protected reason separately with the revision and its digest.

## Release and verification

The sequence belongs exclusively to the recording function owner. A provider can apply named grants at creation even when PUBLIC has no privileges. The follow-up migration removes non-owner grants from this sequence alone, verifies the function owner and rejects dependent grants that would require a cascade. It preserves the sequence value, other objects, provider defaults and all audit records. Check the effective application privileges again after any role provisioning.

Apply both forward migrations before the new application. Leave old rows without recording metadata. A historical defect stays disqualifying. The application can roll back with the new columns and triggers in place. Verify original-column digests, pending events, role restrictions and tenant isolation before and after a release. Investigate a decreasing clock or a missing edge without changing recorded evidence. Do not replay events to add provenance.

The writer requests only the original primary key on insert. The upgrade test compares complete pre-existing row bodies and PostgreSQL tuple versions, including the requirement that the new recording columns stay null on old rows.

The PostgreSQL tests exercise source time, deferred work, nested and batched writes, direct inserts, rollbacks, simultaneous requests, household pagination and the native provider callback. The connected browser test checks the original WEBSITE acquisition, native CRM and task history, Guest Hub grant and submission, both orders through allocation, audit times and recording order. These tests do not replace independent or hosted acceptance.
