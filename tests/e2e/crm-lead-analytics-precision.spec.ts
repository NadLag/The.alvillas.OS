import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { expect, test } from "@playwright/test";
import { captureLead } from "@/modules/crm/application/lead-capture-service";
import { leadAnalyticsPolicyKey } from "@/modules/crm/domain/lead-analytics";
import { leadCapturePolicyKey } from "@/modules/crm/domain/lead-capture";
import { authContextForAccount } from "@/platform/authz/account-context";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { withTenant } from "@/platform/db/tenant";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";
import { nativeLeadInput } from "../integration/support/lead-fixture";
import { completeE2EAdminMfa, e2eEmail, ensureE2EAccount, waitForE2EAdminLoginWindow } from "./support/auth";
import { configuredCapturePolicy } from "./support/crm-fixtures";
import { utcDateTimeLocalValue } from "./support/date-time-local";
import en from "../../messages/en.json" with { type: "json" };
import fr from "../../messages/fr.json" with { type: "json" };
import ar from "../../messages/ar.json" with { type: "json" };

const messages = { en, fr, ar };
const organizationId = bootstrapOrganizationId;

for (const locale of ["en", "fr", "ar"] as const) {
  test(`Acquisition analytics displays exact cohort bounds in ${locale}`, async ({ page }, info) => {
    test.setTimeout(120000);
    const db = new PrismaClient();
    const email = e2eEmail(`analytics-precision-${locale}-${randomUUID()}`, info.project.name);
    const password = process.env.ADMIN_PASSWORD ?? "correct horse battery staple";
    try {
      await ensureE2EAccount(email, password, { permissionKeys: ["lead:create", "lead:view", "lead:export"], page });
      const capture = await configuredCapturePolicy(db, organizationId);
      const actorId = await withTenant(db, organizationId, async (tx) => {
        const account = await tx.userAccount.findUniqueOrThrow({
          where: { organizationId_email: { organizationId, email } },
          select: { id: true },
        });
        const config = new ConfigRuleRepository(tx, organizationId);
        const rule = { scopeType: "organization" as const, createdBy: account.id, effectiveFrom: new Date("2020-01-01") };
        await config.createVersion({
          ...rule,
          key: leadAnalyticsPolicyKey,
          value: {
            source: "NATIVE_LEAD_CAPTURE_AND_OWNER_CONVERSION",
            attribution: "ORIGINAL_CAPTURE",
            conversion: "NATIVE_OWNER_CONVERSION",
            labels: "RETAIN_CAPTURED_SOURCE_LABELS",
            max_range_seconds: 31536000,
            max_source_groups: 1000,
            read_admission: { requests: 1000, window_seconds: 3600 },
          },
          reason: "Native CRM analytics fixture",
        });
        const retained = await config.resolve({
          key: leadCapturePolicyKey, scopes: [{ scopeType: "organization", scopeId: null }],
        });
        expect(retained?.id).toBe(capture.id);
        expect(retained?.createdBy).toBe(capture.createdBy);
        expect(retained?.createdBy).not.toBe(account.id);
        return account.id;
      });
      const actor = { organizationId, actorId, authContext: await authContextForAccount(organizationId, actorId, { db }) };
      const lead = await captureLead(actor, nativeLeadInput({ locale }), { db });
      const { createdAt } = await withTenant(db, organizationId, (tx) =>
        tx.lead.findUniqueOrThrow({ where: { organizationId_id: { organizationId, id: lead.id } }, select: { createdAt: true } }),
      );

      await page.goto("/en/login");
      await waitForE2EAdminLoginWindow(page, email);
      await page.getByTestId("login-email").fill(email);
      await page.getByTestId("login-password").fill(password);
      await page.getByTestId("login-submit").click();
      await completeE2EAdminMfa(page, email);
      await expect(page).toHaveURL(/\/en\/app/u);
      await page.setViewportSize({ width: 360, height: 800 });
      await page.goto(`/${locale}/app/crm/analytics`);
      await expect(page.getByTestId("lead-analytics-form")).toBeVisible();

      const { LeadAnalytics: copy } = messages[locale];
      const report = page.getByTestId("lead-analytics-report");
      const number = new Intl.NumberFormat(locale);
      const timestamp = new Intl.DateTimeFormat(locale, {
        timeZone: "UTC",
        timeZoneName: "short",
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
        fractionalSecondDigits: 3,
      });
      const readCohort = async (from: Date, until: Date, expected: "0" | "1") => {
        await page.getByTestId("lead-analytics-from").fill(utcDateTimeLocalValue(from));
        await page.getByTestId("lead-analytics-until").fill(utcDateTimeLocalValue(until));
        const response = page.waitForResponse((match) => new URL(match.url()).pathname === "/api/crm/leads/analytics/read");
        await page.getByTestId("lead-analytics-run").click();
        const result = await response;
        expect(result.status()).toBe(200);
        expect(result.request().postDataJSON()).toEqual({ from: from.toISOString(), until: until.toISOString() });
        await expect(report.getByTestId("lead-analytics-totals")).toHaveText(copy.conversionFraction
          .replace("{converted}", number.format(0)).replace("{captured}", number.format(BigInt(expected))));
        const window = copy.actualWindow.replace("{from}", timestamp.format(from)).replace("{until}", timestamp.format(until));
        await expect(report.getByText(window, { exact: true })).toBeVisible();
        const audit = await withTenant(db, organizationId, (tx) => tx.auditLog.findFirstOrThrow({
          where: { actorId, action: "crm.lead_analytics_read" },
          orderBy: { occurredAt: "desc" },
          select: { occurredAt: true },
        }));
        await expect(report.getByText(copy.observedAt.replace("{date}", timestamp.format(audit.occurredAt)), { exact: true })).toBeVisible();
      };
      await readCohort(createdAt, new Date(createdAt.getTime() + 1), "1");
      await readCohort(new Date(createdAt.getTime() - 1), createdAt, "0");
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    } finally {
      await db.$disconnect();
    }
  });
}
