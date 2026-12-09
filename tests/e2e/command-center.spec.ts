import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { expect, test } from "@playwright/test";
import { hashPassword } from "@/platform/auth/password";
import { withTenant } from "@/platform/db/tenant";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";
import { calendarDateAt } from "@/i18n/format";
import en from "../../messages/en.json" with { type: "json" };
import fr from "../../messages/fr.json" with { type: "json" };
import ar from "../../messages/ar.json" with { type: "json" };

test("Command Center search keeps unrelated property and finance results private in each locale", async ({ page }) => {
  test.setTimeout(120_000);
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (process.env.VERCEL || !["127.0.0.1", "localhost"].includes(url.hostname) ||
    !(url.pathname.startsWith("/alvillas_automation_") || process.env.GITHUB_ACTIONS === "true" && url.pathname === "/alvillas_os")) {
    throw new Error("Command Center browser fixtures require an isolated database");
  }
  const db = new PrismaClient({ datasourceUrl: url.toString() });
  const organizationId = bootstrapOrganizationId;
  const email = `command-search-${randomUUID()}@example.test`;
  const password = randomUUID() + randomUUID();
  const query = `Command search ${randomUUID().slice(0, 8)}`;
  const allowedName = `${query} assigned property`;
  const deniedName = `${query} other property`;
  const jobTitle = { en: "Prepare the synthetic villa", fr: "Préparer la villa fictive", ar: "تجهيز الفيلا التجريبية" };
  const timezone = "Africa/Casablanca";
  let accountId: string | undefined;

  try {
    const passwordHash = await hashPassword(password);
    const fixture = await withTenant(db, organizationId, async (tx) => {
      const villa = { organizationId, addressLine1: "Synthetic fixture address", city: "Marrakech", propertyType: "VILLA" as const,
        bedrooms: 1, bathrooms: 1, maxGuests: 2, amenities: [], photoUrls: [], timezone };
      const property = await tx.property.create({ data: { ...villa, name: allowedName } });
      const outside = await tx.property.create({ data: { ...villa, name: deniedName } });
      const today = new Date(calendarDateAt(new Date(), timezone) + "T00:00:00Z");
      const day = (offset: number) => new Date(today.getTime() + offset * 86_400_000);
      const booking = (propertyId: string, starts: number, ends: number) => tx.reservation.create({ data: {
        organizationId, propertyId, source: "MANUAL", status: "CONFIRMED", reference: `SCOPED-COMMAND-${randomUUID()}`,
        guestName: "Synthetic Command Center guest", checkIn: day(starts), checkOut: day(ends), nights: ends - starts,
        idempotencyKey: randomUUID()
      }, select: { id: true, reference: true } });
      const [arrival, departure, unrelatedArrival, unrelatedDeparture] = await Promise.all([booking(property.id, 0, 1), booking(property.id, -1, 0),
        booking(outside.id, 0, 1), booking(outside.id, -1, 0)]);
      const person = await tx.person.create({ data: { organizationId, displayName: "Scoped Command Center fixture" } });
      const account = await tx.userAccount.create({ data: { organizationId, personId: person.id, email, passwordHash,
        authCredentials: { create: { organizationId, type: "PASSWORD", secretHash: passwordHash } } } });
      const role = await tx.role.create({ data: { organizationId, key: `command-search-${randomUUID()}`, name: "Scoped property search" } });
      for (const key of ["property:view", "reservation:view", "task:view"]) {
        const grant = await tx.permission.findFirstOrThrow({ where: { organizationId, key } });
        await tx.rolePermission.create({ data: { organizationId, roleId: role.id, permissionId: grant.id } });
      }
      await tx.roleAssignment.create({ data: { organizationId, roleId: role.id, personId: person.id, userAccountId: account.id,
        scopeType: "property", scopeId: property.id, validFrom: new Date("2020-01-01") } });
      const job = (propertyId: string, state: string) => tx.operationTask.create({ data: { organizationId, propertyId,
        type: "CLEANING", state, dueDate: today, titleTranslations: jobTitle, createdBy: account.id, idempotencyKey: randomUUID() },
      select: { id: true } });
      const [incomplete, skipped, unrelatedJob] = await Promise.all([job(property.id, "PLANNED"), job(property.id, "SKIPPED"), job(outside.id, "PLANNED")]);
      return { accountId: account.id, propertyId: property.id, arrival, departure, unrelated: [unrelatedArrival, unrelatedDeparture],
        incomplete, skipped, unrelatedJob };
    });
    accountId = fixture.accountId;
    await page.goto("/en/login");
    await page.getByTestId("login-email").fill(email);
    await page.getByTestId("login-password").fill(password);
    await Promise.all([
      page.waitForURL(/\/en\/app$/u, { timeout: 30_000 }),
      page.getByTestId("login-submit").click()
    ]);

    const catalogs = { en, fr, ar };
    for (const locale of ["en", "fr", "ar"] as const) {
      const messages = catalogs[locale];
      const t = messages.CommandSearch;
      await page.goto(`/${locale}/app/command-center/search`);
      await expect(page.getByRole("heading", { name: t.title, exact: true })).toBeVisible();
      await page.getByRole("searchbox", { name: t.query, exact: true }).fill(query);
      await page.getByRole("button", { name: t.title, exact: true }).click();
      await expect(page.getByRole("link", { name: allowedName, exact: true }))
        .toHaveAttribute("href", `/${locale}/app/properties/${fixture.propertyId}`);
      await expect(page.getByText(deniedName, { exact: true })).toHaveCount(0);
      await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const denied = await page.goto(`/${locale}/app/command-center/finance`);
      expect(denied?.status()).toBeLessThan(500);
      await expect(page.getByTestId("command-center-finance")).toHaveCount(0);

      await page.setViewportSize({ width: 360, height: 800 });
      await page.goto(`/${locale}/app/command-center?view=turnovers`);
      const today = page.getByTestId("command-center-today");
      await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
      const turnover = today.locator("li.resource-row").filter({ has: page.getByRole("heading", { name: allowedName, exact: true }) });
      for (const booking of [fixture.arrival, fixture.departure]) {
        await expect(turnover.locator(`a[href="/${locale}/app/reservations/${booking.id}"]`)).toContainText(booking.reference);
      }
      await expect(today.getByText(deniedName, { exact: true })).toHaveCount(0);
      for (const booking of fixture.unrelated) {
        await expect(today.locator(`a[href="/${locale}/app/reservations/${booking.id}"]`)).toHaveCount(0);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
      for (const [view, booking, outside] of [["arrivals", fixture.arrival, fixture.unrelated[0]],
        ["departures", fixture.departure, fixture.unrelated[1]]] as const) {
        await today.locator(`a[href="/${locale}/app/command-center?view=${view}"]`).click();
        await expect(today.getByRole("heading", { name: messages.CommandToday[view], exact: true })).toBeVisible();
        await expect(today.locator(`a[href="/${locale}/app/reservations/${booking.id}"]`)).toContainText(booking.reference);
        await expect(today.locator(`a[href="/${locale}/app/reservations/${outside.id}"]`)).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
      }
      await today.locator(`a[href="/${locale}/app/command-center?view=incomplete"]`).click();
      await expect(today.getByRole("heading", { name: messages.CommandToday.incomplete, exact: true })).toBeVisible();
      const jobLink = today.getByRole("link", { name: jobTitle[locale], exact: true });
      await expect(jobLink).toHaveAttribute("href", `/${locale}/app/operations/${fixture.incomplete.id}`);
      for (const job of [fixture.skipped, fixture.unrelatedJob]) {
        await expect(today.locator(`a[href="/${locale}/app/operations/${job.id}"]`)).toHaveCount(0);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
      await jobLink.click();
      await expect(page.getByTestId("operation-detail-page").getByRole("heading", { name: jobTitle[locale], exact: true })).toBeVisible();
    }
  } finally {
    if (accountId) await withTenant(db, organizationId, async (tx) => {
      const now = new Date();
      await tx.authCredential.updateMany({ where: { organizationId, userAccountId: accountId, revokedAt: null }, data: { revokedAt: now } });
      await tx.authSession.updateMany({ where: { organizationId, userAccountId: accountId, revokedAt: null }, data: { revokedAt: now } });
      await tx.userAccount.updateMany({ where: { organizationId, id: accountId }, data: {
        status: "DEACTIVATED", deactivatedAt: now, passwordHash: null, sessionVersion: { increment: 1 }
      } });
    });
    await db.$disconnect();
  }
});
