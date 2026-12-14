# 0330. Bound compilation time for company performance reports

## Decision

Issue `SET LOCAL jit = off` in the repository after report authorization and before
the first company aggregate or occupancy query. Keep the two reads and their
existing transaction together. A report export repeats the source check within
that transaction. This applies equally to scheduled company reports. The
dashboard and other report types keep their existing planner settings.

## Evidence

The [500-property qualification](https://github.com/NadLag/The.alvillas.OS/actions/runs/49231051157)
returned the same 502 company rows and 500 property rows with both planner
settings. With JIT enabled the generic company plan took 1,128 ms, including
1,043 ms of compilation. With JIT disabled it took 47 ms. The isolated role
used for that workload disabled JIT across the session. One iteration dropped
and two interactive paths exceeded 300 ms at p95. Full capacity acceptance is
still open.

## Scope and rollback

PostgreSQL makes [compilation decisions when planning](https://www.postgresql.org/docs/17/jit-decision.html).
Apply the setting before issuing the statements. [SET LOCAL](https://www.postgresql.org/docs/17/sql-set.html)
expires on commit or rollback. A single-connection integration test checks both
paths with two active tenants and the same backend PID. The authorization
checks, monetary calculations, immutable sources, audit writes and export
fingerprints stay in place. Removing the local setting restores the deployment
default without migrating data or changing database roles.
