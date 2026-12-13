import type { TenantTransaction } from "@/platform/db/tenant";
import type { OwnerStatement } from "./owner-statement";
import { localizedTextSchema } from "@/i18n/content";
import { Money } from "@/platform/money/money";
import { readCashCustodyBalances } from "@/platform/ledger/cash-custody-balance-repository";
import { OwnerMoneyMovementRepository, type OwnerMoneyRail } from "./owner-money-movement-repository";

const movementsPerPage = 40;
type MovementStatement = OwnerStatement & {
  timezone: string;
  fromOn: string;
  toOn: string;
  currencies: {code: string}[];
};

/** The caller supplies an authorized, single-property statement from this same transaction. */
export async function readOwnerMoneyMovementSnapshot(
  tx: TenantTransaction, organizationId: string, statement: MovementStatement, page: number
) {
  if (statement.organizationId !== organizationId || !statement.propertyId || !Number.isSafeInteger(page) || page < 1) throw new RangeError("Invalid movement scope");
  const sources = new OwnerMoneyMovementRepository(tx, organizationId);
  const scope = { ownerId: statement.ownerId, propertyId: statement.propertyId, currency: statement.currency,
    periodStart: statement.periodStart, periodEnd: statement.periodEnd };
  const [history, cashSources] = await Promise.all([
    sources.movementPage(scope, { size: movementsPerPage, offset: BigInt(page - 1) * BigInt(movementsPerPage) }),
    sources.attributedCashSources(scope)
  ]);
  const cashBalances = await readCashCustodyBalances(tx, organizationId, cashSources, scope.periodEnd);
  const totals = new Map<OwnerMoneyRail, Money>(history.totals.map(row => [row.rail, Money.of(row.amount, statement.currency)]));
  const zero = Money.zero(statement.currency);
  const originalCash = new Map(cashSources.map(source => [source.id, Money.of(source.amount, statement.currency)]));
  const amounts = cashBalances.map(row => ({ original: originalCash.get(row.id)!, balance: Money.of(row.amount, statement.currency) }));
  const heldFieldCash = amounts.length && amounts.every(row => row.balance.amount.gte(0) && row.balance.amount.lte(row.original.amount))
    ? amounts.reduce((total, row) => total.add(row.balance), zero) : null;
  const buckets = statement.bucketTotals;
  const allocated = buckets.OWNER_REVENUE.add(buckets.OWNER_SERVICES).add(buckets.REIMBURSEMENT);
  const charges = zero.subtract(buckets.OWNER_EXPENSE.add(buckets.COMMISSION).add(buckets.OTA_FEE));
  const movements = history.rows.map(row => {
    const service = localizedTextSchema.safeParse(row.serviceTitle);
    return { id: row.id, reference: row.reference, occurredAt: row.occurredAt, rail: row.rail, reversal: row.reversal, location: row.location,
      reservationReference: row.reservationReference, serviceTitle: service.success ? service.data : null, amount: Money.of(row.amount, statement.currency) };
  });
  return { propertyName: statement.propertyName, from: statement.fromOn, to: statement.toOn, timezone: statement.timezone,
    currency: statement.currency, currencies: statement.currencies, payable: statement.closingBalance, allocated, charges, heldFieldCash,
    payments: totals.get("ALVILLAS_PAYOUT") ?? zero, direct: totals.get("DIRECT_PLATFORM") ?? null,
    unverified: totals.get("PLATFORM_PENDING") ?? null,
    collected: [...totals].filter(([rail]) => !["ALVILLAS_PAYOUT", "DIRECT_PLATFORM", "PLATFORM_PENDING"].includes(rail)),
    movements, more: history.more };
}
