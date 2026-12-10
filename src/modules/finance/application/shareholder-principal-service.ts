import { randomUUID } from "node:crypto";
import { z } from "zod";
import { calendarDateAt } from "@/i18n/format";
import { writeAuditEvent } from "@/platform/audit/audit-writer";
import type { CurrentAuthorityCheck } from "@/platform/authz/current-authority";
import { bankStatementPolicyKey, bankStatementPolicySchema } from "@/platform/config/bank-statement-policy";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { advisoryTransactionLock } from "@/platform/db/advisory-lock-repository";
import { prisma } from "@/platform/db/client";
import { withTenant, type TenantTransaction, type TenantTransactionRunner } from "@/platform/db/tenant";
import { commandFingerprint } from "@/platform/http/command-fingerprint";
import { businessPersonalTransferPolicyKey, businessPersonalTransferPolicySchema, shareholderPrincipalBucket,
  shareholderPrincipalApprovalSource, shareholderPrincipalJournalSource } from "@/platform/ledger/business-personal-transfer-policy";
import { Money } from "@/platform/money/money";
import { bankStatementBankIdentity } from "@/modules/finance/domain/bank-statement-import";
import { ShareholderPrincipalConflict, shareholderPrincipalPostings } from "../domain/shareholder-principal";
import { BankReconciliationRepository } from "@/modules/finance/infrastructure/bank-reconciliation-repository";
import { FinanceRepository } from "@/modules/finance/infrastructure/finance-repository";
import { ShareholderPrincipalRepository } from "../infrastructure/shareholder-principal-repository";
import { matchBankStatement, reviewBankReconciliation } from "@/modules/finance/application/bank-reconciliation-service";
import { recheckFinanceAuthorization, type FinanceActorContext } from "@/modules/finance/application/finance-access";

const reviewInput = z.strictObject({
  category: z.string().trim().min(1).max(80),
  bankLineId: z.uuid(),
  reason: z.string().trim().min(8).max(2000),
  reversesBankLineId: z.uuid().nullable()
});
const approvalInput = reviewInput.extend({ reviewFingerprint: z.string().regex(/^[0-9a-f]{64}$/u) });
const reconcileReceipt = z.object({ reviewFingerprint: z.string().regex(/^[0-9a-f]{64}$/u) });
const postingDimensions = z.record(z.string(), z.unknown());
const scopes = [{ scopeType: "organization", scopeId: null }];
const commandKey = (lineId: string) => `shareholder-principal:${lineId}`;
const timezone = "Africa/Casablanca";
type Deps = { db?: TenantTransactionRunner; requestId?: string };

export class ShareholderPrincipalAccessError extends Error {
  constructor() { super("shareholder_principal_unavailable"); }
}

function authority(ctx: FinanceActorContext, tx: TenantTransaction, now: Date, posting: boolean, accountId?: string,
  agreement?: { id: string; shareholderId: string }) {
  const transaction = { organizationId: ctx.organizationId, type: "financial_transaction", dataClass: "financial" } as const;
  const checks: CurrentAuthorityCheck[] = [{ action: "view", resource: transaction, organizationOnly: true }];
  if (posting) checks.push({ action: "create", resource: transaction, organizationOnly: true },
    { action: "approve", resource: transaction, organizationOnly: true }, { action: "reconcile", resource: transaction, organizationOnly: true });
  if (accountId) {
    const bank = { ...transaction, type: "bank_statement", id: accountId, financialRecordId: accountId } as const;
    checks.push({ action: "view", resource: bank, unconditional: true });
    if (posting) checks.push({ action: "reconcile", resource: bank, unconditional: true });
  }
  if (agreement) checks.push(
    { action: "view", resource: { ...transaction, type: "document", id: agreement.id }, unconditional: true },
    { action: "view", resource: { ...transaction, type: "document", id: agreement.id, dataClass: "sensitive" }, unconditional: true },
    { action: "view", resource: { ...transaction, type: "team_member", id: agreement.shareholderId, dataClass: "personal" }, organizationOnly: true },
    { action: "view", resource: { ...transaction, type: "staff_document", id: agreement.shareholderId, dataClass: "sensitive" }, organizationOnly: true },
    { action: "view", resource: { ...transaction, type: "staff_compensation", id: agreement.shareholderId }, organizationOnly: true }
  );
  return recheckFinanceAuthorization(ctx, tx, now, checks, new ShareholderPrincipalAccessError());
}

async function prepare(ctx: FinanceActorContext, tx: TenantTransaction, input: z.infer<typeof reviewInput>, posting: boolean) {
  const org = ctx.organizationId;
  const finance = new FinanceRepository(tx, org);
  const now = await finance.clock();
  await authority(ctx, tx, now, posting);
  const sources = new ShareholderPrincipalRepository(tx, org);
  const rules = new ConfigRuleRepository(tx, org);
  await rules.lockVersion(businessPersonalTransferPolicyKey, "organization");
  await rules.lockVersion(bankStatementPolicyKey, "organization");
  const rule = await rules.resolve({ key: businessPersonalTransferPolicyKey, scopes, asOf: now });
  const policy = businessPersonalTransferPolicySchema.safeParse(rule?.value);
  const mapping = policy.success ? policy.data.categories.find(row => row.category === input.category) : undefined;
  if (!rule?.createdBy || !mapping?.principal) throw new ShareholderPrincipalConflict();
  const binding = mapping.principal;
  const accounts = await sources.accountCodes(mapping.cash_account_code, mapping.company_account_code);
  const bank = accounts.find(row => row.code === mapping.cash_account_code);
  const liability = accounts.find(row => row.code === mapping.company_account_code);
  if (!bank || !liability) throw new ShareholderPrincipalConflict();
  const agreementSource = { id: binding.agreement_document_id, shareholderId: binding.shareholder_person_id };
  await authority(ctx, tx, now, posting, bank.id, agreementSource);

  await advisoryTransactionLock(tx, `${org}:shareholder-principal:${binding.shareholder_person_id}`);
  await advisoryTransactionLock(tx, `${org}:shareholder-liability:${liability.id}`);
  await advisoryTransactionLock(tx, `${org}:shareholder-bank-line:${input.bankLineId}`);
  if (posting) await sources.lockAgreement(binding.agreement_document_id);
  const line = await sources.bankLine(input.bankLineId);
  const agreement = await sources.agreement(binding.agreement_document_id, binding.shareholder_person_id);
  const bankRule = await rules.resolve({ key: bankStatementPolicyKey, scopes, asOf: now });
  const bankPolicy = bankStatementPolicySchema.safeParse(bankRule?.value);
  const bankBinding = bankPolicy.success ? bankPolicy.data.accounts.find(row => row.account_code === bank.code && row.currency === binding.currency) : undefined;
  if (!agreement || !bankBinding || !line?.postedOn || !line.amount || line.ledgerAccountId !== bank.id || line.currency !== binding.currency ||
      line.bankIdentityHash !== bankStatementBankIdentity(bankBinding) || !await sources.currentBankLine(line.id)) throw new ShareholderPrincipalConflict();
  if (posting && line.originalImport.admission.actorId === ctx.actorId) throw new ShareholderPrincipalAccessError();

  const postedOn = line.postedOn.toISOString().slice(0, 10);
  if (postedOn > calendarDateAt(now, timezone) || postedOn < calendarDateAt(rule.effectiveFrom, timezone)) throw new ShareholderPrincipalConflict();
  const date = new Date(postedOn + "T12:00:00Z");
  const amount = Money.of(line.amount.toFixed(2), binding.currency);
  const prior = input.reversesBankLineId ? await sources.journal(commandKey(input.reversesBankLineId)) : null;
  if (input.reversesBankLineId) {
    const oldBank = prior?.postings.find(row => row.ledgerAccountId === bank.id);
    const oldLiability = prior?.postings.find(row => row.ledgerAccountId === liability.id);
    const retained = shareholderPrincipalApprovalSource.safeParse(prior && (await sources.approval(prior.id))?.after);
    const previousAmount = amount.amount.isNegative() ? Money.zero(bankBinding.currency).subtract(amount) : amount;
    if (!prior || prior.reversesTransactionId || prior.reversedByTransactions.length || date < prior.occurredAt ||
        oldBank?.bucket !== shareholderPrincipalBucket || oldLiability?.bucket !== shareholderPrincipalBucket ||
        oldBank.side !== (amount.amount.isNegative() ? "DEBIT" : "CREDIT") || !oldBank.amount.eq(previousAmount.toJSON().amount) ||
        !retained.success || retained.data.shareholderPersonId !== binding.shareholder_person_id ||
        retained.data.bankLineId !== input.reversesBankLineId) throw new ShareholderPrincipalConflict();
  }

  const principal = await sources.availablePrincipal(liability.id, binding.shareholder_person_id, date);
  const lines = shareholderPrincipalPostings({ bankAccountId: bank.id, liabilityAccountId: liability.id,
    shareholderPersonId: binding.shareholder_person_id, bankLineId: line.id, policyRuleId: rule.id,
    agreementDocumentId: agreement.id, signedBankAmount: amount, availablePrincipal: principal });
  const reviewFingerprint = commandFingerprint({ input, ruleId: rule.id, ruleVersion: rule.version, bankRuleId: bankRule?.id, account: bank.id,
    liability: liability.id, agreementRevision: String(agreement.revision), agreementVersion: agreement.versions[0],
    lineHash: line.factHash, fileSha256: line.originalImport.admission.fileSha256,
    originalJournal: prior?.id ?? null, principal: principal.toJSON(), signedAmount: amount.toJSON() });
  return { sources, bank, line, lines, date, ruleId: rule.id, agreement, agreementSource, prior, reviewFingerprint, principal, postedOn };
}

export async function readShareholderPrincipalWorkspace(ctx: FinanceActorContext, category: string | undefined, deps: Deps = {}) {
  return withTenant(deps.db ?? prisma, ctx.organizationId, async tx => {
    const org = ctx.organizationId;
    const now = await new FinanceRepository(tx, org).clock();
    await authority(ctx, tx, now, true);
    const rules = new ConfigRuleRepository(tx, org);
    const rule = await rules.resolve({ key: businessPersonalTransferPolicyKey, scopes, asOf: now });
    const policy = businessPersonalTransferPolicySchema.safeParse(rule?.value);
    const mappings = rule?.createdBy && policy.success ? policy.data.categories.filter(mapping => mapping.principal) : [];
    const categories = mappings.map(mapping => mapping.category);
    const selection = mappings.find(mapping => mapping.category === category);
    if (!rule || !selection?.principal) return { categories, selected: null };

    const repository = new ShareholderPrincipalRepository(tx, org);
    const accounts = await repository.accountCodes(selection.cash_account_code, selection.company_account_code);
    const bank = accounts.find(account => account.code === selection.cash_account_code);
    const liability = accounts.find(account => account.code === selection.company_account_code);
    if (!bank || !liability) return { categories, selected: null };
    await authority(ctx, tx, now, true, bank.id, { id: selection.principal.agreement_document_id, shareholderId: selection.principal.shareholder_person_id });
    const bankRule = await rules.resolve({ key: bankStatementPolicyKey, scopes, asOf: now });
    const bankPolicy = bankStatementPolicySchema.safeParse(bankRule?.value);
    const binding = bankPolicy.success ? bankPolicy.data.accounts.find(row => row.account_code === bank.code && row.currency === selection.principal?.currency) : undefined;
    if (!binding) return { categories, selected: null };
    const today = calendarDateAt(now, timezone);
    const availableBankLines = repository.bankLines(bank.id, bankStatementBankIdentity(binding), ctx.actorId,
      calendarDateAt(rule.effectiveFrom, timezone), today);
    const [bankLines, originals, principal] = await Promise.all([availableBankLines, repository.originalJournals(liability.id),
      repository.availablePrincipal(liability.id, selection.principal.shareholder_person_id, new Date(`${today}T12:00:00Z`))]);
    return { categories, selected: { category: selection.category, balance: principal.toJSON(),
      bankLines: bankLines.map(line => ({ id: line.id, reference: line.externalId,
        amount: line.amount.toFixed(2), postedOn: line.postedOn.toISOString().slice(0, 10) })),
      originals: originals.flatMap(row => {
        const source = shareholderPrincipalJournalSource.safeParse(row.dimensions);
        return source.success && source.data.shareholder_person_id === selection.principal?.shareholder_person_id
          ? [{ id: source.data.bank_statement_line_id, amount: row.amount.toFixed(2), side: row.side,
            postedOn: calendarDateAt(row.transaction.occurredAt, timezone) }] : [];
      }) } };
  });
}

export async function reviewShareholderPrincipal(ctx: FinanceActorContext, raw: unknown, deps: Deps = {}) {
  const input = reviewInput.parse(raw);
  return withTenant(deps.db ?? prisma, ctx.organizationId, async tx => {
    const reviewed = await prepare(ctx, tx, input, false);
    return { reviewFingerprint: reviewed.reviewFingerprint, availablePrincipal: reviewed.principal.toJSON(), effectiveOn: reviewed.postedOn,
      amount: reviewed.lines[0].amount.toJSON(), direction: reviewed.lines[0].side === "DEBIT" ? "TO_BUSINESS" : "TO_PERSONAL" };
  });
}

export async function approveShareholderPrincipal(ctx: FinanceActorContext, raw: unknown, deps: Deps = {}) {
  const { reviewFingerprint, ...input } = approvalInput.parse(raw);
  const organizationId = ctx.organizationId;
  const requestId = deps.requestId ?? randomUUID();
  const fingerprint = commandFingerprint({ ...input, reviewFingerprint });
  return withTenant(deps.db ?? prisma, organizationId, async tx => {
    const finance = new FinanceRepository(tx, organizationId);
    const sources = new ShareholderPrincipalRepository(tx, organizationId);
    await authority(ctx, tx, await finance.clock(), true);
    await advisoryTransactionLock(tx, `${organizationId}:shareholder-principal-command:${input.bankLineId}`);
    const previous = await sources.journal(commandKey(input.bankLineId));
    if (previous) {
      const approval = await sources.approval(previous.id);
      const retained = shareholderPrincipalApprovalSource.safeParse(approval?.after);
      const line = await sources.bankLine(input.bankLineId);
      if (!line || previous.createdBy !== ctx.actorId || approval?.actorId !== ctx.actorId || !retained.success || retained.data.commandFingerprint !== fingerprint) {
        throw new ShareholderPrincipalConflict();
      }
      await authority(ctx, tx, await finance.clock(), true, line.ledgerAccountId, {
        id: retained.data.agreementDocumentId, shareholderId: retained.data.shareholderPersonId
      });
      return { transactionId: previous.id, idempotent: true };
    }

    const prepared = await prepare(ctx, tx, input, true);
    if (prepared.reviewFingerprint !== reviewFingerprint) throw new ShareholderPrincipalConflict();
    const recheck = (at: Date) => authority(ctx, tx, at, true, prepared.bank.id, prepared.agreementSource);
    const journal = await finance.createFinancialTransaction({
      reference: `SHAREHOLDER:${input.bankLineId}`, description: "Shareholder principal", occurredAt: prepared.date, createdBy: ctx.actorId,
      idempotencyKey: commandKey(input.bankLineId), reversesTransactionId: prepared.prior?.id, recheckAuthorization: recheck,
      postings: prepared.lines.map(posting => {
        if (!prepared.prior) return posting;
        const original = prepared.prior.postings.find(line => line.ledgerAccountId === posting.ledgerAccountId);
        return { ...posting, dimensions: postingDimensions.parse(original?.dimensions) };
      })
    });
    if (prepared.prior) {
      await writeAuditEvent(tx, { organizationId, actorId: ctx.actorId, action: "finance.shareholder_principal.reversed",
        resourceType: "financial_transaction", resourceId: prepared.prior.id, reason: input.reason, requestId, occurredAt: await finance.clock(),
        after: { transactionId: prepared.prior.id, reversalTransactionId: journal.id, bankLineId: prepared.line.id } });
    }
    await prepared.sources.sealJournal();
    const bankPosting = journal.postings.find(posting => posting.ledgerAccountId === prepared.bank.id);
    if (!bankPosting) throw new ShareholderPrincipalConflict();
    const amount = prepared.lines[0].amount.toJSON().amount;
    const reconciliation = { action: "MATCH", accountId: prepared.bank.id, currency: prepared.line.currency, reason: input.reason, varianceAction: null,
      expected: [{ id: bankPosting.id, amount }], actual: [{ id: prepared.line.id, amount }] };
    const nested: TenantTransactionRunner = { $transaction: work => work(tx) };
    const result = reconcileReceipt.parse(await reviewBankReconciliation(ctx, reconciliation, { db: nested, requestId }));
    await matchBankStatement(ctx, { ...reconciliation, ...result, idempotencyKey: prepared.line.id }, { db: nested, requestId });
    const match = await new BankReconciliationRepository(tx, organizationId).request(ctx.actorId, prepared.line.id);
    if (!match || !z.object({ variance: z.literal("0.00") }).safeParse(match.snapshot).success) throw new ShareholderPrincipalConflict();
    await writeAuditEvent(tx, { organizationId, actorId: ctx.actorId, action: "finance.shareholder_principal.approved", resourceType: "financial_transaction",
      resourceId: journal.id, reason: input.reason, requestId, occurredAt: await finance.clock(), after: {
        policyRuleId: prepared.ruleId, bankLineId: prepared.line.id, agreementDocumentId: prepared.agreement.id,
        shareholderPersonId: prepared.agreementSource.shareholderId, commandFingerprint: fingerprint,
        bankReconciliationId: match.id, reversalOf: prepared.prior?.id ?? null
      } });
    await recheck(await finance.clock());
    return { transactionId: journal.id, idempotent: false };
  });
}
