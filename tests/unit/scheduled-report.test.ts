import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AuthContext } from "@/platform/authz/authorize";
import { companyReportSources } from "@/modules/finance/domain/report-source-scope";
import { canReadScheduledReport, dueReportPeriod, reportSchedulesPolicy, scheduledReportHref,
  type ScheduledReport, type ScheduledReportTarget } from "@/modules/finance/domain/scheduled-report";

const recipientId = randomUUID();
const schedule: ScheduledReport = {
  id: randomUUID(), kind: "COMPANY", recipients: [recipientId], currency: "MAD", starts_on: "2023-12-01",
  time: "09:15", occurrence: { frequency: "MONTHLY", day: 1 }, channels: ["in_app"]
};

describe("scheduled report periods", () => {
  it("uses the local minute of delivery and the entire preceding month, including leap day", () => {
    expect(dueReportPeriod(schedule, new Date("2024-03-01T08:14:59.999Z"), "Africa/Casablanca")).toEqual({
      scheduledOn: "2024-02-01", fromOn: "2024-01-01", toOn: "2024-01-31"
    });
    expect(dueReportPeriod(schedule, new Date("2024-03-01T08:15:00Z"), "Africa/Casablanca")).toEqual({
      scheduledOn: "2024-03-01", fromOn: "2024-02-01", toOn: "2024-02-29"
    });
  });

  it("never backfills a period before the first configured occurrence", () => {
    const first = { ...schedule, starts_on: "2025-01-01" };
    expect(dueReportPeriod(first, new Date("2025-01-01T09:14:59Z"), "UTC")).toBeNull();
    expect(dueReportPeriod(first, new Date("2025-01-01T09:15:00Z"), "UTC")).toEqual({
      scheduledOn: "2025-01-01", fromOn: "2024-12-01", toOn: "2024-12-31"
    });
  });

  it.each([1, 2, 3, 4, 5, 6, 7])("delivers the same complete civil week for weekday %i across a daylight change", day => {
    const weekly: ScheduledReport = { ...schedule, occurrence: { frequency: "WEEKLY", day } };
    const on = "2026-03-" + String(day + 8).padStart(2, "0");
    expect(dueReportPeriod(weekly, new Date(on + "T15:15:00Z"), "America/Denver")).toEqual({
      scheduledOn: on, fromOn: "2026-03-02", toOn: "2026-03-08"
    });
  });

  it("rejects duplicate recipients, channels and schedule identities, invalid calendars and mismatched scopes", () => {
    expect(reportSchedulesPolicy.parse({ schedules: [schedule] }).schedules).toEqual([schedule]);
    for (const invalid of [
      { recipients: [recipientId, recipientId] }, { recipients: [] }, { channels: ["in_app", "in_app"] },
      { occurrence: { frequency: "MONTHLY", day: 29 } }, { occurrence: { frequency: "WEEKLY", day: 0 } },
      { time: "24:01" }, { kind: "PROPERTY" }, { propertyId: randomUUID() }, { filters: {} }
    ]) expect(reportSchedulesPolicy.safeParse({ schedules: [{ ...schedule, ...invalid }] }).success).toBe(false);
    expect(reportSchedulesPolicy.safeParse({ schedules: [schedule, schedule] }).success).toBe(false);
  });
});

describe("private report destinations", () => {
  const now = new Date("2026-03-01T12:00:00Z");
  const organizationId = randomUUID();
  const target: ScheduledReportTarget = { organizationId, type: "report", id: randomUUID(), dataClass: "financial",
    reportRun: { recipientId, kind: "COMPANY", fromOn: "2026-02-01", toOn: "2026-02-28", currency: "MAD", filters: {} } };
  const permissions = new Set(["report", ...companyReportSources.operationalSources,
    ...companyReportSources.financialSources].map(type => type + ":view"));
  const subject: AuthContext = { organizationId, userAccountId: recipientId, scopes: [{ organizationId, scopeType: "organization" }], permissions };

  it("pins the language and period without including any recipient identifiers", () => {
    expect(canReadScheduledReport(subject, target, now)).toBe(true);
    for (const locale of ["en", "fr", "ar"]) expect(scheduledReportHref(target, locale)).toBe(
      "/" + locale + "/app/reports/company?fromOn=2026-02-01&toOn=2026-02-28&currency=MAD");
  });

  it("rechecks tenant, recipient, organization scope and every source permission", () => {
    expect(canReadScheduledReport(subject, { ...target, organizationId: randomUUID() }, now)).toBe(false);
    expect(canReadScheduledReport({ ...subject, userAccountId: randomUUID() }, target, now)).toBe(false);
    expect(canReadScheduledReport({ ...subject, scopes: [{ organizationId, scopeType: "property", scopeId: randomUUID() }] }, target, now)).toBe(false);
    for (const key of permissions) {
      const missing = new Set(permissions);
      missing.delete(key);
      expect(canReadScheduledReport({ ...subject, permissions: missing }, target, now)).toBe(false);
    }
  });
});
