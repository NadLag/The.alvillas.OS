import { randomInt, randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { withTenant } from "@/platform/db/tenant";
import { openFieldFixture } from "./support/field-fixture";

for (const locale of ["en", "fr", "ar"] as const) {
  test(`staff Job invitation selects the localized scope and activates once in ${locale}`, async ({ page, browser }, testInfo) => {
    test.skip(!process.env.DATABASE_URL, "Dedicated local PostgreSQL is required for invitation acceptance");
    test.setTimeout(180_000);
    const f = await openFieldFixture(page, testInfo, "en");
    const origin = new URL(page.url()).origin;
    const recipient = await browser.newContext({ baseURL: origin, viewport: page.viewportSize(), storageState: { cookies: [], origins: [] } });
    try {
      const suffix = randomUUID(), phone = `+212616${randomInt(100_000, 1_000_000)}`;
      const email = `job-invitation-${suffix}@example.test`;
      const titles = { en: `Pool inspection ${suffix}`, fr: `Inspection piscine ${suffix}`, ar: `فحص المسبح ${suffix}` };
      await withTenant(f.db, f.organizationId, tx => tx.operationTask.update({ where: { id: f.taskId }, data: { titleTranslations: titles } }));
      await page.goto(`/${locale}/app/identity`);
      await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
      await page.getByTestId("invite-display-name").fill(`Job invite ${suffix}`);
      await page.getByTestId("invite-email").fill(email);
      await page.getByTestId("invite-phone").fill(phone);
      await page.getByTestId("invite-role").selectOption("field_staff");
      await page.getByTestId("invite-scope-type").selectOption("job");
      const scope = page.getByTestId("team-scope-record");
      await expect(scope).toBeEnabled();
      await page.getByTestId("team-scope-query").fill(suffix);
      await page.getByTestId("team-scope-search").click();
      await expect(scope.getByRole("option", { name: titles[locale], exact: true })).toBeAttached();
      await expect(scope.getByRole("option")).toHaveCount(2);
      await scope.selectOption({ label: titles[locale] });
      await expect(scope).toHaveValue(f.taskId);
      expect((await new AxeBuilder({ page }).include(".team-scope-picker").analyze()).violations).toEqual([]);
      await page.getByTestId("invite-submit").click();
      const code = (await page.getByTestId("invitation-code").innerText()).split(":").at(-1)?.trim();
      if (!code) throw new Error("Expected the native one-time invitation code");

      const activation = await recipient.newPage();
      await activation.goto(`/${locale}/activate/${code}`);
      await activation.getByTestId("activation-phone").fill(phone);
      await activation.getByTestId("activation-pin").fill("654321");
      await activation.getByTestId("activation-submit").click();
      await expect(activation).toHaveURL(new RegExp(`/${locale}/login$`, "u"));
      await activation.goto(`/${locale}/activate/${code}`);
      await activation.getByTestId("activation-phone").fill(phone);
      await activation.getByTestId("activation-pin").fill("654321");
      await activation.getByTestId("activation-submit").click();
      await expect(activation.getByTestId("identity-form-error")).toBeVisible();

      await withTenant(f.db, f.organizationId, async tx => {
        const account = await tx.userAccount.findFirstOrThrow({ where: { email } });
        const roles = await tx.roleAssignment.findMany({ where: { userAccountId: account.id }, select: { scopeId: true, scopeType: true, role: { select: { key: true } } } });
        expect(roles).toEqual([{ scopeType: "job", scopeId: f.taskId, role: { key: "field_staff" } }]);
        expect(await tx.authCredential.count({ where: { userAccountId: account.id, type: "PIN" } })).toBe(1);
      });
    } finally {
      await recipient.close();
      await f.db.$disconnect();
    }
  });
}
