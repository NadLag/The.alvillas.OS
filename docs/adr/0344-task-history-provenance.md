# 0344. Preserve the initiating request and task event time

PostgreSQL CURRENT_TIMESTAMP records the start of the transaction. A transaction that receives a booking, creates a task and assigns it can stamp both versions with a time before the task existed. A separate random request identifier also prevents a reliable join from the first version to the booking audit.

Pass the authorized actor, request and reason from each reservation or automation command through the existing operation context. Use the database clock at insertion for future task events. Keep the immutable version and before/after chain authoritative for ordering within a task. Check the native sequence and the application audit independently. A mismatch disqualifies the evidence.

The forward migration changes one default. It leaves existing rows, access policies, triggers, balances and the original findings intact. No history is replayed. A rollback may restore the earlier default in a later migration, with acceptance held until the timing defect is resolved.
