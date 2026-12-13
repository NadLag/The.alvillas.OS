import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { expect } from "@playwright/test";
import { getReservationDetail } from "@/modules/reservations/application/reservation-management-service";
import { authContextForAccount } from "@/platform/authz/account-context";
import { coHostSpecScenarios, simulateAccess, splitSimulationResults } from "@/platform/authz/simulator";
import { withTenant } from "@/platform/db/tenant";

export async function verifyAcquiredBookingPermissions(db: PrismaClient, organizationId: string, settlementId: string) {
  const fixture = await withTenant(db, organizationId, async tx => {
    const settlement = await tx.airbnbSettlement.findUniqueOrThrow({ where: { id: settlementId } });
    const { propertyId, reservationId } = settlement;
    const task = await tx.operationTask.findFirstOrThrow({ where: { propertyId, reservationId } });
    const otherProperty = await tx.property.findFirst({
      where: { organizationId, id: { not: propertyId }, archivedAt: null }, select: { id: true }
    }) ?? await tx.property.create({
      data: { organizationId, name: "Unassigned synthetic villa for the co-host simulator", addressLine1: "QA control address",
        city: "Marrakech", propertyType: "VILLA", bedrooms: 2, bathrooms: 2, maxGuests: 4, amenities: [], photoUrls: [] },
      select: { id: true }
    });
    const role = await tx.role.findFirstOrThrow({ where: { key: "co_host", organizationId } });
    const person = await tx.person.create({ data: { organizationId, displayName: "Scoped co-host of the acquired synthetic villa" } });
    const account = await tx.userAccount.create({ data: { organizationId, personId: person.id, status: "ACTIVE" } });
    const assignment = await tx.roleAssignment.create({ data: {
      organizationId, roleId: role.id, userAccountId: account.id, personId: person.id,
      scopeType: "property", scopeId: propertyId, validFrom: new Date("2020-01-01")
    } });
    return { settlement, task, otherProperty, account, person, assignment };
  });
  const { settlement, task, otherProperty, account, person, assignment } = fixture;
  const authContext = { ...await authContextForAccount(organizationId, account.id, { db }), personId: person.id };
  const cases = coHostSpecScenarios({ organizationId, assignedPropertyId: settlement.propertyId,
    otherPropertyId: otherProperty.id, reservationId: settlement.reservationId, walletId: randomUUID()
  }).map(scenario => {
    if (scenario.key === "assigned-tasks") return { ...scenario, resource: { ...scenario.resource, id: task.id, taskId: task.id } };
    if (scenario.key === "portfolio-revenue") return { ...scenario, resource: { ...scenario.resource,
      id: settlement.id, financialRecordId: settlement.id, amount: settlement.actualReceipt.toFixed(2) } };
    return scenario;
  });
  const results = splitSimulationResults(simulateAccess(authContext, cases));
  expect(results.canSee.map(item => item.key)).toEqual(["assigned-property", "assigned-reservations", "assigned-tasks"]);
  expect(results.cannotSee.map(item => item.key)).toEqual(["portfolio-revenue", "other-property", "other-wallet"]);
  const detail = await getReservationDetail({ organizationId, actorId: account.id, personId: person.id, authContext },
    settlement.reservationId, { db, requestId: randomUUID() });
  expect(detail).toMatchObject({ reservation: { id: settlement.reservationId }, canSeeMoney: false });
  expect(detail.reservation.financialSnapshots).toBeUndefined();
  await withTenant(db, organizationId, async tx => {
    expect(await tx.roleAssignment.findMany({ where: { userAccountId: account.id } })).toEqual([assignment]);
    expect(await tx.airbnbSettlement.findUniqueOrThrow({ where: { id: settlementId } })).toEqual(settlement);
  });
}
