import { createHash, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";
import { calendarDateAt, formatCurrencyAmount } from "@/i18n/format";
import { authContextForAccount } from "@/platform/authz/account-context";
import { bankStatementPolicyKey, bankStatementPolicySchema } from "@/platform/config/bank-statement-policy";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { withTenant } from "@/platform/db/tenant";
import { bootstrapOrganizationId as organizationId } from "@/platform/identity/bootstrap";
import { businessPersonalTransferPolicyKey, businessPersonalTransferPolicySchema, shareholderPrincipalAccountType, shareholderPrincipalBucket } from "@/platform/ledger/business-personal-transfer-policy";
import { admitDocumentUpload, reviewDocumentUpload, uploadDocumentBytes } from "@/modules/documents/application/document-archive";
import { documentArchivePolicyKey, documentArchivePolicySchema } from "@/modules/documents/domain/document-policy";
import { FinanceRepository } from "@/modules/finance/infrastructure/finance-repository";
import { HouseholdRepository } from "@/modules/personal/infrastructure/household-repository";
import en from "../../messages/en.json" with { type: "json" };
import fr from "../../messages/fr.json" with { type: "json" };
import ar from "../../messages/ar.json" with { type: "json" };
import { completeE2EAdminMfa, e2eEmail, ensureE2EAdmin, waitForE2EAdminLoginWindow } from "./support/auth";
import { documentFixtureObjects } from "./support/document-fixture-objects";

const copy = { en, fr, ar };
const scopes = [{ scopeType: "organization", scopeId: null }];

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/en/login");
  await waitForE2EAdminLoginWindow(page, email);
  await page.getByTestId("login-email").fill(email);
  await page.getByTestId("login-password").fill(password);
  await page.getByTestId("login-submit").click();
  await completeE2EAdminMfa(page, email);
  await expect(page).toHaveURL(/\/en\/app$/u);
}

test("Shareholder approval reconciles original bank evidence and confirms the Personal transfer on mobile in EN, FR and AR", async ({ page, browser, baseURL }, info) => {
  test.setTimeout(240_000);
  const url = new URL(process.env.DATABASE_URL ?? "invalid:"), origin = new URL(baseURL ?? "invalid:");
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || !["localhost", "127.0.0.1"].includes(origin.hostname) ||
    !(url.pathname.startsWith("/alvillas_automation_") || process.env.GITHUB_ACTIONS === "true" && url.pathname === "/alvillas_os")) {
    throw Error("The shareholder exercise requires the owned browser database and loopback application");
  }
  const marker = randomUUID().slice(0, 8), category = `shareholder_${marker}`, typeKey = `agreement_${marker}`;
  const password = [randomUUID(), randomUUID()].join("-"), importerEmail = e2eEmail(`principal-import-${marker}`, info.project.name),
    approverEmail = e2eEmail(`principal-approve-${marker}`, info.project.name);
  const db = new PrismaClient(), tenant = <T>(work: Parameters<typeof withTenant<T>>[2]) => withTenant(db, organizationId, work);
  const second = await browser.newContext({ baseURL, viewport: { width: 360, height: 844 } });
  const importer = await second.newPage();
  const restore: ((rules: ConfigRuleRepository, now: Date, actorId: string) => Promise<void>)[] = [];
  let approverId: string | undefined;
  async function configure(key: string, replacement: (previous: unknown) => unknown) {
    const createdBy = approverId;
    if (!createdBy) throw Error("The independent approver must exist first");
    const receipt = await tenant(async tx => {
      const rules = new ConfigRuleRepository(tx, organizationId), now = await new FinanceRepository(tx, organizationId).clock();
      await rules.lockVersion(key, "organization", null);
      const previous = await rules.resolve({ key, scopes, asOf: now });
      const rule = await rules.createVersion({ key, scopeType: "organization", effectiveFrom: now, createdBy,
        value: replacement(previous?.value), reason: "Enable dedicated synthetic browser evidence" });
      return { previous, rule };
    });
    restore.push(async (rules, now, actorId) => {
      await rules.lockVersion(key, "organization", null);
      if ((await rules.resolve({ key, scopes, asOf: now }))?.id !== receipt.rule.id) return;
      const retirement = { effectiveFrom: now, createdBy: actorId, reason: "Retire only the temporary browser configuration" };
      if (receipt.previous) await rules.createVersion({ key, scopeType: "organization", value: receipt.previous.value, ...retirement });
      else await rules.retireVersion({ ruleId: receipt.rule.id, ...retirement });
    });
  }

  try {
    await ensureE2EAdmin(importerEmail, password);
    await ensureE2EAdmin(approverEmail, password);
    await signIn(importer, importerEmail, password);
    await signIn(page, approverEmail, password);
    await page.setViewportSize({ width: 360, height: 844 });
    const { approver, importerAccount, shareholder, bank, liability, postedOn } = await tenant(async tx => {
      const approver = await tx.userAccount.findUniqueOrThrow({ where: { organizationId_email: { organizationId, email: approverEmail } } });
      const importerAccount = await tx.userAccount.findUniqueOrThrow({ where: { organizationId_email: { organizationId, email: importerEmail } } });
      const shareholder = await tx.person.create({ data: { organizationId, displayName: `Synthetic shareholder ${marker}` } });
      const finance = new FinanceRepository(tx, organizationId), suffix = marker.toUpperCase();
      const bank = await finance.ensureLedgerAccount({ code: `P_TEST_5141_${suffix}`, name: `Synthetic 5141 ${marker}`, accountType: "ASSET_LOCATION", normalSide: "DEBIT" });
      const liability = await finance.ensureLedgerAccount({ code: `P_TEST_4463_${suffix}`, name: `Synthetic 4463 ${marker}`, accountType: shareholderPrincipalAccountType, normalSide: "CREDIT" });
      return { approver, importerAccount, shareholder, bank, liability, postedOn: calendarDateAt(await finance.clock(), "Africa/Casablanca") };
    });
    approverId = approver.id;
    await configure("finance.accounting_periods", previous => previous ?? { timezone: "Africa/Casablanca", allow_early_close: false, max_reopen_seconds: 60 });
    await configure(bankStatementPolicyKey, previous => {
      const baseline = previous ? bankStatementPolicySchema.parse(previous) : { source: "ORIGINAL_BANK_STATEMENT", accounts: [], encoding: "UTF-8", max_bytes: 1_000_000, max_rows: 5000,
        matching: { date_window_days: 0, amount_tolerance: "0.00", reference: "NONE", admission: "EXPLICIT_REVIEW", ledger_effect: "NONE" },
        source_corrections: "APPEND_AND_REOPEN_REVIEW", duplicate_csv_without_id: "RETAIN_EVERY_ROW" };
      return { ...baseline, accounts: [...baseline.accounts, { account_code: bank.code, bank_id: `test-bank-${marker}`, branch_id: null,
        account_id: `test-account-${marker}`, account_type: "CHECKING", currency: "MAD", ofx: false,
        csv: { delimiter: ";", dateFormat: "YYYY-MM-DD", decimalSeparator: ".", groupingSeparator: "", columns: {
          postedDate: "date", transactionId: "id", reference: "reference", description: "description", amount: "amount", currency: "currency" } } }] };
    });
    await configure(documentArchivePolicyKey, previous => {
      const baseline = previous ? documentArchivePolicySchema.parse(previous) : { source: "NATIVE_DOCUMENT_ARCHIVE", types: [], encryption: "APP_MANAGED_AEAD",
        history: "APPEND_ONLY", downloads: "AUTHORIZED_SERVER_PROXY", upload_admission: { window_seconds: 3600, max_requests: 10 }, storage_url_seconds: 30 };
      return { ...baseline, types: [...baseline.types, { key: typeKey, labels: { en: "Shareholder agreement", fr: "Convention d’associé", ar: "اتفاقية الشريك" },
        sources: ["PERSON"], privacy: ["sensitive", "financial"], content_types: ["text/plain"], max_bytes: 1024 }] };
    });
    const householdId = await new HouseholdRepository(db).provision({ organizationId, accountId: approver.id }, `Synthetic shareholder household ${marker}`, "Synthetic steward");
    const actor = { organizationId, actorId: approver.id, authContext: await authContextForAccount(organizationId, approver.id, { db }) };
    const bytes = Buffer.from(`Retained synthetic shareholder principal agreement ${marker}`);
    const original = { documentId: null, source: { kind: "PERSON", id: shareholder.id }, typeKey, kind: "FILE", locale: "en", title: "Synthetic principal agreement",
      fileName: "shareholder-agreement.txt", contentType: "text/plain", fileSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
      supersedesId: null, effectiveFrom: null, templateKey: null };
    const reviewed = await reviewDocumentUpload(actor, original, { db });
    const ticket = await admitDocumentUpload(actor, { ...original, reviewFingerprint: reviewed.reviewFingerprint, idempotencyKey: randomUUID(),
      reason: "Retain the synthetic agreement used for independent approval" }, { db });
    const document = await uploadDocumentBytes(actor, { admissionId: ticket.id }, bytes, { db, objects: documentFixtureObjects(origin.origin, { write: true }) });
    await configure(businessPersonalTransferPolicyKey, previous => {
      const baseline = previous ? businessPersonalTransferPolicySchema.parse(previous) : { approval_reference: `SYNTHETIC-${marker}`, categories: [] };
      return { ...baseline, categories: [...baseline.categories, { category, cash_account_code: bank.code, company_account_code: liability.code,
        principal: { shareholder_person_id: shareholder.id, household_id: householdId, agreement_document_id: document.documentId, currency: "MAD" } }] };
    });

    await importer.goto("/en/app/finance/bank-statements");
    await importer.getByTestId("bank-account-open").filter({ hasText: bank.name }).click();
    const rows = [["advance", "1000.07"], ["repayment", "-250.04"], ["overpayment", "-750.04"], ["reversal", "250.04"]];
    const chooser = importer.waitForEvent("filechooser");
    await importer.getByTestId("bank-file").click();
    await (await chooser).setFiles({ name: "synthetic-principal.csv", mimeType: "application/octet-stream", buffer: Buffer.from([
      "Date;ID;Reference;Description;Amount;Currency", ...rows.map(([key, amount]) => `${postedOn};${key};${key};Synthetic principal ${key};${amount};MAD`)
    ].join("\n")) });
    await importer.getByTestId("bank-review").click();
    await expect(importer.getByTestId("bank-review-result")).toBeVisible();
    await importer.getByTestId("bank-reason").fill("Retain the original independent synthetic shareholder bank statement");
    await importer.getByTestId("bank-confirm").check();
    await importer.getByTestId("bank-submit").click();
    await expect(importer.getByTestId("bank-command-status")).toHaveText(en.BankStatements.command_succeeded);
    const bankLines = () => tenant(tx => tx.bankStatementLine.findMany({ where: { organizationId, ledgerAccountId: bank.id }, orderBy: { id: "asc" } }));
    const immutable = await bankLines();
    expect(immutable).toHaveLength(4);
    const lineId = (key: string) => immutable.find(line => line.externalId === key)!.id;
    const path = (locale: string) => `/${locale}/app/finance/shareholder-principal?category=${category}`;
    await importer.goto(path("en"));
    await expect(importer.getByRole("button", { name: en.ShareholderPrincipal.review })).toBeDisabled();
    await expect(importer.locator('select[name="bankLineId"] option')).toHaveCount(1);

    const review = async (locale: keyof typeof copy, key: string, reversal?: string) => {
      const response = await page.goto(path(locale));
      const t = copy[locale].ShareholderPrincipal;
      // Capture the actual HTML before React has attached the review handler.
      expect(response?.ok()).toBe(true);
      const initialReview = await page.evaluate(html => {
        const initial = new DOMParser().parseFromString(html, "text/html");
        return initial.querySelector<HTMLButtonElement>('button[name="command"][value="review"]')?.disabled;
      }, await response!.text());
      expect(initialReview).toBe(true);
      await expect(page.getByRole("button", { name: t.review, exact: true })).toBeEnabled();
      await expect(page.getByTestId("shareholder-principal-page").getByRole("heading", { name: t.title })).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
      const scrollWidth = await page.locator("html").evaluate((element: { scrollWidth: number }) => element.scrollWidth);
      expect(scrollWidth).toBeLessThanOrEqual(360);
      await page.getByRole("combobox", { name: t.bankLine, exact: true }).selectOption(lineId(key), { timeout: 15_000 });
      if (reversal) await page.getByRole("combobox", { name: t.reversal, exact: true }).selectOption(lineId(reversal), { timeout: 15_000 });
      await page.getByRole("textbox", { name: t.reason, exact: true }).fill(`Review original synthetic ${key} ${marker}`);
      await page.getByRole("button", { name: t.review, exact: true }).click();
      return t;
    };
    const approve = async (locale: keyof typeof copy, key: string, amount: string, direction: "advance" | "repayment", reversal?: string) => {
      const t = await review(locale, key, reversal);
      await expect(page.getByText(t[direction], { exact: true })).toBeVisible();
      await expect(page.getByText(formatCurrencyAmount(locale, amount, "MAD"), { exact: true })).toBeVisible();
      await page.getByRole("button", { name: t.approve, exact: true }).click();
      await expect(page.getByRole("status")).toHaveText(t.approved);
      return tenant(tx => tx.financialTransaction.findFirstOrThrow({ where: { organizationId, idempotencyKey: `shareholder-principal:${lineId(key)}` }, include: { postings: true } }));
    };
    const advance = await approve("en", "advance", "1000.07", "advance");
    const repayment = await approve("fr", "repayment", "250.04", "repayment");
    const denied = await review("ar", "overpayment");
    await expect(page.getByTestId("shareholder-principal-page").getByRole("alert")).toHaveText(denied.changed);
    const overpaymentKey = `shareholder-principal:${lineId("overpayment")}`;
    expect(await tenant(tx => tx.financialTransaction.count({ where: { organizationId, idempotencyKey: overpaymentKey } }))).toBe(0);
    const reversal = await approve("ar", "reversal", "250.04", "advance", "repayment");
    expect(reversal.reversesTransactionId).toBe(repayment.id);
    await page.getByRole("link", { name: ar.ShareholderPrincipal.another, exact: true }).click();
    await expect(page.locator("strong").filter({ hasText: formatCurrencyAmount("ar", "1000.07", "MAD") })).toBeVisible();
    for (const journal of [advance, repayment, reversal]) {
      expect(journal).toMatchObject({ sealed: true, createdBy: approver.id });
      expect(journal.postings.map(p => p.bucket)).toEqual([shareholderPrincipalBucket, shareholderPrincipalBucket]);
      expect(new Set(journal.postings.map(p => p.ledgerAccountId))).toEqual(new Set([bank.id, liability.id]));
    }
    expect(await bankLines()).toEqual(immutable);
    expect(await tenant(tx => tx.bankStatementAdmission.count({ where: { organizationId, actorId: importerAccount.id, ledgerAccountId: bank.id } }))).toBe(1);
    expect(await tenant(tx => tx.bankReconciliationEntry.count({ where: { organizationId, ledgerAccountId: bank.id, actorId: approver.id, action: "MATCH" } }))).toBe(3);

    const t = ar.Personal;
    await page.goto(`/ar/personal/${householdId}/transfers`);
    await page.getByText(t.requestTransfer, { exact: true }).click();
    const request = page.locator("form").filter({ has: page.locator('select[name="direction"]') });
    await request.locator('select[name="direction"]').selectOption("TO_BUSINESS");
    await request.locator('[name="category"]').fill(category);
    await request.locator('[name="amount"]').fill("1000.07");
    await request.locator('[name="currency"]').fill("MAD");
    await request.locator('[name="effectiveOn"]').fill(postedOn);
    await request.getByRole("button", { name: t.save, exact: true }).click();
    const requested = page.locator("li").filter({ hasText: category });
    await expect(requested.getByText(t.pendingTransfer, { exact: true })).toBeVisible();
    await requested.getByText(t.approveTransfer, { exact: true }).and(requested.locator("summary")).click();
    await requested.getByRole("textbox", { name: t.transferReference, exact: true }).fill(advance.id);
    await requested.getByRole("button", { name: t.approveTransfer, exact: true }).click();
    await expect(requested.getByText(t.confirmedTransfer, { exact: true })).toBeVisible();
    await expect(requested).toContainText(formatCurrencyAmount("ar", "1000.07", "MAD"));
    const anonymous = await browser.newContext({ baseURL });
    try {
      const signedOut = await anonymous.newPage();
      await signedOut.goto(path("fr"));
      await expect(signedOut.getByTestId("login-email")).toBeVisible();
    } finally { await anonymous.close(); }
  } finally {
    try {
      const actorId = approverId;
      if (actorId) await tenant(async tx => {
        const rules = new ConfigRuleRepository(tx, organizationId), now = await new FinanceRepository(tx, organizationId).clock();
        for (const retire of restore.reverse()) await retire(rules, now, actorId);
      });
    } finally { await Promise.all([second.close(), db.$disconnect()]); }
  }
});
