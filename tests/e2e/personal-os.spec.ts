import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PrismaClient } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";
import { hashPassword } from "@/platform/auth/password";
import { withTenant } from "@/platform/db/tenant";
import { formatCurrencyAmount } from "@/i18n/format";
import { HouseholdRepository } from "@/modules/personal/infrastructure/household-repository";
import { PersonalFinanceRepository } from "@/modules/personal/infrastructure/personal-finance-repository";
import en from "../../messages/en.json" with { type: "json" };
import fr from "../../messages/fr.json" with { type: "json" };
import ar from "../../messages/ar.json" with { type: "json" };

const copy = { en: en.Personal, fr: fr.Personal, ar: ar.Personal };

async function login(page: Page, email: string, password: string, destination = /\/en\/personal\/[0-9a-f-]+$/u) {
  await page.goto("/en/login?surface=personal");
  await page.getByTestId("login-email").fill(email);
  await page.getByTestId("login-password").fill(password);
  await page.getByTestId("login-submit").click();
  await expect(page).toHaveURL(destination, { timeout: 30_000 });
}

test("household mutations stay private across desktop, mobile and localized views", async ({ page, browser, baseURL, request }) => {
  test.setTimeout(180_000);
  const dbUrl = new URL(process.env.DATABASE_URL ?? "");
  if (process.env.VERCEL || !["localhost", "127.0.0.1"].includes(dbUrl.hostname)
    || !(dbUrl.pathname.startsWith("/alvillas_automation_") || process.env.GITHUB_ACTIONS === "true" && dbUrl.pathname === "/alvillas_os")) {
    throw new Error("Personal browser fixtures require an isolated database");
  }
  const db = new PrismaClient({ datasourceUrl: dbUrl.toString() });
  const childContext = await browser.newContext({ baseURL, viewport: { width: 360, height: 800 } });
  try {
    const organizationId = bootstrapOrganizationId;
    const password = randomUUID() + randomUUID();
    const passwordHash = await hashPassword(password);
    async function account(displayName: string) {
      return withTenant(db, organizationId, async (tx) => {
        const person = await tx.person.create({ data: { organizationId, displayName } });
        const email = `personal-${randomUUID()}@example.test`;
        const { id: accountId } = await tx.userAccount.create({ data: {
          organizationId, personId: person.id, email, passwordHash,
          authCredentials: { create: { organizationId, type: "PASSWORD", secretHash: passwordHash } }
        } });
        return { organizationId, accountId, email };
      });
    }
    const [adult, child] = await Promise.all([account("Personal steward"), account("Personal child")]);
    const repository = new HouseholdRepository(db);
    const householdId = await repository.provision(adult, "Our household", "Steward");
    await repository.scoped(adult, householdId, async (scope) => {
      const finance = new PersonalFinanceRepository(scope);
      for (const [kind, label, amount] of [["ASSET", "Shared family asset", "700.00"], ["LIABILITY", "Shared family liability", "180.00"],
        ["INVESTMENT", "Private family investment", "40.08"]]) {
        await finance.record({ id: randomUUID(), kind, label, amount, currency: "MAD", category: "Household", effectiveOn: "2025-01-15" });
      }
    });
    const t = copy.en;
    const childPage = await childContext.newPage();
    await login(childPage, child.email, password, /\/en\/personal$/u);
    for (const locale of ["en", "fr", "ar"] as const) {
      await childPage.goto(`/${locale}/personal`);
      await expect(childPage.getByRole("heading", { name: copy[locale].householdAccessTitle })).toBeVisible();
      await expect(childPage.getByRole("textbox", { name: copy[locale].accountId })).toHaveValue(child.accountId);
      await expect(childPage.getByRole("link", { name: "Our household" })).toHaveCount(0);
    }
    const sharedAccountId = await childPage.getByRole("textbox", { name: copy.ar.accountId }).inputValue();
    await login(page, adult.email, password);
    await page.getByRole("navigation", { name: t.navigation }).getByRole("link", { name: t.sections.income }).click();
    await page.getByText(t.addRecord, { exact: true }).click();
    await page.getByLabel(t.name, { exact: true }).fill("Household salary");
    await page.getByLabel(t.category, { exact: true }).fill("Salary");
    await page.getByLabel(t.amount, { exact: true }).fill("101.07");
    await page.getByLabel(t.currency, { exact: true }).fill("MAD");
    await page.getByRole("button", { name: t.save, exact: true }).click();
    await expect(page.getByText("Household salary", { exact: true })).toBeVisible();

    await page.getByRole("navigation", { name: t.navigation }).getByRole("link", { name: t.sections.members }).click();
    await page.getByText(t.addMember, { exact: true }).click();
    await page.getByLabel(t.accountId, { exact: true }).fill(sharedAccountId);
    await page.getByLabel(t.name, { exact: true }).fill("Child");
    await page.getByLabel(t.child, { exact: true }).check();
    await page.getByLabel(t.grantView.replace("{area}", t.sections.income), { exact: true }).check();
    await page.getByLabel(t.grantView.replace("{area}", t.sections.positions), { exact: true }).check();
    await page.getByLabel(t.grantView.replace("{area}", t.sections.reports), { exact: true }).check();
    await page.getByRole("button", { name: t.save, exact: true }).click();
    await expect(page.getByText("Child", { exact: true })).toBeVisible();

    for (const locale of ["en", "fr", "ar"] as const) {
      await childPage.goto(`/${locale}/personal/${householdId}/income`);
      await expect(childPage.getByRole("heading", { name: copy[locale].kinds.INCOME })).toBeVisible();
      await expect(childPage.getByText("Household salary", { exact: true })).toBeVisible();
      await expect(childPage.getByText(copy[locale].addRecord, { exact: true })).toHaveCount(0);
      await expect(childPage.getByRole("link", { name: copy[locale].sections.expenses, exact: true })).toHaveCount(0);
      await expect(childPage.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
      expect(await childPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    expect((await new AxeBuilder({ page: childPage }).analyze()).violations).toEqual([]);
    await childPage.goto(`/en/personal/${householdId}/expenses`);
    await expect(childPage.getByText("Household salary", { exact: true })).toHaveCount(0);
    for (const locale of ["en", "fr", "ar"] as const) {
      const path = `/${locale}/personal/${householdId}`;
      await childPage.goto(`${path}/positions`);
      await expect(childPage.getByText("Shared family asset", { exact: true })).toBeVisible();
      await expect(childPage.getByText(copy[locale].netWorth, { exact: true })).toHaveCount(0);
      await childPage.goto(`${path}/reports`);
      await expect(childPage.getByText(copy[locale].netWorth, { exact: true })).toHaveCount(0);
      await expect(childPage.getByText("Private family investment", { exact: true })).toHaveCount(0);
    }
    await repository.scoped(adult, householdId, (scope) => scope.setMember({
      accountId: child.accountId, displayName: "Child", isChild: true,
      grants: ["income:view", "positions:view", "investments:view", "reports:view"]
    }));
    for (const locale of ["en", "fr", "ar"] as const) {
      const path = `/${locale}/personal/${householdId}`;
      await childPage.goto(`${path}/investments`);
      await expect(childPage.getByText("Private family investment", { exact: true })).toBeVisible();
      await expect(childPage.getByText(copy[locale].addRecord, { exact: true })).toHaveCount(0);
      await expect(childPage.getByText(copy[locale].revise, { exact: true })).toHaveCount(0);
      await childPage.goto(`${path}/positions?kind=LIABILITY`);
      await expect(childPage.getByText("Shared family liability", { exact: true })).toBeVisible();
      await expect(childPage.locator("dd").getByText(formatCurrencyAmount(locale, "560.08", "MAD"), { exact: true })).toBeVisible();
    }
    await repository.scoped(adult, householdId, (scope) => scope.revokeMember(child.accountId));
    await childPage.goto(`/en/personal/${householdId}/income`);
    await expect(childPage.getByText("Household salary", { exact: true })).toHaveCount(0);

    await page.getByRole("navigation", { name: t.navigation }).getByRole("link", { name: t.sections.savings }).click();
    const goalPanel = page.getByRole("region", { name: t.kinds.SAVINGS_GOAL });
    await goalPanel.getByText(t.addRecord, { exact: true }).click();
    await goalPanel.getByLabel(t.name, { exact: true }).fill("Garden fund");
    await goalPanel.getByLabel(t.category, { exact: true }).fill("Home");
    await goalPanel.getByLabel(t.amount, { exact: true }).fill("200.01");
    await goalPanel.getByLabel(t.currency, { exact: true }).fill("MAD");
    await goalPanel.getByRole("button", { name: t.save, exact: true }).click();
    await goalPanel.getByRole("link", { name: t.goalMovements.replace("{goal}", "Garden fund") }).click();
    const movementPanel = page.getByRole("region", { name: t.kinds.SAVINGS_MOVEMENT });
    await expect(movementPanel.getByText("Garden fund", { exact: true })).toBeVisible();
    const movementName = movementPanel.getByLabel(t.name, { exact: true });
    await expect(async () => {
      if (!await movementName.isVisible()) await movementPanel.getByText(t.addRecord, { exact: true }).click();
      await expect(movementName).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await expect(movementPanel.getByLabel(t.currency, { exact: true })).toHaveValue("MAD");
    await movementName.fill("First deposit");
    await movementPanel.getByLabel(t.category, { exact: true }).fill("Home");
    await movementPanel.getByLabel(t.amount, { exact: true }).fill("47.01");
    await movementPanel.getByRole("button", { name: t.save, exact: true }).click();
    await expect(movementPanel.getByText("First deposit", { exact: true })).toBeVisible();
    for (const locale of ["fr", "ar"] as const) {
      const location = new URL(page.url());
      await page.goto(location.pathname.replace(/^\/(en|fr|ar)\//u, `/${locale}/`) + location.search);
      const localized = page.getByRole("region", { name: copy[locale].kinds.SAVINGS_MOVEMENT });
      await expect(localized.getByText("First deposit", { exact: true })).toBeVisible();
      await expect(localized.getByText("Garden fund", { exact: true })).toBeVisible();
    }

    const bytes = Buffer.from("%PDF-1.7\n%%EOF\n");
    const documents = `/en/personal/${householdId}/documents`;
    await page.goto(documents);
    await expect(page.getByRole("heading", { name: t.sections.documents })).toBeVisible();
    const file = page.getByLabel(t.file, { exact: true });
    await expect(async () => {
      if (!await file.isVisible()) await page.locator("summary").filter({ hasText: t.upload }).click();
      await expect(file).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await page.getByLabel(t.name, { exact: true }).fill("Private household original");
    await file.setInputFiles({ name: "private-original.pdf", mimeType: "application/pdf", buffer: bytes });
    await page.getByRole("button", { name: t.upload, exact: true }).click();
    const documentRow = page.getByRole("listitem").filter({ hasText: "Private household original" });
    const downloadLink = documentRow.getByRole("link", { name: t.download, exact: true });
    await expect(downloadLink).toBeVisible();
    const href = (await downloadLink.getAttribute("href"))!;
    const downloadPending = page.waitForEvent("download");
    await downloadLink.click();
    const download = await downloadPending;
    expect(download.suggestedFilename()).toBe("Private household original.pdf");
    expect(await readFile(await download.path())).toEqual(bytes);
    for (const viewer of [request, childContext.request]) {
      const denied = await viewer.get(href);
      expect(denied.status()).toBe(404);
      expect(denied.headers()["cache-control"]).toBe("private, no-store");
    }

    await documentRow.getByRole("button", { name: t.archive, exact: true }).click();
    await expect(downloadLink).toHaveCount(0);
    expect((await page.request.get(href)).status()).toBe(404);
    await page.getByRole("link", { name: t.archivedDocuments, exact: true }).click();
    await documentRow.getByRole("button", { name: t.restore, exact: true }).click();
    await expect(documentRow).toHaveCount(0);
    for (const locale of ["en", "fr", "ar"] as const) {
      await page.goto(documents.replace("/en/", `/${locale}/`));
      await expect(documentRow.getByRole("link", { name: copy[locale].download, exact: true })).toHaveAttribute("href", href);
    }
    expect(await (await page.request.get(href)).body()).toEqual(bytes);
    const documentId = href.split("/").at(-1);
    const actions = await repository.scoped(adult, householdId, (scope) => scope.tx.personalAuditEvent.findMany({
      where: { ...scope.key, resourceId: documentId }, select: { action: true }
    }));
    expect(actions.map(({ action }) => action)).toEqual(expect.arrayContaining([
      "personal.document_uploaded", "personal.document_downloaded", "personal.document_archived", "personal.document_restored"
    ]));
  } finally {
    await childContext.close();
    await db.$disconnect();
  }
});
