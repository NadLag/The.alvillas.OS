import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { expect } from "@playwright/test";
import { calendarDateAt } from "@/i18n/format";
import { getCompanyPerformanceReport } from "@/modules/finance/application/company-performance-report";
import { getPropertyPerformanceReport } from "@/modules/finance/application/property-performance-report";
import { PerformanceReportAccessError } from "@/modules/finance/domain/performance-report";
import type { AccountActorContext } from "@/platform/authz/session-context";
import { withTenant } from "@/platform/db/tenant";
import { LedgerCalendarRepository } from "@/platform/ledger/ledger-calendar-repository";
import type { Money } from "@/platform/money/money";

export async function prepareAcquiredBookingReports(db: PrismaClient, propertyReader: AccountActorContext, companyReader: AccountActorContext, propertyId: string) {
  const { organizationId } = companyReader;
  const calendar = await withTenant(db, organizationId, async tx => {
    const property = await tx.property.findUniqueOrThrow({ where: { id: propertyId }, select: { timezone: true } });
    await tx.organizationProfile.upsert({ where: { organizationId }, update: {}, create: {
      organizationId, brandName: "Synthetic acquisition accounting", timezone: property.timezone
    } });
    return new LedgerCalendarRepository(tx, organizationId).configuration();
  });
  const from = new Date(calendar.now.getTime() - 86400000);
  const period = { fromOn: calendarDateAt(from, calendar.timezone), toOn: calendarDateAt(calendar.now, calendar.timezone), currency: "MAD" };
  const deps = { db, requestId: randomUUID() };
  await expect(getCompanyPerformanceReport(propertyReader, period, deps)).rejects.toBeInstanceOf(PerformanceReportAccessError);
  const before = await getCompanyPerformanceReport(companyReader, period, deps);
  const amount = (value: Money) => value.toJSON().amount;
  const difference = (after: Money, original: Money) => amount(after.subtract(original));
  return async function verifyAcquiredBookingReports(settlementId: string) {
    const original = await withTenant(db, organizationId, tx => tx.airbnbSettlement.findUniqueOrThrow({ where: { id: settlementId } }));
    const property = await getPropertyPerformanceReport(propertyReader, { ...period, propertyId }, { ...deps, requestId: randomUUID() });
    expect(property.propertyId).toBe(propertyId);
    expect(amount(property.amounts.roomRevenue)).toBe("5500.00");
    expect(amount(property.amounts.ownerServiceRevenue)).toBe("137.27");
    expect(amount(property.amounts.platformFees)).toBe("300.00");
    expect(amount(property.amounts.commission)).toBe("910.00");
    expect(amount(property.amounts.ownerExpenses)).toBe("500.25");
    expect(amount(property.ownerResult)).toBe("3927.02");
    const company = await getCompanyPerformanceReport(companyReader, period, { ...deps, requestId: randomUUID() });
    expect(difference(company.amounts.commission, before.amounts.commission)).toBe("910.00");
    expect(difference(company.amounts.companyServiceRevenue, before.amounts.companyServiceRevenue)).toBe("471.80");
    expect(difference(company.amounts.operatingCosts, before.amounts.operatingCosts)).toBe("60.00");
    expect(difference(company.revenue, before.revenue)).toBe("1381.80");
    expect(difference(company.profit, before.profit)).toBe("1321.80");
    await withTenant(db, organizationId, async tx => {
      const events = await tx.auditLog.findMany({ where: { organizationId, actorId: { in: [propertyReader.actorId, companyReader.actorId] },
        action: { in: ["finance.property_report.viewed", "finance.company_report.viewed"] } } });
      expect(events).toHaveLength(3);
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({ actorId: propertyReader.actorId, action: "finance.property_report.viewed", after: expect.objectContaining({ sourceFingerprint: property.sourceFingerprint }) }),
        expect.objectContaining({ actorId: companyReader.actorId, action: "finance.company_report.viewed", after: expect.objectContaining({ sourceFingerprint: company.sourceFingerprint }) })
      ]));
      expect(await tx.airbnbSettlement.findUniqueOrThrow({ where: { id: settlementId } })).toEqual(original);
    });
  };
}
