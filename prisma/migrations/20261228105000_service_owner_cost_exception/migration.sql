-- Preserve the original completion policy. A new, property-scoped decision
-- can only redirect recovery of a sealed, fully Owner-borne chef cost.
BEGIN;
CREATE FUNCTION app_service_owner_chef_exception(org uuid, receipt_id uuid, completed uuid, expense uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE terms config_rule; receipt cash_collection; work operation_task; chef service_order;
        decision jsonb; witness record; recipe jsonb; parts jsonb; owner_id uuid; selected_tax uuid;
BEGIN
 SELECT * INTO receipt FROM cash_collection WHERE organization_id=org AND id=receipt_id;
 IF receipt.reservation_id IS NULL OR expense IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO terms FROM config_rule WHERE organization_id=org AND key='finance.owner_chef_exception'
   AND scope_type='property' AND scope_id=receipt.property_id AND archived_at IS NULL
   AND lifecycle IN ('ACTIVE','RETIRED') AND effective_from<=clock_timestamp()
   AND (effective_to IS NULL OR effective_to>clock_timestamp())
   ORDER BY effective_from DESC, version DESC LIMIT 1;
 IF terms.id IS NULL OR terms.lifecycle<>'ACTIVE' THEN RETURN NULL; END IF;
 decision=terms.value;
 SELECT * INTO work FROM operation_task WHERE organization_id=org AND id=receipt.task_id
   AND type='CHEF' AND state='COMPLETED' AND reservation_id=receipt.reservation_id AND property_id=receipt.property_id;
 SELECT * INTO chef FROM service_order WHERE organization_id=org AND task_id=work.id AND state='FULFILLED'
   AND property_id=receipt.property_id AND reservation_id=receipt.reservation_id;
 IF chef.id IS NULL OR chef.catalog_snapshot#>>'{order_terms,chef_menu,chef_component_key}' IS NULL
   OR terms.effective_from<work.completed_at OR terms.effective_from<receipt.recorded_at
   OR COALESCE(decision->>'approvalSha256','') !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
 SELECT l.amount, j.id AS journal, claim.person_id, p.dimensions->>'owner_id' AS owner
 INTO witness FROM employee_compensation_cost l
 JOIN employee_compensation_claim claim ON claim.organization_id=l.organization_id AND claim.id=l.claim_id
 JOIN employee_compensation_recognition_line r ON r.organization_id=l.organization_id AND r.cost_id=l.id
 JOIN financial_transaction j ON j.organization_id=l.organization_id AND j.id=r.transaction_id
 JOIN posting p ON p.organization_id=l.organization_id AND p.transaction_id=j.id AND p.side='DEBIT'
 JOIN ledger_account a ON a.organization_id=l.organization_id AND p.ledger_account_id=a.id
 WHERE l.organization_id=org AND l.id=expense AND l.completion_event_id=completed
   AND l.property_id=receipt.property_id AND l.reservation_id=receipt.reservation_id AND l.currency=receipt.currency
   AND l.amount>0 AND work.completed_by_person_id=claim.person_id AND j.sealed AND j.reverses_transaction_id IS NULL
   AND NOT EXISTS(SELECT 1 FROM financial_transaction b WHERE b.organization_id=org AND b.reverses_transaction_id=j.id)
   AND a.code='OWNER_PAYABLE' AND a.account_type='CLAIM_OWNERSHIP' AND p.bucket='OWNER_EXPENSE'
   AND p.currency=l.currency AND p.amount=l.amount AND p.dimensions->>'employee_compensation_cost_id'=expense::text
   AND (SELECT count(*) FROM posting WHERE organization_id=org AND transaction_id=j.id)=2
   AND EXISTS(SELECT 1 FROM posting credit JOIN ledger_account account
     ON account.organization_id=org AND account.id=credit.ledger_account_id
     WHERE credit.organization_id=org AND credit.transaction_id=j.id AND credit.side='CREDIT'
       AND credit.amount=l.amount AND credit.currency=l.currency AND account.code='EMPLOYEE_PAYABLE'
       AND credit.dimensions->>'employee_compensation_claim_id'=l.claim_id::text);
 IF NOT FOUND OR witness.owner IS NULL THEN RETURN NULL; END IF;
 owner_id=witness.owner::uuid;
 SELECT service INTO recipe FROM config_rule r CROSS JOIN LATERAL jsonb_array_elements(r.value->'services') service
 WHERE r.organization_id=org AND r.key='finance.service_allocation'
   AND r.id::text=chef.catalog_snapshot#>>'{order_terms,allocation_rule_id}'
   AND service->>'service_key'=chef.service_key;
 SELECT id INTO selected_tax FROM config_rule WHERE organization_id=org AND key='finance.tax'
   AND archived_at IS NULL AND lifecycle IN ('ACTIVE','RETIRED')
   AND effective_from<=work.completed_at AND (effective_to IS NULL OR effective_to>work.completed_at)
   AND ((scope_type='organization' AND scope_id IS NULL) OR (scope_type='property' AND scope_id=receipt.property_id))
   ORDER BY CASE WHEN scope_type='property' THEN 2 ELSE 1 END DESC,effective_from DESC,version DESC LIMIT 1;
 IF recipe IS NULL OR selected_tax IS NULL THEN RETURN NULL; END IF;
 parts=app_service_allocation_parts(recipe,receipt.amount,receipt.currency);
 IF jsonb_array_length(parts)<>4 OR (SELECT count(DISTINCT part->>'beneficiary') FROM jsonb_array_elements(parts) part)<>4
   OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(parts) part WHERE part->>'beneficiary'='PERSON'
       AND part->>'key'=chef.catalog_snapshot#>>'{order_terms,chef_menu,chef_component_key}'
       AND (part#>>'{amount,amount}')::numeric=witness.amount)
   OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(chef.catalog_snapshot#>'{order_terms,providers}') provider
       WHERE provider->>'kind'='PERSON' AND provider->>'id'=witness.person_id::text
       AND provider->>'component_key'=chef.catalog_snapshot#>>'{order_terms,chef_menu,chef_component_key}')
   OR decision IS DISTINCT FROM jsonb_build_object(
    'treatment','OWNER_COST_WITHOUT_REIMBURSEMENT','approvalSha256',decision->>'approvalSha256',
    'reservationId',receipt.reservation_id,'collectionId',receipt.id,'orderId',chef.id,'completionEventId',completed,
    'ownerId',owner_id,'personId',witness.person_id,'costId',expense,'transactionId',witness.journal,
    'allocationRuleId',chef.catalog_snapshot#>>'{order_terms,allocation_rule_id}','taxRuleId',selected_tax,
    'componentKey',chef.catalog_snapshot#>>'{order_terms,chef_menu,chef_component_key}',
    'currency',receipt.currency,'gross',to_char(receipt.amount,'FM9999999999999990.00'),
    'provider',to_char(witness.amount,'FM9999999999999990.00'),
    'owner',(SELECT part#>>'{amount,amount}' FROM jsonb_array_elements(parts) part WHERE part->>'beneficiary'='OWNER'),
    'tax',(SELECT part#>>'{amount,amount}' FROM jsonb_array_elements(parts) part WHERE part->>'beneficiary'='TAX'),
    'company',(SELECT part#>>'{amount,amount}' FROM jsonb_array_elements(parts) part WHERE part->>'beneficiary'='COMPANY'))
 THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('id',terms.id,'version',terms.version,'decision',decision);
END $$;

CREATE OR REPLACE FUNCTION app_service_provider_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE previous service_allocation_provider_binding; subject service_financial_source; receipt cash_collection; source_amount numeric; source_currency text; source_property uuid; source_reservation uuid; source_journal uuid; source_kind text; source_cost uuid;
BEGIN
 source_kind=CASE WHEN NEW.supplier_invoice_line_id IS NOT NULL THEN 'SUPPLIER_INVOICE_LINE' ELSE 'EMPLOYEE_COST' END;source_cost=COALESCE(NEW.supplier_invoice_line_id,NEW.employee_cost_id);
 PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id::text||':service-allocation-command:'||NEW.idempotency_key::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id::text||':service-allocation-provider:'||source_kind||':'||source_cost::text,0));
 SELECT * INTO subject FROM service_financial_source WHERE organization_id=NEW.organization_id AND id=NEW.source_id;
 SELECT * INTO receipt FROM cash_collection WHERE organization_id=NEW.organization_id AND id=subject.cash_collection_id;
 PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id::text||':service-allocation-source:'||receipt.id::text,0));
 SELECT * INTO previous FROM service_allocation_provider_binding WHERE organization_id=NEW.organization_id AND
  supplier_invoice_line_id IS NOT DISTINCT FROM NEW.supplier_invoice_line_id AND employee_cost_id IS NOT DISTINCT FROM NEW.employee_cost_id ORDER BY version DESC LIMIT 1;
 IF subject.id IS NULL OR receipt.id IS NULL OR NEW.version<>COALESCE(previous.version,0)+1 OR NEW.previous_binding_id IS DISTINCT FROM previous.id
  OR NEW.created_at<subject.created_at OR NEW.created_at<previous.created_at OR NEW.created_at>clock_timestamp()
  OR EXISTS(SELECT 1 FROM service_allocation_admission WHERE organization_id=NEW.organization_id AND idempotency_key=NEW.idempotency_key)
  OR NEW.state='ATTACHED' AND previous.state='ATTACHED'
  OR NEW.state='RELEASED' AND (previous.id IS NULL OR previous.state<>'ATTACHED' OR previous.source_id<>NEW.source_id)
 THEN RAISE EXCEPTION 'provider binding requires its original consecutive source and command identity'; END IF;
 IF NEW.state='ATTACHED' THEN
  IF NEW.supplier_invoice_line_id IS NOT NULL THEN
   SELECT l.amount,l.currency,l.property_id,l.reservation_id,r.transaction_id INTO source_amount,source_currency,source_property,source_reservation,source_journal
    FROM supplier_invoice_line l JOIN supplier_invoice_recognition_line r ON r.organization_id=l.organization_id AND r.invoice_line_id=l.id
    WHERE l.organization_id=NEW.organization_id AND l.id=NEW.supplier_invoice_line_id;
  ELSE
   SELECT l.amount,l.currency,l.property_id,l.reservation_id,r.transaction_id INTO source_amount,source_currency,source_property,source_reservation,source_journal
    FROM employee_compensation_cost l JOIN employee_compensation_recognition_line r ON r.organization_id=l.organization_id AND r.cost_id=l.id
    WHERE l.organization_id=NEW.organization_id AND l.id=NEW.employee_cost_id;
  END IF;
  IF source_journal IS NULL OR source_currency<>receipt.currency OR source_property IS NOT NULL AND source_property<>receipt.property_id
   OR source_reservation IS NOT NULL AND source_reservation IS DISTINCT FROM receipt.reservation_id
   OR NOT EXISTS(SELECT 1 FROM financial_transaction t WHERE t.organization_id=NEW.organization_id AND t.id=source_journal AND t.sealed
    AND NOT EXISTS(SELECT 1 FROM financial_transaction reversal WHERE reversal.organization_id=t.organization_id AND reversal.reverses_transaction_id=t.id))
   OR (SELECT COALESCE(sum(p.amount),0) FROM posting p WHERE p.organization_id=NEW.organization_id AND p.transaction_id=source_journal AND p.side='DEBIT')<>source_amount
   OR ((SELECT COALESCE(sum(p.amount),0) FROM posting p JOIN ledger_account a ON a.organization_id=p.organization_id AND a.id=p.ledger_account_id
    WHERE p.organization_id=NEW.organization_id AND p.transaction_id=source_journal AND p.side='DEBIT' AND a.account_type='ALVILLAS_OWN')<>source_amount
      AND (NEW.employee_cost_id IS NULL OR app_service_owner_chef_exception(NEW.organization_id,receipt.id,subject.completion_event_id,NEW.employee_cost_id) IS NULL))
  THEN RAISE EXCEPTION 'provider binding requires its actual recognized cost and original native journal'; END IF;
 END IF;
 RETURN NEW;
END $$;

-- An ordinary company admission cannot use an Owner debit even if the
-- binding was once valid. Check again before each new recognition.
CREATE FUNCTION app_assert_service_chef_decision(org uuid, source_id uuid, snapshot jsonb)
RETURNS void LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
DECLARE current_rule jsonb; source service_financial_source; cost jsonb;
BEGIN
 IF NOT (snapshot ? 'ownerCostException') AND NOT EXISTS(
   SELECT 1 FROM jsonb_array_elements(snapshot->'providerCosts') c
   JOIN posting p ON p.organization_id=org AND p.transaction_id=(c->>'transactionId')::uuid AND p.side='DEBIT'
   JOIN ledger_account a ON a.organization_id=org AND a.id=p.ledger_account_id
   WHERE a.account_type<>'ALVILLAS_OWN'
 ) THEN RETURN; END IF;
 SELECT * INTO source FROM service_financial_source s WHERE s.organization_id=org AND s.id=source_id;
 cost=snapshot#>'{providerCosts,0}';
 current_rule=app_service_owner_chef_exception(org,source.cash_collection_id,source.completion_event_id,(cost->>'costId')::uuid);
 IF current_rule IS NULL OR current_rule IS DISTINCT FROM snapshot->'ownerCostException'
   OR jsonb_array_length(snapshot->'providerCosts') IS DISTINCT FROM 1
   OR jsonb_array_length(snapshot->'owners') IS DISTINCT FROM 1
   OR snapshot#>>'{owners,0,ownerId}' IS DISTINCT FROM current_rule#>>'{decision,ownerId}'
   OR snapshot#>>'{owners,0,shareBps}' IS DISTINCT FROM '10000'
   OR snapshot#>>'{rules,allocation,id}' IS DISTINCT FROM current_rule#>>'{decision,allocationRuleId}'
   OR snapshot#>>'{rules,tax,id}' IS DISTINCT FROM current_rule#>>'{decision,taxRuleId}'
   OR cost->>'componentKey' IS DISTINCT FROM current_rule#>>'{decision,componentKey}'
   OR cost->>'transactionId' IS DISTINCT FROM current_rule#>>'{decision,transactionId}'
   OR cost->>'sourceKind' IS DISTINCT FROM 'EMPLOYEE_COST'
 THEN RAISE EXCEPTION 'owner chef allocation requires its active decision and original native cost'; END IF;
END $$;

CREATE FUNCTION app_service_chef_decision_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
 PERFORM app_assert_service_chef_decision(NEW.organization_id,NEW.source_id,NEW.snapshot);
 RETURN NEW;
END $$;
CREATE TRIGGER service_chef_decision_guard BEFORE INSERT ON service_allocation_admission
 FOR EACH ROW EXECUTE FUNCTION app_service_chef_decision_guard();

CREATE OR REPLACE FUNCTION public.app_service_posting_exact_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE adjustment accounting_period_adjustment; subject service_financial_source; receipt cash_collection; admission service_allocation_admission; journal financial_transaction; original service_allocation_posting;
 expected jsonb:='[]'; actual jsonb; dimensions jsonb; detail jsonb; component jsonb; owner_row jsonb; owner_count integer; owner_position integer; component_amount numeric; owner_amount numeric; remaining numeric; company_amount numeric:=0; expected_unallocated uuid;
BEGIN
 SELECT * INTO adjustment FROM accounting_period_adjustment WHERE organization_id=NEW.organization_id AND service_allocation_posting_id=NEW.id;
 IF adjustment.id IS NOT NULL THEN PERFORM app_assert_service_period_adjustment(adjustment); END IF;
 SELECT * INTO subject FROM service_financial_source WHERE organization_id=NEW.organization_id AND id=NEW.source_id;
 SELECT * INTO receipt FROM cash_collection WHERE organization_id=NEW.organization_id AND id=subject.cash_collection_id;
 SELECT * INTO admission FROM service_allocation_admission WHERE organization_id=NEW.organization_id AND id=NEW.admission_id;
 SELECT * INTO journal FROM financial_transaction WHERE organization_id=NEW.organization_id AND id=NEW.transaction_id;
 IF NOT journal.sealed THEN RAISE EXCEPTION 'a service allocation must acknowledge an actual sealed native journal'; END IF;
 SELECT jsonb_agg(app_service_journal_row(a.code,p.side,p.amount,p.currency,p.bucket,p.dimensions) ORDER BY app_service_journal_row(a.code,p.side,p.amount,p.currency,p.bucket,p.dimensions)::text) INTO actual
  FROM posting p JOIN ledger_account a ON a.organization_id=p.organization_id AND a.id=p.ledger_account_id WHERE p.organization_id=NEW.organization_id AND p.transaction_id=NEW.transaction_id;
 IF NEW.kind='RECOGNITION' THEN
  PERFORM app_assert_service_chef_decision(NEW.organization_id,NEW.source_id,admission.snapshot);
  IF (journal.occurred_at IS DISTINCT FROM(admission.snapshot->'source'->>'completedAt')::timestamptz AND adjustment.id IS NULL)
   OR NOT EXISTS(SELECT 1 FROM financial_transaction t WHERE t.organization_id=NEW.organization_id AND t.id=receipt.transaction_id AND t.sealed AND NOT EXISTS(SELECT 1 FROM financial_transaction reversal WHERE reversal.organization_id=t.organization_id AND reversal.reverses_transaction_id=t.id))
   OR EXISTS(SELECT 1 FROM jsonb_array_elements(admission.snapshot->'providerCosts') cost WHERE
    NOT EXISTS(SELECT 1 FROM service_allocation_provider_binding binding WHERE binding.organization_id=NEW.organization_id AND binding.id::text=cost->>'bindingId' AND binding.source_id=subject.id AND binding.state='ATTACHED'
     AND binding.id=(SELECT id FROM service_allocation_provider_binding latest WHERE latest.organization_id=binding.organization_id AND latest.supplier_invoice_line_id IS NOT DISTINCT FROM binding.supplier_invoice_line_id AND latest.employee_cost_id IS NOT DISTINCT FROM binding.employee_cost_id ORDER BY version DESC LIMIT 1))
    OR NOT EXISTS(SELECT 1 FROM financial_transaction t WHERE t.organization_id=NEW.organization_id AND t.id::text=cost->>'transactionId' AND t.sealed AND NOT EXISTS(SELECT 1 FROM financial_transaction reversal WHERE reversal.organization_id=t.organization_id AND reversal.reverses_transaction_id=t.id)))
  THEN RAISE EXCEPTION 'service recognition requires its original completion instant, unreversed cash and current native provider evidence'; END IF;
  SELECT p.ledger_account_id INTO expected_unallocated FROM posting p JOIN ledger_account a ON a.organization_id=p.organization_id AND a.id=p.ledger_account_id WHERE p.organization_id=NEW.organization_id AND p.transaction_id=receipt.transaction_id AND p.side='CREDIT' AND a.code='UNALLOCATED_COLLECTIONS';
  IF expected_unallocated IS NULL OR NOT EXISTS(SELECT 1 FROM posting WHERE organization_id=NEW.organization_id AND transaction_id=journal.id AND side='DEBIT' AND ledger_account_id=expected_unallocated)
  THEN RAISE EXCEPTION 'service allocation must release the actual original unallocated collection account'; END IF;
  dimensions=jsonb_build_object('organization_id',NEW.organization_id::text,'property_id',receipt.property_id::text,'cash_collection_id',receipt.id::text,'task_id',receipt.task_id::text,'completion_event_id',subject.completion_event_id::text,'service_key',admission.service_key,'service_allocation_policy_id',admission.allocation_rule_id::text,'service_source_id',subject.id::text,'service_admission_id',admission.id::text,'source','SERVICE_ALLOCATION');
  IF receipt.reservation_id IS NOT NULL THEN dimensions=dimensions||jsonb_build_object('reservation_id',receipt.reservation_id::text); END IF;
  expected=expected||jsonb_build_array(app_service_journal_row('UNALLOCATED_COLLECTIONS','DEBIT',receipt.amount,receipt.currency,'SERVICE_ALLOCATION',dimensions));
  FOR component IN SELECT value FROM jsonb_array_elements(admission.snapshot->'parts') LOOP
   component_amount=(component->'amount'->>'amount')::numeric;IF component_amount=0 THEN CONTINUE; END IF;
   IF admission.snapshot ? 'ownerCostException' THEN
    IF component->>'beneficiary'='PERSON' THEN CONTINUE; END IF;
    IF component->>'beneficiary'='OWNER' THEN
     component_amount=component_amount+(admission.snapshot#>>'{ownerCostException,decision,provider}')::numeric;
    END IF;
   END IF;
   detail=dimensions||jsonb_build_object('service_component',component->>'key');
   IF component->>'beneficiary'='OWNER' THEN
    remaining=component_amount;owner_position=0;owner_count=jsonb_array_length(admission.snapshot->'owners');
    FOR owner_row IN SELECT value FROM jsonb_array_elements(admission.snapshot->'owners') ORDER BY value->>'ownerId' LOOP
     owner_position=owner_position+1;owner_amount=CASE WHEN owner_position=owner_count THEN remaining ELSE least(remaining,round(component_amount*(owner_row->>'shareBps')::numeric/10000,2)) END;remaining=remaining-owner_amount;
     IF owner_amount>0 THEN expected=expected||jsonb_build_array(app_service_journal_row('OWNER_PAYABLE','CREDIT',owner_amount,receipt.currency,'OWNER_SERVICES',detail||jsonb_build_object('owner_id',owner_row->>'ownerId'))); END IF;
    END LOOP;
    IF owner_count=0 OR remaining<>0 THEN RAISE EXCEPTION 'actual original owner shares must conserve every service cent'; END IF;
   ELSIF component->>'beneficiary'='TAX' THEN
    expected=expected||jsonb_build_array(app_service_journal_row('SERVICE_TAX_PAYABLE','CREDIT',component_amount,receipt.currency,'SERVICE_TAX',detail||jsonb_build_object('tax_rule_key',component->>'taxRuleKey')));
   ELSE company_amount=company_amount+component_amount;
   END IF;
  END LOOP;
  IF company_amount>0 THEN expected=expected||jsonb_build_array(app_service_journal_row('ALVILLAS_SERVICE_REVENUE','CREDIT',company_amount,receipt.currency,'ALVILLAS_SERVICE_REVENUE',dimensions)); END IF;
 ELSE
  SELECT * INTO original FROM service_allocation_posting WHERE organization_id=NEW.organization_id AND id=NEW.reverses_posting_id;
  SELECT jsonb_agg(app_service_journal_row(a.code,CASE WHEN p.side='DEBIT' THEN 'CREDIT' ELSE 'DEBIT' END,p.amount,p.currency,p.bucket,p.dimensions)) INTO expected
   FROM posting p JOIN ledger_account a ON a.organization_id=p.organization_id AND a.id=p.ledger_account_id WHERE p.organization_id=NEW.organization_id AND p.transaction_id=original.transaction_id;
 END IF;
 SELECT jsonb_agg(value ORDER BY value::text) INTO expected FROM jsonb_array_elements(expected);
 IF expected IS DISTINCT FROM actual OR EXISTS(SELECT 1 FROM posting p JOIN ledger_account a ON a.organization_id=p.organization_id AND a.id=p.ledger_account_id WHERE p.organization_id=NEW.organization_id AND p.transaction_id=journal.id AND(a.archived_at IS NOT NULL OR
   CASE WHEN a.code='ALVILLAS_SERVICE_REVENUE' THEN a.account_type<>'ALVILLAS_OWN' ELSE a.account_type<>'CLAIM_OWNERSHIP' END OR a.normal_side<>'CREDIT'))
 THEN RAISE EXCEPTION 'service allocation must preserve exact original Money, ownership, tax and private aggregated company revenue'; END IF;
 RETURN NULL;
END $function$;

COMMIT;
