import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { z } from "zod";
import { authContextForAccount } from "@/platform/authz/account-context";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { withTenant } from "@/platform/db/tenant";
import { businessPersonalTransferPolicyKey, shareholderPrincipalAccountType, shareholderPrincipalBucket,
  type businessPersonalTransferPolicySchema } from "@/platform/ledger/business-personal-transfer-policy";
import { approveShareholderPrincipal, readShareholderPrincipalWorkspace, reviewShareholderPrincipal, ShareholderPrincipalAccessError } from "@/modules/finance/application/shareholder-principal-service";
import { ShareholderPrincipalConflict } from "@/modules/finance/domain/shareholder-principal";
import { DocumentObjectStore } from "@/modules/documents/infrastructure/document-object-store";
import { admitDocumentUpload, reviewDocumentUpload, uploadDocumentBytes } from "@/modules/documents/application/document-archive";
import { documentArchivePolicyKey } from "@/modules/documents/domain/document-policy";
import { HouseholdRepository } from "@/modules/personal/infrastructure/household-repository";
import { PersonalTransferRepository } from "@/modules/personal/infrastructure/personal-transfer-repository";
import { actualBankReconciliationFixture } from "./support/bank-reconciliation-fixture";
import { provisionIntegrationRole } from "./support/database-role";

let admin: PrismaClient;
let db: PrismaClient;
beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "");
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost" ||
      !(url.pathname.startsWith("/alvillas_automation_") || process.env.GITHUB_ACTIONS === "true" && url.pathname === "/alvillas_os")) {
    throw new Error("Use the migrated isolated synthetic PostgreSQL database");
  }
  admin = new PrismaClient({ datasourceUrl: url.href });
  await provisionIntegrationRole(admin, "alvillas_ops_tests");
  url.username = url.password = "alvillas_ops_tests";
  db = new PrismaClient({ datasourceUrl: url.href });
});
afterAll(async () => { await Promise.all([admin?.$disconnect(), db?.$disconnect()]); });

const required = ["bank_statement:view", "bank_statement:reconcile", "financial_transaction:view", "financial_transaction:create",
  "financial_transaction:approve", "financial_transaction:reconcile", "document:view", "document:create", "document:export", "team_member:view", "team_member:export",
  "staff_document:view", "staff_document:export", "staff_compensation:view"];

function privateAgreementStore() {
  const contents = new Map<string, Uint8Array>();
  const location = "https://principal-fixture.example.test/";
  const transport: typeof fetch = async (request, init) => {
    const url = new URL(typeof request === "string" ? request : request instanceof URL ? request.href : request.url);
    if (url.origin !== new URL(location).origin) throw new Error("Test transport must remain isolated");
    if (init?.method === "PUT") {
      if (contents.has(url.pathname)) return new Response(null, { status: 412 });
      contents.set(url.pathname, new Uint8Array(await new Response(init.body).arrayBuffer()));
      return new Response(null, { status: 200 });
    }
    const data = contents.get(url.pathname);
    return data ? new Response(new Uint8Array(data)) : new Response(null, { status: 404 });
  };
  return new DocumentObjectStore({ createSignedUploadUrl: ({ key }) => Promise.resolve({ url: location + key }),
    createSignedDownloadUrl: ({ key }) => Promise.resolve({ url: location + key }) }, transport,
  { NODE_ENV: "test", ENCRYPTION_KEYS: "shareholder-fixture:" + randomBytes(32).toString("base64") });
}

describe("native shareholder principal approval and bank reconciliation", () => {
  it("retains original bank evidence, separates shareholder balances, refuses overpayment and seals reversals", async () => {
    const fixture = await actualBankReconciliationFixture(db, admin, ["1000.07", "-250.04", "-750.04", "250.04", "25.08", "-25.09"]);
    const organizationId = fixture.org;
    const category = "shareholder_principal_mad";
    const secondCategory = "second_shareholder_principal_mad";
    const { approver, approverPerson, mappings } = await withTenant(db, organizationId, async tx => {
      const approverPerson = await tx.person.create({ data: { organizationId, displayName: "Synthetic independent principal approver" } });
      const approver = await tx.userAccount.create({ data: { organizationId, personId: approverPerson.id } });
      const role = await tx.role.create({ data: { organizationId, key: "synthetic_principal_approver", name: "Synthetic principal approver" } });
      const permissions = await tx.permission.findMany({ where: { organizationId, key: { in: required } } });
      expect(permissions).toHaveLength(required.length);
      await tx.rolePermission.createMany({ data: permissions.map(permission => ({ organizationId, roleId: role.id, permissionId: permission.id })) });
      await tx.roleAssignment.createMany({ data: [{ userAccountId: approver.id, personId: approverPerson.id },
        { userAccountId: fixture.account.id, personId: fixture.person.id }].map(identity => ({ ...identity, organizationId, roleId: role.id,
        scopeType: "organization", validFrom: new Date("2020-01-01") })) });
      const mappings = [];
      for (const [letter, key] of [["A", category], ["B", secondCategory]]) {
        const shareholder = await tx.person.create({ data: { organizationId, displayName: `Synthetic shareholder ${letter}` } });
        const liability = await tx.ledgerAccount.create({ data: { organizationId, code: `SYNTHETIC_SHAREHOLDER_4463_${letter}`,
          name: `Synthetic principal liability ${letter}`, accountType: shareholderPrincipalAccountType, normalSide: "CREDIT" } });
        mappings.push({ category: key, shareholder, liability });
      }
      await new ConfigRuleRepository(tx, organizationId).createVersion({ key: documentArchivePolicyKey, scopeType: "organization",
        createdBy: approver.id, effectiveFrom: new Date("2020-01-01"), reason: "Authorize the synthetic shareholder agreement archive",
        value: { source: "NATIVE_DOCUMENT_ARCHIVE", encryption: "APP_MANAGED_AEAD", history: "APPEND_ONLY", downloads: "AUTHORIZED_SERVER_PROXY",
          types: [{ key: "shareholder_agreement", labels: { en: "Shareholder agreement", fr: "Convention d’associé", ar: "اتفاقية الشريك" },
            sources: ["PERSON"], privacy: ["sensitive","financial"], content_types: ["application/pdf"], max_bytes: 20000 }],
          upload_admission: { window_seconds: 3600, max_requests: 10 }, storage_url_seconds: 30 } });
      return { approver, approverPerson, mappings };
    });
    const actor = { organizationId, actorId: approver.id, personId: approverPerson.id,
      authContext: await authContextForAccount(organizationId, approver.id, { db }) };
    const household = new HouseholdRepository(db);
    const householdActor = { organizationId, accountId: approver.id };
    const householdId = await household.provision(householdActor, "Synthetic approved shareholder household", "Synthetic transfer steward");
    const categories: z.input<typeof businessPersonalTransferPolicySchema>["categories"] = [];
    const objects = privateAgreementStore();
    for (const { category, shareholder, liability } of mappings) {
      const bytes = Buffer.from(`%PDF-1.7\nSynthetic signed principal agreement for ${shareholder.displayName}\n%%EOF\n`);
      const document = { documentId: null, source: { kind: "PERSON", id: shareholder.id }, typeKey: "shareholder_agreement", kind: "FILE", locale: "en",
        title: `Synthetic agreement for ${shareholder.displayName}`, fileName: "shareholder-agreement.pdf", contentType: "application/pdf", fileSize: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"), supersedesId: null, effectiveFrom: null, templateKey: null };
      const reviewedDocument = await reviewDocumentUpload(actor, document, { db });
      const admission = await admitDocumentUpload(actor, { ...document, reviewFingerprint: reviewedDocument.reviewFingerprint,
        idempotencyKey: randomUUID(), reason: "Retain the exact signed synthetic shareholder agreement" }, { db });
      const uploaded = await uploadDocumentBytes(actor, { admissionId: admission.id }, bytes, { db, objects });
      expect(uploaded.version).toBeDefined();
      categories.push({ category, cash_account_code: fixture.banks.receipt.code, company_account_code: liability.code,
        principal: { shareholder_person_id: shareholder.id, household_id: householdId, agreement_document_id: uploaded.documentId, currency: "MAD" } });
    }
    await withTenant(db, organizationId, tx => new ConfigRuleRepository(tx, organizationId).createVersion({ key: businessPersonalTransferPolicyKey,
      scopeType: "organization", createdBy: approver.id, effectiveFrom: new Date("2020-01-01"), reason: "Approve synthetic separate MAD shareholder principal",
      value: { approval_reference: "SYNTHETIC-ACCOUNTING-APPROVAL", categories } }));

    const [advance, repayment, overpayment, reversal, secondAdvance, secondOverpayment] = fixture.lines;
    const input = (bankLineId: string, reversesBankLineId: string | null = null) => ({ category, bankLineId, reversesBankLineId,
      reason: "Retain original synthetic statement and approved principal" });
    const reviewed = async (draft: ReturnType<typeof input>) => ({ ...draft, reviewFingerprint: (await reviewShareholderPrincipal(actor, draft, { db })).reviewFingerprint });
    const firstCommand = await reviewed(input(advance.id));
    const importer = { ...fixture.ctx, authContext: await authContextForAccount(organizationId, fixture.account.id, { db }) };
    expect((await readShareholderPrincipalWorkspace(importer, category, { db })).selected?.bankLines).toEqual([]);
    const workspace = (mapping = category) => readShareholderPrincipalWorkspace(actor, mapping, { db });
    expect((await workspace()).selected?.bankLines.map(line => line.id)).toContain(advance.id);
    await expect(approveShareholderPrincipal(importer, firstCommand, { db })).rejects.toBeInstanceOf(ShareholderPrincipalAccessError);
    const approvals = await Promise.all([approveShareholderPrincipal(actor, firstCommand, { db }), approveShareholderPrincipal(actor, firstCommand, { db })]);
    const first = approvals[0];
    expect(approvals.map(result => result.transactionId)).toEqual([first.transactionId, first.transactionId]);
    expect(approvals.map(result => result.idempotent).sort()).toEqual([false, true]);
    expect(await approveShareholderPrincipal(actor, firstCommand, { db })).toEqual({ transactionId: first.transactionId, idempotent: true });
    const afterAdvance = (await workspace()).selected;
    expect(afterAdvance?.bankLines.map(line => line.id)).not.toContain(advance.id);
    expect(afterAdvance?.originals.map(line => line.id)).toEqual([advance.id]);
    expect(afterAdvance?.balance).toEqual({ currency: "MAD", amount: "1000.07" });
    const confirm = (businessTransactionId: string, bankLine: typeof advance, direction: "TO_BUSINESS" | "TO_PERSONAL") =>
      household.scoped(householdActor, householdId, async scope => {
        const transfers = new PersonalTransferRepository(scope);
        const amount = bankLine.amount!.abs().toFixed(2);
        await transfers.request({ id: randomUUID(), category, currency: "MAD", amount, direction,
          effectiveOn: bankLine.postedOn!.toISOString().slice(0, 10) });
        const [request] = (await transfers.list()).items;
        await transfers.confirm({ id: request.id, businessTransactionId });
      });
    await confirm(first.transactionId, advance, "TO_BUSINESS");
    const paid = await approveShareholderPrincipal(actor, await reviewed(input(repayment.id)), { db });
    await confirm(paid.transactionId, repayment, "TO_PERSONAL");
    const other = await approveShareholderPrincipal(actor, await reviewed({ ...input(secondAdvance.id), category: secondCategory }), { db });
    const otherWorkspace = (await workspace(secondCategory)).selected;
    expect(otherWorkspace?.balance).toEqual({ currency: "MAD", amount: "25.08" });
    expect(otherWorkspace?.originals.map(line => line.id)).toEqual([secondAdvance.id]);
    expect((await workspace()).selected?.balance).toEqual({ currency: "MAD", amount: "750.03" });
    await expect(reviewShareholderPrincipal(actor, { ...input(secondOverpayment.id), category: secondCategory }, { db })).rejects.toBeInstanceOf(ShareholderPrincipalConflict);
    await expect(reviewShareholderPrincipal(actor, input(overpayment.id), { db })).rejects.toBeInstanceOf(ShareholderPrincipalConflict);
    const reversed = await approveShareholderPrincipal(actor, await reviewed(input(reversal.id, repayment.id)), { db });
    await confirm(reversed.transactionId, reversal, "TO_BUSINESS");
    const afterReversal = (await workspace()).selected;
    expect(afterReversal?.bankLines.map(line => line.id)).toEqual(expect.arrayContaining([overpayment.id, secondOverpayment.id]));
    expect(afterReversal?.bankLines).toHaveLength(2);
    expect(afterReversal?.originals.map(line => line.id)).toEqual([advance.id]);
    await household.scoped(householdActor, householdId, async scope => {
      expect(await new PersonalTransferRepository(scope).settledTotals("2026-11-01", "2026-11-30")).toEqual([{ currency: "MAD", amount: "-1000.07" }]);
    });

    await withTenant(db, organizationId, async tx => {
      const journals = await tx.financialTransaction.findMany({ where: { organizationId, id: { in: [first.transactionId, paid.transactionId, reversed.transactionId, other.transactionId] } },
        include: { postings: true } });
      expect(journals).toHaveLength(4);
      expect(journals.every(journal => journal.sealed && journal.postings.length === 2 &&
        journal.postings.every(posting => posting.bucket === shareholderPrincipalBucket))).toBe(true);
      expect(journals.find(journal => journal.id === reversed.transactionId)?.reversesTransactionId).toBe(paid.transactionId);
      expect(await tx.bankReconciliationEntry.count({ where: { organizationId, actorId: approver.id, action: "MATCH" } })).toBe(4);
      expect(await tx.auditLog.count({ where: { organizationId, actorId: approver.id, action: "finance.shareholder_principal.approved" } })).toBe(4);
      expect(await tx.bankStatementLine.count({ where: { organizationId } })).toBe(6);
    });
  });
});
