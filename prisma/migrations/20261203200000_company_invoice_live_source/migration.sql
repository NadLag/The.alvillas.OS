BEGIN;

CREATE FUNCTION app_company_expense_invoice_attach_live_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE invoice_uuid uuid;
BEGIN
  SELECT revision.invoice_id INTO invoice_uuid
  FROM supplier_invoice_line line
  JOIN supplier_invoice_revision revision ON revision.organization_id=line.organization_id AND revision.id=line.revision_id
  WHERE line.organization_id=NEW.organization_id AND line.id=NEW.invoice_line_id;

  IF invoice_uuid IS NOT NULL THEN
    -- Canonical invoice settlement and reversal hold this lock before reading the ledger.
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id::text||':supplier-invoice:'||invoice_uuid::text,0));
    IF EXISTS (
      SELECT 1
      FROM supplier_invoice_recognition_line recognition
      JOIN financial_transaction opposite ON opposite.organization_id=recognition.organization_id
        AND opposite.reverses_transaction_id=recognition.transaction_id
      WHERE recognition.organization_id=NEW.organization_id AND recognition.invoice_line_id=NEW.invoice_line_id
    ) THEN
      RAISE EXCEPTION 'company invoice attachment requires an unreversed recognized cost';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- This trigger sorts before the existing source guard, matching the application lock order.
CREATE TRIGGER company_expense_invoice_attach_live_guard BEFORE INSERT ON company_expense_invoice_link
FOR EACH ROW WHEN (NEW.state='ATTACHED') EXECUTE FUNCTION app_company_expense_invoice_attach_live_guard();

COMMIT;
