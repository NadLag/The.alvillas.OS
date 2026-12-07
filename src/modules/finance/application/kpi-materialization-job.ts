import { calendarDateAt } from "@/i18n/format";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { prisma } from "@/platform/db/client";
import { withTenant, type TenantTransaction, type TenantTransactionRunner } from "@/platform/db/tenant";
import { LedgerCalendarConfigurationError } from "@/platform/ledger/ledger-calendar-repository";
import { kpiRefreshKey, kpiRefreshPolicy, reportCalendarBounds } from "../domain/kpi-materialization";
import { KpiMaterializationRepository } from "../infrastructure/kpi-materialization-repository";
import { PerformanceReportRepository } from "../infrastructure/performance-report-repository";

async function calendarWork(tx: TenantTransaction, organizationId: string) {
  const rules = new ConfigRuleRepository(tx, organizationId);
  const source = new PerformanceReportRepository(tx, organizationId);
  const settings = await source.configuration().catch((error: unknown) => {
    if (error instanceof LedgerCalendarConfigurationError) return null;
    throw error;
  });
  if (!settings) return null;
  const { now, timezone } = settings;
  const rule = await rules.resolve({ key: kpiRefreshKey, scopes: [{ scopeType: "organization", scopeId: null }], asOf: now });
  if (!rule) return null;
  const policy = kpiRefreshPolicy.parse(rule.value);
  const calendar = new KpiMaterializationRepository(tx, organizationId);
  const sourceRevision = await calendar.revision();
  const today = calendarDateAt(now, timezone);
  const minimum = new Date(now.getTime() - policy.refresh_minutes * 60_000);
  const pending = [];
  for (const key of policy.periods) {
    const input = { ...reportCalendarBounds(key, today), key, ruleId: rule.id, timezone, sourceRevision, observedAt: now };
    if (!await calendar.fresh(input, minimum)) pending.push(input);
  }
  return { calendar, source, pending };
}

export async function kpiCalendarNeedsRefresh(tx: TenantTransaction, organizationId: string) {
  return Boolean((await calendarWork(tx, organizationId))?.pending.length);
}

export async function refreshKpiCalendar(organizationId: string, db: TenantTransactionRunner = prisma) {
  return withTenant(db, organizationId, async tx => {
    const work = await calendarWork(tx, organizationId);
    if (!work) return 0;
    let refreshed = 0;
    for (const input of work.pending) {
      const rows = await work.source.portfolioNights(input.fromOn, input.toOn);
      refreshed += await work.calendar.publish(input, rows);
    }
    return refreshed;
  }, { isolationLevel: "RepeatableRead" });
}
