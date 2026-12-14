import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PrismaClient } from "@prisma/client";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { withTenant } from "@/platform/db/tenant";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";
import { guestPrivacyPolicyKey } from "@/modules/reservations/domain/guest-privacy";
import { completeE2EAdminMfa, e2eEmail, ensureE2EAdmin, waitForE2EAdminLoginWindow } from "./support/auth";
import { prepareNativeGuestHubBrowserFixture } from "./support/guest-hub-fixture";
import en from "../../messages/en.json" with { type: "json" };
import fr from "../../messages/fr.json" with { type: "json" };
import ar from "../../messages/ar.json" with { type: "json" };

async function authenticate(page: Page, project: string, db: PrismaClient) {
  const password = randomUUID() + "-Qa!", email = e2eEmail("privacy-" + randomUUID().slice(0, 8), project);
  await ensureE2EAdmin(email, password);
  await page.goto("/en/login");
  await waitForE2EAdminLoginWindow(page, email);
  await page.getByTestId("login-email").fill(email);
  await page.getByTestId("login-password").fill(password);
  await page.getByTestId("login-submit").click();
  await completeE2EAdminMfa(page, email);
  await expect(page).toHaveURL(/\/en\/app$/u);
  return withTenant(db, bootstrapOrganizationId, tx => tx.userAccount.findUniqueOrThrow({
    where: { organizationId_email: { organizationId: bootstrapOrganizationId, email } }, select: { id: true, personId: true }
  }));
}

for (const locale of ["en", "fr", "ar"] as const) test("Reviewed directory privacy in " + locale, async ({ page, browser }, info) => {
  test.setTimeout(300_000);
  const url = new URL(process.env.DATABASE_URL ?? "invalid:");
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || !(url.pathname.startsWith("/alvillas_automation_") ||
    process.env.GITHUB_ACTIONS === "true" && url.pathname === "/alvillas_os")) throw new Error("Owned local fixtures required");
  const db = new PrismaClient(), organizationId = bootstrapOrganizationId, labels = { en, fr, ar }[locale].GuestPrivacy;
  const viewport = { width: 360, height: 850 };
  const other = await browser.newContext({ baseURL: info.project.use.baseURL, viewport });
  try {
    await page.setViewportSize(viewport);
    const first = await authenticate(page, info.project.name, db), reviewer = await other.newPage();
    const second = await authenticate(reviewer, info.project.name, db);
    expect(first.personId).not.toBe(second.personId);
    const fixture = await prepareNativeGuestHubBrowserFixture({ organizationId, accountId: first.id, personId: first.personId,
      guestLocale: locale, output: info.outputPath("guest-contact-fixture.private.json") });
    const reservationId = fixture.reservation.id;
    const stay = await withTenant(db, organizationId, async tx => {
      await new ConfigRuleRepository(tx, organizationId).createVersion({ key: guestPrivacyPolicyKey,
        scopeType: "organization", scopeId: null, createdBy: first.id, effectiveFrom: new Date("2020-01-01"),
        value: { scope: "GUEST_DIRECTORY_CONTACT_ONLY", approval_reference: "Owned local demonstration",
          export_fields: ["email"], erase_fields: ["email"], minimum_retention_seconds: 1, request_validity_seconds: 3600, hold_guest_ids: [] },
        reason: "Owned local contact policy" });
      return tx.reservation.findUniqueOrThrow({ where: { id: reservationId } });
    });
    const route = "/" + locale + "/app/reservations/" + reservationId;
    await page.goto(route);
    await page.getByTestId("guest-privacy-link").click();
    const panel = page.getByTestId("guest-privacy"), form = page.getByTestId("privacy-request");
    await expect(panel).toContainText(labels.retained);
    await expect(panel).not.toContainText(stay.guestEmail!);
    await expect(form.locator('option[value="ERASE"]')).toHaveCount(0);
    await form.locator('[name="caseId"]').fill(randomUUID());
    await form.locator("select").selectOption("EXPORT");
    await form.getByRole("checkbox").check();
    await form.getByRole("button").click();
    const row = page.getByTestId("privacy-case");
    await expect(row).toContainText(labels.PENDING);
    await expect(row.getByRole("button")).toHaveCount(0);
    await reviewer.goto(route + "/privacy");
    const review = reviewer.getByTestId("privacy-case");
    await expect(review).toContainText(labels.PENDING);
    await expect(review).not.toContainText(stay.guestEmail!);
    await review.locator('[name="reference"]').fill(randomUUID());
    await review.locator("select").selectOption("APPROVE");
    for (const current of [page, reviewer]) {
      expect(await current.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
      expect((await new AxeBuilder({ page: current }).analyze()).violations).toEqual([]);
    }
    await review.getByRole("button").click();
    await expect(review).toContainText(labels.APPROVED);
    await expect(review.getByRole("button")).toHaveCount(0);
    await page.reload();
    const downloadButton = row.getByRole("button", { name: labels.download });
    const unexpectedFiles: string[] = [];
    page.on("download", file => unexpectedFiles.push(file.suggestedFilename()));
    await page.route("**/api/reservations/guest-privacy/download", handler => handler.fulfill({
      status: 200, headers: { "content-disposition": 'attachment; filename="guest-contact.json"',
        "cache-control": "private, no-store", "content-type": "application/json" },
      json: { email: "guest@example.test", phone: "000" }
    }), { times: 1 });
    await downloadButton.click();
    await expect(panel.getByRole("status")).toHaveText(labels.failed);
    await expect(downloadButton).toBeEnabled();
    expect(unexpectedFiles).toEqual([]);
    const response = page.waitForResponse(res => res.url().endsWith("/api/reservations/guest-privacy/download"));
    const download = page.waitForEvent("download");
    await row.getByRole("button", { name: labels.download }).click();
    expect((await response).headers()["cache-control"]).toContain("no-store");
    expect(JSON.parse(await readFile(await (await download).path(), "utf8"))).toEqual({ email: stay.guestEmail });
    await expect(row).toContainText(labels.DOWNLOADED);
    expect(unexpectedFiles).toEqual(["guest-contact.json"]);
    await expect(row.getByRole("button")).toHaveCount(0);
    const forbidden = await page.request.post("/api/reservations/guest-privacy/request", {
      data: { reservationId }, headers: { Origin: "https://unrelated.example.test" }
    });
    expect(forbidden.status()).toBe(403);
    expect(forbidden.headers()["cache-control"]).toContain("no-store");
  } finally { await other.close(); await db.$disconnect(); }
});
