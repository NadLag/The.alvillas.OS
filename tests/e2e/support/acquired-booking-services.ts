import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { expect } from "@playwright/test";
import { admitServiceAllocation, reviewServiceAllocation } from "@/modules/finance/application/service-allocation-admission";
import { changeServiceProviderBinding } from "@/modules/finance/application/service-allocation-provider-binding";
import { recognizeServiceAllocation } from "@/modules/finance/application/service-allocation-recognition";
import { listGuestHubServiceOffers } from "@/modules/guest-hub/application/guest-hub-service-order-offers";
import { listGuestHubServiceOrderStatus, reviewGuestHubServiceOrder, submitGuestHubServiceOrder } from "@/modules/guest-hub/application/guest-hub-service-orders";
import { guestHubLinkPolicyKey, guestHubLinkPolicySchema } from "@/modules/guest-hub/domain/guest-hub-policy";
import { changeReservation } from "@/modules/reservations/application/reservation-management-service";
import { ReservationConflictError } from "@/modules/reservations/application/reservation-service";
import { readChefShoppingList } from "@/modules/services/application/chef-shopping-service";
import { serviceOrderFinancialPage } from "@/modules/services/application/service-order-financial";
import { serviceOrderFinancialPageSchema } from "@/modules/services/domain/service-order-view";
import type { AccountActorContext } from "@/platform/authz/session-context";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { checklistCatalogSchema, servicePricingSchema } from "@/platform/config/rule-registry";
import { withTenant } from "@/platform/db/tenant";
import { ownedChefMenu, prepareNativeChefMenuForReservation } from "../../integration/support/chef-menu-fixture";
import { prepareGuestServiceOrderCapability } from "../../integration/support/guest-service-order-fixture";
import { prepareNativeServiceCatalogForReservation } from "../../integration/support/service-catalog-fixture";
import { fulfillNativeFixtureServiceOrder } from "../../integration/support/service-order-financial-fixture";
import { prepareNativeServiceOrderForReservation } from "../../integration/support/service-order-fixture";
import { chronological } from "./acquired-booking-audit";

export async function verifyAcquiredBookingServices(db: PrismaClient, ctx: AccountActorContext & { personId: string }, reservationId: string, settlementId: string) {
  const { organizationId, actorId, personId } = ctx;
  const source = await withTenant(db, organizationId, async tx => {
    const reservation = await tx.reservation.findUniqueOrThrow({ where: { id: reservationId } });
    const property = await tx.property.findUniqueOrThrow({ where: { id: reservation.propertyId } });
    const account = await tx.userAccount.findUniqueOrThrow({ where: { id: actorId } });
    const person = await tx.person.findUniqueOrThrow({ where: { id: personId } });
    const settlement = await tx.airbnbSettlement.findUniqueOrThrow({ where: { id: settlementId } });
    const scopes = [{ scopeType: "property", scopeId: property.id }];
    const config = new ConfigRuleRepository(tx, organizationId);
    const pricing = await config.resolve({ key: "services.pricing", scopes, asOf: new Date() });
    const link = await config.resolve({ key: guestHubLinkPolicyKey, scopes, asOf: new Date() });
    const transfer = servicePricingSchema.parse(pricing?.value).services.find(offer => offer.key === "airport_transfer");
    if (!transfer?.name || !transfer.available || !transfer.amount || !transfer.currency) throw new Error("The reviewed acquisition must offer its original transfer");
    expect(transfer).toMatchObject({ amount: "375.07", currency: "MAD" });
    const offer = { key: transfer.key, name: transfer.name, amount: transfer.amount, currency: transfer.currency };
    return { reservation, property, account, person, settlement, offer, policy: guestHubLinkPolicySchema.parse(link?.value) };
  });
  const { reservation, property, account, person, policy } = source;
  const snapshots = () => withTenant(db, organizationId, tx => tx.reservationFinancialSnapshot.findMany({ where: { reservationId }, orderBy: { id: "asc" } }));
  const original = await snapshots();
  expect(reservation.adultCount + reservation.childCount).toBe(0);
  const input = { operation: "MODIFY", reservationId, expectedVersion: reservation.version, adultCount: 2, childCount: 0,
    reason: "Record the guest-confirmed party on the existing acquisition booking", idempotencyKey: randomUUID() };
  await expect(changeReservation(ctx, { ...input, adultCount: property.maxGuests + 1 }, { db, requestId: randomUUID() })).rejects.toBeInstanceOf(ReservationConflictError);
  const confirmed = await changeReservation(ctx, input, { db, requestId: randomUUID() });
  expect(confirmed).toMatchObject({ adultCount: 2, childCount: 0, version: reservation.version + 1 });
  expect((await changeReservation(ctx, input, { db, requestId: randomUUID() })).version).toBe(confirmed.version);
  await expect(changeReservation(ctx, { ...input, adultCount: 1 }, { db, requestId: randomUUID() })).rejects.toBeInstanceOf(ReservationConflictError);
  expect(await snapshots()).toEqual(original);

  const scoped = { ...ctx, authContext: { ...ctx.authContext, personId } };
  const acquired = { organizationId, reservation: { ...reservation, adultCount: confirmed.adultCount, childCount: confirmed.childCount }, property, account, person, ctx: scoped, policy, grants: {} };
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test" };
  const outcomes = [
    { offer: source.offer, quantity: 1, totals: { recognized: 1, gross: "375.07", companyRevenue: "286.55", providerCost: "30.00", ownerAmount: "85.52", taxAmount: "3.00", margin: "256.55" } },
    { offer: { key: "owned_chef_dinner", name: { en: "Chef dinner", fr: "Dîner du chef" }, amount: "120.00", currency: "MAD" }, quantity: 2,
      totals: { recognized: 1, gross: "240.00", companyRevenue: "185.25", providerCost: "30.00", ownerAmount: "51.75", taxAmount: "3.00", margin: "155.25" } }
  ];
  for (const { offer, quantity, totals } of outcomes) {
    const catalog = await prepareNativeServiceCatalogForReservation(acquired, db, offer);
    const orderFixture = await prepareNativeServiceOrderForReservation(catalog, db, true);
    const chef = offer.key === "owned_chef_dinner" ? await prepareNativeChefMenuForReservation(orderFixture, db) : null;
    const fixture = chef ?? orderFixture;
    const guest = await prepareGuestServiceOrderCapability(fixture, db, env);
    await guest.decide("GRANTED");
    const offers = await listGuestHubServiceOffers(guest.capability, {}, guest.deps);
    expect(offers.items).toMatchObject([{ key: offer.key }]);
    if (chef) {
      expect(offers.items[0].chefMenu?.ingredients).toEqual(ownedChefMenu.ingredients.map(ingredient => ingredient.name));
      expect(JSON.stringify(offers)).not.toContain(chef.chef.id);
      expect(JSON.stringify(offers)).not.toContain(ownedChefMenu.ingredients[0].quantity);
    }
    const order = { serviceKey: offer.key, quantity, guests: fixture.request.guests, serviceDate: fixture.request.serviceDate,
      lastServiceDate: fixture.request.lastServiceDate, locale: "fr" as const, idempotencyKey: randomUUID() };
    const reviewed = await reviewGuestHubServiceOrder(guest.capability, order, guest.deps);
    expect(reviewed.totalAmount).toBe(totals.gross);
    const command = { ...order, acknowledged: true, reviewFingerprint: reviewed.reviewFingerprint };
    const receipt = await submitGuestHubServiceOrder(guest.capability, command, guest.deps);
    expect((await submitGuestHubServiceOrder(guest.capability, command, guest.deps)).orderId).toBe(receipt.orderId);

    const shopping = { propertyId: property.id, from: order.serviceDate, through: order.lastServiceDate };
    if (chef) {
      const list = await readChefShoppingList(fixture.ctx, shopping, { db });
      expect(list.orders).toEqual(expect.arrayContaining([expect.objectContaining({ id: receipt.orderId, servings: "8" })]));
      expect(list.items).toEqual(expect.arrayContaining([expect.objectContaining({ quantity: "0.200002" })]));
    }
    const fulfillment = await fulfillNativeFixtureServiceOrder(fixture, db, db, chef ? "EMPLOYEE" : "SUPPLIER", {
      chefMenu: chef ? ownedChefMenu : undefined, existing: { orderId: receipt.orderId, gross: totals.gross, chefPersonId: chef?.chef.id }
    });
    expect((await listGuestHubServiceOrderStatus(guest.capability, {}, guest.deps)).items[0].state).toBe("FULFILLED");
    const finance = fulfillment.ctx;
    const binding = await changeServiceProviderBinding(finance, { ...fulfillment.provider.command, ...fulfillment.input }, { db });
    const allocation = { ...fulfillment.input, serviceKey: offer.key, providers: [{ componentKey: "provider", bindingId: binding.bindingId }] };
    const preview = await reviewServiceAllocation(finance, allocation, { db });
    const admitted = await admitServiceAllocation(finance, { ...allocation, expectedVersion: preview.version, reviewFingerprint: preview.reviewFingerprint,
      idempotencyKey: randomUUID(), reason: "Allocate the performed service from the original guest order and collection" }, { db });
    const recognize = { sourceId: admitted.sourceId, admissionId: admitted.admissionId, expectedPostingVersion: 0,
      idempotencyKey: randomUUID(), reason: "Recognize the performed acquisition service exactly once" };
    const first = await recognizeServiceAllocation(finance, recognize, { db });
    expect((await recognizeServiceAllocation(finance, recognize, { db })).postingId).toBe(first.postingId);
    const amounts = serviceOrderFinancialPageSchema.parse(await serviceOrderFinancialPage(finance, { orderId: receipt.orderId }, { db, requestId: randomUUID() }));
    expect(amounts.pageTotals).toEqual(totals);
    if (chef) {
      expect("person" in fulfillment.provider && fulfillment.provider.person.id).toBe(chef.chef.id);
      expect((await readChefShoppingList(finance, shopping, { db })).orders?.some(item => item.id === receipt.orderId)).toBeFalsy();
    }
    await withTenant(db, organizationId, async tx => {
      const recorded = await tx.serviceOrder.findUniqueOrThrow({ where: { id: receipt.orderId } });
      expect(recorded.taskId).toBe(fulfillment.taskId);
      const task = await tx.operationTask.findUniqueOrThrow({
        where: { id: fulfillment.taskId }, include: { checklistItems: { orderBy: { sortOrder: "asc" } }, events: true }
      });
      expect(task).toMatchObject({ propertyId: property.id, reservationId, dueDate: recorded.serviceDate, checklistTemplateKey: "owned_service" });
      if (!task.assignedToUserAccountId || !task.assignedToPersonId || !task.checklistConfigRuleId) throw new Error("The service task needs an assigned worker and a pinned checklist");
      const worker = await tx.userAccount.findUniqueOrThrow({ where: { id: task.assignedToUserAccountId } });
      const assignment = await tx.roleAssignment.findFirstOrThrow({ where: {
        userAccountId: worker.id, personId: task.assignedToPersonId, role: { key: chef ? "chef" : "driver" },
        scopeType: "property", scopeId: property.id, archivedAt: null
      } });
      expect(assignment.personId).toBe(worker.personId);
      expect(task).toMatchObject({ completedByUserAccountId: worker.id, completedByPersonId: assignment.personId });
      const rule = await tx.configRule.findUniqueOrThrow({ where: { id: task.checklistConfigRuleId } });
      const checklist = checklistCatalogSchema.parse(rule.value).checklists.find(item => item.key === task.checklistTemplateKey);
      expect(checklist?.items.length).toBeGreaterThan(0);
      expect(task.checklistItems.map(item => ({ key: item.key, label: item.labelTranslations }))).toEqual(checklist?.items);
      expect(task.checklistItems.every(item => item.completedAt && item.completedByPersonId === assignment.personId)).toBe(true);
      expect(task.events.filter(event => (event.after as { state?: string }).state === "ASSIGNED")).toHaveLength(1);
      expect(await tx.guestHubServiceOrderRequest.count({ where: { orderId: receipt.orderId } })).toBe(1);
      const request = await tx.guestHubServiceOrderRequest.findFirstOrThrow({
        where: { organizationId, id: receipt.id, orderId: recorded.id, commandKey: order.idempotencyKey },
        select: { eventId: true, requestId: true, createdAt: true, link: { select: { reservationId: true, propertyId: true } } }
      });
      expect(request.link).toEqual({ reservationId, propertyId: property.id });
      const history = await tx.serviceOrderEvent.findMany({
        where: { organizationId, orderId: recorded.id }, orderBy: { version: "asc" },
        select: { id: true, version: true, fromState: true, toState: true, createdBy: true, createdAt: true, requestId: true, reason: true }
      });
      expect(history.map(event => [event.version, event.fromState, event.toState])).toEqual([
        [1, null, "REQUESTED"], [2, "REQUESTED", "CONFIRMED"], [3, "CONFIRMED", "FULFILLED"]
      ]);
      expect(history[0].id).toBe(request.eventId);
      const audits = await tx.auditLog.findMany({
        where: { organizationId, propertyScopeId: property.id, OR: [
          { action: "guest_hub.service_order_requested", resourceId: receipt.id },
          { resourceType: "service_allocation", resourceId: admitted.sourceId, action: { in: [
            "service_allocation.source_registered", "service_allocation.provider_attached",
            "service_allocation.admitted", "service_allocation.recognized"
          ] } },
          { resourceType: "service_order", resourceId: recorded.id, action: "service.order.changed" },
          { resourceType: "task", resourceId: task.id, action: { in: ["task.create", "task.assigned", "task.complete"] } }
        ] },
        orderBy: { recordingOrder: "asc" }
      });
      // Reasons belong to the private event. The shared audit identifies it without copying the text.
      const changes = audits.filter(row => row.action === "service.order.changed");
      expect(changes).toHaveLength(history.length);
      for (const [index, event] of history.entries()) {
        expect(event.reason.trim().length).toBeGreaterThan(0);
        expect(changes[index]).toMatchObject({
          actorId: event.createdBy, requestId: event.requestId, occurredAt: event.createdAt,
          after: { orderId: recorded.id, eventId: event.id, version: event.version, state: event.toState }
        });
      }
      const work = audits.filter(row => row.action.startsWith("task."));
      expect(work.map(row => row.action)).toEqual(["task.create", "task.assigned", "task.complete"]);
      expect(work[0].requestId).toBe(history[1].requestId);
      const requests = audits.filter(row => row.action === "guest_hub.service_order_requested");
      expect(requests).toMatchObject([{ actorId: null, requestId: request.requestId, occurredAt: request.createdAt,
        after: { requestId: receipt.id, orderId: recorded.id } }]);
      expect(requests[0].requestId).toBe(changes[0].requestId);
      expect(requests[0].recordingTransaction).toBe(changes[0].recordingTransaction);
      expect(work[0].recordingTransaction).toBe(changes[1].recordingTransaction);
      const allocations = audits.filter(row => row.resourceType === "service_allocation");
      expect(allocations).toMatchObject([
        { action: "service_allocation.source_registered", after: { sourceId: admitted.sourceId } },
        { action: "service_allocation.provider_attached", after: { bindingId: binding.bindingId } },
        { action: "service_allocation.admitted", after: { admissionId: admitted.admissionId } },
        { action: "service_allocation.recognized", after: { admissionId: admitted.admissionId, postingId: first.postingId } }
      ]);
      expect(allocations[0].requestId).toBe(allocations[1].requestId);
      expect(allocations[0].recordingTransaction).toBe(allocations[1].recordingTransaction);
      const chain = [changes[0], requests[0], work[0], changes[1], work[1], work[2], changes[2], ...allocations];
      for (let i = 1; i < chain.length; i++) chronological(chain[i - 1], chain[i]);
      expect(work[2].actorId).toBe(worker.id);
      expect(work[2].occurredAt.getTime()).toBeLessThanOrEqual(history[2].createdAt.getTime());
      expect(await tx.airbnbSettlement.findUniqueOrThrow({ where: { id: settlementId } })).toEqual(source.settlement);
    });
  }
}
