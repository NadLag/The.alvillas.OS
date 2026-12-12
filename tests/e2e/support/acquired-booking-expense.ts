import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { expect } from "@playwright/test";
import { createConfigRuleVersion } from "@/modules/config/application/config-service";
import { amendManagementAgreement } from "@/modules/core/application/core-service";
import { managementAgreementAmendmentInputSchema } from "@/modules/core/domain/owner-property";
import { postExpense } from "@/modules/finance/application/expense-posting-service";
import { createExpenseDraft, ExpenseAccessError, ExpenseConflictError, getExpense, submitExpense } from "@/modules/finance/application/expense-service";
import { FinanceRepository } from "@/modules/finance/infrastructure/finance-repository";
import { decideApproval, getApproval } from "@/platform/approvals/approval-service";
import type { AccountActorContext } from "@/platform/authz/session-context";
import { withTenant } from "@/platform/db/tenant";
import { nativeOnboardingManagementAgreementTerms } from "../../integration/support/onboarding-management-agreement-terms";

type ExpenseActor = AccountActorContext & { accountId: string; personId: string };

export async function verifyAcquiredBookingExpense(db: PrismaClient, writer: ExpenseActor, approver: ExpenseActor, reservationId: string, settlementId: string) {
  const { organizationId } = writer;
  if (!approver.authContext.personId) throw new Error("An independent owner approver is required");
  expect(approver.actorId).not.toBe(writer.actorId);
  const source = await withTenant(db, organizationId, async tx => {
    const reservation = await tx.reservation.findUniqueOrThrow({ where: { id: reservationId } });
    const owner = await tx.propertyOwner.findFirstOrThrow({ where: { organizationId, propertyId: reservation.propertyId } });
    const agreement = await tx.managementAgreement.findFirstOrThrow({ where: { organizationId, propertyId: reservation.propertyId, status: "ACTIVE" } });
    const threshold = await tx.configRule.findFirstOrThrow({ where: { organizationId, key: "finance.approval_thresholds", scopeType: "agreement", scopeId: agreement.id } });
    const snapshots = await tx.commissionSnapshot.findMany({ where: { organizationId, reservationId }, orderBy: { id: "asc" } });
    expect(snapshots).toHaveLength(1);
    const settlement = await tx.airbnbSettlement.findUniqueOrThrow({ where: { id: settlementId } });
    const bank = await tx.ledgerAccount.create({ data: { organizationId, code: `GOLDEN_REPAIR_${randomUUID().replaceAll("-", "").toUpperCase()}`,
      name: "Synthetic bank for the acquired villa repair", accountType: "ASSET_LOCATION", normalSide: "DEBIT" } });
    return { reservation, owner, agreement, threshold, snapshots, settlement, bank };
  });
  const { propertyId } = source.reservation;
  const deps = { db, requestId: randomUUID(), ipAddress: null };
  const effectiveFrom = "2026-11-10T00:00:00Z";
  const changed = await amendManagementAgreement(writer, managementAgreementAmendmentInputSchema.parse({ ...nativeOnboardingManagementAgreementTerms(),
    propertyId, agreementId: source.agreement.id, effectiveFrom, effectiveTo: undefined, approvalThresholdAmount: "100.00",
    reason: "Retain the updated owner threshold for expenses incurred after acquisition" }), deps);
  const threshold = changed.rules.find(rule => rule.key === "finance.approval_thresholds" && rule.id !== source.threshold.id);
  if (!threshold) throw new Error("The expense threshold must be stored on its original agreement");
  const routing = await createConfigRuleVersion(writer, { key: "finance.approval_thresholds", scopeType: "property", scopeId: propertyId,
    lifecycle: "ACTIVE", effectiveFrom: new Date(effectiveFrom), valueJson: JSON.stringify({ thresholds: [],
      routing: { owner: { people: [approver.authContext.personId], roles: [], assigned: false, channels: ["in_app"] } } }),
    reason: "Route review to the authorized owner of the acquired property" }, deps);
  const expense = await createExpenseDraft(writer, { propertyId, amount: "500.25", currency: "MAD", category: "maintenance",
    purpose: "Approved acquisition plumbing repair", occurredOn: new Date().toISOString().slice(0, 10), fundingAccountId: source.bank.id,
    emergency: false, idempotencyKey: randomUUID(), reason: "Record the repair before requesting the original owner's approval" }, deps);
  const pending = await submitExpense(writer, { id: expense.id, expectedVersion: expense.version, reason: "Request approval above the agreed owner threshold" }, deps);
  expect(pending.state).toBe("PENDING_APPROVAL");
  if (!pending.approvalId) throw new Error("The repair must have a saved owner approval request");
  const post = { id: expense.id, expectedVersion: pending.version, reason: "Record payment from the synthetic property repair account" };
  await expect(postExpense(writer, post, deps)).rejects.toBeInstanceOf(ExpenseConflictError);
  const approval = await getApproval(approver, pending.approvalId, deps);
  if (!approval.stageId) throw new Error("The scoped owner must see the pending stage");
  await decideApproval(approver, { id: pending.approvalId, stageId: approval.stageId, decision: "APPROVED", reason: "The owner verified the original repair charge" }, deps);
  const approved = await getExpense(writer, expense.id, deps);
  expect(approved.state).toBe("APPROVED");
  const write = { ...post, expectedVersion: approved.version };
  await expect(postExpense(approver, write, deps)).rejects.toBeInstanceOf(ExpenseAccessError);
  const posted = await postExpense(writer, write, deps);
  expect((await postExpense(writer, write, deps)).transactionId).toBe(posted.transactionId);

  await withTenant(db, organizationId, async tx => {
    const journal = await tx.financialTransaction.findUniqueOrThrow({ where: { id: posted.transactionId }, include: { postings: { include: { ledgerAccount: true } } } });
    expect(journal.postings).toHaveLength(2);
    const owner = journal.postings.find(line => line.ledgerAccount.code === "OWNER_PAYABLE");
    const bank = journal.postings.find(line => line.ledgerAccountId === source.bank.id);
    expect(owner).toMatchObject({ side: "DEBIT", dimensions: { owner_id: source.owner.ownerId } });
    expect(bank?.side).toBe("CREDIT");
    expect(owner?.amount.toFixed(2)).toBe("500.25");
    expect(bank?.amount.toFixed(2)).toBe("500.25");
    const frozen = await tx.expenseSubmission.findFirstOrThrow({ where: { expenseId: expense.id } });
    expect(frozen.snapshot).toMatchObject({ policies: [{ approvalRule: { configRuleId: threshold.id }, approvalRoutingRule: { configRuleId: routing.id } }] });
    expect(await tx.auditLog.count({ where: { resourceId: expense.id, action: "expense.approved", actorId: approver.actorId } })).toBe(1);
    expect(await tx.auditLog.count({ where: { resourceId: expense.id, action: "expense.posted", actorId: writer.actorId } })).toBe(1);
    expect(await tx.outboxEvent.count({ where: { type: "ExpenseOverThreshold", payload: { path: ["expenseId"], equals: expense.id } } })).toBe(1);
    expect(await tx.managementAgreement.findUniqueOrThrow({ where: { id: source.agreement.id } })).toEqual(source.agreement);
    expect(await tx.configRule.findUniqueOrThrow({ where: { id: source.threshold.id } })).toEqual(source.threshold);
    expect(await tx.commissionSnapshot.findMany({ where: { organizationId, reservationId }, orderBy: { id: "asc" } })).toEqual(source.snapshots);
    expect(await tx.airbnbSettlement.findUniqueOrThrow({ where: { id: settlementId } })).toEqual(source.settlement);

    const finance = new FinanceRepository(tx, organizationId);
    const postings = (await finance.findPostingTransactionsForAirbnbSettlement(settlementId)).flatMap(item => item.postings);
    const [snapshot] = source.snapshots;
    expect(snapshot).toMatchObject({ commissionBasis: "NET_OF_OTA_FEES", commissionRateBps: 1750, ownerId: source.owner.ownerId });
    for (const [bucket, side, amount, code] of [
      ["OWNER_REVENUE", "CREDIT", "5500.00", "OWNER_PAYABLE"], ["OTA_FEE", "DEBIT", "300.00", "OWNER_PAYABLE"],
      ["COMMISSION", "DEBIT", "910.00", "OWNER_PAYABLE"], ["COMMISSION", "CREDIT", "910.00", "ALVILLAS_COMMISSION_REVENUE"]
    ]) {
      const line = postings.find(posting => posting.bucket === bucket && posting.side === side);
      if (!line) throw new Error(`The acquired OTA receipt must contain ${bucket} on ${side}`);
      expect(line.amount.toFixed(2)).toBe(amount);
      expect(line.dimensions).toMatchObject({ owner_id: source.owner.ownerId, commission_snapshot_id: snapshot.id });
      expect((await finance.findLedgerAccountById(line.ledgerAccountId))?.code).toBe(code);
    }
  });
  return expense.id;
}
