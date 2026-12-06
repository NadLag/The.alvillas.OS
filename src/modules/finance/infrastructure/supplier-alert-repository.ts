import { Prisma } from "@prisma/client";
import { laundryPricingPolicyKey } from "@/platform/config/laundry-pricing-policy";
import type { TenantTransaction } from "@/platform/db/tenant";

type PriceCursor = { id: string; supplierId: string };
type PriceChange = PriceCursor & {
  ruleKey: string; propertyId: string | null; city: string | null; region: string | null;
  value: Prisma.JsonValue; previous: Prisma.JsonValue | null;
};
type ContractorAlert = { id: string; supplierId: string; taskId: string; propertyId: string; city: string | null; region: string | null;
  assignedAt: Date; responseDueAt: Date; completionDueAt: Date; completedAt: Date | null; status: string };

export class SupplierAlertRepository {
  constructor(private readonly tx: TenantTransaction, private readonly organizationId: string) {}

  prices(asOf: Date, after?: PriceCursor, references?: string[]) {
    if (references?.length === 0) return Promise.resolve([]);
    const page = after ? Prisma.sql`AND s.id >= ${after.supplierId}::uuid
      AND (s.id, current.id) > (${after.supplierId}::uuid, ${after.id}::uuid)` : Prisma.empty;
    const filter = references ? Prisma.sql`AND current.id IN (${Prisma.join(references.map(id => Prisma.sql`${id}::uuid`))})` : Prisma.empty;
    const limit = references ? references.length : 50;
    return this.tx.$queryRaw<PriceChange[]>(Prisma.sql`
      SELECT current.id, s.id AS "supplierId", current.key AS "ruleKey", current.value, previous.value AS previous,
        p.id AS "propertyId", COALESCE(p.city_id::text, p.city) AS city, COALESCE(p.region_id::text, p.region) AS region
      FROM supplier s
      JOIN LATERAL (
        SELECT DISTINCT ON (r.key, r.scope_type, r.scope_id)
          r.id, r.key, r.scope_type, r.scope_id, r.lifecycle, r.value, r.effective_from, r.version
        FROM config_rule r
        WHERE r.organization_id=s.organization_id AND r.archived_at IS NULL AND r.lifecycle IN ('ACTIVE', 'RETIRED')
          AND (
            (r.key='finance.supplier_price_list.'||s.id::text AND r.scope_type='organization' AND r.scope_id IS NULL)
            OR (r.key=${laundryPricingPolicyKey + ".supplier."}||s.id::text AND
              ((r.scope_type='organization' AND r.scope_id IS NULL) OR (r.scope_type='property' AND r.scope_id IS NOT NULL))
              AND EXISTS (SELECT 1 FROM supplier_price_list_version v WHERE v.organization_id=s.organization_id
                AND v.supplier_id=s.id AND v.config_rule_id=r.id))
          )
          AND r.effective_from<=${asOf} AND (r.effective_to IS NULL OR r.effective_to>${asOf})
        ORDER BY r.key, r.scope_type, r.scope_id, r.effective_from DESC, r.version DESC
      ) current ON current.lifecycle='ACTIVE'
      LEFT JOIN property p ON p.organization_id=s.organization_id AND p.id=current.scope_id AND p.archived_at IS NULL
      LEFT JOIN LATERAL (
        SELECT r.value FROM config_rule r
        WHERE r.organization_id=s.organization_id AND r.key=current.key AND r.scope_type=current.scope_type
          AND r.scope_id IS NOT DISTINCT FROM current.scope_id AND r.archived_at IS NULL AND r.lifecycle='ACTIVE'
          AND (r.effective_from,r.version)<(current.effective_from,current.version)
        ORDER BY r.effective_from DESC,r.version DESC LIMIT 1
      ) previous ON TRUE
      WHERE s.organization_id=${this.organizationId}::uuid AND s.archived_at IS NULL
        AND (current.scope_type='organization' OR p.id IS NOT NULL) ${page} ${filter}
      ORDER BY s.id, current.id LIMIT ${limit}`);
  }

  contractors(asOf: Date, after?: string, references?: string[]) {
    if (references?.length === 0) return Promise.resolve([]);
    const page = after ? Prisma.sql`AND a.id > ${after}::uuid` : Prisma.empty;
    const filter = references ? Prisma.sql`AND a.id IN (${Prisma.join(references.map(id => Prisma.sql`${id}::uuid`))})` : Prisma.empty;
    const limit = references ? references.length : 50;
    const due = references ? Prisma.empty : Prisma.sql`AND a.response_due_at<${asOf}`;
    return this.tx.$queryRaw<ContractorAlert[]>(Prisma.sql`
      SELECT a.id,a.contractor_id AS "supplierId",t.id AS "taskId",p.id AS "propertyId",p.city_id AS city,p.region_id AS region,
        a.created_at AS "assignedAt",a.response_due_at AS "responseDueAt",a.completion_due_at AS "completionDueAt",
        t.completed_at AS "completedAt",t.state AS status
      FROM maintenance_contractor_assignment a
      JOIN supplier s ON s.organization_id=a.organization_id AND s.id=a.contractor_id AND s.archived_at IS NULL
      JOIN operation_task t ON t.organization_id=a.organization_id AND t.id=a.task_id AND t.archived_at IS NULL
      JOIN property p ON p.organization_id=t.organization_id AND p.id=t.property_id AND p.archived_at IS NULL
      WHERE a.organization_id=${this.organizationId}::uuid ${due} ${page} ${filter}
        AND NOT EXISTS (SELECT 1 FROM maintenance_contractor_assignment next
          WHERE next.organization_id=a.organization_id AND next.task_id=a.task_id AND next.revision>a.revision)
      ORDER BY a.id LIMIT ${limit}`);
  }

  async recorded(keys: string[]) {
    if (!keys.length) return new Set<string>();
    const existing = await this.tx.outboxEvent.findMany({ where: { organizationId: this.organizationId,
      type: "notification.requested", idempotencyKey: { in: keys } }, select: { idempotencyKey: true } });
    return new Set(existing.map(row => row.idempotencyKey));
  }
}
