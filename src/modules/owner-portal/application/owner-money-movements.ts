import type { TenantTransaction } from "@/platform/db/tenant";
import type { OwnerStatementSnapshot } from "./owner-statement-presenter";
import { localizedTextSchema } from "@/i18n/content";
import { Money } from "@/platform/money/money";
import { CashCustodyRepository } from "@/modules/finance/infrastructure/cash-custody-repository";
import { OwnerMoneyMovementRepository, type OwnerMoneyRail } from "../infrastructure/owner-money-movement-repository";
import { readOwnerStatement } from "./owner-portal-service";

export async function getOwnerMoneyMovements(
  ctx: Parameters<typeof readOwnerStatement>[0], propertyId: string, period: Parameters<typeof readOwnerStatement>[2],
  page: number, deps: Parameters<typeof readOwnerStatement>[3] = {}
) {
  return readOwnerStatement(ctx, propertyId, period, deps, (statement, tx) =>
    readOwnerMoneyMovementSnapshot(tx, ctx.organizationId, statement, page));
}

export async function readOwnerMoneyMovementSnapshot(
  tx: TenantTransaction, organizationId: string, statement: OwnerStatementSnapshot, page: number
) {
  const sources = new OwnerMoneyMovementRepository(tx, organizationId);
  const scope = { ownerId: statement.ownerId, propertyId: statement.propertyId, currency: statement.currency,
    periodStart: statement.periodStart, periodEnd: statement.periodEnd };
  const [rows, cashSources] = await Promise.all([sources.movements(scope), sources.attributedCashSources(scope)]);
  const custody = new CashCustodyRepository(tx, organizationId);
  const cashBalances = await custody.handoverBalances(cashSources, scope.periodEnd);
  const totals = new Map<OwnerMoneyRail, Money>();
  const zero = Money.zero(statement.currency);
  const originalCash = new Map(cashSources.map(source => [source.id, Money.of(source.amount, statement.currency)]));
  const amounts = cashBalances.map(row => ({ original: originalCash.get(row.id)!, balance: Money.of(row.amount, statement.currency) }));
  const heldFieldCash = amounts.length && amounts.every(row => row.balance.amount.gte(0) && row.balance.amount.lte(row.original.amount))
    ? amounts.reduce((total, row) => total.add(row.balance), zero) : null;
  const buckets = statement.bucketTotals;
  const allocated = buckets.OWNER_REVENUE.add(buckets.OWNER_SERVICES).add(buckets.REIMBURSEMENT);
  const charges = zero.subtract(buckets.OWNER_EXPENSE.add(buckets.COMMISSION).add(buckets.OTA_FEE));
  const movements = rows.map(row => {
    const money = Money.of(row.amount, statement.currency);
    const positive = row.rail === "ALVILLAS_PAYOUT" ? row.side === "DEBIT" : row.side === "CREDIT";
    const amount = positive ? money : zero.subtract(money);
    totals.set(row.rail, (totals.get(row.rail) ?? zero).add(amount));
    const service = localizedTextSchema.safeParse(row.serviceTitle);
    return { id: row.id, reference: row.reference, occurredAt: row.occurredAt, rail: row.rail, reversal: row.reversal, location: row.location,
      reservationReference: row.reservationReference, serviceTitle: service.success ? service.data : null, amount };
  });
  return { propertyName: statement.propertyName, from: statement.fromOn, to: statement.toOn, timezone: statement.timezone,
    currency: statement.currency, currencies: statement.currencies, payable: statement.closingBalance, allocated, charges, heldFieldCash,
    payments: totals.get("ALVILLAS_PAYOUT") ?? zero, collected: [...totals].filter(([rail]) => rail !== "ALVILLAS_PAYOUT"),
    movements: movements.slice((page - 1) * 40, page * 40), more: movements.length > page * 40 };
}
