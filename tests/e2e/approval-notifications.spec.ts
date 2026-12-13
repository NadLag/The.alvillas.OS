import { chromium, expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { PrismaClient } from "@prisma/client";
import { e2eEmail, ensureE2EAdmin, completeE2EAdminMfa, waitForE2EAdminLoginWindow } from "./support/auth";
import { setPropertyCity } from "./support/property-form";
import { installTestPushSubscription, displayAndClickPush } from "./support/push";
import { deliverPushChannel } from "@/platform/notifications/push-delivery-service";
import { WebPushNotificationChannel } from "@/platform/providers/web-push";
import { withTenant } from "@/platform/db/tenant";
import webpush from "web-push";

// Keep the other operator's live browser identity. A redirect to login must
// never satisfy a recipient-only 404 check.
async function otherRecipientStatus(page: Page, path: string) {
  return page.evaluate(async url => {
    const response = await fetch(url, { credentials: "same-origin", cache: "no-store", redirect: "error" });
    return response.status;
  }, path);
}

test.describe("approval notification lifecycle", () => {
  test.skip(!process.env.DATABASE_URL, "DATABASE_URL is required for real approval E2E");
  test("configured approver opens each real request from notifications and approves or rejects on desktop and mobile", async ({ page, browser }, testInfo) => {
    test.setTimeout(240000);
    const suffix = `${testInfo.project.name}-${Date.now()}`;
    const requesterEmail = e2eEmail("approval-requester", suffix); const approverEmail = e2eEmail("approval-approver", suffix);
    const password = process.env.ADMIN_PASSWORD ?? "correct horse battery staple";
    await ensureE2EAdmin(requesterEmail, password); await ensureE2EAdmin(approverEmail, password);
    async function login(target: typeof page, email: string) {
      await target.goto("/en/login"); await waitForE2EAdminLoginWindow(target, email);
      await target.getByTestId("login-email").fill(email); await target.getByTestId("login-password").fill(password);
      await target.getByTestId("login-submit").click(); await completeE2EAdminMfa(target, email); await expect(target).toHaveURL(/\/en\/app$/u);
    }
    await login(page, requesterEmail);
    const origin = new URL(page.url()).origin;
    const client = new PrismaClient(); const approverContext = await browser.newContext({ baseURL: origin, viewport: page.viewportSize(), isMobile: testInfo.project.name === "field-mobile" });
    try {
      const approver = await client.userAccount.findFirstOrThrow({ where: { email: approverEmail } });
      const ownerName = `Approval owner ${suffix}`; const propertyName = `Approval villa ${suffix}`;
      await page.goto("/en/app/owners"); await page.getByTestId("owner-display-name").fill(ownerName);
      await page.getByTestId("owner-email").fill(`approval-owner-${suffix}@example.test`); await page.getByTestId("owner-submit").click();
      await expect(page.getByRole("heading", { name: ownerName })).toBeVisible(); await page.goto("/en/app/properties");
      await page.getByTestId("property-owner").selectOption({ label: ownerName }); await page.getByTestId("property-name").fill(propertyName);
      await page.getByTestId("property-type").fill("Villa"); await page.getByTestId("property-address").fill("Approval road"); await setPropertyCity(page, "Marrakech");
      await page.getByTestId("property-bedrooms").fill("2"); await page.getByTestId("property-bathrooms").fill("2"); await page.getByTestId("property-max-guests").fill("4");
      await page.getByTestId("property-submit").click(); await expect(page).toHaveURL(/\/en\/app\/properties\/[a-f0-9-]+$/u, { timeout: 30000 }); await expect(page.getByRole("heading", { name: propertyName })).toBeVisible();
      const property = await client.property.findFirstOrThrow({ where: { name: propertyName, organizationId: approver.organizationId } });
      await page.goto("/en/app/notifications"); await expect(page.getByTestId("routing-in-app")).toBeVisible();
      await page.getByTestId("routing-event").selectOption("approval_requested"); await expect(page.getByTestId("routing-in-app")).toBeVisible();
      await page.getByTestId("routing-scope").selectOption(property.id); await page.getByTestId(`routing-person-${approver.personId}`).check();
      await page.getByTestId("routing-reason").fill("Route property approvals to the configured reviewer"); await page.getByTestId("routing-save").click();
      await expect(page.getByTestId("routing-status")).toContainText("Routing saved");
      const reviewer = await approverContext.newPage(); await login(reviewer, approverEmail);
      if (testInfo.project.name === "field-mobile") { await page.setViewportSize({ width: 360, height: 800 }); await reviewer.setViewportSize({ width: 360, height: 800 }); }
      for (const decision of ["APPROVED", "REJECTED"] as const) {
        await page.goto(`/en/app/properties/${property.id}/approvals/new`);
        await page.getByTestId("approval-title").fill(`Review inspection ${decision}`); await page.getByTestId("approval-details").fill("Please review the proposed inspection schedule for this property.");
        await expect(page.getByTestId("approval-request")).toBeEnabled();
        await page.context().setOffline(true); await expect(page.getByTestId("approval-request")).toBeDisabled(); await page.context().setOffline(false);
        await page.getByTestId("approval-request").click(); await expect(page).toHaveURL(/\/en\/app\/approvals\/[a-f0-9-]+$/u);
        const id = page.url().split("/").at(-1)!; await expect(page.getByTestId("approval-approve")).toHaveCount(0);
        const digestLinkNotice = await withTenant(client, approver.organizationId, (tx) => tx.notification.findFirstOrThrow({ where: { recipientId: approver.id, targetId: id, kind: "approval_requested" } }));
        await reviewer.reload(); await reviewer.getByTestId("notification-bell").click();
        const notice = reviewer.locator(`[data-notification-id="${digestLinkNotice.id}"]`).filter({ hasText: "An approval needs your decision." }).filter({ has: reviewer.getByText("Unread", { exact: true }) });
        await expect(notice).toHaveCount(1); await notice.getByRole("button", { name: "Open record", exact: true }).click();
        await expect(reviewer).toHaveURL(new RegExp(`/en/app/approvals/${id}$`, "u"));
        await reviewer.goto(`/fr/app/notifications/open/${digestLinkNotice.id}`);
        await expect(reviewer).toHaveURL(new RegExp(`/fr/app/approvals/${id}$`, "u"));
        // Another authorized operator still cannot open this recipient's inbox link.
        expect(await otherRecipientStatus(page, `/en/app/notifications/open/${digestLinkNotice.id}`)).toBe(404);
        await reviewer.goto(`/en/app/approvals/${id}`);
        await reviewer.getByTestId("approval-reason").fill(`Inspection schedule ${decision.toLowerCase()} after review`);
        if (decision === "APPROVED") {
          let failNext = true;
          await reviewer.route(`**/en/app/approvals/${id}`, async (route) => { if (route.request().method() === "POST" && failNext) { failNext = false; await route.abort("failed"); } else await route.continue(); });
          await reviewer.getByTestId("approval-approve").click(); await expect(reviewer.getByTestId("approval-form").getByRole("alert")).toBeVisible();
          await expect(reviewer.getByTestId("approval-reason")).toHaveValue("Inspection schedule approved after review");
        }
        await reviewer.getByTestId(decision === "APPROVED" ? "approval-approve" : "approval-reject").click();
        await expect(reviewer.getByTestId("approval-state")).toHaveText(decision === "APPROVED" ? "Approved" : "Rejected");
        await reviewer.unrouteAll({ behavior: "wait" }); await reviewer.reload(); await expect(reviewer.getByTestId("approval-approve")).toHaveCount(0);
        await reviewer.getByTestId("notification-bell").click(); await expect(reviewer.getByTestId("notification-resolution").filter({ hasText: decision === "APPROVED" ? "Approved" : "Rejected" })).toHaveCount(1);
        await reviewer.keyboard.press("Escape");
        for (const locale of ["en", "fr", "ar"]) {
          await reviewer.goto(`/${locale}/app/approvals/${id}`); await expect(reviewer.getByTestId("approval-state")).toBeVisible();
          await expect(reviewer.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
          expect(await reviewer.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
          expect((await new AxeBuilder({ page: reviewer }).analyze()).violations).toEqual([]);
          await reviewer.screenshot({ path: testInfo.outputPath(`approval-${decision}-${locale}.png`), fullPage: true });
        }
        await reviewer.goto(`/en/app/approvals/${id}`);
        await page.reload(); await page.getByTestId("notification-bell").click();
        await expect(page.getByTestId("notification-item").filter({ hasText: "An approval decision was recorded." })).toHaveCount(decision === "APPROVED" ? 1 : 2);
        await page.keyboard.press("Escape");
      }
      const pushBrowser = await chromium.launch({ channel: "chromium" });
      const pushContext = await pushBrowser.newContext({ baseURL: origin, storageState: await approverContext.storageState(), viewport: testInfo.project.name === "field-mobile" ? { width: 360, height: 800 } : { width: 1440, height: 1000 } });
      try {
        const pushPage = await pushContext.newPage(); await installTestPushSubscription(pushPage, suffix);
        await pushPage.goto("/en/app/notifications");
        await pushPage.getByTestId("notification-push-enabled").check(); await pushPage.getByTestId("notification-push-operations").check();
        await pushPage.getByTestId("notification-preferences-save").click();
        await expect(pushPage.getByTestId("notification-preferences").getByRole("status")).toContainText("Your preferences have been saved.");
        await pushPage.getByTestId("push-enable").click();
        await expect.poll(()=>pushPage.evaluate(()=>navigator.serviceWorker.getRegistration("/").then(registration=>registration?.active?.state??registration?.installing?.state??"unregistered")),{timeout:30000}).toBe("activated");
        await expect(pushPage.getByTestId("push-disable")).toHaveCount(1);
        await page.goto("/en/app/notifications"); await expect(page.getByTestId("routing-in-app")).toBeVisible();
        await page.getByTestId("routing-event").selectOption("approval_requested"); await expect(page.getByTestId("routing-in-app")).toBeVisible();
        await page.getByTestId("routing-scope").selectOption(property.id); await page.getByTestId("routing-push").check();
        await page.getByTestId("routing-reason").fill("Enable consented browser delivery for the selected reviewer"); await page.getByTestId("routing-save").click();
        await expect(page.getByTestId("routing-status")).toContainText("Routing saved");
        await page.goto(`/en/app/properties/${property.id}/approvals/new`);
        await page.getByTestId("approval-title").fill("Review browser notification delivery"); await page.getByTestId("approval-details").fill("Review this operational notification from the authorized browser push.");
        await page.getByTestId("approval-request").click(); await expect(page).toHaveURL(/\/en\/app\/approvals\/[a-f0-9-]+$/u);
        const id = page.url().split("/").at(-1)!;
        const event = await withTenant(client, approver.organizationId, (tx) => tx.outboxEvent.findFirstOrThrow({ where: { type: "notification.channel.requested", payload: { path: ["targetId"], equals: id } } }));
        let transportCalls = 0;
        const channel = new WebPushNotificationChannel(process.env, (subscription, payload, options) => {
          webpush.generateRequestDetails(subscription, payload ?? undefined, options); transportCalls++;
          return Promise.resolve({ statusCode: 201, headers: {}, body: "" });
        });
        await deliverPushChannel(event, { db: client, channel }); await deliverPushChannel(event, { db: client, channel }); expect(transportCalls).toBe(1);
        const delivery = await withTenant(client, approver.organizationId, (tx) => tx.notificationDelivery.findFirstOrThrow({ where: { eventId: event.id } }));
        const payloadRoute = `**/api/notifications/push/${delivery.id}`;
        await pushContext.route(payloadRoute, async route => {
          if (route.request().method() === "GET") await new Promise(resolve => setTimeout(resolve, 6000));
          await route.continue();
        });
        await displayAndClickPush(pushPage, delivery.id); await pushContext.unroute(payloadRoute);
        await expect(pushPage).toHaveURL(`${origin}/en/app/approvals/${id}`);
        await expect(pushPage.getByTestId("approval-reason")).toBeVisible();
        await expect.poll(async () => withTenant(client, approver.organizationId, (tx) => tx.notificationDelivery.findFirstOrThrow({ where: { id: delivery.id } }))).toMatchObject({ displayedAt: expect.any(Date), openedAt: expect.any(Date) });
        expect(await otherRecipientStatus(page, `/api/notifications/push/${delivery.id}`)).toBe(404);
        expect((await pushPage.request.post(`/api/notifications/push/${delivery.id}`)).status()).toBe(403);
        const historyPage = await pushContext.newPage(); await historyPage.goto("/en/app/notifications");
        await expect(historyPage.getByTestId("push-history").getByText("Opened", { exact: true })).toHaveCount(1);
      } finally { await pushContext.close(); await pushBrowser.close(); }
    } finally { await approverContext.close(); await client.$disconnect(); }
  });
});
