import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { authContextForAccount } from "@/platform/authz/account-context";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { withTenant } from "@/platform/db/tenant";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";
import { nextReferenceNumber } from "@/platform/references/reference-number";
import { closeAccountingPeriod, reopenAccountingPeriod } from "@/modules/finance/application/accounting-period-service";
import { accountingPeriodPolicyKey } from "@/modules/finance/domain/accounting-period";
import { AccountingPeriodRepository } from "@/modules/finance/infrastructure/accounting-period-repository";
import { completeE2EAdminMfa, e2eEmail, ensureE2EAdmin, waitForE2EAdminLoginWindow } from "./support/auth";

test("the accounting periods list shows each lock returning at its deadline", async ({ page }, info) => {
  const databaseUrl = process.env.DATABASE_URL;
  test.skip(!databaseUrl, "Real local PostgreSQL required");
  test.setTimeout(180000);
  if (!databaseUrl || !["localhost", "127.0.0.1"].includes(new URL(databaseUrl).hostname)) {
    throw new Error("Native period acceptance requires local PostgreSQL");
  }

  const db = new PrismaClient(), organizationId = bootstrapOrganizationId;
  const email = e2eEmail(`period-list-${randomUUID().slice(0, 8)}`, info.project.name);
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

    const fixture = await withTenant(db, organizationId, async tx => {
      const account = await tx.userAccount.findFirstOrThrow({ where: { organizationId, email }, select: { id: true } });
      const policy = await new ConfigRuleRepository(tx, organizationId).createVersion({
        key: accountingPeriodPolicyKey, scopeType: "organization", scopeId: null,
        effectiveFrom: new Date("2000-01-01"), reason: "Native period list expiry fixture",
        value: { timezone: "Europe/Paris", allow_early_close: false, max_reopen_seconds: 60 }
      });
      const repository = new AccountingPeriodRepository(tx, organizationId);
      const periods = [];
      for (let index = 0; index < 2; index++) {
        const sequence = await nextReferenceNumber(tx, organizationId, "PERIOD_QA");
        const slot = Number(sequence.split("-").at(-1));
        const month = new Date(Date.UTC(1900 - slot, 8, 1)).toISOString().slice(0, 7);
        const bounds = await repository.bounds(month, "Europe/Paris");
        expect(await repository.byMonth(month)).toBeNull();
        expect(await tx.financialTransaction.count({ where: { occurredAt: { gte: bounds.startsAt, lt: bounds.endsAt } } })).toBe(0);
        periods.push({ month, ...bounds });
      }
      return { actorId: account.id, ruleId: policy.id, periods };
    });
    const actor = { organizationId, actorId: fixture.actorId, authContext: await authContextForAccount(organizationId, fixture.actorId, { db }) };
    const periods = await Promise.all(fixture.periods.map(async period => ({ ...period, ...await closeAccountingPeriod(actor, {
      month: period.month, expectedVersion: 0, reason: "Native period list fixture closing", idempotencyKey: randomUUID()
    }, { db }) })));
    const row = (id: string) => page.getByTestId("accounting-period-row").filter({
      has: page.locator(`a[href="/en/app/finance/periods/${id}"]`)
    });
    const [later, earlier] = periods;
    const after = `${later.month.slice(0, 4)}-10`;
    await page.goto(`/en/app/finance/periods?after=${after}`);
    await expect(row(later.id).getByText("Closed", { exact: true })).toBeVisible();
    await expect(row(earlier.id).getByText("Closed", { exact: true })).toBeVisible();

    const windows = await Promise.all(periods.map((period, index) => reopenAccountingPeriod(actor, {
      periodId: period.id, expectedVersion: period.version, durationSeconds: index === 0 ? 30 : 12,
      reason: "Native period list fixture reopening", idempotencyKey: randomUUID()
    }, { db })));
    await page.reload();
    await expect(row(later.id).getByText("Reopened", { exact: true })).toBeVisible();
    await expect(row(earlier.id).getByText("Reopened", { exact: true })).toBeVisible();
    await expect(row(earlier.id).getByText("Closed", { exact: true })).toBeVisible({ timeout: 20000 });
    await expect(row(later.id).getByText("Reopened", { exact: true })).toBeVisible();
    await expect(row(later.id).getByText("Closed", { exact: true })).toBeVisible({ timeout: 30000 });
    expect(new URL(page.url()).searchParams.get("after")).toBe(after);

    await withTenant(db, organizationId, async tx => {
      const repository = new AccountingPeriodRepository(tx, organizationId);
      for (const period of periods) {
        expect(await repository.postingOpen(period.startsAt)).toBe(false);
        expect(await tx.accountingPeriodEvent.count({ where: { periodId: period.id } })).toBe(2);
      }
      const events = await tx.accountingPeriodEvent.findMany({
        where: { id: { in: windows.map(window => window.eventId) } },
        select: { policyRuleId: true, version: true, reopenSeconds: true }
      });
      expect(events).toHaveLength(2);
      expect(events.map(event => event.reopenSeconds).sort((left, right) => (left ?? 0) - (right ?? 0))).toEqual([12, 30]);
      for (const event of events) {
        expect(event).toMatchObject({ policyRuleId: fixture.ruleId, version: 2 });
      }
    });
  } finally {
    await db.$disconnect();
  }
});
