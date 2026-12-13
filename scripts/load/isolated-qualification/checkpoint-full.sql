-- The two jobs run the same native seed before any actor or session exists.
-- Only the public demo and the generated history may cross the job boundary.
\set ON_ERROR_STOP on
DO $check$
DECLARE
  allowed constant text[] := ARRAY[
    '_prisma_migrations', 'organization', 'config_rule', 'currency', 'ledger_account',
    'financial_transaction', 'posting', 'owner', 'property_owner', 'property',
    'operation_task_checklist_item', 'reservation', 'region', 'city',
    'operation_task_event', 'operation_task', 'report_calendar_source_revision'
  ];
  r record;
  populated boolean;
BEGIN
  IF current_database() <> 'alvillas_load_hosted_qa_dec11'
    OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet
    OR (SELECT count(*) FROM organization) <> 1 OR NOT EXISTS (
      SELECT 1 FROM organization WHERE id = '018f0a0b-0000-7000-9000-000000000001' AND name = 'ALVILLAS Demo'
    ) OR (SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) <> 348
    OR EXISTS (SELECT 1 FROM _prisma_migrations WHERE logs IS NOT NULL AND logs <> '')
    OR EXISTS (SELECT 1 FROM pg_largeobject_metadata)
    OR (SELECT count(*) FROM property) <> 500
    OR (SELECT count(*) FROM reservation) <> 900001
    OR (SELECT count(*) FROM financial_transaction) <> 900001
    OR EXISTS (SELECT 1 FROM financial_transaction WHERE NOT sealed)
    OR (SELECT count(*) FROM posting) <> 45000002
    OR (SELECT count(*) FROM reservation WHERE reference LIKE 'LOAD-%') <> 900000
    OR EXISTS (SELECT 1 FROM reservation WHERE reference LIKE 'LOAD-%'
      AND guest_name IS DISTINCT FROM 'Fictional load guest ' || reference)
    OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgenabled = 'D')
  THEN RAISE EXCEPTION 'Unexpected content in the generated history';
  END IF;
  FOR r IN SELECT schemaname, tablename FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
  LOOP
    IF r.schemaname <> 'public' THEN RAISE EXCEPTION 'Unexpected schema'; END IF;
    IF NOT (r.tablename = ANY(allowed)) THEN
      EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.%I)',r.schemaname,r.tablename) INTO populated;
      IF populated THEN RAISE EXCEPTION 'Unexpected content outside the synthetic fixture'; END IF;
    END IF;
  END LOOP;
END
$check$;
SELECT count(*) FROM pg_trigger WHERE tgenabled <> 'D';
