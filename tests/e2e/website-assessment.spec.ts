import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { test, expect } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import AxeBuilder from "@axe-core/playwright";
import { withTenant } from "@/platform/db/tenant";
import { websiteLeadSubmissionSchema } from "@/modules/crm/domain/lead-capture";
import { configuredCapturePolicy } from "./support/crm-fixtures";
import { publicLeadFixtureOrganizationId as organizationId } from "./support/crm-fixture-config";
import { forwardBrowserPostOnce } from "./support/forward-browser-post";
import { nativeWebsiteAssessmentNotice } from "../integration/support/lead-fixture";

test("The public assessment form recovers a lost acknowledgment once in each language", async ({ page, browser, baseURL }) => {
  test.setTimeout(180000);
  const target = new URL(process.env.DATABASE_URL ?? "about:blank");
  if (!["localhost", "127.0.0.1"].includes(target.hostname) ||
    !(target.pathname.startsWith("/alvillas_automation_") || (process.env.GITHUB_ACTIONS === "true" && target.pathname === "/alvillas_os"))) {
    throw Error("An owned public website fixture is required");
  }
  const db = new PrismaClient();
  const path = "/api/public/assessment-requests";
  try {
    await configuredCapturePolicy(db, organizationId);
    await page.setViewportSize({ width: 360, height: 800 });
    const raw = await browser.newContext({ javaScriptEnabled: false });
    try {
      const visitor = await raw.newPage();
      await visitor.goto(new URL("/en/assessment", baseURL).href);
      await expect(visitor.locator("main input[name=email]")).toBeDisabled();
      await expect(visitor.locator("main button[type=submit]")).toBeDisabled();
    } finally {
      await raw.close();
    }

    const notice = nativeWebsiteAssessmentNotice();
    for (const locale of ["en", "fr", "ar"] as const) {
      const email = "qa-" + randomUUID() + "@example.test";
      const location = "/" + locale + "/assessment";
      const initial = await page.goto(location);
      expect(initial?.status()).toBe(200);
      const form = page.locator("main form");
      await expect(form).toContainText(notice.form.notice_content[locale]);
      const submit = form.locator("button[type=submit]");
      await expect(submit).toBeEnabled();
      await form.locator("input[name=ownerContact]").fill("Fictional assessment");
      await form.locator("input[name=location]").fill("Marrakech");
      await form.locator("input[name=email]").fill(email);
      await form.locator("select[name=propertyTypeKey]").selectOption("villa");
      await form.locator("input[name=bedrooms]").fill("4");
      await form.locator("select[name=currentRentalStatusKey]").selectOption("available");
      await submit.click();
      await expect(form.locator("input[name=acknowledge]")).toBeFocused();
      await form.locator("input[name=acknowledge]").check();
      const { violations } = await new AxeBuilder({ page }).include("main").analyze();
      expect(violations.map(issue => issue.id)).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await wait(notice.form.minimum_seconds * 1000);
      let original: unknown;
      let accepted = 0;
      await page.route("**" + path, async route => {
        original = route.request().postDataJSON() as unknown;
        accepted = await forwardBrowserPostOnce(route.request());
        await route.abort("failed");
      }, { times: 1 });
      await submit.click();
      await expect(form.getByRole("alert")).toBeVisible();
      expect(accepted).toBe(202);
      const request = websiteLeadSubmissionSchema.parse(original);
      expect(request).toMatchObject({ locale, channel: "WEBSITE", fields: { email, bedrooms: 4 },
        websiteAcknowledgement: { noticeSha256: notice.notice_sha256, affirmed: true } });
      const result = page.waitForResponse(response => new URL(response.url()).pathname === path);
      await submit.click();
      const receipt = await result;
      expect(receipt.status()).toBe(202);
      expect(receipt.headers()["cache-control"]).toBe("private, no-store");
      expect(await receipt.json()).toEqual({ accepted: true });
      expect(websiteLeadSubmissionSchema.parse(receipt.request().postDataJSON())).toEqual(request);
      await expect(page.locator("main [role=status]")).toBeFocused();
      expect(new URL(page.url()).pathname).toBe(location);
      expect(new URL(page.url()).search).toBe("");
      await withTenant(db, organizationId, async tx => {
        const leads = await tx.lead.findMany({ where: { organizationId, commandKey: request.idempotencyKey } });
        expect(leads).toHaveLength(1);
        expect(leads[0].locale).toBe(locale);
        expect(Buffer.from(leads[0].encryptedPayload).includes(Buffer.from(email))).toBe(false);
        expect(await tx.outboxEvent.count({ where: { organizationId, type: "crm.lead_captured",
          payload: { path: ["leadId"], equals: leads[0].id } } })).toBe(1);
      });
    }
  } finally {
    await db.$disconnect();
  }
});
