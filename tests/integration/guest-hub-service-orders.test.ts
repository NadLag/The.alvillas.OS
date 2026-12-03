import { randomBytes, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withTenant } from "@/platform/db/tenant";
import { visitGuestHubLink } from "@/modules/guest-hub/application/guest-hub-visit";
import { listGuestHubServiceOffers } from "@/modules/guest-hub/application/guest-hub-service-order-offers";
import { listGuestHubServiceOrderStatus, readGuestHubServiceOrderGroceryList, recoverGuestHubServiceOrder, reviewGuestHubServiceOrder, submitGuestHubServiceOrder }
  from "@/modules/guest-hub/application/guest-hub-service-orders";
import { GuestHubInvalidLinkError } from "@/modules/guest-hub/domain/guest-hub-policy";
import { GuestHubServiceOrderConflictError } from "@/modules/guest-hub/domain/guest-hub-service-order-policy";
import { assignOperationTask, operationAssignmentOptions } from "@/modules/reservations/application/operation-scheduling";
import { propertyInstant } from "@/modules/reservations/domain/operation-task";
import { previewServiceOrderTransition, transitionServiceOrder } from "@/modules/services/application/service-order-transition";
import { readServiceOrderOriginal } from "@/modules/services/application/service-order-workspace";
import { ServiceOrderValidationError } from "@/modules/services/domain/service-order";
import { nativeChefMenuFixture, ownedChefMenu } from "./support/chef-menu-fixture";
import { nativeGuestCategorizedOrdersFixture, nativeGuestSpecialOrderFixture, nativeGuestServiceOrderFixture,
  prepareGuestServiceOrderCapability } from "./support/guest-service-order-fixture";
import { provisionIntegrationRole } from "./support/database-role";

const env: NodeJS.ProcessEnv = { NODE_ENV: "test", ENCRYPTION_KEYS: `owned-guest-service:${randomBytes(32).toString("base64")}` };
let admin: PrismaClient, db: PrismaClient;

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "postgresql://127.0.0.1/undefined");
  if (!["127.0.0.1", "localhost"].includes(url.hostname) ||
      !(url.pathname === "/alvillas_guest_orders_isolated_20261128" || process.env.GITHUB_ACTIONS === "true" && url.pathname === "/alvillas_os")) {
    throw new Error("Use an isolated migrated PostgreSQL guest-order database");
  }
  admin = new PrismaClient({ datasourceUrl: url.toString() });
  expect((await admin.$queryRaw<Array<{ present: boolean }>>`SELECT to_regclass('public.guest_hub_service_order_request') IS NOT NULL AS present`)[0].present).toBe(true);
  await provisionIntegrationRole(admin, "alvillas_ops_tests");
  url.username = url.password = "alvillas_ops_tests";
  db = new PrismaClient({ datasourceUrl: url.toString() });
});

afterAll(async () => { await db?.$disconnect(); await admin?.$disconnect(); });

it("shows the current staff-confirmed request to its originating guest without a browser command nonce", async () => {
  const { fixture, deps, capability, decide } = await nativeGuestServiceOrderFixture(admin, db, env);
  await decide("GRANTED");
  const draft = { serviceKey: fixture.request.serviceKey, serviceDate: fixture.request.serviceDate,
    lastServiceDate: fixture.request.lastServiceDate, quantity: 1, guests: fixture.request.guests, locale: "fr", idempotencyKey: randomUUID() };
  const original = await reviewGuestHubServiceOrder(capability, draft, deps);
  const receipt = await submitGuestHubServiceOrder(capability, { ...draft, acknowledged: true, reviewFingerprint: original.reviewFingerprint }, deps);
  const confirmation = { orderId: receipt.orderId, expectedVersion: receipt.version, state: "CONFIRMED",
    taskPlan: { type: "TRANSFER", priority: "NORMAL", checklistTemplateKey: "owned_service" }, reason: "Private synthetic dispatch review" };
  const preview = await previewServiceOrderTransition(fixture.ctx, confirmation, fixture.deps);
  await transitionServiceOrder(fixture.ctx, { ...confirmation, idempotencyKey: randomUUID(), reviewFingerprint: preview.reviewFingerprint }, fixture.deps);
  const afterReview = () => withTenant(db, fixture.organizationId, async tx => ({
    request: await tx.guestHubServiceOrderRequest.findUniqueOrThrow({ where: { id: receipt.id } }),
    events: await tx.serviceOrderEvent.count({ where: { orderId: receipt.orderId } }),
    finance: await tx.$queryRaw`SELECT id::text,xmin::text,to_jsonb(t) AS row FROM financial_transaction t ORDER BY id`
  }));
  const before = await afterReview();
  expect(await listGuestHubServiceOrderStatus(capability, {}, deps)).toEqual({
    items: [{ id: receipt.id, title: original.title, serviceDate: draft.serviceDate, state: "CONFIRMED" }], next: null
  });
  expect(await listGuestHubServiceOrderStatus(capability, { after: receipt.id }, deps)).toEqual({ items: [], next: null });
  await expect(listGuestHubServiceOrderStatus(capability, { after: randomUUID() }, deps)).rejects.toBeInstanceOf(GuestHubInvalidLinkError);
  expect(await afterReview()).toEqual(before);
  await decide("WITHDRAWN");
  await expect(listGuestHubServiceOrderStatus(capability, {}, deps)).rejects.toBeInstanceOf(GuestHubInvalidLinkError);
});

it("requests released cleaning and experiences for the same authorized stay while excluding the unreleased catalog", async () => {
  const { fixture, deps, capability, decide } = await nativeGuestCategorizedOrdersFixture(admin, db, env);
  await decide("GRANTED");
  const allowed = [
    { key: "owned_cleaning", category: "CLEANING", amount: "95.00" },
    { key: "owned_experience", category: "EXPERIENCE", amount: "180.00" }
  ];
  const offers = await listGuestHubServiceOffers(capability, {}, deps);
  expect(offers.items).toHaveLength(allowed.length);
  const start = { serviceDate: fixture.request.serviceDate, lastServiceDate: fixture.request.lastServiceDate, quantity: 1,
    guests: fixture.request.guests, locale: "fr" };
  for (const offer of allowed) {
    expect(offers.items).toContainEqual(expect.objectContaining({ key: offer.key, category: offer.category }));
    const draft = { ...start, serviceKey: offer.key, idempotencyKey: randomUUID() };
    const quote = await reviewGuestHubServiceOrder(capability, draft, deps);
    expect(quote).toMatchObject({ category: offer.category, totalAmount: offer.amount });
    const receipt = await submitGuestHubServiceOrder(capability, { ...draft, acknowledged: true, reviewFingerprint: quote.reviewFingerprint }, deps);
    expect(await readServiceOrderOriginal(fixture.ctx, { orderId: receipt.orderId }, fixture.deps)).toMatchObject({
      request: { serviceKey: offer.key, reservationId: fixture.reservation.id }, totalAmount: offer.amount
    });
  }
  await expect(reviewGuestHubServiceOrder(capability, { ...start, serviceKey: fixture.request.serviceKey, idempotencyKey: randomUUID() }, deps))
    .rejects.toBeInstanceOf(GuestHubInvalidLinkError);
});

it("records one guest transfer date and exact pickup details for the native dispatch workflow", async () => {
  const { fixture, deps, capability, decide } = await nativeGuestSpecialOrderFixture(admin, db, env, "transfer");
  await decide("GRANTED");
  expect((await listGuestHubServiceOffers(capability, {}, deps)).items).toEqual([
    expect.objectContaining({ key: fixture.entry.key, transfer: true })
  ]);
  const transfer = { pickup: "Airport arrivals", destination: "Garden gate", pickupTime: "14:35",
    flightReference: "SYN-2031", instructions: "Meet at the arrivals door" };
  const draft = { serviceKey: fixture.entry.key, serviceDate: fixture.request.serviceDate, lastServiceDate: fixture.request.serviceDate,
    quantity: 1, guests: fixture.request.guests, locale: "en", idempotencyKey: randomUUID(), transfer };
  await expect(reviewGuestHubServiceOrder(capability, { ...draft, lastServiceDate: "2031-05-03" }, deps)).rejects.toBeInstanceOf(ServiceOrderValidationError);
  const quote = await reviewGuestHubServiceOrder(capability, draft, deps);
  expect(quote).toMatchObject({ selection: { transfer }, totalAmount: "120.00", currency: "MAD" });
  const receipt = await submitGuestHubServiceOrder(capability, { ...draft, acknowledged: true, reviewFingerprint: quote.reviewFingerprint }, deps);
  expect(await readServiceOrderOriginal(fixture.ctx, { orderId: receipt.orderId }, fixture.deps)).toMatchObject({
    request: { transfer, propertyId: fixture.property.id, reservationId: fixture.reservation.id }, totalAmount: "120.00"
  });
  const confirmation = { orderId: receipt.orderId, expectedVersion: receipt.version, state: "CONFIRMED",
    taskPlan: { type: "TRANSFER", priority: "NORMAL", checklistTemplateKey: "owned_service" }, reason: "Confirm the original airport pickup" };
  const reviewed = await previewServiceOrderTransition(fixture.ctx, confirmation, fixture.deps);
  const confirmed = await transitionServiceOrder(fixture.ctx, {
    ...confirmation, idempotencyKey: randomUUID(), reviewFingerprint: reviewed.reviewFingerprint
  }, fixture.deps);
  expect(confirmed).toMatchObject({ orderId: receipt.orderId, state: "CONFIRMED" });

  const confirmedOrder = await withTenant(db, fixture.organizationId, async tx => {
    const driver = await tx.role.findFirstOrThrow({ where: { organizationId: fixture.organizationId, key: "driver" } });
    await tx.roleAssignment.create({ data: { organizationId: fixture.organizationId, roleId: driver.id,
      personId: fixture.person.id, userAccountId: fixture.account.id, scopeType: "property", scopeId: fixture.property.id,
      validFrom: new Date("2020-01-01") } });
    return tx.serviceOrder.findFirstOrThrow({ where: { organizationId: fixture.organizationId, id: receipt.orderId } });
  });
  expect(confirmedOrder.taskId).not.toBeNull();
  const taskId = confirmedOrder.taskId!;
  const assignment = await operationAssignmentOptions(fixture.ctx, taskId, fixture.deps);
  expect(assignment.minute).toBe(14 * 60 + 35);
  expect(assignment.rescheduleMinute).toBe(9 * 60);
  expect(assignment.people).toContainEqual(expect.objectContaining({ personId: fixture.person.id, conflict: null }));
  const task = await withTenant(db, fixture.organizationId, tx => tx.operationTask.findFirstOrThrow({
    where: { organizationId: fixture.organizationId, id: taskId }
  }));
  const assigned = await assignOperationTask(fixture.ctx, { taskId, expectedVersion: task.version, personId: fixture.person.id,
    startMinute: assignment.minute, reason: "Dispatch at the original guest pickup", idempotencyKey: randomUUID() }, fixture.deps);
  expect(assigned).toMatchObject({ assignedToPersonId: fixture.person.id, state: "ASSIGNED",
    scheduledStart: propertyInstant(draft.serviceDate, 14 * 60 + 35, fixture.property.timezone) });
  expect(await withTenant(db, fixture.organizationId, tx => tx.serviceOrder.findFirstOrThrow({
    where: { organizationId: fixture.organizationId, id: receipt.orderId }
  }))).toEqual(confirmedOrder);
});

it("preserves exact requested grocery quantities in the native order without posting a purchase", async () => {
  const { fixture, deps, capability, decide } = await nativeGuestSpecialOrderFixture(admin, db, env, "grocery");
  await decide("GRANTED");
  expect((await listGuestHubServiceOffers(capability, {}, deps)).items).toEqual([
    expect.objectContaining({ key: fixture.entry.key, grocery: true })
  ]);
  const groceryItems = [{ name: "Seasonal tomatoes", quantity: "0.100001", unit: "kilogram", notes: "Whole tomatoes" }];
  const draft = { serviceKey: fixture.entry.key, serviceDate: fixture.request.serviceDate, lastServiceDate: fixture.request.lastServiceDate,
    guests: fixture.request.guests, quantity: 2, locale: "fr", idempotencyKey: randomUUID() };
  await expect(reviewGuestHubServiceOrder(capability, draft, deps)).rejects.toBeInstanceOf(ServiceOrderValidationError);
  const countFinancialTransactions = () => withTenant(db, fixture.organizationId, tx => tx.financialTransaction.count());
  const before = await countFinancialTransactions();
  const quote = await reviewGuestHubServiceOrder(capability, { ...draft, groceryItems }, deps);
  expect(quote).toMatchObject({ selection: { groceryItems }, totalAmount: "240.00" });
  const command = { ...draft, groceryItems, acknowledged: true, reviewFingerprint: quote.reviewFingerprint };
  const receipt = await submitGuestHubServiceOrder(capability, command, deps);
  expect(await submitGuestHubServiceOrder(capability, command, deps)).toMatchObject({ orderId: receipt.orderId, replayed: true });
  expect(await readServiceOrderOriginal(fixture.ctx, { orderId: receipt.orderId }, fixture.deps)).toMatchObject({
    request: { groceryItems }, totalAmount: "240.00"
  });
  const retainedReceipt = () => withTenant(db, fixture.organizationId, tx => tx.guestHubServiceOrderRequest.findUniqueOrThrow({ where: { id: receipt.id } }));
  const beforeRead = await retainedReceipt();
  expect(await listGuestHubServiceOrderStatus(capability, {}, deps)).toEqual({
    items: [{ id: receipt.id, title: quote.title, serviceDate: draft.serviceDate, state: "REQUESTED", hasGroceryList: true }], next: null
  });
  expect(await readGuestHubServiceOrderGroceryList(capability, { id: receipt.id }, deps)).toEqual({ id: receipt.id, selection: { groceryItems } });
  await expect(readGuestHubServiceOrderGroceryList(capability, { id: randomUUID() }, deps)).rejects.toBeInstanceOf(GuestHubInvalidLinkError);
  await decide("WITHDRAWN");
  await expect(readGuestHubServiceOrderGroceryList(capability, { id: receipt.id }, deps)).rejects.toBeInstanceOf(GuestHubInvalidLinkError);
  await decide("GRANTED");
  await expect(readGuestHubServiceOrderGroceryList(capability, { id: receipt.id }, deps)).rejects.toBeInstanceOf(GuestHubInvalidLinkError);
  const reads = await withTenant(db, fixture.organizationId, tx => tx.auditLog.findMany({
    where: { action: "guest_hub.grocery_list_read", resourceId: receipt.id }, select: { actorId: true, after: true }
  }));
  expect(reads).toHaveLength(1);
  expect(reads[0]).toMatchObject({ actorId: null, after: { reservationId: fixture.reservation.id } });
  expect(JSON.stringify(reads)).not.toContain(groceryItems[0].notes);
  expect(await retainedReceipt()).toEqual(beforeRead);
  expect(await countFinancialTransactions()).toBe(before);
});

it("selects an approved chef menu and hands the reviewed guest order to the canonical cooking workflow", async () => {
  const fixture = await nativeChefMenuFixture(admin, db);
  const { deps, capability, decide } = await prepareGuestServiceOrderCapability(fixture, db, env);
  await decide("GRANTED");
  const chefMenu = {
    servingsPerUnit: 4, ingredients: ownedChefMenu.ingredients.map(ingredient => ingredient.name),
    allergens: ownedChefMenu.allergens.map(allergen => allergen.name)
  };
  const offers = await listGuestHubServiceOffers(capability, {}, deps);
  expect(offers.items).toEqual([expect.objectContaining({ key: fixture.entry.key, chefMenu })]);
  const serialized = JSON.stringify(offers);
  for (const privateValue of [fixture.chef.id, ownedChefMenu.ingredients[0].quantity, ownedChefMenu.preparation.en, "30.00"]) {
    expect(serialized).not.toContain(privateValue);
  }
  const draft = { serviceKey: fixture.entry.key, serviceDate: fixture.request.serviceDate, lastServiceDate: fixture.request.lastServiceDate,
    quantity: 2, guests: fixture.request.guests, locale: "ar", idempotencyKey: randomUUID() };
  await expect(reviewGuestHubServiceOrder(capability, { ...draft, guests: draft.guests + 1 }, deps)).rejects.toBeInstanceOf(ServiceOrderValidationError);
  const quote = await reviewGuestHubServiceOrder(capability, draft, deps);
  expect(quote).toMatchObject({ chefMenu, totalAmount: "240.00", currency: "MAD" });
  const receipt = await submitGuestHubServiceOrder(capability, { ...draft, acknowledged: true, reviewFingerprint: quote.reviewFingerprint }, deps);
  expect(receipt).toMatchObject({ state: "REQUESTED", totalAmount: quote.totalAmount });
  const confirmation = { orderId: receipt.orderId, expectedVersion: receipt.version, state: "CONFIRMED",
    taskPlan: { type: "CHEF", priority: "NORMAL", checklistTemplateKey: "owned_service" }, reason: "Confirm the original Chef order selected by the guest" };
  const reviewed = await previewServiceOrderTransition(fixture.ctx, confirmation, fixture.deps);
  const confirmed = await transitionServiceOrder(fixture.ctx, { ...confirmation, idempotencyKey: randomUUID(), reviewFingerprint: reviewed.reviewFingerprint }, fixture.deps);
  expect(confirmed).toMatchObject({ orderId: receipt.orderId, state: "CONFIRMED" });
  const originalTask = await withTenant(db, fixture.organizationId, async tx => {
    const order = await tx.serviceOrder.findFirstOrThrow({ where: { organizationId: fixture.organizationId, id: receipt.orderId } });
    if (!order.taskId) throw new Error("The confirmed order did not create its original cooking task");
    return tx.operationTask.findFirstOrThrow({ where: { organizationId: fixture.organizationId, id: order.taskId } });
  });
  expect(originalTask).toMatchObject({ type: "CHEF", propertyId: fixture.property.id, reservationId: fixture.reservation.id });
});

it("releases a private native catalog offer, accepts one exact request and withdraws guest access, preserving journals", async () => {
  const { fixture, deps, capability, issued, decide } = await nativeGuestServiceOrderFixture(admin, db, env);
  expect((await visitGuestHubLink(capability, deps)).home.serviceOrdersAvailable).toBeUndefined();
  await expect(listGuestHubServiceOffers(capability, {}, deps)).rejects.toBeInstanceOf(GuestHubInvalidLinkError);
  await decide("GRANTED");
  expect((await visitGuestHubLink(capability, deps)).home.serviceOrdersAvailable).toBe(true);
  const offers = await listGuestHubServiceOffers(capability, {}, deps);
  expect(offers.items).toHaveLength(1);
  expect(offers.items[0]).toMatchObject({ key: fixture.entry.key, unitAmount: "120.00", currency: "MAD" });
  expect(JSON.stringify(offers)).not.toContain(fixture.supplierName);
  expect(JSON.stringify(offers)).not.toContain("30.00");
  await expect(listGuestHubServiceOffers(capability, {}, { ...deps, expectedLinkId: randomUUID() })).rejects.toBeInstanceOf(GuestHubInvalidLinkError);

  const draft = { serviceKey: fixture.request.serviceKey, serviceDate: fixture.request.serviceDate, lastServiceDate: fixture.request.lastServiceDate,
    quantity: 2, guests: 1, locale: "fr", idempotencyKey: randomUUID() };
  const financial = () => withTenant(db, fixture.organizationId, tx => tx.$queryRaw`SELECT id::text,xmin::text,to_jsonb(t) AS row FROM financial_transaction t ORDER BY id`);
  const before = await financial();
  const quote = await reviewGuestHubServiceOrder(capability, draft, deps);
  expect(quote).toMatchObject({ totalAmount: "240.00", currency: "MAD", quoteRequired: false, notice: { title: "Informations sur le service" } });
  const command = { ...draft, acknowledged: true, reviewFingerprint: quote.reviewFingerprint };
  const first = await submitGuestHubServiceOrder(capability, command, deps);
  expect(first).toMatchObject({ state: "REQUESTED", totalAmount: "240.00", replayed: false });
  await expect(submitGuestHubServiceOrder(capability, command, deps)).resolves.toMatchObject({ orderId: first.orderId, replayed: true });
  await expect(submitGuestHubServiceOrder(capability, { ...command, quantity: 3 }, deps)).rejects.toBeInstanceOf(GuestHubServiceOrderConflictError);
  await expect(recoverGuestHubServiceOrder(capability, { idempotencyKey: draft.idempotencyKey }, deps)).resolves.toMatchObject({ recorded: true, orderId: first.orderId });
  await withTenant(db, fixture.organizationId, async tx => {
    expect(await tx.serviceOrder.count({ where: { reservationId: fixture.reservation.id } })).toBe(1);
    expect(await tx.guestHubServiceOrderRequest.count({ where: { linkId: issued.id } })).toBe(1);
    expect(await tx.auditLog.count({ where: { action: "guest_hub.service_order_requested", resourceId: first.id, actorId: null } })).toBe(1);
  });
  expect(await financial()).toEqual(before);
  await decide("WITHDRAWN");
  await expect(recoverGuestHubServiceOrder(capability, { idempotencyKey: draft.idempotencyKey }, deps)).rejects.toBeInstanceOf(GuestHubInvalidLinkError);
  expect((await visitGuestHubLink(capability, deps)).home.serviceOrdersAvailable).toBeUndefined();
});
