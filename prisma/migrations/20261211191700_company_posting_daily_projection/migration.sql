BEGIN;

-- Keep the backfill and installation of the seal trigger in the same write fence.
LOCK TABLE financial_transaction, posting IN SHARE ROW EXCLUSIVE MODE;
SET LOCAL work_mem = '32MB';

CREATE TABLE company_posting_day (
  organization_id uuid NOT NULL REFERENCES organization(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  ledger_account_id uuid NOT NULL,
  posting_day date NOT NULL,
  currency char(3) NOT NULL,
  company_total boolean NOT NULL,
  property_key text NOT NULL,
  stripe smallint NOT NULL CHECK (stripe BETWEEN 0 AND 64),
  amount numeric(38,2) NOT NULL,
  CONSTRAINT company_posting_day_pkey
    PRIMARY KEY (organization_id, currency, company_total, posting_day, ledger_account_id, property_key, stripe),
  CONSTRAINT company_posting_day_account_fkey FOREIGN KEY (organization_id, ledger_account_id)
    REFERENCES ledger_account (organization_id, id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT company_posting_day_property_key CHECK (
    property_key = '' OR (NOT company_total AND length(property_key) = 36)
  )
);

ALTER TABLE company_posting_day ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_posting_day FORCE ROW LEVEL SECURITY;
CREATE POLICY company_posting_day_tenant_isolation ON company_posting_day
  USING (organization_id = nullif(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.current_organization_id', true), '')::uuid);

-- The previous read joined the dimension text to the canonical text of a UUID.
-- Collapsing unknown formats to the empty key preserves their unassigned totals.
CREATE FUNCTION app_company_posting_property_key(dimensions jsonb)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN dimensions->>'property_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN dimensions->>'property_id' ELSE '' END;
$$;

DO $$
DECLARE
  tenant uuid;
  month_start timestamp;
  previous_tenant text := current_setting('app.current_organization_id', true);
BEGIN
  FOR tenant IN SELECT id FROM organization ORDER BY id LOOP
    PERFORM set_config('app.current_organization_id', tenant::text, true);
    FOR month_start IN
      SELECT DISTINCT date_trunc('month', occurred_at AT TIME ZONE 'UTC')
      FROM financial_transaction WHERE organization_id = tenant AND sealed ORDER BY 1
    LOOP
      WITH originals AS (
        SELECT (j.occurred_at AT TIME ZONE 'UTC')::date AS posting_day, p.ledger_account_id, p.currency,
          app_company_posting_property_key(p.dimensions) AS property_key,
          CASE WHEN p.side = 'DEBIT' THEN p.amount ELSE -p.amount END AS amount
        FROM financial_transaction j
        JOIN posting p ON p.organization_id = j.organization_id AND p.transaction_id = j.id
        WHERE j.organization_id = tenant AND j.sealed
          AND j.occurred_at >= (month_start AT TIME ZONE 'UTC')
          AND j.occurred_at < ((month_start + interval '1 month') AT TIME ZONE 'UTC')
      )
      INSERT INTO company_posting_day (organization_id, ledger_account_id, posting_day, currency, company_total, property_key, stripe, amount)
      SELECT tenant, ledger_account_id, posting_day, currency, GROUPING(property_key) = 1, coalesce(property_key, ''), 0, sum(amount)
      FROM originals
      GROUP BY GROUPING SETS ((posting_day, ledger_account_id, currency), (posting_day, ledger_account_id, currency, property_key));
    END LOOP;
  END LOOP;
  PERFORM set_config('app.current_organization_id', coalesce(previous_tenant, ''), true);
END;
$$;

CREATE FUNCTION app_protect_company_posting_day()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'company posting totals are maintained from sealed journals';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER company_posting_day_sealed_source
BEFORE INSERT OR UPDATE OR DELETE ON company_posting_day
FOR EACH ROW EXECUTE FUNCTION app_protect_company_posting_day();

CREATE FUNCTION app_project_company_posting_day()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, public, pg_temp AS $$
DECLARE
  day_of_posting date := (NEW.occurred_at AT TIME ZONE 'UTC')::date;
  write_stripe smallint := (mod(pg_current_xact_id()::text::numeric, 64) + 1)::smallint;
BEGIN
  -- One database transaction uses a single stripe. The lock keeps writers on
  -- that stripe from taking several posting-day locks in different orders.
  PERFORM pg_advisory_xact_lock(hashtext('company-posting-day:' || NEW.organization_id::text), write_stripe::integer);

  WITH originals AS (
    SELECT p.ledger_account_id, p.currency, public.app_company_posting_property_key(p.dimensions) AS property_key,
      CASE WHEN p.side = 'DEBIT' THEN p.amount ELSE -p.amount END AS amount
    FROM public.posting p WHERE p.organization_id = NEW.organization_id AND p.transaction_id = NEW.id
  )
  INSERT INTO public.company_posting_day (organization_id, ledger_account_id, posting_day, currency, company_total, property_key, stripe, amount)
  SELECT NEW.organization_id, ledger_account_id, day_of_posting, currency, GROUPING(property_key) = 1,
    coalesce(property_key, ''), write_stripe, sum(amount)
  FROM originals
  GROUP BY GROUPING SETS ((ledger_account_id, currency), (ledger_account_id, currency, property_key))
  ON CONFLICT ON CONSTRAINT company_posting_day_pkey DO UPDATE
    SET amount = company_posting_day.amount + EXCLUDED.amount;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_project_company_posting_day() FROM PUBLIC;
CREATE TRIGGER financial_transaction_project_company_day
AFTER UPDATE OF sealed ON financial_transaction
FOR EACH ROW WHEN (NEW.sealed AND NOT OLD.sealed)
EXECUTE FUNCTION app_project_company_posting_day();

COMMIT;
