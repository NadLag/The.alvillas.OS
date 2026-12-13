import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { expect } from "@playwright/test";
import { amendManagementAgreement } from "@/modules/core/application/core-service";
import { managementAgreementAmendmentInputSchema } from "@/modules/core/domain/owner-property";
import { payOwnerPayout, reverseOwnerPayout, scheduleOwnerPayout } from "@/modules/finance/application/owner-payout-payment-service";
import { createOwnerPayout, getOwnerPayout, OwnerPayoutAccessError, OwnerPayoutConflictError, submitOwnerPayout } from "@/modules/finance/application/owner-payout-service";
import { FinanceRepository } from "@/modules/finance/infrastructure/finance-repository";
import { decideApproval, getApproval } from "@/platform/approvals/approval-service";
import { encryptSecret } from "@/platform/auth/secret-encryption";
import type { AccountActorContext } from "@/platform/authz/session-context";
import { withTenant } from "@/platform/db/tenant";
import { readOwnerLedgerStatement } from "@/platform/ledger/owner-statements";
import { nativeOnboardingManagementAgreementTerms } from "../../integration/support/onboarding-management-agreement-terms";

type PayoutActor = AccountActorContext & { accountId: string; personId: string };

export async function verifyAcquiredBookingPayout(db: PrismaClient, writer: PayoutActor, approver: PayoutActor, settlementId: string, expenseId: string) {
  const { organizationId } = writer;
  const source = await withTenant(db, organizationId, async tx => {
    const settlement = await tx.airbnbSettlement.findUniqueOrThrow({ where: { id: settlementId } });
    const property = await tx.property.findUniqueOrThrow({ where: { id: settlement.propertyId } });
    const agreement = await tx.managementAgreement.findFirstOrThrow({ where: { organizationId, propertyId: property.id, status: "ACTIVE" } });
    const expense = await tx.expense.findUniqueOrThrow({ where: { id: expenseId } });
    expect(expense).toMatchObject({ propertyId: property.id, state: "POSTED" });
    const stage = await tx.approvalStage.findFirstOrThrow({ where: { organizationId, approval: { expenseId }, kind: "owner", state: "APPROVED" } });
    if (!stage.ownerId) throw new Error("The approved repair must identify the original owner");
    expect(stage.decidedBy).toBe(approver.actorId);
    const owner = await tx.owner.findUniqueOrThrow({ where: { id: stage.ownerId } });
    const method = await tx.ownerPayoutMethod.create({ data: { organizationId, ownerId: owner.id, label: "Synthetic owner transfer", methodType: "BANK_TRANSFER",
      accountHolderName: owner.displayName, currency: "MAD", countryCode: "MA", detailsEncrypted: encryptSecret("Isolated owner transfer destination"), maskedAccount: "****7890" } });
    const receipts = await new FinanceRepository(tx, organizationId).findPostingTransactionsForAirbnbSettlement(settlementId);
    const bank = receipts.flatMap(receipt => receipt.postings).find(posting => posting.bucket === "OTA_RECEIPT");
    if (!bank) throw new Error("The owner payout must use the original receipt's funding account");
    return { settlement, property, agreement, expense, owner, method, bank, receipts };
  });
  const { owner, property, bank } = source;
  const balance = () => withTenant(db, organizationId, async tx => (await readOwnerLedgerStatement(tx, organizationId, {
    ownerId: owner.id, ownerName: owner.displayName, propertyId: property.id, propertyName: property.name,
    currency: "MAD", startsAt: new Date("2020-01-01"), endsAt: new Date(Date.now() + 60_000)
  })).closingBalance.toJSON().amount);
  expect(await balance()).toBe("3927.02");
  const deps = { db, requestId: randomUUID(), ipAddress: null };
  const revised = await amendManagementAgreement(writer, managementAgreementAmendmentInputSchema.parse({ ...nativeOnboardingManagementAgreementTerms(),
    propertyId: property.id, agreementId: source.agreement.id, effectiveFrom: "2026-11-11T00:00:00Z", effectiveTo: undefined,
    approvalThresholdAmount: "100.00", payoutCadence: "OTA_SPLIT_EXPECTED_SETTLEMENT", reason: "Approve the payout hold measured from OTA settlement" }), deps);
  const rule = revised.rules.find(rule => rule.key === "finance.approval_thresholds");
  if (!rule) throw new Error("The original agreement must retain the approval threshold");
  const draft = await createOwnerPayout(writer, { ownerId: owner.id, propertyId: property.id, fundingAccountId: bank.ledgerAccountId,
    payoutMethodId: source.method.id, amount: "500.25", currency: "MAD", expectedSettlementAt: "2026-11-24T09:00:00.000Z",
    purpose: "Transfer part of the acquired property's derived owner payable", reason: "Draft the synthetic owner transfer", idempotencyKey: randomUUID() }, deps);
  const pending = await submitOwnerPayout(writer, { id: draft.id, expectedVersion: 1, reason: "Request independent owner approval" }, deps);
  expect(pending.state).toBe("PENDING_APPROVAL");
  if (!pending.approvalId) throw new Error("The payout must retain its approval request");
  await expect(scheduleOwnerPayout(writer, { id: draft.id, expectedVersion: pending.version, scheduledFor: "2026-11-28T09:00:00.000Z",
    reason: "Exercise the scheduling restriction before owner approval" }, deps)).rejects.toBeInstanceOf(OwnerPayoutConflictError);
  const approval = await getApproval(approver, pending.approvalId, deps);
  await decideApproval(approver, { id: pending.approvalId, stageId: approval.stageId, decision: "APPROVED", reason: "The original owner approves the synthetic destination and amount" }, deps);
  const approved = await getOwnerPayout(writer, draft.id, deps);
  expect(approved.eligibleAt).toBe("2026-11-28T09:00:00.000Z");
  expect(await balance()).toBe("3927.02");
  const scheduled = await scheduleOwnerPayout(writer, { id: draft.id, expectedVersion: approved.version, scheduledFor: approved.eligibleAt,
    reason: "Schedule the approved transfer after the agreed hold" }, deps);
  expect(scheduled.state).toBe("SCHEDULED");
  const payment = { id: draft.id, expectedVersion: scheduled.version, paymentReference: "SYNTHETIC-OWNER-TRANSFER", reason: "Record the completed manual test transfer once" };
  await expect(payOwnerPayout(approver, payment, deps)).rejects.toBeInstanceOf(OwnerPayoutAccessError);
  const paid = await payOwnerPayout(writer, payment, deps);
  expect(paid.state).toBe("PAID");
  expect((await payOwnerPayout(writer, payment, deps)).transactionId).toBe(paid.transactionId);
  expect(await balance()).toBe("3426.77");
  const original = await withTenant(db, organizationId, async tx => {
    const payout = await tx.ownerPayout.findUniqueOrThrow({ where: { id: draft.id } });
    expect(payout.policySnapshot).toMatchObject({ approvalRule: { config_rule_id: rule.id }, approvalRoutingRule: { config_rule_scope_type: "property" } });
    const journal = await tx.financialTransaction.findUniqueOrThrow({ where: { id: paid.transactionId }, include: { postings: { orderBy: { id: "asc" } } } });
    const entries = journal.postings.map(line => [line.bucket, line.side, line.amount.toFixed(2)]);
    expect(entries).toHaveLength(2);
    expect(entries).toEqual(expect.arrayContaining([["PAYOUT", "DEBIT", "500.25"], ["PAYOUT_PAYMENT", "CREDIT", "500.25"]]));
    expect(journal.postings.find(line => line.bucket === "PAYOUT_PAYMENT")?.ledgerAccountId).toBe(bank.ledgerAccountId);
    expect(await tx.auditLog.count({ where: { resourceId: draft.id, action: "finance.owner_payout.paid" } })).toBe(1);
    expect(await tx.outboxEvent.count({ where: { type: "PayoutPaid", payload: { path: ["payoutId"], equals: draft.id } } })).toBe(1);
    return journal;
  });
  const reversal = await reverseOwnerPayout(writer, { id: draft.id, expectedVersion: paid.version, reason: "Append the synthetic bank reversal and keep the paid record" }, deps);
  expect(await balance()).toBe("3927.02");
  await withTenant(db, organizationId, async tx => {
    const reversed = await tx.financialTransaction.findUniqueOrThrow({ where: { id: reversal.reversalTransactionId } });
    expect(reversed.reversesTransactionId).toBe(original.id);
    expect(await tx.financialTransaction.findUniqueOrThrow({ where: { id: original.id }, include: { postings: { orderBy: { id: "asc" } } } })).toEqual(original);
    expect(await tx.expense.findUniqueOrThrow({ where: { id: expenseId } })).toEqual(source.expense);
    expect(await tx.airbnbSettlement.findUniqueOrThrow({ where: { id: settlementId } })).toEqual(source.settlement);
    expect(await new FinanceRepository(tx, organizationId).findPostingTransactionsForAirbnbSettlement(settlementId)).toEqual(source.receipts);
  });
  return draft.id;
}
