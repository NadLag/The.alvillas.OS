import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { calendarDateAt, formatCurrency } from "@/i18n/format";
import { getCompanyPerformanceReport } from "@/modules/finance/application/company-performance-report";
import { tickScheduledReports } from "@/modules/finance/application/scheduled-report-job";
import { accountingPeriodPolicyKey } from "@/modules/finance/domain/accounting-period";
import { companyReportMetrics } from "@/modules/finance/domain/performance-report";
import { dueReportPeriod, reportSchedulesKey, type ScheduledReport } from "@/modules/finance/domain/scheduled-report";
import { PerformanceReportRepository } from "@/modules/finance/infrastructure/performance-report-repository";
import { authContextForAccountInTransaction } from "@/platform/authz/account-context";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { withTenant } from "@/platform/db/tenant";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";
import { completeE2EAdminMfa, e2eEmail, ensureE2EAdmin, waitForE2EAdminLoginWindow } from "./support/auth";
import en from "../../messages/en.json" with { type: "json" };
import fr from "../../messages/fr.json" with { type: "json" };
import ar from "../../messages/ar.json" with { type: "json" };

test.use({ timezoneId: "America/Denver" });
test("scheduled company report opens the original period from a single private inbox notice", async ({ page }, info) => {
  test.setTimeout(240_000);
  const target = new URL(process.env.DATABASE_URL ?? "about:blank");
  if (!["127.0.0.1", "localhost"].includes(target.hostname) ||
      !(target.pathname.startsWith("/alvillas_automation_") || (process.env.GITHUB_ACTIONS === "true" && target.pathname === "/alvillas_os"))) {
    throw new Error("Use an isolated browser test database");
  }
  const org = bootstrapOrganizationId;
  const db = new PrismaClient();
  const email = e2eEmail("report-" + randomUUID().slice(0, 8), info.project.name);
  const password = randomUUID() + "-Qa!";
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.name));
  try {
    await ensureE2EAdmin(email, password);
    await page.goto("/en/login");
    await waitForE2EAdminLoginWindow(page, email);
    await page.getByTestId("login-email").fill(email);
    await page.getByTestId("login-password").fill(password);
    await page.getByTestId("login-submit").click();
    await completeE2EAdminMfa(page, email);
    await expect(page).toHaveURL(/\/en\/app$/u);

    const { actor, schedule, period, rule } = await withTenant(db, org, async tx => {
      const user = await tx.userAccount.findFirstOrThrow({ where: { organizationId: org, email } });
      const authContext = await authContextForAccountInTransaction(tx, org, user.id);
      const rules = new ConfigRuleRepository(tx, org);
      const repository = new PerformanceReportRepository(tx, org);
      const scopes = [{ scopeType: "organization", scopeId: null }] as const;
      const calendar = await rules.resolve({ key: accountingPeriodPolicyKey, scopes });
      if (!calendar && !(await repository.settings()).timezone) {
        await rules.createVersion({ key: accountingPeriodPolicyKey, scopeType: "organization", createdBy: user.id,
          reason: "Explicit civil calendar for the report recipient", effectiveFrom: new Date("2020-01-01"),
          value: { timezone: "Africa/Casablanca", allow_early_close: false, max_reopen_seconds: 60 } });
      }
      await tx.currency.upsert({ where: { code: "MAD" }, update: {}, create: { code: "MAD", name: "MAD", minorUnit: 2 } });
      const { now, timezone } = await repository.configuration();
      const on = calendarDateAt(now, timezone);
      const day = new Date(on + "T00:00:00Z").getUTCDay() || 7;
      const schedule: ScheduledReport = {
        id: randomUUID(), kind: "COMPANY", recipients: [user.id], starts_on: on, currency: "MAD",
        occurrence: { frequency: "WEEKLY", day }, time: "00:00", channels: ["in_app"]
      };
      const period = dueReportPeriod(schedule, now, timezone);
      if (!period) throw Error("Expected today's occurrence");
      const rule = await rules.createVersion({ key: reportSchedulesKey, scopeType: "organization", createdBy: user.id,
        reason: "One private in-app report for this financial reviewer", effectiveFrom: now,
        effectiveTo: new Date(now.getTime() + 15 * 60_000), value: { schedules: [schedule] } });
      return { actor: { organizationId: org, actorId: user.id, authContext }, schedule, period, rule };
    });
    const query = { fromOn: period.fromOn, toOn: period.toOn, currency: "MAD" };
    const original = await getCompanyPerformanceReport(actor, query, { db });
    const results = await Promise.all([tickScheduledReports(org, { db }), tickScheduledReports(org, { db })]);
    expect(results.map(result => result.scheduled).sort()).toEqual([0, 1]);
    expect(results.every(result => result.blocked === 0)).toBe(true);
    const delivery = () => withTenant(db, org, async tx => {
      const rows = await tx.reportRun.findMany({ where: { organizationId: org, scheduleId: schedule.id } });
      expect(rows).toHaveLength(1);
      const run = rows[0];
      expect(run).toMatchObject({ recipientId: actor.actorId, configRuleId: rule.id, sourceFingerprint: original.sourceFingerprint,
        channels: ["in_app"], currency: query.currency, fromOn: new Date(query.fromOn), toOn: new Date(query.toOn), scheduledOn: new Date(period.scheduledOn) });
      const notices = await tx.notification.findMany({ where: { organizationId: org, kind: "report_ready", targetId: run.id } });
      expect(notices).toHaveLength(1);
      expect(notices[0].recipientId).toBe(actor.actorId);
      expect(await tx.auditLog.count({ where: { organizationId: org, action: "finance.report.scheduled", resourceId: run.id } })).toBe(1);
      return { run, notice: notices[0] };
    });
    const { notice, run } = await delivery();
    expect(notice.readAt).toBeNull();
    const metrics = companyReportMetrics(original);
    for (const locale of ["en", "fr", "ar"] as const) {
      const messages = { en, fr, ar }[locale];
      await page.goto("/" + locale + "/app");
      await page.getByTestId("notification-bell").click();
      const item = page.locator('[data-notification-id="' + notice.id + '"]');
      await expect(item).toContainText(messages.Notifications.kinds.report_ready);
      await expect(item).not.toContainText(email);
      await item.getByRole("button", { name: messages.Notifications.open, exact: true }).click();
      await expect.poll(() => new URL(page.url()).pathname + new URL(page.url()).search)
        .toBe("/" + locale + "/app/reports/company?" + new URLSearchParams(query).toString());
      const report = page.getByTestId("company-performance-report");
      await expect(report).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
      for (const [field, value] of Object.entries(query)) await expect(report.locator('[name="' + field + '"]')).toHaveValue(value);
      const labels: Record<string, string> = messages.PerformanceReports.metric;
      for (const metric of [...metrics.financial, ...metrics.cash]) {
        if (!("amount" in metric) || !metric.amount) continue;
        const label = report.getByText(labels[metric.key], { exact: true }).first();
        await expect(label.locator("xpath=../dd")).toHaveText(formatCurrency(locale, metric.amount));
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      expect((await new AxeBuilder({ page }).include("main").analyze()).violations).toEqual([]);
    }
    const verified = await delivery();
    expect(verified.notice.id).toBe(notice.id);
    expect(verified.notice.readAt).toBeInstanceOf(Date);
    expect(verified.run).toEqual(run);
    expect(errors).toEqual([]);
  } finally {
    await db.$disconnect();
  }
});
