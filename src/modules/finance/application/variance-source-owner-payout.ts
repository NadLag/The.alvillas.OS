import { jsonbFingerprint } from "@/platform/http/command-fingerprint";
import { Money } from "@/platform/money/money";
import { ownerPayoutFundingChecks, ownerPayoutPostings, ownerPayoutResource } from "../domain/owner-payout";
import { reconciliationEvidencePlan } from "../domain/reconciliation";
import { moneyReconciliationMeasure } from "../domain/reconciliation-money";
import { VarianceWorkflowConflictError, VarianceWorkflowSourceError } from "../domain/variance-workflow";
import { FinanceRepository } from "../infrastructure/finance-repository";
import { FinancialTransferRepository } from "../infrastructure/financial-transfer-repository";
import { OwnerPayoutRepository } from "../infrastructure/owner-payout-repository";
import { recheckFinanceAuthorization } from "./finance-access";
import type { VarianceSourceAuthority } from "./variance-workflow-service";

type PayoutSource = NonNullable<Awaited<ReturnType<OwnerPayoutRepository["varianceSource"]>>>;

function requireSource(condition: unknown): asserts condition {
  if (!condition) throw new VarianceWorkflowSourceError();
}

/** Validate both sides of each linked payment. A nearby bank movement is never a payout receipt. */
function paymentAllocations(row: PayoutSource, payableId: string | undefined, expected: Money) {
  const { transaction, reversalTransaction: reversal } = row;
  requireSource((transaction?.id ?? null) === row.transactionId && (reversal?.id ?? null) === row.reversalTransactionId);
  if (!transaction) {
    requireSource(!reversal && !row.paidAt && ["FAILED", "SCHEDULED", "CANCELLED"].includes(row.state));
    return [];
  }
  requireSource(payableId && payableId !== row.fundingAccountId && row.paidAt && transaction.occurredAt.getTime() === row.paidAt.getTime());
  requireSource(!transaction.reversesTransactionId && transaction.reversedByTransactions.length === (reversal ? 1 : 0));
  if (reversal) requireSource(row.state === "CANCELLED" && reversal.reversesTransactionId === transaction.id &&
    transaction.reversedByTransactions[0]?.id === reversal.id);
  else requireSource(row.state === "PAID" || row.state === "RECONCILED");
  const expectedLines = ownerPayoutPostings({
    payoutId: row.id, ownerId: row.ownerId, propertyId: row.propertyId, reservationId: row.reservationId ?? undefined,
    ownerPayableAccountId: payableId, fundingAccountId: row.fundingAccountId, amount: expected
  });
  const zero = Money.zero(row.currency);
  return (reversal ? [transaction, reversal] : [transaction]).map(journal => {
    const reversed = journal.id === row.reversalTransactionId;
    requireSource(journal.sealed && journal.organizationId === row.organizationId && journal.postings.length === 2 &&
      journal.reference === "PAYOUT:" + row.id + (reversed ? ":VOID" : ""));
    for (const line of expectedLines) {
      const saved = journal.postings.find(posting => posting.bucket === line.bucket);
      requireSource(saved && saved.organizationId === row.organizationId && saved.ledgerAccountId === line.ledgerAccountId &&
        saved.side === (reversed ? (line.side === "DEBIT" ? "CREDIT" : "DEBIT") : line.side) &&
        saved.currency === row.currency && expected.amount.eq(saved.amount.toString()) &&
        jsonbFingerprint(saved.dimensions) === jsonbFingerprint(line.dimensions));
    }
    const payment = journal.postings.find(posting => posting.bucket === "PAYOUT_PAYMENT");
    requireSource(payment);
    const amount = Money.of(payment.amount.toString(), payment.currency);
    return { sourceKey: payment.id, original: reversed ? zero.subtract(amount) : amount, allocatedBefore: zero, amount };
  });
}

export const authorizeOwnerPayoutVarianceSource: VarianceSourceAuthority = async (ctx, reference, tx, access) => {
  requireSource(reference.provider === "OWNER_PAYOUT");
  const org = ctx.organizationId, repository = new OwnerPayoutRepository(tx, org), finance = new FinanceRepository(tx, org);
  const row = await repository.varianceSource(reference.id);
  requireSource(row?.scheduledFor && row.approvedAt && row.policySnapshot && row.methodSnapshotHash);
  const target = ownerPayoutResource(org, row, row.property);
  const [funding, currency] = await Promise.all([
    finance.findLedgerAccountById(row.fundingAccountId),
    new FinancialTransferRepository(tx, org).currency(row.currency)
  ]);
  requireSource(funding && currency);
  const resources = [target];
  for (const journal of [row.transaction, row.reversalTransaction]) {
    if (journal) resources.push({ ...target, id: journal.id, financialRecordId: journal.id,
      occurredAt: journal.occurredAt, assignedUserAccountId: journal.createdBy ?? undefined });
  }
  const checks = ownerPayoutFundingChecks(org, funding, row.amount.toString(), row.paidAt ?? row.scheduledFor, "pay")
    .filter(check => check.action === "view");
  for (const resource of resources) {
    checks.push({ action: "view", resource });
    if (access === "history") checks.push({ action: "view", resource: { ...resource, type: "audit_log" } });
    if (access !== "view" && access !== "history") checks.push({ action: "reconcile", resource });
    if (access === "ASSIGN") checks.push({ action: "assign", resource });
  }
  const recheck = async () => {
    await recheckFinanceAuthorization(ctx, tx, await finance.clock(), checks, new VarianceWorkflowSourceError());
    if (!await repository.hasVersion(row.id, row.version)) throw new VarianceWorkflowConflictError();
  };
  await recheck();
  const payableLine = row.transaction?.postings.find(line => line.bucket === "PAYOUT");
  const claim = payableLine && await finance.findLedgerAccountById(payableLine.ledgerAccountId);
  if (row.transaction) requireSource(claim?.code === "OWNER_PAYABLE" && claim.accountType === "CLAIM_OWNERSHIP" && claim.normalSide === "CREDIT");
  const expected = Money.of(row.amount.toString(), row.currency);
  const actual = paymentAllocations(row, claim?.id, expected);
  const plan = reconciliationEvidencePlan(moneyReconciliationMeasure(row.currency, currency.minorUnit), {
    expected: [{ sourceKey: row.id, original: expected, allocatedBefore: Money.zero(row.currency), amount: expected }],
    actual, evidence: actual.length ? [] : [{ side: "ACTUAL", sourceKey: row.id,
      fingerprint: jsonbFingerprint({ payout: row.id, version: row.version, state: row.state, transaction: row.transactionId }) }],
    reason: row.failureReason ?? row.purpose, varianceAction: "OWNER_PAYOUT:" + row.id
  });
  return { facts: { kind: "MONEY", unit: plan.unit, currency: row.currency,
    expected: plan.expected, actual: plan.actual, variance: plan.variance }, recheck };
};
