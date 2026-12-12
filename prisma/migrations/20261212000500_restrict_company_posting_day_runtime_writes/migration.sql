BEGIN;

-- The seal trigger runs as the migration owner. Runtime roles only read the
-- projection, including where provider defaults grant more on new tables.
DO $$
DECLARE
  access_grant record;
BEGIN
  FOR access_grant IN
    SELECT DISTINCT acl.grantee, role.rolname, acl.privilege_type
    FROM pg_class relation
    CROSS JOIN LATERAL aclexplode(relation.relacl) acl
    LEFT JOIN pg_roles role ON role.oid = acl.grantee
    WHERE relation.oid = 'public.company_posting_day'::regclass
      AND acl.grantee <> relation.relowner
      AND acl.privilege_type <> 'SELECT'
  LOOP
    EXECUTE format('REVOKE %s ON TABLE public.company_posting_day FROM %s',
      access_grant.privilege_type,
      CASE WHEN access_grant.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(access_grant.rolname) END);
  END LOOP;
END;
$$;

COMMIT;
