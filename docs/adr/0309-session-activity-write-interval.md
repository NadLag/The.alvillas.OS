# ADR 0309 — Session activity writes

F-PRF-01 and F-PRF-02

The 500-property workload sent concurrent requests through a shared Office session and a shared Field session. Each validation updated its session row. An isolated PostgreSQL rehearsal held one synthetic session row and observed four concurrent validations waiting for its lock.

Every request still checks the active account, session version, tenant, account binding, revocation and expiry in PostgreSQL. Device activity is recorded when its last observation is more than 30 seconds old. A conditional update limits competing writes. If another request wins that update, validation reads the active session again. MFA enrollment continues to use the account’s current role assignments and credentials.

Under the same held-row rehearsal, all four recent-session reads completed while the writer held the row. The regression also covers stale activity, expiry, revocation, a different tenant and a mismatched session version. The original load profile and its thresholds remain the release gate.
