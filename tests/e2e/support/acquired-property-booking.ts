import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { expect } from "@playwright/test";
import { AirbnbSettlementAuthorizationError, importAirbnbSettlementCsv } from "@/modules/finance/application/airbnb-settlement-service";
import { connectReservationFeed, getReservationDetail, mergeReservationGuests, syncReservationFeed } from "@/modules/reservations/application/reservation-management-service";
import { createManualReservation, ReservationAuthorizationError } from "@/modules/reservations/application/reservation-service";
import { authContextForAccount } from "@/platform/authz/account-context";
import { propertyFinanceFinancialSources, propertyFinancePartySources } from "@/platform/authz/property-finance-resource";
import { withTenant } from "@/platform/db/tenant";
import { bootstrapOrganizationId as organizationId } from "@/platform/identity/bootstrap";
import { reservationPayoutBank, reservationPayoutEvidence } from "./reservation-management";
import { verifyAcquiredBookingGuestHub } from "./acquired-booking-guest-hub";
import { verifyAcquiredBookingAgreement } from "./acquired-booking-agreement";
import { verifyAcquiredBookingServices } from "./acquired-booking-services";
import { verifyAcquiredCheckout } from "./acquired-booking-checkout";
import { verifyAcquiredBookingLaundry } from "./acquired-booking-laundry";
import { verifyAcquiredBookingExpense } from "./acquired-booking-expense";
import { verifyAcquiredBookingPayout } from "./acquired-booking-payout";
import { verifyAcquiredBookingBank } from "./acquired-booking-bank";
import { prepareAcquiredBookingReports } from "./acquired-booking-reports";
import { verifyAcquiredBookingAudit } from "./acquired-booking-audit";
import { verifyAcquiredBookingPermissions } from "./acquired-booking-permissions";

export async function verifyAcquiredPropertyBooking(db: PrismaClient, input: {
  ownerId: string;
  propertyId: string;
}) {
  const target = new URL(process.env.DATABASE_URL ?? "invalid:");
  const ownedDatabase = target.pathname.startsWith("/alvillas_automation_") ||
    (process.env.GITHUB_ACTIONS === "true" && target.pathname === "/alvillas_os");
  if (!ownedDatabase || !["127.0.0.1", "localhost"].includes(target.hostname)) {
    throw new Error("The acquired property booking journey requires an isolated PostgreSQL fixture");
  }

  const account = await withTenant(db, organizationId, async tx => {
    const activations = await tx.propertyOnboardingActivationRequest.findMany({ where: input });
    expect(activations).toHaveLength(1);
    const [run] = activations;
    expect(await tx.propertyOnboardingActivationEvent.count({ where: { activationId: run.id, type: "ACTIVATED" } })).toBe(1);
    const property = await tx.property.findUniqueOrThrow({ where: { id: input.propertyId } });
    expect(property.status).toBe("ACTIVE");
    const conversion = await tx.leadConversion.findFirstOrThrow({ where: { ownerId: input.ownerId } });
    expect(conversion.signedArchiveId).toBeTruthy();
    return tx.userAccount.findFirstOrThrow({ where: { id: run.createdBy, status: "ACTIVE" } });
  });
  const personId = account.personId;
  if (!personId) throw new Error("The activation must have an identified coordinator");

  const coordinator = { id: account.id, personId };
  const caller = async (actor = coordinator) => ({
    organizationId, actorId: actor.id, accountId: actor.id, personId: actor.personId,
    authContext: { ...await authContextForAccount(organizationId, actor.id, { db }), personId: actor.personId }
  });
  const grantFixtureRole = (keys: string[], scope: "property" | "organization" | "owner", actor = coordinator) => withTenant(db, organizationId, async tx => {
    const permissions = await tx.permission.findMany({ where: { organizationId, key: { in: keys } }, select: { id: true } });
    expect(permissions).toHaveLength(keys.length);
    const role = await tx.role.create({
      data: {
        organizationId, key: `golden_booking_${randomUUID()}`, name: `Acquired villa ${scope} booking acceptance`,
        rolePermissions: { create: permissions.map(({ id }) => ({ organizationId, permissionId: id })) }
      }
    });
    const scopeId = { property: input.propertyId, owner: input.ownerId, organization: null }[scope];
    await tx.roleAssignment.create({ data: {
      organizationId, roleId: role.id, userAccountId: actor.id, personId: actor.personId, scopeType: scope,
      scopeId, validFrom: new Date("2020-01-01")
    } });
  });
  const makeReader = (displayName: string) => withTenant(db, organizationId, async tx => {
    const person = await tx.person.create({ data: { organizationId, displayName } });
    const account = await tx.userAccount.create({ data: { organizationId, personId: person.id, status: "ACTIVE" } });
    return { id: account.id, personId: person.id };
  });
  const scopedReporter = await makeReader("Synthetic acquired property report reader");
  const companyReporter = await makeReader("Synthetic company report reader");
  const financeSources = [...propertyFinanceFinancialSources, ...propertyFinancePartySources].map(type => `${type}:view`);
  const reportSources = ["property:view", "reservation:view", "report:view"];
  await grantFixtureRole(financeSources, "organization", scopedReporter);
  await grantFixtureRole(reportSources, "property", scopedReporter);
  await grantFixtureRole([...financeSources, ...reportSources], "organization", companyReporter);
  const verifyReports = await prepareAcquiredBookingReports(db, await caller(scopedReporter), await caller(companyReporter), input.propertyId);

  await grantFixtureRole([
    "property:view", "property:edit", "reservation:view", "reservation:configure", "reservation:create", "reservation:edit",
    "task:view", "task:create", "task:edit", "guest:view", "guest:create", "guest:edit",
    "financial_transaction:view", "financial_transaction:create", "financial_transaction:reconcile"
  ], "property");
  const operator = await caller();
  const deps = { db, requestId: randomUUID() };
  const sourceUrl = "https://www.airbnb.com/calendar/ical/golden-acquired-villa.ics";
  const feed = await connectReservationFeed(operator, {
    propertyId: input.propertyId, source: "AIRBNB", name: "Original acquired villa calendar", url: sourceUrl, idempotencyKey: randomUUID()
  }, deps);
  const externalId = `GOLDEN-${randomUUID()}`;
  const startYear = new Date().getUTCFullYear() + 2;
  const calendar = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", `UID:${externalId}`, `DTSTART;VALUE=DATE:${startYear}0410`,
    `DTEND;VALUE=DATE:${startYear}0414`, "SUMMARY:Reserved", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
  let requests = 0;
  const sync = () => syncReservationFeed(operator, feed.id, { ...deps, requestId: randomUUID(), transport: (url, conditional) => {
    expect(url).toBe(sourceUrl);
    expect(conditional.etag).toBe(requests++ ? '"acquired-villa-calendar-v1"' : null);
    return Promise.resolve({ status: 200, content: calendar, etag: '"acquired-villa-calendar-v1"', lastModified: null });
  } });

  const booking = () => withTenant(db, organizationId, async tx => {
    const stays = await tx.reservation.findMany({ where: { propertyId: input.propertyId, externalId } });
    expect(stays).toHaveLength(1);
    const [stay] = stays;
    const tasks = await tx.operationTask.findMany({ where: { propertyId: input.propertyId, reservationId: stay.id }, orderBy: { id: "asc" } });
    const snapshots = await tx.reservationFinancialSnapshot.findMany({ where: { reservationId: stay.id }, orderBy: { id: "asc" } });
    expect(tasks.length).toBeGreaterThan(0);
    expect(snapshots).toHaveLength(1);
    const taskIds = tasks.map(task => task.id);
    const creations = await tx.auditLog.findMany({
      where: { organizationId, OR: [
        { action: "reservation.create", resourceId: stay.id },
        { action: "task.create", resourceId: { in: taskIds } }
      ] }, orderBy: { id: "asc" }
    });
    const versions = await tx.operationTaskEvent.findMany({
      where: { organizationId, taskId: { in: taskIds }, version: 1 }, orderBy: { id: "asc" }
    });
    expect(creations).toHaveLength(tasks.length + 1);
    expect(versions).toHaveLength(tasks.length);
    const bookingAudit = creations.find(row => row.resourceId === stay.id)!;
    expect(bookingAudit).toMatchObject({ actorId: operator.actorId, propertyScopeId: input.propertyId });
    for (const task of tasks) {
      const audit = creations.find(row => row.resourceId === task.id)!;
      expect(audit).toMatchObject({
        actorId: bookingAudit.actorId, requestId: bookingAudit.requestId, propertyScopeId: input.propertyId,
        before: null, after: { id: task.id, state: "PLANNED", reservationReference: stay.reference }
      });
      expect(audit.reason).toMatch(/\S/u);
      expect(audit.occurredAt.getTime()).toBeGreaterThanOrEqual(bookingAudit.occurredAt.getTime());
      expect(versions.find(version => version.taskId === task.id)).toMatchObject({
        kind: "CREATED", actorId: audit.actorId, requestId: audit.requestId, reason: audit.reason,
        before: null, after: { id: task.id, reservation_id: stay.id, property_id: input.propertyId }
      });
    }
    return { stay, tasks, snapshots, creations, versions };
  });
  expect(await sync()).toEqual({ status: "SUCCESS", imported: 1, modified: 0, suspected: 0 });
  const initial = await booking();
  expect(await sync()).toEqual({ status: "SUCCESS", imported: 0, modified: 0, suspected: 0 });
  expect(await booking()).toEqual(initial);
  expect(requests).toBe(2);

  const bank = await reservationPayoutBank(input.propertyId);
  const transactionId = `TX-${externalId}`;
  const csv = ["source_reservation_id,source_payout_id,source_transaction_id,currency,gross_amount,platform_fee,expected_payout,actual_receipt,reason,action",
    `${externalId},PO-${externalId},${transactionId},MAD,5500.00,300.00,5200.00,5150.00,Bank fee,Review payout`].join("\n");
  const command = { csv, receivedAccountId: bank.id, idempotencyKey: randomUUID() };
  await expect(importAirbnbSettlementCsv(operator, command, deps)).rejects.toBeInstanceOf(AirbnbSettlementAuthorizationError);
  expect((await reservationPayoutEvidence(input.propertyId, transactionId)).settlements).toBe(0);

  await grantFixtureRole(["reservation:view", "financial_transaction:view", "financial_transaction:create", "financial_transaction:reconcile"], "organization");
  const accountant = await caller();
  await importAirbnbSettlementCsv(accountant, command, { ...deps, requestId: randomUUID() });
  const recorded = await reservationPayoutEvidence(input.propertyId, transactionId);
  expect(recorded).toMatchObject({ settlements: 1, originals: 2, reversals: 0 });
  await importAirbnbSettlementCsv(accountant, { ...command, idempotencyKey: randomUUID() }, { ...deps, requestId: randomUUID() });
  expect(await reservationPayoutEvidence(input.propertyId, transactionId)).toEqual(recorded);
  const receipt = await withTenant(db, organizationId, tx => tx.airbnbSettlement.findFirstOrThrow({
    where: { propertyId: input.propertyId, sourceTransactionId: transactionId }
  }));
  expect(receipt.reservationId).toBe(initial.stay.id);
  expect(receipt.actualReceipt.toFixed(2)).toBe("5150.00");
  const variance = await withTenant(db, organizationId, tx => tx.variance.findFirstOrThrow({ where: { sourceId: receipt.id } }));
  expect(variance).toMatchObject({ propertyId: input.propertyId, reservationId: initial.stay.id, status: "OPEN", currency: "MAD" });
  expect(variance.varianceAmount.toFixed(2)).toBe("50.00");
  await verifyAcquiredBookingPermissions(db, organizationId, receipt.id);

  const reader = await makeReader("Synthetic reservation reader");
  await grantFixtureRole(["reservation:view"], "property", reader);
  await grantFixtureRole(["guest:view", "guest:edit"], "organization");
  const guestOperator = await caller();
  const bookingReader = await caller(reader);
  const guestName = "Verified returning synthetic guest";
  const guestEmail = `${randomUUID()}@owned-golden-path.test`;
  const returnStay = await createManualReservation(guestOperator, {
    propertyId: input.propertyId, source: "DIRECT", guestName, guestEmail,
    checkIn: `${startYear}-05-01`, checkOut: `${startYear}-05-04`, adultCount: 2, childCount: 0, idempotencyKey: randomUUID()
  }, { ...deps, requestId: randomUUID() });
  const duplicate = await withTenant(db, organizationId, tx => tx.reservation.findUniqueOrThrow({ where: { id: returnStay.reservation.id } }));
  if (!initial.stay.guestId || !duplicate.guestId) throw new Error("Both reservations must have recorded guest identities");
  const merge = { fromId: initial.stay.guestId, toId: duplicate.guestId, reason: "Verified the returning guest for the original acquired villa booking" };
  await expect(mergeReservationGuests(bookingReader, merge, { ...deps, requestId: randomUUID() })).rejects.toBeInstanceOf(ReservationAuthorizationError);
  await mergeReservationGuests(guestOperator, merge, { ...deps, requestId: randomUUID() });
  const saved = await withTenant(db, organizationId, async tx => ({
    merged: await tx.guestRecord.findUniqueOrThrow({ where: { id: merge.fromId } }),
    reservations: await tx.reservation.findMany({ where: { id: { in: [initial.stay.id, duplicate.id] } } }),
    events: await tx.auditLog.findMany({ where: { action: "guest.merged", actorId: coordinator.id, resourceId: merge.fromId } }),
    settlement: await tx.airbnbSettlement.findUniqueOrThrow({ where: { id: receipt.id } })
  }));
  expect(saved.merged.mergedIntoId).toBe(merge.toId);
  expect(saved.reservations.map(stay => stay.guestId)).toEqual([merge.toId, merge.toId]);
  expect(saved.events).toMatchObject([{ after: { mergedIntoId: merge.toId }, reason: merge.reason }]);
  expect(saved.settlement).toEqual(receipt);
  const visible = await getReservationDetail(guestOperator, duplicate.id, deps);
  expect(visible.reservation).toMatchObject({ guestName, guestEmail });
  expect(visible.stays).toHaveLength(2);
  const privateView = await getReservationDetail(bookingReader, duplicate.id, deps);
  expect(privateView).toMatchObject({ canSeeGuests: false, canSeeMoney: false, stays: [] });
  expect(JSON.stringify(privateView)).not.toContain(guestEmail);
  expect(JSON.stringify(privateView)).not.toContain(guestName);
  await grantFixtureRole(["guest_hub:view", "guest_hub:create", "guest_hub_profile:view", "guest_hub_profile:create"], "property");
  await verifyAcquiredBookingGuestHub(db, await caller(), initial.stay.id);
  await grantFixtureRole(["guest_hub_agreement:view", "guest_hub_agreement:create", "guest_hub_agreement:void"], "property");
  await verifyAcquiredBookingAgreement(db, await caller(), initial.stay.id, receipt.id);
  await verifyAcquiredBookingServices(db, await caller(), initial.stay.id, receipt.id);
  await grantFixtureRole(["task:validate"], "property");
  await verifyAcquiredCheckout(db, await caller(), initial.stay.id, receipt.id);
  await grantFixtureRole(["inventory_movement:view", "inventory_movement:create", "inventory_item:view", "inventory_location:view",
    "supplier:view", "supplier:create", "supplier:edit", "supplier_invoice:view", "supplier_invoice:create",
    "config_rule:view", "config_rule:create", "config_rule:configure", "property:view"], "organization");
  await verifyAcquiredBookingLaundry(db, await caller(), initial.stay.id, receipt.id);
  await grantFixtureRole(["expense:create", "expense:view", "expense:edit", "expense:pay", "financial_transaction:edit", "financial_transaction:create", "financial_transaction:view"], "property");
  const originalOwner = await withTenant(db, organizationId, async tx => {
    const owner = await tx.owner.findUniqueOrThrow({ where: { id: input.ownerId } });
    const person = await tx.person.create({ data: { organizationId, displayName: owner.displayName, preferredLocale: owner.preferredLocale } });
    const account = await tx.userAccount.create({ data: { organizationId, personId: person.id, status: "ACTIVE", email: `owner-${randomUUID()}@owned-golden-path.test` } });
    return { id: account.id, personId: person.id };
  });
  await grantFixtureRole(["expense:view", "expense:approve", "expense:reject"], "owner", originalOwner);
  const expenseId = await verifyAcquiredBookingExpense(db, await caller(), await caller(originalOwner), initial.stay.id, receipt.id);
  await grantFixtureRole(["financial_transaction:edit", "financial_transaction:pay", "financial_transaction:void"], "organization");
  await grantFixtureRole(["financial_transaction:view", "financial_transaction:approve", "financial_transaction:reject"], "owner", originalOwner);
  const payoutId = await verifyAcquiredBookingPayout(db, await caller(), await caller(originalOwner), receipt.id, expenseId);
  await grantFixtureRole(["bank_statement:view", "bank_statement:create", "bank_statement:reconcile"], "organization");
  await verifyAcquiredBookingBank(db, await caller(), receipt.id, expenseId);
  await verifyReports(receipt.id);
  const auditReader = await makeReader("Synthetic restricted audit reader");
  await grantFixtureRole(["audit_log:view"], "organization", auditReader);
  await verifyAcquiredBookingAudit(db, await caller(auditReader), {
    ...input, expenseId, payoutId, reservationId: initial.stay.id, settlementId: receipt.id,
    coordinatorId: coordinator.id, approverId: originalOwner.id
  });
  return { reservationId: initial.stay.id, propertyId: input.propertyId, payoutId };
}
