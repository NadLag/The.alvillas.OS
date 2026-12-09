import { expect, test, type Page } from "@playwright/test";
import ar from "../../messages/ar.json" with { type: "json" };
import en from "../../messages/en.json" with { type: "json" };
import fr from "../../messages/fr.json" with { type: "json" };
import {
  ensureOwnerPortalScenario,
  ownerStatementTotalsFromPostgres
} from "./support/owner-portal";

const ownerPassword = process.env.ADMIN_PASSWORD ?? "correct horse battery staple";
const hasDatabase = Boolean(process.env.DATABASE_URL);

async function login(page: Page, email: string): Promise<void> {
  await page.goto("/en/login");
  await page.getByTestId("login-email").fill(email);
  await page.getByTestId("login-password").fill(ownerPassword);
  await page.getByTestId("login-submit").click();
  await expect(page).toHaveURL(/\/en\/app/u);
}

test.describe("owner portal live balance and statement", () => {
  test.skip(!hasDatabase, "DATABASE_URL is required for owner portal E2E");
  test.describe.configure({ mode: "serial" });

  test("shows only authorized owner properties and ledger-derived statements in EN, FR and AR", async ({
    page
  }, testInfo) => {
    test.setTimeout(240000);
    const suffix = `own-${testInfo.project.name}-${Date.now()}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-");
    const scenario = await ensureOwnerPortalScenario({
      suffix,
      password: ownerPassword
    });
    const totals = await ownerStatementTotalsFromPostgres({
      ownerId: scenario.ownerId,
      propertyId: scenario.propertyId,
      period: scenario.period
    });
    const periodQuery = `from=${scenario.period.from}&to=${scenario.period.to}`;

    await login(page, scenario.ownerEmail);

    await page.goto("/en/app/owner-portal");
    await expect(page.getByTestId("owner-portal-page")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Owner portal" })).toBeVisible();
    await expect(page.getByTestId("owner-property-row")).toHaveCount(1);
    await expect(page.getByTestId("owner-property-row")).toContainText(scenario.propertyName);
    await expect(page.getByText(scenario.otherPropertyName)).toHaveCount(0);
    await expect(page.getByTestId("owner-property-condition")).toHaveText(en.OwnerPortal.condition.states.CLEAR);

    await page.getByRole("link", { name: en.OwnerPortal.reservationList.title, exact: true }).click();
    await expect(page.getByTestId("owner-reservations")).toBeVisible();
    await expect(page.getByRole("heading", { name: en.OwnerPortal.reservationList.title })).toBeVisible();
    await expect(page.getByText(en.OwnerPortal.reservationList.empty)).toBeVisible();
    await page.getByRole("link", { name: en.OwnerPortal.reservationList.back, exact: true }).click();

    await page.getByTestId("owner-property-row").click();
    await expect(page.getByTestId("owner-statement-page")).toBeVisible();
    await expect(page.getByTestId("owner-statement-opening")).toHaveAttribute(
      "data-amount",
      totals.opening
    );
    await expect(page.getByTestId("owner-statement-credits")).toHaveAttribute(
      "data-amount",
      totals.credits
    );
    await expect(page.getByTestId("owner-statement-debits")).toHaveAttribute(
      "data-amount",
      totals.debits
    );
    await expect(page.getByTestId("owner-statement-closing")).toHaveAttribute(
      "data-amount",
      totals.closing
    );
    await expect(page.getByTestId("owner-money-held")).toHaveAttribute(
      "data-amount",
      totals.closing
    );
    await expect(page.getByTestId("owner-statement-line")).toHaveCount(5);
    await expect(page.getByTestId("owner-bucket-total").filter({ hasText: "Owner revenue" })).toBeVisible();
    await expect(page.getByText(scenario.bankCode)).toHaveCount(0);
    await expect(page.getByText("ALVILLAS_COMMISSION")).toHaveCount(0);

    const propertyPath = "/en/app/owner-portal/properties/" + scenario.propertyId;
    const csv = await page.request.get(propertyPath + "/statement-download?" + periodQuery + "&currency=MAD&format=csv");
    expect(csv.ok()).toBe(true);
    expect(await csv.text()).toContain(totals.closing);
    for (const [path, marker] of [["activity", "owner-financial-activity"], ["funds", "owner-funds"],
      ["payouts", "owner-payouts"], ["approvals", "owner-approvals"], ["documents", "owner-documents"], ["reports", "owner-reports"]]) {
      await page.goto(propertyPath + "/" + path + (["activity", "funds", "payouts"].includes(path) ? "?" + periodQuery : ""));
      await expect(page.getByTestId(marker)).toBeVisible();
      await expect(page.getByText(scenario.bankCode)).toHaveCount(0);
      if (path === "funds" || path === "reports") {
        await expect(page.getByText(en.OwnerPortal.funds.allocated, { exact: true })).toBeVisible();
        await expect(page.getByText(en.OwnerPortal.funds.charges, { exact: true })).toBeVisible();
      }
    }
    for (const [locale, copy] of [["en", en], ["fr", fr], ["ar", ar]] as const) {
      await page.goto(`/${locale}/app/reports`);
      const reports = page.getByTestId("reports-workspace");
      const approved = `/${locale}/app/owner-portal/properties/${scenario.propertyId}/reports`;
      const foreign = `/${locale}/app/owner-portal/properties/${scenario.otherPropertyId}/reports`;
      await expect(reports.getByRole("heading", { name: copy.ReportsWorkspace.title, exact: true })).toBeVisible();
      await expect(reports.getByTestId("accountant-export-form")).toHaveCount(0);
      await expect(reports.locator(`a[href="${foreign}"]`)).toHaveCount(0);
      await reports.locator(`a[href="${approved}"]`).click();
      await expect(page.getByTestId("owner-reports")).toBeVisible();
      await expect(page.getByTestId("owner-report-field-cash")).toHaveText(copy.OwnerPortal.funds.custodyUnavailable);
    }
    const denied = await page.request.get("/en/app/owner-portal/properties/" + scenario.otherPropertyId + "/statement-download?" + periodQuery + "&format=csv");
    expect(denied.status()).toBe(404);
    await page.goto(`/fr/app/owner-portal/properties/${scenario.propertyId}?${periodQuery}`);
    await expect(page.getByTestId("owner-statement-page")).toBeVisible();
    await expect(page.getByText("Releve en direct")).toBeVisible();
    await expect(page.getByText("Solde initial")).toBeVisible();
    await expect(page.getByTestId("owner-property-condition")).toContainText(fr.OwnerPortal.condition.states.CLEAR);
    await expect(page.getByTestId("owner-statement-closing")).toHaveAttribute(
      "data-amount",
      totals.closing
    );

    const arabicProperty = `/ar/app/owner-portal/properties/${scenario.propertyId}`;
    await page.goto("/ar/app/owner-portal");
    await expect(page.getByTestId("owner-portal-page").getByRole("heading", { name: "بوابة المالك", exact: true })).toBeVisible();
    await expect(page.getByTestId("owner-property-row")).toHaveCount(1);
    await page.goto(`${arabicProperty}?${periodQuery}`);
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    await expect(page.getByTestId("owner-statement-page").getByText("الرصيد الافتتاحي", { exact: true })).toBeVisible();
    await expect(page.getByTestId("owner-statement-closing")).toHaveAttribute("data-amount", totals.closing);
    await expect(page.getByTestId("owner-property-condition")).toContainText(ar.OwnerPortal.condition.states.CLEAR);
    const arabicWorkspaces = [
      { route: "reservations", testId: "owner-reservations", title: ar.OwnerPortal.reservationList.title },
      { route: "activity", testId: "owner-financial-activity", title: ar.OwnerPortal.activity.title },
      { route: "funds", testId: "owner-funds", title: ar.OwnerPortal.funds.title },
      { route: "payouts", testId: "owner-payouts", title: ar.OwnerPortal.payouts.title }
    ];
    for (const workspace of arabicWorkspaces) {
      await page.goto(`${arabicProperty}/${workspace.route}?${periodQuery}`);
      await expect(page.getByTestId(workspace.testId).getByRole("heading", { name: workspace.title, exact: true })).toBeVisible();
      await expect(page.getByText(scenario.bankCode)).toHaveCount(0);
    }

    await page.goto(`/en/app/owner-portal/properties/${scenario.otherPropertyId}?${periodQuery}`);
    await expect(page.locator("body")).toContainText(/404|not found/i);

    await page.goto("/en/app/owner-portal/properties/" + scenario.otherPropertyId + "/reservations");
    await expect(page.locator("body")).toContainText(/404|not found/i);

    await page.goto("/en/app/owner-portal");
    await page.getByRole("link", { name: en.OwnerPortal.preferences.notifications }).click();
    await expect(page.getByTestId("notification-settings-page")).toBeVisible();
    await page.getByRole("link", { name: en.Notifications.settings.back, exact: true }).click();
    await page.getByLabel(en.AppShell.languagePreference).selectOption("fr");
    await page.getByRole("button", { name: en.AppShell.saveLanguagePreference, exact: true }).click();
    await expect(page).toHaveURL(/\/fr\/app\/owner-portal$/u);
    await expect(page.getByRole("heading", { name: fr.OwnerPortal.title, exact: true })).toBeVisible();

    await page.context().clearCookies();
    await login(page, scenario.tenantEmail);
    await page.goto("/en/app/owner-portal");
    await expect(page.locator("body")).toContainText(/404|not found/i);
  });
});
