-- The workload runs under the ordinary application role. No SQL text, identifiers
-- for individual actors, parameter values or session data leave this machine.
\set ON_ERROR_STOP on
WITH expenses AS (
  SELECT CASE
    WHEN query ILIKE '%reservation_nights AS%' OR (query ILIKE '%original_nights%' AND query ILIKE '%FROM reservation r%') THEN 'portfolio-nights'
    WHEN query ILIKE '%company_posting_day%' THEN 'company-postings'
    WHEN query ILIKE '%operation_task%' THEN 'field-work'
    WHEN query ILIKE '%account_session%' OR query ILIKE '%auth_session%' THEN 'session'
    WHEN query ILIKE '%role_permission%' OR query ILIKE '%user_role%' THEN 'permissions'
    WHEN query ILIKE '%property%' THEN 'property'
    WHEN query ILIKE '%audit_log%' THEN 'audit'
    ELSE 'other'
  END AS family, queryid::text AS fingerprint, calls, rows, round(total_exec_time::numeric, 2) AS runtime_ms,
  round(mean_exec_time::numeric, 3) AS mean_ms, round(max_exec_time::numeric, 3) AS max_ms,
  jit_functions, round(jit_generation_time::numeric, 3) AS jit_generation_ms,
  shared_blks_hit, shared_blks_read, temp_blks_read, temp_blks_written
  FROM pg_stat_statements
  WHERE dbid = (SELECT oid FROM pg_database WHERE datname=current_database())
    AND userid = (SELECT oid FROM pg_roles WHERE rolname='alvillas_ops_tests')
    AND calls > 0
  ORDER BY total_exec_time DESC
  LIMIT 40
)
SELECT coalesce(json_agg(expenses), '[]'::json) FROM expenses;
