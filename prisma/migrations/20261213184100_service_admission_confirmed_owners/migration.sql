-- Replace the existing guard in place. No receipt or admission is rewritten.
CREATE OR REPLACE FUNCTION app_service_admission_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE previous service_allocation_admission; subject service_financial_source; receipt cash_collection; job operation_task; policy config_rule; taxes config_rule; recipe jsonb; selected_policy uuid; selected_tax uuid; assessment jsonb; tax_entry jsonb; expected_tax numeric; actual_tax numeric; currency_minor_unit integer; expected_owners jsonb;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id::text||':service-allocation-command:'||NEW.idempotency_key::text,0));
 SELECT * INTO subject FROM service_financial_source WHERE organization_id=NEW.organization_id AND id=NEW.source_id;
 SELECT * INTO receipt FROM cash_collection WHERE organization_id=NEW.organization_id AND id=subject.cash_collection_id;
 PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id::text||':service-allocation-source:'||receipt.id::text,0));
 SELECT * INTO job FROM operation_task WHERE organization_id=NEW.organization_id AND id=receipt.task_id;
 SELECT * INTO previous FROM service_allocation_admission WHERE organization_id=NEW.organization_id AND source_id=NEW.source_id ORDER BY version DESC LIMIT 1;
 SELECT * INTO policy FROM config_rule WHERE organization_id=NEW.organization_id AND id=NEW.allocation_rule_id;
 SELECT * INTO taxes FROM config_rule WHERE organization_id=NEW.organization_id AND id=NEW.tax_rule_id;
 SELECT c.minor_unit INTO currency_minor_unit FROM currency c WHERE c.code=receipt.currency;
 SELECT id INTO selected_policy FROM config_rule WHERE organization_id=NEW.organization_id AND key='finance.service_allocation' AND archived_at IS NULL AND lifecycle IN('ACTIVE','RETIRED')
  AND effective_from<=job.completed_at AND(effective_to IS NULL OR effective_to>job.completed_at)
  AND((scope_type='organization' AND scope_id IS NULL) OR(scope_type='property' AND scope_id=receipt.property_id))
  ORDER BY CASE WHEN scope_type='property' THEN 2 ELSE 1 END DESC,effective_from DESC,version DESC LIMIT 1;
 SELECT id INTO selected_tax FROM config_rule WHERE organization_id=NEW.organization_id AND key='finance.tax' AND archived_at IS NULL AND lifecycle IN('ACTIVE','RETIRED')
  AND effective_from<=job.completed_at AND(effective_to IS NULL OR effective_to>job.completed_at)
  AND((scope_type='organization' AND scope_id IS NULL) OR(scope_type='property' AND scope_id=receipt.property_id))
  ORDER BY CASE WHEN scope_type='property' THEN 2 ELSE 1 END DESC,effective_from DESC,version DESC LIMIT 1;
 IF subject.id IS NULL OR receipt.id IS NULL OR NEW.version<>COALESCE(previous.version,0)+1 OR NEW.previous_admission_id IS DISTINCT FROM previous.id
  OR NEW.created_at<subject.created_at OR NEW.created_at<previous.created_at OR NEW.created_at>clock_timestamp()
  OR policy.id IS NULL OR taxes.id IS NULL OR policy.id IS DISTINCT FROM selected_policy OR taxes.id IS DISTINCT FROM selected_tax
  OR policy.value->>'source' IS DISTINCT FROM 'COMPLETED_SERVICE_COLLECTION' OR policy.value->>'rule_selection' IS DISTINCT FROM 'AT_ACTUAL_SERVICE_COMPLETION'
  OR COALESCE(policy.value->>'ownership_basis','') NOT IN('RESERVATION_SNAPSHOT','CURRENT_PROPERTY_OWNERS_AT_ADMISSION')
  OR EXISTS(SELECT 1 FROM service_allocation_provider_binding WHERE organization_id=NEW.organization_id AND idempotency_key=NEW.idempotency_key)
  OR NEW.snapshot->>'schemaVersion' IS DISTINCT FROM '1' OR NEW.snapshot->'source'->>'kind' IS DISTINCT FROM 'COMPLETED_SERVICE_COLLECTION'
  OR NEW.snapshot->'source'->>'collectionId' IS DISTINCT FROM receipt.id::text
  OR NEW.snapshot->'source'->>'transactionId' IS DISTINCT FROM receipt.transaction_id::text OR NEW.snapshot->'source'->>'taskId' IS DISTINCT FROM receipt.task_id::text
  OR NEW.snapshot->'source'->>'propertyId' IS DISTINCT FROM receipt.property_id::text OR NEW.snapshot->'source'->>'reservationId' IS DISTINCT FROM receipt.reservation_id::text
  OR NEW.snapshot->'source'->>'completionEventId' IS DISTINCT FROM subject.completion_event_id::text
  OR (NEW.snapshot->'source'->>'completedAt')::timestamptz IS DISTINCT FROM job.completed_at
  OR (NEW.snapshot->'source'->>'recordedAt')::timestamptz IS DISTINCT FROM receipt.recorded_at
  OR NEW.snapshot->'source'->>'currencyMinorUnit' IS DISTINCT FROM currency_minor_unit::text
  OR NEW.snapshot->'source'->>'performedByPersonId' IS DISTINCT FROM job.completed_by_person_id::text
  OR NEW.snapshot->'source'->'amount' IS DISTINCT FROM jsonb_build_object('amount',to_char(receipt.amount,'FM9999999999999990.00'),'currency',receipt.currency)
  OR NEW.snapshot->'rules'->'allocation'->>'id' IS DISTINCT FROM policy.id::text OR NEW.snapshot->'rules'->'allocation'->>'version' IS DISTINCT FROM policy.version::text
  OR NEW.snapshot->'rules'->'allocation' IS DISTINCT FROM jsonb_build_object('id',policy.id,'version',policy.version,'source',policy.value->>'source','ruleSelection',policy.value->>'rule_selection','ownershipBasis',policy.value->>'ownership_basis')
  OR NEW.snapshot->'rules'->'tax' IS DISTINCT FROM jsonb_build_object('id',taxes.id,'version',taxes.version)
  OR currency_minor_unit IS NULL OR currency_minor_unit>2
  OR NOT EXISTS(SELECT 1 FROM financial_transaction t WHERE t.organization_id=NEW.organization_id AND t.id=receipt.transaction_id AND t.sealed
    AND NOT EXISTS(SELECT 1 FROM financial_transaction reversal WHERE reversal.organization_id=t.organization_id AND reversal.reverses_transaction_id=t.id))
 THEN RAISE EXCEPTION 'service admission requires its original source, current selected policies and immutable consecutive snapshot'; END IF;
 IF (SELECT count(*) FROM jsonb_array_elements(policy.value->'services') WHERE value->>'service_key'=NEW.service_key)<>1 THEN RAISE EXCEPTION 'unambiguous original service recipe required'; END IF;
 SELECT value INTO recipe FROM jsonb_array_elements(policy.value->'services') WHERE value->>'service_key'=NEW.service_key;
 IF recipe IS NULL OR NEW.snapshot->'recipe' IS DISTINCT FROM recipe OR NEW.snapshot->'parts' IS DISTINCT FROM app_service_allocation_parts(recipe,receipt.amount,receipt.currency)
  OR jsonb_typeof(NEW.snapshot->'taxes') IS DISTINCT FROM 'array'
  OR jsonb_array_length(NEW.snapshot->'taxes')<>jsonb_array_length(recipe->'tax_rule_keys')
  OR (SELECT count(DISTINCT t->>'ruleKey') FROM jsonb_array_elements(NEW.snapshot->'taxes') t)<>jsonb_array_length(recipe->'tax_rule_keys')
 THEN RAISE EXCEPTION 'service admission must conserve exact configured original Money and independent tax decisions'; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.snapshot->'parts') p WHERE p->>'beneficiary'='OWNER' AND(p->'amount'->>'amount')::numeric>0) THEN
  IF policy.value->>'ownership_basis'='RESERVATION_SNAPSHOT' THEN
   -- Retain the confirmed order and JSON types. The commission snapshot and
   -- its rule metadata remain exclusively on the original receipt.
   SELECT jsonb_agg(jsonb_build_object(
     'ownerId', item->'ownerId', 'ownerName', item->'ownerName', 'shareBps', item->'shareBps'
   ) ORDER BY position) INTO expected_owners
   FROM jsonb_array_elements(receipt.provenance #> '{reservationFinancialSnapshot,rules,owners}')
    WITH ORDINALITY AS original(item, position);
   IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(expected_owners) o
    WHERE jsonb_typeof(o->'ownerId') IS DISTINCT FROM 'string'
       OR jsonb_typeof(o->'ownerName') IS DISTINCT FROM 'string' OR o->>'ownerName' = ''
       OR jsonb_typeof(o->'shareBps') IS DISTINCT FROM 'number'
       OR (o->>'shareBps') !~ '^(0|[1-9][0-9]{0,4})$' OR (o->>'shareBps')::integer > 10000
   ) OR (SELECT count(DISTINCT (o->>'ownerId')::uuid) FROM jsonb_array_elements(expected_owners) o)
       IS DISTINCT FROM jsonb_array_length(expected_owners)
   THEN RAISE EXCEPTION 'service admission requires distinct confirmed owners and complete shares'; END IF;
  ELSE SELECT jsonb_agg(jsonb_build_object('ownerId',p.owner_id,'ownerName',o.display_name,'shareBps',p.share_bps) ORDER BY p.owner_id) INTO expected_owners
   FROM property_owner p JOIN owner o ON o.organization_id=p.organization_id AND o.id=p.owner_id
   WHERE p.organization_id=NEW.organization_id AND p.property_id=receipt.property_id AND p.archived_at IS NULL AND o.archived_at IS NULL;
  END IF;
  IF expected_owners IS NULL OR jsonb_typeof(expected_owners)<>'array' OR jsonb_array_length(expected_owners)=0
   OR(SELECT sum((o->>'shareBps')::integer) FROM jsonb_array_elements(expected_owners) o)<>10000
   OR EXISTS(SELECT 1 FROM jsonb_array_elements(expected_owners) o WHERE NOT EXISTS(SELECT 1 FROM owner WHERE organization_id=NEW.organization_id AND id=(o->>'ownerId')::uuid))
  THEN RAISE EXCEPTION 'service admission requires the explicitly configured actual ownership evidence'; END IF;
 ELSE expected_owners='[]'::jsonb;
 END IF;
 IF NEW.snapshot->'owners' IS DISTINCT FROM expected_owners THEN RAISE EXCEPTION 'service admission cannot substitute recipients or ownership shares'; END IF;
 FOR assessment IN SELECT value FROM jsonb_array_elements(NEW.snapshot->'taxes') LOOP
  IF NOT(recipe->'tax_rule_keys' ? (assessment->>'ruleKey')) OR assessment->>'policyRuleId' IS DISTINCT FROM taxes.id::text OR assessment->>'policyVersion' IS DISTINCT FROM taxes.version::text
   OR jsonb_typeof(assessment->'amount') IS DISTINCT FROM 'object' OR jsonb_typeof(assessment->'amount'->'amount') IS DISTINCT FROM 'string'
   OR assessment->'amount'->>'currency' IS DISTINCT FROM receipt.currency OR assessment->'amount'->>'amount'!~'^(0|[1-9][0-9]{0,15})(\.[0-9]{1,2})?$'
   OR assessment->'gross' IS DISTINCT FROM NEW.snapshot->'source'->'amount'
  THEN RAISE EXCEPTION 'service admission tax must retain its actual approved decision'; END IF;
  IF (SELECT count(*) FROM jsonb_array_elements(taxes.value->'taxes') t WHERE t->>'key'=assessment->>'ruleKey')<>1 THEN RAISE EXCEPTION 'unambiguous actual service tax required'; END IF;
  SELECT value INTO tax_entry FROM jsonb_array_elements(taxes.value->'taxes') WHERE value->>'key'=assessment->>'ruleKey';
  IF tax_entry->>'currency' IS DISTINCT FROM receipt.currency OR tax_entry->'service_assessment'->>'basis' IS DISTINCT FROM 'ACTUAL_COLLECTED_GROSS'
   OR tax_entry->'service_assessment'->>'rounding' IS DISTINCT FROM 'HALF_UP_AT_LEDGER_PRECISION'
   OR COALESCE(tax_entry->'service_assessment'->>'method','') NOT IN('FIXED','BASIS_POINTS')
  THEN RAISE EXCEPTION 'explicit original service tax treatment required'; END IF;
  IF assessment->>'method' IS DISTINCT FROM tax_entry->'service_assessment'->>'method'
   OR assessment->>'basis' IS DISTINCT FROM tax_entry->'service_assessment'->>'basis'
   OR assessment->>'rounding' IS DISTINCT FROM tax_entry->'service_assessment'->>'rounding'
   OR assessment->'configuredValue' IS DISTINCT FROM (CASE WHEN tax_entry->'service_assessment'->>'method'='FIXED'
    THEN jsonb_build_object('amount',to_char((tax_entry->>'amount')::numeric,'FM9999999999999990.00')) ELSE jsonb_build_object('rateBps',(tax_entry->>'rate_bps')::integer) END)
  THEN RAISE EXCEPTION 'service tax assessment must preserve its original selected method and basis'; END IF;
  expected_tax=CASE WHEN tax_entry->'service_assessment'->>'method'='FIXED' THEN (tax_entry->>'amount')::numeric ELSE round(receipt.amount*(tax_entry->>'rate_bps')::numeric/10000,2) END;
  actual_tax=(assessment->'amount'->>'amount')::numeric;
  IF expected_tax IS NULL OR actual_tax IS NULL OR actual_tax<>expected_tax OR actual_tax<>round(actual_tax,currency_minor_unit)
   OR actual_tax<>(SELECT COALESCE(sum((part->'amount'->>'amount')::numeric),0) FROM jsonb_array_elements(NEW.snapshot->'parts') part WHERE part->>'taxRuleKey'=assessment->>'ruleKey')
  THEN RAISE EXCEPTION 'service admission cannot invent or reprice a tax liability'; END IF;
 END LOOP;
 RETURN NEW;
END $$;
