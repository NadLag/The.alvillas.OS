import { readOwnerMoneyMovementSnapshot } from "@/platform/ledger/owner-money-movements";
import { readOwnerStatement } from "./owner-portal-service";

export { readOwnerMoneyMovementSnapshot };

export async function getOwnerMoneyMovements(
  ctx: Parameters<typeof readOwnerStatement>[0], propertyId: string, period: Parameters<typeof readOwnerStatement>[2],
  page: number, deps: Parameters<typeof readOwnerStatement>[3] = {}
) {
  return readOwnerStatement(ctx, propertyId, period, deps, (statement, tx) =>
    readOwnerMoneyMovementSnapshot(tx, ctx.organizationId, statement, page));
}
