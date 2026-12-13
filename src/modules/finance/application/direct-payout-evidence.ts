import { randomUUID } from "node:crypto";
import type { TenantTransactionRunner } from "@/platform/db/tenant";
import { withTenant } from "@/platform/db/tenant";
import { writeAuditEvent } from "@/platform/audit/audit-writer";
import { jsonbFingerprint } from "@/platform/http/command-fingerprint";
import { DirectPayoutRepository } from "@/platform/ledger/direct-payout-repository";
import { Money } from "@/platform/money/money";
import { FinancialAttachmentAccessError, FinancialAttachmentConflictError, FinancialAttachmentSourceError } from "../domain/financial-attachment";
import { directEvidenceAction, directEvidenceInput, directEvidenceRecorded, directEvidenceView, frozenDirectTerms } from "../domain/direct-payout-evidence";
import { OwnerPayoutRepository } from "../infrastructure/owner-payout-repository";
import { FinanceRepository } from "../infrastructure/finance-repository";
import { FinancialAttachmentRepository } from "../infrastructure/financial-attachment-repository";
import { recheckFinanceAuthorization, type FinanceActorContext } from "./finance-access";
import { inspectFinancialAttachmentContext } from "./financial-attachments";
import { authorizeOwnerPayoutVarianceSource } from "./variance-source-owner-payout";

function requireProof(value: unknown): asserts value {
  if (!value) throw new FinancialAttachmentSourceError();
}

/** A receipt is evidence about an existing payment. A review never creates or changes a journal. */
export async function directPayoutEvidence(ctx: FinanceActorContext, input: unknown, deps: { db: TenantTransactionRunner; requestId?: string }) {
  const command = directEvidenceInput.parse(input);
  const { transactionId, receiptId, sha256 } = command;
  const { organizationId: org, actorId } = ctx;
  return withTenant(deps.db, org, async tx => {
    const receipts = new FinancialAttachmentRepository(tx, org), proofs = new DirectPayoutRepository(tx, org);
    const payouts = new OwnerPayoutRepository(tx, org), finance = new FinanceRepository(tx, org);
    const initial = await inspectFinancialAttachmentContext(ctx, tx, transactionId, "view");
    const hint = await proofs.payment(transactionId);
    requireProof(hint);
    await payouts.lockOwner(hint.ownerId, hint.propertyId, hint.currency);
    await payouts.lock(hint.id);
    await receipts.lock(transactionId);
    const file = await receipts.attachment(receiptId);
    requireProof(file && !file.next && file.transactionId === transactionId && file.admission.kind === "RECEIPT" &&
      file.admission.sha256 === sha256 && file.admission.transactionId === transactionId);
    const inspect = async () => {
      for (const action of ["view", "export"] as const) {
        const scope = await inspectFinancialAttachmentContext(ctx, tx, transactionId, action, file.rootId);
        if (scope.native.identity !== initial.native.identity || scope.policyIdentity !== initial.policyIdentity) throw new FinancialAttachmentConflictError();
      }
    };
    await inspect();
    const row = await payouts.find(hint.id);
    requireProof(row?.transactionId === transactionId && row.transaction?.createdBy && row.reservationId &&
      row.methodSnapshotHash && row.expectedSettlementAt && row.paidAt && row.paymentReference &&
      (row.state === "PAID" || row.state === "RECONCILED") && !row.reversalTransactionId);
    const authority = await authorizeOwnerPayoutVarianceSource(ctx, { provider: "OWNER_PAYOUT", id: row.id }, tx, "RESOLVE");
    const amount = Money.of(row.amount.toString(), row.currency);
    const { facts } = authority;
    requireProof(facts.kind === "MONEY" && facts.currency === row.currency &&
      amount.equals(Money.of(facts.expected, row.currency)) && amount.equals(Money.of(facts.actual, row.currency)));
    const booking = await proofs.booking(row.reservationId), funding = await finance.findLedgerAccountById(row.fundingAccountId);
    requireProof(booking?.propertyId === row.propertyId &&
      funding?.code === "OTA_CLEARING_" + booking.source && funding.accountType === "ASSET_LOCATION" && funding.normalSide === "DEBIT");
    const frozen = frozenDirectTerms.safeParse(row.policySnapshot);
    requireProof(frozen.success && frozen.data.payoutId === row.id && frozen.data.ownerId === row.ownerId &&
      frozen.data.propertyId === row.propertyId && frozen.data.reservationId === row.reservationId &&
      frozen.data.methodSnapshotHash === row.methodSnapshotHash && frozen.data.fundingAccountId === funding.id &&
      frozen.data.expectedSettlementAt === row.expectedSettlementAt.toISOString() && frozen.data.amount.currency === row.currency &&
      amount.equals(Money.of(frozen.data.amount.amount, row.currency)));
    const recheck = async () => {
      await inspect();
      await authority.recheck();
      await recheckFinanceAuthorization(ctx, tx, await finance.clock(), [
        { action: "view", resource: { type: "reservation", organizationId: org, id: booking.id, reservationId: booking.id,
          propertyId: booking.propertyId, dataClass: "operational" } },
        { action: "reconcile", resource: { type: "financial_transaction", organizationId: org, id: funding.id,
          financialRecordId: funding.id, amount: row.amount.toString(), occurredAt: row.paidAt!, dataClass: "financial" } }
      ], new FinancialAttachmentAccessError());
    };
    if (!await proofs.independent(actorId, ctx.authContext.personId, [row.createdBy, row.transaction.createdBy, file.admission.createdBy]))
      throw new FinancialAttachmentAccessError();

    const last = await proofs.latest(transactionId), saved = last && directEvidenceRecorded.parse(last.after);
    const downloaded = await proofs.downloaded(actorId, receiptId, transactionId, sha256, file.version);
    const active = saved?.state === "VERIFIED" && last?.current;
    const view = directEvidenceView.parse({ previous: last?.id ?? null, downloaded, verifiedHere: !!active && last?.receiptId === receiptId,
      state: active ? "VERIFIED" : saved?.state === "VERIFIED" ? "REPLACED" : saved?.state ?? "OPEN" });
    if (command.operation === "REVIEW") { await recheck(); return view; }
    if (!downloaded) throw new FinancialAttachmentAccessError();
    if (command.operation === "VERIFY" && (command.paymentReference !== row.paymentReference ||
      command.currency !== row.currency || !amount.equals(Money.of(command.amount, row.currency)))) throw new FinancialAttachmentConflictError();
    const state = command.operation === "VERIFY" ? "VERIFIED" : "WITHDRAWN";
    const reason = command.operation === "VERIFY" ? "OTA_DIRECT_RECIPIENT_AND_PAYMENT_CONFIRMED" : command.reason;
    if (last && saved?.commandId === command.commandId) {
      if (last.actorId !== actorId || last.receiptId !== receiptId || saved.previous !== command.previous ||
          saved.state !== state || last.reason !== reason) throw new FinancialAttachmentConflictError();
      await recheck();
      return view;
    }
    if (view.previous !== command.previous || (state === "WITHDRAWN" ? !view.verifiedHere : active) ||
        !await proofs.lockReceipt(sha256, transactionId)) throw new FinancialAttachmentConflictError();
    const after = directEvidenceRecorded.parse({ commandId: command.commandId, previous: command.previous,
      sequence: (saved?.sequence ?? 0) + 1, transactionId, payoutId: row.id, sha256, version: file.version, state,
      methodSnapshotHash: row.methodSnapshotHash, policyFingerprint: jsonbFingerprint(row.policySnapshot) });
    await recheck();
    await writeAuditEvent(tx, { organizationId: org, actorId, requestId: deps.requestId ?? randomUUID(), action: directEvidenceAction,
      resourceId: receiptId, resourceType: "financial_attachment", propertyScopeId: row.propertyId,
      occurredAt: await finance.clock(), after, reason });
    const current = await proofs.latest(transactionId);
    if (!current || directEvidenceRecorded.parse(current.after).commandId !== command.commandId) throw new FinancialAttachmentConflictError();
    await recheck();
    return directEvidenceView.parse({ state, previous: current.id, downloaded, verifiedHere: state === "VERIFIED" });
  });
}
