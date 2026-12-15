import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { PrismaClient } from "@prisma/client";
import { withTenant } from "@/platform/db/tenant";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { websiteLegalPageSchema, websiteLegalPolicyKey } from "@/platform/website/website-policy";
import { configuredCapturePolicy } from "./support/crm-fixtures";
import { publicLeadFixtureOrganizationId as organizationId } from "./support/crm-fixture-config";

test("Only currently approved legal documents are readable through the public site in every locale", async ({ page }) => {
  test.setTimeout(210000);
  const target = new URL(process.env.DATABASE_URL ?? "about:blank");
  if (!["localhost", "127.0.0.1"].includes(target.hostname) ||
    !(target.pathname.startsWith("/alvillas_automation_") || (process.env.GITHUB_ACTIONS === "true" && target.pathname === "/alvillas_os"))) {
    throw Error("An owned public website fixture is required");
  }
  const db = new PrismaClient();
  const approval = randomUUID();
  const section = (title: string) => ({
    title, sections: [{ heading: title, paragraphs: [title + " <b>QA</b> " + "a".repeat(118)] }]
  });
  const reviewed = (en: string, fr: string, ar: string) => ({
    approval_reference: approval, en: section(en), fr: section(fr), ar: section(ar)
  });
  const pages = {
    cookies: reviewed("Cookies", "Témoins de connexion", "ملفات تعريف الارتباط"),
    "guest-privacy": reviewed("Guest privacy", "Confidentialité des voyageurs", "خصوصية الضيوف"),
    retention: reviewed("Retention and deletion", "Conservation et suppression", "الاحتفاظ والحذف"),
    "data-rights": reviewed("Access and correction", "Accès et rectification", "الولوج والتصحيح"),
    "legal-notices": reviewed("Legal notices", "Mentions légales", "الإشعارات القانونية"),
    privacy: { approval_reference: approval, en: section("Test privacy"), fr: section("Confidentialité de test"), ar: section("خصوصية الاختبار") },
    terms: { approval_reference: approval, en: section("Test terms"), fr: section("Conditions de test"), ar: section("شروط الاختبار") }
  };
  try {
    const { createdBy } = await configuredCapturePolicy(db, organizationId);
    if (!createdBy) throw Error("Missing fixture author");
    const approved = await withTenant(db, organizationId, tx => new ConfigRuleRepository(tx, organizationId).createVersion({
      key: websiteLegalPolicyKey, scopeType: "organization", value: { pages }, lifecycle: "ACTIVE", createdBy,
      effectiveFrom: new Date(), reason: "Publish fictional multilingual documents in the browser fixture"
    }));
    try {
      await page.setViewportSize({ width: 360, height: 800 });
      // The application may have read an empty footer during the browser server readiness check.
      const locales = ["en", "fr", "ar"] as const;
      await expect.poll(async () => Promise.all(locales.map(async locale => {
        const response = await page.request.get("/" + locale);
        expect(response.status()).toBe(200);
        return (await response.text()).includes('href="/' + locale + '/legal/privacy"');
      })), { timeout: 90000, intervals: [1000, 4000, 10000] }).toEqual([true, true, true]);
      for (const locale of ["en", "fr", "ar"] as const) {
        await page.goto("/" + locale);
        for (const kind of websiteLegalPageSchema.options) {
          const path = "/" + locale + "/legal/" + kind;
          const expected = pages[kind][locale];
          const link = page.locator('footer nav a[href="' + path + '"]');
          await expect(link).toHaveText(expected.title);
          await link.click();
          await expect(page.locator("main h1")).toHaveText(expected.title);
          await expect(page.locator("main p")).toHaveText(expected.sections[0].paragraphs[0]);
          await expect(page.locator("main b")).toHaveCount(0);
          await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
          const response = await page.request.get(path);
          expect(response.status()).toBe(200);
          const markup = await response.text();
          for (const internal of [approval, createdBy, organizationId, approved.id]) expect(markup).not.toContain(internal);
          const { violations } = await new AxeBuilder({ page }).include("main").analyze();
          expect(violations.map(issue => issue.id)).toEqual([]);
        }
      }
    } finally {
      await withTenant(db, organizationId, tx => new ConfigRuleRepository(tx, organizationId).retireVersion({
        ruleId: approved.id, createdBy, effectiveFrom: new Date(), reason: "Withdraw the fictional publication"
      }));
    }
    for (const locale of ["en", "fr", "ar"] as const) {
      for (const kind of websiteLegalPageSchema.options) {
        const response = await page.request.get("/" + locale + "/legal/" + kind);
        expect(response.status()).toBe(404);
        expect(await response.text()).not.toContain(pages[kind][locale].sections[0].paragraphs[0]);
      }
    }
  } finally {
    await db.$disconnect();
  }
});
