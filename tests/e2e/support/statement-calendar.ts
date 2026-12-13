import type { Prisma } from "@prisma/client";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";

/** Statement readers require an explicit civil calendar, even on a fresh shard. */
export async function ensureStatementCalendar(tx: Prisma.TransactionClient) {
  await tx.organizationProfile.upsert({
    where: { organizationId: bootstrapOrganizationId },
    update: {},
    create: {
      organizationId: bootstrapOrganizationId,
      brandName: "Actual original owner statement fixture",
      timezone: "UTC"
    }
  });
}
