-- Providers can give named roles default grants on newly created sequences.
-- Both audit triggers allocate positions through the same owner-only function.
DO $audit_acl$
DECLARE
  allocator CONSTANT regclass := 'public.audit_recording_order_seq'::regclass;
  recipient name;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS s
    JOIN pg_catalog.pg_proc AS p ON p.proowner = s.relowner
    WHERE s.oid = allocator AND s.relkind = 'S'
      AND p.oid = 'public.stamp_audit_recording()'::regprocedure
      AND p.prosecdef
  ) THEN
    RAISE EXCEPTION 'Audit recording requires a shared sequence and trigger function owner';
  END IF;

  REVOKE ALL PRIVILEGES ON SEQUENCE public.audit_recording_order_seq FROM PUBLIC RESTRICT;
  FOR recipient IN
    SELECT DISTINCT r.rolname
    FROM pg_catalog.pg_class AS s
    CROSS JOIN LATERAL pg_catalog.aclexplode(s.relacl) AS a
    JOIN pg_catalog.pg_roles AS r ON r.oid = a.grantee
    WHERE s.oid = allocator AND a.grantee <> s.relowner
  LOOP
    EXECUTE format(
      'REVOKE ALL PRIVILEGES ON SEQUENCE public.audit_recording_order_seq FROM %I RESTRICT',
      recipient
    );
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS s
    CROSS JOIN LATERAL pg_catalog.aclexplode(s.relacl) AS a
    WHERE s.oid = allocator AND a.grantee <> s.relowner
  ) THEN
    RAISE EXCEPTION 'Audit recording sequence still has a non-owner grant';
  END IF;
END
$audit_acl$;
