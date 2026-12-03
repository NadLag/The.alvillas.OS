import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { formatCurrencyAmount } from "@/i18n/format";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { withTenant } from "@/platform/db/tenant";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";
import en from "../../messages/en.json" with { type: "json" };
import fr from "../../messages/fr.json" with { type: "json" };
import ar from "../../messages/ar.json" with { type: "json" };
import { completeE2EAdminMfa, e2eEmail, ensureE2EAdmin, waitForE2EAdminLoginWindow } from "./support/auth";

const messages = { en, fr, ar };
const categories = { en: "Configured review category", fr: "Catégorie de consultation configurée", ar: "فئة مراجعة مضبوطة" };
const amount = "1234567890123456.07";
const path = "/api/finance/tax-hooks/read";

for (const locale of ["en", "fr", "ar"] as const) test(`Configuration resolves the original effective tax rules in ${locale}`, async ({ page }, info) => {
  const databaseUrl = process.env.DATABASE_URL;
  test.skip(!databaseUrl, "Real local PostgreSQL required");
  test.setTimeout(90000);
  if (!databaseUrl || !["localhost", "127.0.0.1"].includes(new URL(databaseUrl).hostname)) {
    throw new Error("Native tax acceptance requires local PostgreSQL");
  }

  const organizationId = bootstrapOrganizationId, db = new PrismaClient();
  const email = e2eEmail(`tax-lookup-${randomUUID().slice(0, 8)}`, info.project.name);
  const password = process.env.ADMIN_PASSWORD ?? "correct horse battery staple";
  try {
    await ensureE2EAdmin(email, password);
    await page.goto("/en/login");
    await waitForE2EAdminLoginWindow(page, email);
    await page.getByTestId("login-email").fill(email);
    await page.getByTestId("login-password").fill(password);
    await page.getByTestId("login-submit").click();
    await expect(page.getByTestId("login-mfa-step")).toBeVisible();
    const [mfa] = await Promise.all([
      page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/en/login"),
      completeE2EAdminMfa(page, email)
    ]);
    expect(mfa.ok()).toBe(true);
    await expect(page).toHaveURL(/\/en\/app$/u);

    const { actorId, propertyId, policy } = await withTenant(db, organizationId, async tx => {
      const { id: actorId } = await tx.userAccount.findFirstOrThrow({ where: { organizationId, email }, select: { id: true } });
      const { id: propertyId } = await tx.property.create({ data: { organizationId, name: `Tax lookup villa ${randomUUID().slice(0, 8)}`,
        addressLine1: "Test", city: "Marrakech", propertyType: "VILLA", bedrooms: 2, bathrooms: 2, maxGuests: 4, amenities: [], photoUrls: [] } });
      const policy = await new ConfigRuleRepository(tx, organizationId).createVersion({ key: "finance.tax", scopeType: "property", scopeId: propertyId,
        effectiveFrom: new Date("2020-01-01"), createdBy: actorId, reason: "Original native review fixture without country treatment",
        value: { taxes: [{ key: "fixture_tax", amount, rate_bps: 725, currency: "MAD", tax_hook: {
          category: { key: "fixture_category", labels: categories },
          contexts: [{ kind: "PROPERTY", properties: { mode: "SELECTED", ids: [propertyId] } },
            { kind: "SERVICE", properties: { mode: "ANY" }, services: { mode: "SELECTED", keys: ["fixture_service"] } },
            { kind: "TRANSACTION", properties: { mode: "ANY" }, transactionTypes: { mode: "SELECTED", keys: ["fixture_transaction"] } }]
        } }] } });
      return { actorId, propertyId, policy };
    });
    const original = () => withTenant(db, organizationId, tx => tx.$queryRaw`
      SELECT 'journal' AS kind,id::text,xmin::text,to_jsonb(t) AS body FROM financial_transaction t WHERE organization_id=${organizationId}::uuid
      UNION ALL SELECT 'posting',id::text,xmin::text,to_jsonb(p) FROM posting p WHERE organization_id=${organizationId}::uuid
      UNION ALL SELECT 'policy',id::text,xmin::text,to_jsonb(c) FROM config_rule c WHERE id=${policy.id}::uuid ORDER BY kind,id`);
    const before = await original();
    await page.goto(`/${locale}/app/configuration`);
    const lookup = page.getByTestId("tax-hook-lookup"), result = page.getByTestId("tax-hook-result");
    await expect(lookup).toBeVisible();
    const copy = messages[locale].TaxHookLookup;
    await lookup.getByTestId("tax-hook-property-search").fill(propertyId);
    await lookup.getByTestId("tax-hook-property").selectOption(propertyId);
    await lookup.getByLabel(copy.asOf).fill("2031-05-01T00:00");
    const base = { propertyId, occurredAt: "2031-05-01T00:00:00Z" };
    const submit = async () => {
      const posted = page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === "POST");
      await lookup.getByRole("button", { name: copy.lookup }).click();
      const response = await posted;
      expect(response.status()).toBe(200);
      expect(response.headers()["cache-control"]).toBe("private, no-store");
      return response;
    };
    const property = await submit();
    expect(property.request().postDataJSON()).toEqual({ ...base, kind: "PROPERTY" });
    expect(await property.json()).toMatchObject({ status: "MATCHED", source: { id: policy.id, version: policy.version }, assessedLiability: null });
    await expect(result.getByRole("heading", { name: categories[locale] })).toBeVisible();
    await expect(result.getByText(formatCurrencyAmount(locale, amount, "MAD"), { exact: true })).toBeVisible();
    await expect(result.locator('time[datetime="2020-01-01T00:00:00.000Z"]')).toBeVisible();

    await lookup.getByLabel(copy.context).selectOption("SERVICE");
    await expect(result).toHaveCount(0);
    await lookup.getByLabel(copy.serviceKey).fill("fixture_service");
    const service = await submit();
    expect(service.request().postDataJSON()).toEqual({ ...base, kind: "SERVICE", serviceKey: "fixture_service" });
    await expect(result.getByRole("heading", { name: categories[locale] })).toBeVisible();

    await lookup.getByLabel(copy.context).selectOption("TRANSACTION");
    await lookup.getByLabel(copy.transactionType).fill("other_transaction");
    const transaction = await submit();
    expect(transaction.request().postDataJSON()).toEqual({ ...base, kind: "TRANSACTION", transactionType: "other_transaction" });
    await expect(result.getByRole("status")).toHaveText(copy.states.NO_MATCH);
    await expect(result.getByText(formatCurrencyAmount(locale, amount, "MAD"))).toHaveCount(0);

    expect(await original()).toEqual(before);
    const audit = await withTenant(db, organizationId, tx => tx.auditLog.findMany({ where: { resourceType: "tax_policy_hook", actorId } }));
    expect(audit).toHaveLength(3);
    expect(audit.every(event => event.resourceId === policy.id && event.action === "finance.tax_hooks.read")).toBe(true);
    expect(JSON.stringify(audit.map(event => event.after))).not.toContain(amount);
    await withTenant(db, organizationId, tx => tx.roleAssignment.updateMany({ where: { userAccountId: actorId, archivedAt: null }, data: { archivedAt: new Date() } }));
    const denied = await page.request.post(path, { headers: { Origin: new URL(page.url()).origin }, data: { ...base, kind: "PROPERTY" } });
    expect(denied.status()).toBe(403);
    await page.reload();
    await expect(lookup).toHaveCount(0);
  } finally {
    await db.$disconnect();
  }
});
