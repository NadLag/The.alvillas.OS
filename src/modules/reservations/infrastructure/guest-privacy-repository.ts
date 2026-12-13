import { Prisma } from "@prisma/client";
import type { TenantTransaction } from "@/platform/db/tenant";
import { advisoryTransactionLock } from "@/platform/db/advisory-lock-repository";
import { terminalStates } from "../domain/reservation";
import type { guestContactFields } from "../domain/guest-privacy";

export const privacyRequested = "guest.contact_privacy.requested";
export const privacyDecided = "guest.contact_privacy.decided";
export const privacyExported = "guest.contact_privacy.exported";
const auditSelect = { id: true, actorId: true, resourceId: true, action: true, after: true, occurredAt: true };

type GuestSource = {
  id: string;
  displayName: string | null;
  email: string | null;
  phone: string | null;
  revision: string;
  lastActivity: Date;
  protectedReferences: boolean;
};

export class GuestPrivacyRepository {
  constructor(private tx: TenantTransaction, private organizationId: string) {}

  async clock() {
    const [row] = await this.tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    return row.now;
  }

  async actorPerson(accountId: string) {
    const row = await this.tx.userAccount.findFirst({
      where: { organizationId: this.organizationId, id: accountId, status: "ACTIVE", person: { archivedAt: null } },
      select: { personId: true }
    });
    return row?.personId;
  }

  async lockCase(caseId: string) {
    await advisoryTransactionLock(this.tx, "guest-contact:" + this.organizationId + ":" + caseId);
  }

  async source(reservationId: string) {
    const org = this.organizationId;
    // The reservation chooses the guest. A caller cannot substitute another guest ID.
    // Hold the parent key through disposition so no new dependent can race the review.
    const [link] = await this.tx.$queryRaw<{ guest: string }[]>(Prisma.sql`
      SELECT g.id AS guest FROM guest g
      JOIN reservation r ON (r.organization_id,r.guest_id)=(g.organization_id,g.id)
      WHERE r.organization_id=${org}::uuid AND r.id=${reservationId}::uuid
        AND r.archived_at IS NULL AND g.archived_at IS NULL AND g.merged_into_id IS NULL
      FOR UPDATE OF g FOR SHARE OF r`);
    if (!link) return null;
    const id = link.guest;
    const [guest] = await this.tx.$queryRaw<GuestSource[]>(Prisma.sql`
      WITH stays AS MATERIALIZED (
        SELECT r.id,r.status,r.updated_at,r.version FROM reservation r
        WHERE r.organization_id=${org}::uuid AND r.guest_id=${id}::uuid ORDER BY r.id FOR SHARE
      ), history AS (
        SELECT max(updated_at) AS latest, bool_or(status NOT IN (${Prisma.join(terminalStates)})) AS ongoing,
          string_agg(id::text || ':' || version::text, ',' ORDER BY id) AS versions FROM stays
      )
      SELECT g.id,g.display_name AS "displayName",g.email,g.phone,
        g.xmin::text || ':' || g.ctid::text || ':' || h.versions AS revision,
        greatest(g.updated_at,h.latest) AS "lastActivity",
        (h.ongoing
          OR EXISTS (SELECT FROM guest WHERE organization_id=g.organization_id AND merged_into_id=g.id)
          OR EXISTS (SELECT FROM guest_payment_receipt WHERE organization_id=g.organization_id AND guest_id=g.id)
          OR EXISTS (SELECT FROM receivable_assignment WHERE organization_id=g.organization_id AND guest_id=g.id)
          OR EXISTS (SELECT FROM document WHERE organization_id=g.organization_id AND guest_id=g.id)
          OR EXISTS (SELECT FROM signature_recipient WHERE organization_id=g.organization_id AND guest_id=g.id)
          OR EXISTS (SELECT FROM guest_hub_link WHERE organization_id=g.organization_id AND guest_id=g.id)
        ) AS "protectedReferences"
      FROM guest g CROSS JOIN history h WHERE g.organization_id=${org}::uuid AND g.id=${id}::uuid`);
    return guest ?? null;
  }

  async history(guestId: string, reservationId: string) {
    const rows = await this.tx.auditLog.findMany({
      where: { organizationId: this.organizationId, resourceType: "guest", resourceId: guestId,
        action: privacyRequested, after: { path: ["reservationId"], equals: reservationId } },
      orderBy: [{ occurredAt: "desc" }, { id: "desc" }], select: auditSelect, take: 10
    });
    const decisions = rows.length ? await this.tx.auditLog.findMany({
      where: { organizationId: this.organizationId, resourceType: "guest", resourceId: guestId,
        action: { in: [privacyDecided, privacyExported] },
        OR: rows.map(row => ({ after: { path: ["requestEventId"], equals: row.id } })) },
      select: auditSelect
    }) : [];
    return { rows, decisions };
  }

  async events(caseId: string) {
    return this.tx.auditLog.findMany({
      where: { organizationId: this.organizationId, resourceType: "guest",
        action: { in: [privacyRequested, privacyDecided, privacyExported] }, after: { path: ["caseId"], equals: caseId } },
      select: auditSelect, take: 4
    });
  }

  async erase(id: string, fields: readonly (typeof guestContactFields)[number][]) {
    const result = await this.tx.guestRecord.updateMany({
      where: { organizationId: this.organizationId, id, archivedAt: null, mergedIntoId: null },
      data: { ...(fields.includes("displayName") ? { displayName: null } : {}),
        ...(fields.includes("email") ? { email: null } : {}), ...(fields.includes("phone") ? { phone: null } : {}) }
    });
    return result.count === 1;
  }
}
