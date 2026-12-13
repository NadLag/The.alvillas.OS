import { createHash, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { expect } from "@playwright/test";
import { matchBankStatement, reviewBankReconciliation } from "@/modules/finance/application/bank-reconciliation-service";
import { importBankStatement, reviewBankStatement } from "@/modules/finance/application/bank-statement-import";
import { bankReconciliationResultSchema } from "@/modules/finance/domain/bank-reconciliation-command";
import { FinanceRepository } from "@/modules/finance/infrastructure/finance-repository";
import type { AccountActorContext } from "@/platform/authz/session-context";
import { bankStatementPolicySchema } from "@/platform/config/bank-statement-policy";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { withTenant } from "@/platform/db/tenant";

export async function verifyAcquiredBookingBank(db: PrismaClient, actor: AccountActorContext, settlementId: string, expenseId: string) {
  const { organizationId } = actor;
  const source = await withTenant(db, organizationId, async tx => {
    const expense = await tx.expense.findUniqueOrThrow({ where: { id: expenseId } });
    if (expense.state !== "POSTED" || !expense.transactionId) throw new Error("The original approved repair must be posted");
    const receipt = (await new FinanceRepository(tx, organizationId).findPostingTransactionsForAirbnbSettlement(settlementId))
      .flatMap(transaction => transaction.postings).find(posting => posting.bucket === "OTA_RECEIPT");
    if (!receipt) throw new Error("The original OTA receipt must be posted");
    const repair = await tx.posting.findFirstOrThrow({ where: { organizationId, transactionId: expense.transactionId, bucket: "EXPENSE_PAYMENT" } });
    const accounts = await tx.ledgerAccount.findMany({ where: { organizationId, id: { in: [receipt.ledgerAccountId, repair.ledgerAccountId] } } });
    expect(accounts).toHaveLength(2);
    const policy = bankStatementPolicySchema.parse({ source: "ORIGINAL_BANK_STATEMENT", accounts: accounts.map(account => ({ account_code: account.code,
      bank_id: "synthetic-acquisition-bank", branch_id: null, account_id: `synthetic-${account.id}`, account_type: "CHECKING", currency: "MAD", ofx: true,
      csv: { delimiter: ";", dateFormat: "YYYY-MM-DD", decimalSeparator: ".", groupingSeparator: "", columns: { postedDate: "date", transactionId: "id",
        reference: "reference", description: "description", currency: "currency", amount: "amount" } } })), encoding: "UTF-8", max_bytes: 1000000, max_rows: 5000,
      matching: { date_window_days: 0, amount_tolerance: "0.01", reference: "NONE", admission: "EXPLICIT_REVIEW", ledger_effect: "NONE" },
      source_corrections: "APPEND_AND_REOPEN_REVIEW", duplicate_csv_without_id: "RETAIN_EVERY_ROW" });
    // A preceding bank import in this browser shard can have a newer effective
    // policy than the historical booking. Admission resolves at the bank clock.
    const rules = new ConfigRuleRepository(tx, organizationId);
    const now = await new FinanceRepository(tx, organizationId).clock();
    const applied = await rules.createVersion({ key: "finance.bank_statements", scopeType: "organization", effectiveFrom: now,
      createdBy: actor.actorId, value: policy, reason: "Configure statement fields for the original synthetic receipt and repair bank accounts" });
    const current = await rules.resolve({ key: "finance.bank_statements", scopes: [{scopeType:"organization",scopeId:null}], asOf: now });
    expect(current?.id).toBe(applied.id);
    expect(current?.value).toEqual(policy);
    return { receipt, repair };
  });
  const objects = new Map<string, Uint8Array>();
  const origin = "https://golden-bank-storage.example.test";
  const objectUrl = ({ key }: { key: string }) => Promise.resolve({ url: `${origin}/${encodeURIComponent(key)}` });
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    expect(url.origin).toBe(origin);
    const key = decodeURIComponent(url.pathname.slice(1));
    if (init?.method === "PUT") {
      expect(new Headers(init.headers).get("If-None-Match")).toBe("*");
      if (objects.has(key)) return new Response(null, { status: 412 });
      objects.set(key, new Uint8Array(await new Response(init.body).arrayBuffer()));
      return new Response(null, { status: 200 });
    }
    const bytes = objects.get(key);
    return bytes ? new Response(new Uint8Array(bytes), { status: 200 }) : new Response(null, { status: 404 });
  };
  const deps = { db, requestId: randomUUID(), storage: { createSignedUploadUrl: objectUrl, createSignedDownloadUrl: objectUrl }, transport };
  const match = async (posting: typeof source.receipt, expected: string, actual: string, varianceAction: string | null) => {
    const journal = await withTenant(db, organizationId, tx => tx.financialTransaction.findUniqueOrThrow({ where: { id: posting.transactionId } }));
    const reference = `acquisition-${posting.id}`;
    const bytes = new TextEncoder().encode(`Date;ID;Reference;Description;Amount;Currency\n${journal.occurredAt.toISOString().slice(0, 10)};${reference};${reference};Original synthetic bank line;${actual};MAD`);
    const input = { accountId: posting.ledgerAccountId, format: "CSV", fileSha256: createHash("sha256").update(bytes).digest("hex"), fileSize: bytes.byteLength };
    const checked = await reviewBankStatement(actor, input, bytes, deps);
    const command = { ...input, reviewFingerprint: checked.reviewFingerprint, idempotencyKey: randomUUID(), reason: "Admit the signed-in synthetic statement with its exact source hash" };
    const imported = await importBankStatement(actor, command, bytes, deps);
    expect(imported.state).toBe("IMPORTED");
    expect(await importBankStatement(actor, command, bytes, deps)).toEqual(imported);
    const line = await withTenant(db, organizationId, tx => tx.bankStatementLine.findFirstOrThrow({ where: { organizationId, ledgerAccountId: posting.ledgerAccountId, externalId: reference } }));
    const draft = { action: "MATCH", accountId: posting.ledgerAccountId, currency: "MAD", expected: [{ id: posting.id, amount: expected.replace(/^-/, "") }],
      actual: [{ id: line.id, amount: actual.replace(/^-/, "") }], reason: "Review the actual bank line against its original posting", varianceAction };
    const preview = await reviewBankReconciliation(actor, draft, deps);
    const admission = { ...draft, reviewFingerprint: preview.reviewFingerprint, idempotencyKey: randomUUID() };
    const result = bankReconciliationResultSchema.parse(await matchBankStatement(actor, admission, deps));
    expect((await matchBankStatement(actor, admission, deps)).id).toBe(result.id);
    expect(result).toMatchObject({ state: varianceAction ? "OPEN_VARIANCE" : "MATCHED", plan: { expected, actual } });
    await withTenant(db, organizationId, async tx => {
      expect(await tx.bankReconciliationAllocation.count({ where: { entryId: result.id } })).toBe(2);
      expect(await tx.bankStatementLine.findUniqueOrThrow({ where: { id: line.id } })).toEqual(line);
      expect(await tx.financialTransaction.findUniqueOrThrow({ where: { id: journal.id } })).toEqual(journal);
      expect(await tx.posting.findUniqueOrThrow({ where: { id: posting.id } })).toEqual(posting);
    });
    return result.plan.variance;
  };
  expect(await match(source.receipt, "5150.00", "5150.00", null)).toBe("0.00");
  expect(await match(source.repair, "-500.25", "-500.24", "Investigate one cent on the original repair charge")).toBe("0.01");
  expect(objects.size).toBe(2);
}
