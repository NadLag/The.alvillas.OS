import { Prisma } from "@prisma/client";
import type { TenantTransaction } from "@/platform/db/tenant";
import { advisoryTransactionLock } from "@/platform/db/advisory-lock-repository";
import { directEvidenceAction } from "@/modules/finance/domain/direct-payout-evidence";
import { feedInputSchema } from "@/modules/reservations/domain/reservation";

/** One history per original payment, including decisions against earlier receipt versions. */
export function latestDirectPayoutEvidence(organizationId: string, transaction: Prisma.Sql) {
  return Prisma.sql`
    SELECT a.id, a.actor_id AS "actorId", a.after, a.reason, a.resource_id AS "receiptId",
      NOT EXISTS(SELECT 1 FROM financial_attachment newer WHERE newer.organization_id=f.organization_id
        AND newer.supersedes_id=f.id) AS current
    FROM financial_attachment f
    JOIN financial_attachment_admission d ON (d.organization_id,d.id,d.transaction_id)=(f.organization_id,f.id,f.transaction_id)
    JOIN audit_log a ON (a.organization_id,a.resource_id)=(f.organization_id,f.id)
    WHERE f.organization_id=${organizationId}::uuid AND f.transaction_id=${transaction} AND d.kind='RECEIPT'
      AND a.resource_type='financial_attachment' AND a.action=${directEvidenceAction}
      AND a.after->>'transactionId'=f.transaction_id::text AND a.after->>'sha256'=d.sha256
      AND a.after->>'version'=f.version::text
    ORDER BY (a.after->>'sequence')::bigint DESC, a.id DESC LIMIT 1`;
}

export class DirectPayoutRepository {
  constructor(private tx: TenantTransaction, private org: string) {}

  payment(transactionId: string) {
    return this.tx.ownerPayout.findFirst({
      where: { organizationId: this.org, transactionId },
      select: { id: true, ownerId: true, propertyId: true, currency: true }
    });
  }

  async latest(transactionId: string) {
    const [row] = await this.tx.$queryRaw<Array<{ id: string; actorId: string; after: unknown;
      reason: string; receiptId: string; current: boolean }>>(
      latestDirectPayoutEvidence(this.org, Prisma.sql`${transactionId}::uuid`));
    return row ?? null;
  }

  async lockReceipt(sha256: string, transactionId: string) {
    await advisoryTransactionLock(this.tx, [this.org, "direct-payout", sha256].join(":"));
    return !await this.tx.auditLog.findFirst({
      where: { organizationId: this.org, action: directEvidenceAction, resourceType: "financial_attachment",
        AND: [{ after: { path: ["sha256"], equals: sha256 } },
          { after: { path: ["state"], equals: "VERIFIED" } },
          { NOT: { after: { path: ["transactionId"], equals: transactionId } } }] },
      select: { id: true }
    });
  }

  booking(id: string) {
    return this.tx.reservation.findFirst({ where: { organizationId: this.org, id, source: { in: feedInputSchema.shape.source.options } },
      select: { source: true, propertyId: true, id: true } });
  }

  async independent(actorId: string, personId: string | undefined, sources: string[]) {
    if (!personId || sources.includes(actorId)) return false;
    const records = await this.tx.userAccount.findMany({
      where: { organizationId: this.org, id: { in: [actorId, ...sources] } },
      select: { id: true, personId: true }
    });
    return records.length === new Set([actorId, ...sources]).size && records.some(row => row.id === actorId && row.personId === personId)
      && records.every(row => row.id === actorId || row.personId !== personId);
  }

  async downloaded(actorId: string, receiptId: string, transactionId: string, sha256: string, version: number) {
    const record = await this.tx.auditLog.findFirst({
      where: { organizationId: this.org, actorId, resourceType: "financial_attachment", resourceId: receiptId,
        action: "finance.financial_attachment.downloaded", AND: [
          { after: { path: ["transactionId"], equals: transactionId } },
          { after: { path: ["sha256"], equals: sha256 } },
          { after: { path: ["version"], equals: version } }
        ] },
      select: { id: true }
    });
    return !!record;
  }
}
