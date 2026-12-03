import { randomUUID } from "node:crypto";
import { expect, test, type Request } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { closeAccountingPeriod } from "@/modules/finance/application/accounting-period-service";
import { accountingPeriodPolicyKey } from "@/modules/finance/domain/accounting-period";
import { AccountingPeriodRepository } from "@/modules/finance/infrastructure/accounting-period-repository";
import { authContextForAccount } from "@/platform/authz/account-context";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { withTenant } from "@/platform/db/tenant";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";
import { nextReferenceNumber } from "@/platform/references/reference-number";
import { acknowledgementBarrier } from "./support/acknowledgement-barrier";
import { completeE2EAdminMfa, e2eEmail, ensureE2EAdmin, waitForE2EAdminLoginWindow } from "./support/auth";
import { forwardBrowserPostOnce } from "./support/forward-browser-post";

test("an unconfirmed accounting period reopening recovers the original authorized window", async ({ page }, info) => {
  const databaseUrl = process.env.DATABASE_URL;
  test.skip(!databaseUrl, "Real local PostgreSQL required");
  test.setTimeout(180000);
  if (!databaseUrl || !["localhost", "127.0.0.1"].includes(new URL(databaseUrl).hostname)) {
    throw new Error("Native period acceptance requires local PostgreSQL");
  }

  const db = new PrismaClient(), organizationId = bootstrapOrganizationId;
  const email = e2eEmail(`reopen-recovery-${randomUUID().slice(0, 8)}`, info.project.name);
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
      const { id: actorId } = await tx.userAccount.findFirstOrThrow({ where: { organizationId, email }, select: { id: true } });
      const policy = await new ConfigRuleRepository(tx, organizationId).createVersion({
        key: accountingPeriodPolicyKey, scopeType: "organization", scopeId: null,
        effectiveFrom: new Date("2000-01-01"), reason: "Native reopening recovery fixture",
        value: { timezone: "Europe/Paris", allow_early_close: false, max_reopen_seconds: 60 }
      });
      const reference = await nextReferenceNumber(tx, organizationId, "PERIOD_QA");
      const slot = Number(reference.split("-").at(-1));
      const month = new Date(Date.UTC(1900 - slot, 8, 1)).toISOString().slice(0, 7);
      return { actorId, policyId: policy.id, month };
    });
    const actor = { organizationId, actorId: fixture.actorId, authContext: await authContextForAccount(organizationId, fixture.actorId, { db }) };
    const period = await closeAccountingPeriod(actor, {
      month: fixture.month, expectedVersion: 0, reason: "Native reconciled closing", idempotencyKey: randomUUID()
    }, { db });
    const periodFacts = () => withTenant(db, organizationId, async tx => {
      const stored = await tx.accountingPeriod.findUniqueOrThrow({ where: { id: period.id } });
      const events = await tx.accountingPeriodEvent.findMany({ where: { periodId: period.id }, orderBy: { version: "asc" } });
      const audit = await tx.auditLog.findMany({ where: { resourceType: "accounting_period", resourceId: period.id }, orderBy: { occurredAt: "asc" } });
      const journal = await new AccountingPeriodRepository(tx, organizationId).snapshot(stored.startsAt, stored.endsAt);
      return { events, audit, journal };
    });
    const closed = await periodFacts();
    const url = `/en/app/finance/periods/${period.id}`;
    await page.goto(url);
    await expect(page.getByTestId("accounting-period-state")).toHaveAttribute("data-state", "CLOSED");
    const form = page.getByTestId("accounting-period-reopen");
    const reason = form.getByTestId("accounting-period-reason"), duration = form.getByTestId("accounting-period-duration");
    const correction = `Original bounded correction ${randomUUID()}`;
    await reason.fill(correction);
    await duration.fill("45");

    const isReopen = (request: Request) => request.method() === "POST" && Boolean(request.headers()["next-action"])
      && new URL(request.url()).pathname === url && Boolean(request.postData()?.includes(correction));
    const applied = acknowledgementBarrier();
    await page.route(`**${url}`, async route => {
      if (!isReopen(route.request())) return route.fallback();
      try {
        expect(await forwardBrowserPostOnce(route.request())).toBe(200);
        await route.abort();
        applied.resolve();
      } catch (error) {
        applied.reject(error);
        throw error;
      }
    });
    const first = page.waitForRequest(isReopen);
    await form.getByRole("button", { name: "Reopen for correction", exact: true }).click();
    const original = await first;
    await applied.promise;
    await page.unroute(`**${url}`);

    const reopened = await periodFacts();
    expect(reopened.events).toHaveLength(2);
    expect(reopened.events[0]).toEqual(closed.events[0]);
    expect(reopened.events[1]).toMatchObject({ kind: "REOPEN", previousEventId: period.eventId,
      createdBy: fixture.actorId, policyRuleId: fixture.policyId, reason: correction, reopenSeconds: 45, version: 2 });
    expect(reopened.events[1].reopensUntil).not.toBeNull();
    expect(reopened.audit).toHaveLength(2);
    expect(reopened.audit[0]).toEqual(closed.audit[0]);
    expect(reopened.audit[1]).toMatchObject({ action: "finance.period.reopened", actorId: fixture.actorId, reason: correction });
    expect(reopened.journal).toEqual(closed.journal);

    await expect(reason).toHaveAttribute("readonly", "");
    await expect(duration).toHaveAttribute("readonly", "");
    await expect(reason).toHaveValue(correction);
    await expect(duration).toHaveValue("45");
    await expect(form.getByRole("alert")).toContainText("The reopening could not be confirmed.");
    const retry = page.waitForRequest(isReopen);
    await form.getByRole("button", { name: "Retry the same reopening", exact: true }).click();
    expect((await retry).postDataBuffer()).toEqual(original.postDataBuffer());
    await expect(page.getByTestId("accounting-period-state")).toHaveAttribute("data-state", "REOPENED");
    expect(await periodFacts()).toEqual(reopened);
  } finally {
    await db.$disconnect();
  }
});
