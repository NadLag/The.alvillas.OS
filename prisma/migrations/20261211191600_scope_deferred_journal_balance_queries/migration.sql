BEGIN;

CREATE OR REPLACE FUNCTION app_assert_financial_transaction_balanced()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  checked_organization_id uuid := coalesce(NEW.organization_id, OLD.organization_id);
  checked_transaction_id uuid;
  posting_count bigint;
  unbalanced_currency char(3);
BEGIN
  IF TG_TABLE_NAME = 'financial_transaction' THEN
    checked_transaction_id := coalesce(NEW.id, OLD.id);
  ELSE
    checked_transaction_id := coalesce(NEW.transaction_id, OLD.transaction_id);
  END IF;

  -- Use the existing tenant and transaction index, including during a restore
  -- or synthetic import where the database owner is evaluating the trigger.
  SELECT coalesce(sum(currency_postings), 0), min(currency) FILTER (WHERE balance <> 0)
  INTO posting_count, unbalanced_currency
  FROM (
    SELECT currency, count(*) AS currency_postings,
      sum(CASE WHEN side = 'DEBIT' THEN amount ELSE -amount END) AS balance
    FROM posting
    WHERE organization_id = checked_organization_id AND transaction_id = checked_transaction_id
    GROUP BY currency
  ) balances;

  IF posting_count < 2 THEN
    RAISE EXCEPTION 'financial transaction % must have at least two postings', checked_transaction_id;
  END IF;
  IF unbalanced_currency IS NOT NULL THEN
    RAISE EXCEPTION 'financial transaction % is not balanced for currency %', checked_transaction_id, unbalanced_currency;
  END IF;
  RETURN NULL;
END;
$$;

COMMIT;
