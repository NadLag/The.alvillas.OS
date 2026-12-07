import { Prisma } from "@prisma/client";
import type { TenantTransaction } from "@/platform/db/tenant";

type OwnerPropertyRow = {
  ownerId: string;
  ownerName: string;
  propertyId: string;
  propertyName: string;
  city: string;
  shareBps: number;
  canViewFinances: boolean;
};

export function ownerPropertyAccessRows(tx: TenantTransaction, organizationId: string, userAccountId: string,
  propertyId?: string, financialOnly = false) {
  const target = propertyId ? Prisma.sql`AND p.id = ${propertyId}::uuid` : Prisma.empty;
  const capability = financialOnly ? Prisma.sql`AND access.can_view_finances` : Prisma.empty;
  return tx.$queryRaw<OwnerPropertyRow[]>(Prisma.sql`
    SELECT o.id AS "ownerId", o.display_name AS "ownerName", p.id AS "propertyId", p.name AS "propertyName",
      p.city, link.share_bps AS "shareBps", access.can_view_finances AS "canViewFinances"
    FROM active_owner_portal_access access
    JOIN owner o ON o.organization_id = access.organization_id AND o.id = access.owner_id
    JOIN property_owner link ON link.organization_id = access.organization_id AND link.owner_id = access.owner_id
      AND link.archived_at IS NULL
    JOIN property p ON p.organization_id = link.organization_id AND p.id = link.property_id AND p.archived_at IS NULL
    WHERE access.organization_id = ${organizationId}::uuid AND access.user_account_id = ${userAccountId}::uuid
      ${target} ${capability}
    ORDER BY p.name, access.created_at, o.id, p.id`);
}

export async function legacyDirectOwnerIds(tx: TenantTransaction, organizationId: string, userAccountId: string) {
  const links = await tx.ownerPortalAccess.findMany({ where: { organizationId, userAccountId, archivedAt: null,
    roleAssignmentId: null, representativeId: null }, select: { ownerId: true } });
  return new Set(links.map(link => link.ownerId));
}
