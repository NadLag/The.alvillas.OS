import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { expect, test } from "@playwright/test";
import { hashPassword } from "@/platform/auth/password";
import { withTenant } from "@/platform/db/tenant";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";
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
  let accountId: string | undefined;

  try {
    const passwordHash = await hashPassword(password);
    const fixture = await withTenant(db, organizationId, async (tx) => {
      const villa = { organizationId, addressLine1: "Synthetic fixture address", city: "Marrakech", propertyType: "VILLA" as const,
        bedrooms: 1, bathrooms: 1, maxGuests: 2, amenities: [], photoUrls: [] };
      const property = await tx.property.create({ data: { ...villa, name: allowedName } });
      await tx.property.create({ data: { ...villa, name: deniedName } });
      const person = await tx.person.create({ data: { organizationId, displayName: "Scoped Command Center fixture" } });
      const account = await tx.userAccount.create({ data: { organizationId, personId: person.id, email, passwordHash,
        authCredentials: { create: { organizationId, type: "PASSWORD", secretHash: passwordHash } } } });
      const role = await tx.role.create({ data: { organizationId, key: `command-search-${randomUUID()}`, name: "Scoped property search" } });
      const grant = await tx.permission.findFirstOrThrow({ where: { organizationId, key: "property:view" } });
      await tx.rolePermission.create({ data: { organizationId, roleId: role.id, permissionId: grant.id } });
      await tx.roleAssignment.create({ data: { organizationId, roleId: role.id, personId: person.id, userAccountId: account.id,
        scopeType: "property", scopeId: property.id, validFrom: new Date("2020-01-01") } });
      return { accountId: account.id, propertyId: property.id };
    });
    accountId = fixture.accountId;
    await page.goto("/en/login");
    await page.getByTestId("login-email").fill(email);
    await page.getByTestId("login-password").fill(password);
    await Promise.all([
      page.waitForURL(/\/en\/app$/u, { timeout: 30_000 }),
      page.getByTestId("login-submit").click()
    ]);

    for (const [locale, messages] of Object.entries({ en, fr, ar })) {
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
