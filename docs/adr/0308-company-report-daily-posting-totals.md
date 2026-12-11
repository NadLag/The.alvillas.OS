# Derive company report totals by posting day

Company and Command Center reports use sealed journals as their source for cash and income. At 100 properties the authenticated five-year workload spent most of its time aggregating earlier cash postings. The original query also exhausted temporary storage under concurrent reads.

PostgreSQL records derived debit-minus-credit totals by tenant, currency, UTC day and ledger account when the original journal seals. Company cash uses account totals. Income also retains the original property key so the report can apply current account and property visibility. The UTC hours at a requested period boundary still come from the original sealed postings. The report uses the original authorization checks for reads and exports.

The forward migration fills the projection one UTC month at a time and installs its seal trigger before reopening journal writes. Each database transaction uses one of 64 write partitions to keep unrelated journal commits from contending on the same derived rows. The entries participate in the same transaction as the ledger seal. Existing source tables, journal history and audit events remain intact. PostgreSQL enforces tenant isolation on the derived table and restricts its writes to the seal path. [PostgreSQL transaction functions](https://www.postgresql.org/docs/17/functions-info.html)
