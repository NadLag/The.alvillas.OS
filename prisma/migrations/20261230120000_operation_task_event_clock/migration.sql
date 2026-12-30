-- The history trigger omits occurred_at. Timestamp each new version at insertion,
-- including multiple versions written by a single scheduling transaction.
ALTER TABLE "operation_task_event"
  ALTER COLUMN "occurred_at" SET DEFAULT clock_timestamp();
