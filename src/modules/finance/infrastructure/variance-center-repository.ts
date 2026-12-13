import { Prisma } from "@prisma/client";
import type { TenantTransaction } from "@/platform/db/tenant";
import type { VarianceCenterProvider } from "../domain/variance-center";

export type VarianceCenterCandidate = { id: string; at: string; reference: string };

/** A fixed native page, ordered by original source time with full PostgreSQL microseconds. */
export class VarianceCenterRepository {
  constructor(private readonly tx: TenantTransaction, private readonly organizationId: string) {}
  candidates(provider: VarianceCenterProvider, after?: { id: string; at: string }) {
    const org = this.organizationId;
    const roots = provider === "OTA" ? Prisma.sql`
      SELECT v.id,v.created_at AS source_time,s.source_transaction_id AS reference
      FROM variance v JOIN airbnb_settlement s ON s.organization_id=v.organization_id AND s.id=v.source_id
      WHERE v.organization_id=${org}::uuid AND v.source_type='AIRBNB_SETTLEMENT'` : provider === "BANK" ? Prisma.sql`
      SELECT b.id,b.created_at AS source_time,a.name AS reference
      FROM bank_reconciliation_entry b JOIN ledger_account a ON a.organization_id=b.organization_id AND a.id=b.ledger_account_id
      WHERE b.organization_id=${org}::uuid AND b.action='MATCH'` : provider === "INVENTORY" ? Prisma.sql`
      SELECT s.id,s.received_at AS source_time,i.key AS reference
      FROM inventory_stocktake s JOIN inventory_item i ON i.organization_id=s.organization_id AND i.id=s.item_id
      LEFT JOIN operation_task t ON t.organization_id=s.organization_id AND t.id=s.task_id AND t.property_id=s.property_id
      WHERE s.organization_id=${org}::uuid AND(t.id IS NOT NULL OR(s.task_id IS NULL AND s.device_id='inventory-workspace:'||s.actor_id::text AND s.config_snapshot->>'origin'='INVENTORY_WORKSPACE'))` : provider === "OWNER_PAYOUT" ? Prisma.sql`
      SELECT p.id, CASE WHEN p.state IN ('FAILED','CANCELLED') THEN least(p.scheduled_for,p.updated_at)
        ELSE p.scheduled_for END AS source_time, p.purpose AS reference
      FROM owner_payout p
      WHERE p.organization_id=${org}::uuid AND p.scheduled_for IS NOT NULL AND p.approved_at IS NOT NULL
        AND p.policy_snapshot IS NOT NULL AND p.method_snapshot_hash IS NOT NULL
        AND (p.state IN ('PAID','RECONCILED','FAILED','CANCELLED')
          OR (p.state='SCHEDULED' AND p.scheduled_for<=transaction_timestamp()))` : provider==="LAUNDRY"?Prisma.sql`
      SELECT e.id,e.created_at AS source_time,e.reason AS reference
      FROM laundry_expected_invoice e WHERE e.organization_id=${org}::uuid
       AND EXISTS(SELECT 1 FROM laundry_actual_invoice a WHERE a.organization_id=e.organization_id AND a.expected_invoice_id=e.id)` : Prisma.sql`
      SELECT c.id,MIN(t.created_at) AS source_time,r.purpose AS reference
      FROM employee_compensation_claim c JOIN employee_compensation_submission s ON s.organization_id=c.organization_id AND s.id=c.submission_id
      JOIN employee_compensation_run r ON r.organization_id=c.organization_id AND r.id=s.run_id
      JOIN employee_compensation_recognition n ON n.organization_id=c.organization_id AND n.claim_id=c.id
      JOIN employee_compensation_recognition_line l ON l.organization_id=n.organization_id AND l.recognition_id=n.id
      JOIN financial_transaction t ON t.organization_id=l.organization_id AND t.id=l.transaction_id
      WHERE c.organization_id=${org}::uuid GROUP BY c.id,r.purpose`;
    return this.tx.$queryRaw<VarianceCenterCandidate[]>(Prisma.sql`
      WITH native_roots AS (${roots})
      SELECT id,to_char(source_time AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,reference
      FROM native_roots ${after ? Prisma.sql`WHERE (source_time,id)>(${after.at}::timestamptz,${after.id}::uuid)` : Prisma.empty}
      ORDER BY source_time ASC,id ASC LIMIT 21`);
  }
}
