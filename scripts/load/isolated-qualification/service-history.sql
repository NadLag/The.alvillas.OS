\set ON_ERROR_STOP on
BEGIN READ ONLY;
SELECT set_config('app.current_organization_id', '018f0a0b-0000-7000-9000-000000000001', true) AS scope \gset
DO $$
BEGIN
  IF current_database() <> 'alvillas_load_hosted_qa_dec11' OR inet_server_addr() <> '127.0.0.1'::inet THEN
    RAISE EXCEPTION 'Service history attestation requires the owned loopback workload';
  END IF;
END;
$$;

WITH by_property_month AS (
  SELECT p.property_key, date_trunc('month', p.posting_day)::date AS month, sum(p.amount) AS amount
  FROM company_posting_day p
  JOIN ledger_account a ON a.organization_id = p.organization_id AND a.id = p.ledger_account_id
  WHERE p.organization_id = '018f0a0b-0000-7000-9000-000000000001' AND a.code = 'ALVILLAS_SERVICE_REVENUE'
    AND p.posting_day >= date '2021-12-01' AND p.posting_day < date '2026-12-01'
    AND p.currency = 'MAD' AND NOT p.company_total AND p.property_key <> ''
  GROUP BY p.property_key, date_trunc('month', p.posting_day)::date
)
SELECT json_build_object('servicePropertyMonths', count(*), 'properties', count(DISTINCT property_key),
  'months', count(DISTINCT month), 'creditedPeriods', count(*) FILTER (WHERE amount < 0))
FROM by_property_month;
COMMIT;
