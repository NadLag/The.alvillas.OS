import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { expect } from "@playwright/test";
import { pullFieldWork } from "@/modules/reservations/application/field-pull-service";
import { assignOperationTask } from "@/modules/reservations/application/operation-scheduling";
import { createOperationTask, proxyCompleteOperationTask } from "@/modules/reservations/application/operation-service";
import { ReservationAuthorizationError, ReservationConflictError } from "@/modules/reservations/application/reservation-service";
import { pushSyncOps } from "@/modules/reservations/application/sync-service";
import { syncPushInputSchema } from "@/modules/reservations/domain/sync-protocol";
import { authContextForAccount } from "@/platform/authz/account-context";
import type { AccountActorContext } from "@/platform/authz/session-context";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { inventoryMinimumsSchema } from "@/platform/config/inventory-policy";
import { withTenant } from "@/platform/db/tenant";

export async function verifyAcquiredCheckout(db: PrismaClient, coordinator: AccountActorContext & { personId: string }, reservationId: string, settlementId: string) {
  const { organizationId } = coordinator;
  const source = await withTenant(db, organizationId, async tx => {
    const reservation = await tx.reservation.findUniqueOrThrow({ where: { id: reservationId } });
    const settlement = await tx.airbnbSettlement.findUniqueOrThrow({ where: { id: settlementId } });
    const scoped = await tx.roleAssignment.findFirstOrThrow({ where: {
      scopeType: "property", scopeId: reservation.propertyId, role: { key: { startsWith: "acquisition_operations_" } }
    }, orderBy: { id: "asc" } });
    const worker = await tx.userAccount.create({ data: { organizationId, personId: scoped.personId, status: "ACTIVE" } });
    const housekeeper = await tx.role.findFirstOrThrow({ where: { organizationId, key: "housekeeper" } });
    await tx.roleAssignment.create({ data: { organizationId, roleId: housekeeper.id, userAccountId: worker.id,
      personId: scoped.personId, scopeType: "property", scopeId: reservation.propertyId, validFrom: new Date("2020-01-01") } });
    const rules = new ConfigRuleRepository(tx, organizationId);
    const scope = { scopeType: "property" as const, scopeId: reservation.propertyId };
    const current = await rules.resolve({ key: "inventory.minimums", scopes: [scope], asOf: new Date() });
    const settings = inventoryMinimumsSchema.parse(current?.value);
    expect(settings.minimums).toEqual(expect.arrayContaining([expect.objectContaining({ item: "bath_towel", category: "LINEN" })]));
    const catalog = await rules.createVersion({ key: "inventory.minimums", ...scope, createdBy: coordinator.actorId,
      effectiveFrom: new Date(), reason: "Retain the acquired villa's linen and record the checkout consumable",
      value: { ...settings, minimums: [...settings.minimums, { item: "golden_hand_soap", quantity: 2, category: "CONSUMABLE", unit: "piece", name: { en: "Hand soap", fr: "Savon pour les mains" } }] } });
    return { reservation, settlement, worker: { id: worker.id, personId: scoped.personId }, catalog };
  });
  const { reservation, catalog } = source;
  const propertyId = reservation.propertyId;
  const dueDate = reservation.checkOut.toISOString().slice(0, 10);
  const deps = { db, requestId: randomUUID() };
  const task = await createOperationTask(coordinator, { propertyId, reservationId, dueDate, type: "CHECKOUT_CLEANING",
    title: { en: "Checkout cleaning", fr: "Ménage après le départ" }, priority: "NORMAL", checklistTemplateKey: "activation_readiness",
    idempotencyKey: randomUUID(), reason: "Schedule housekeeping on the acquired villa checkout" }, deps);
  const assigned = await assignOperationTask(coordinator, { taskId: task.id, expectedVersion: task.version,
    personId: source.worker.personId, startMinute: 660, reason: "Assign the original property housekeeper", idempotencyKey: randomUUID() }, deps);
  expect(assigned).toMatchObject({ assignedToUserAccountId: source.worker.id, requiredRoleKey: "housekeeper" });
  await withTenant(db, organizationId, async tx => {
    const permissions = await tx.permission.findMany({ where: { organizationId, key: { in: ["task:view", "task:edit"] } } });
    expect(permissions).toHaveLength(2);
    const role = await tx.role.create({ data: { organizationId, key: `golden_housekeeper_${randomUUID()}`, name: "Assigned checkout housekeeper",
      rolePermissions: { create: permissions.map(permission => ({ organizationId, permissionId: permission.id })) } } });
    await tx.roleAssignment.create({ data: { organizationId, roleId: role.id, userAccountId: source.worker.id, personId: source.worker.personId,
      scopeType: "job", scopeId: task.id, conditions: { assignedToMe: true }, validFrom: new Date("2020-01-01") } });
  });
  const field = { organizationId, actorId: source.worker.id, personId: source.worker.personId,
    authContext: { ...await authContextForAccount(organizationId, source.worker.id, { db }), personId: source.worker.personId } };
  const pull = await pullFieldWork(field, { organization_id: organizationId, actor_user_id: field.actorId, mode: "assigned",
    known_tasks: [], only_known: false, include_linen: true, include_inventory: true }, deps);
  const snapshot = pull.tasks.find(item => item.id === task.id);
  if (!snapshot) throw new Error("The assigned housekeeper must see the acquired checkout");
  expect(snapshot).toMatchObject({ dueDate, canEdit: true, linen: { catalog: { id: catalog.id } }, inventory: { catalog: { id: catalog.id } } });
  const towel = snapshot.linen?.items.find(item => item.key === "bath_towel");
  const soap = snapshot.inventory?.items.find(item => item.key === "golden_hand_soap");
  if (!towel?.available || !soap?.available) throw new Error("The original linen and consumable must be countable by the worker");
  const count = (item: typeof towel, countedQuantity: string) => ({ type: "field_stocktake.record", client_op_id: randomUUID(), payload: {
    taskId: task.id, itemKey: item.key, expectedQuantity: item.quantity, expectedRevision: item.revision,
    countedQuantity, unit: item.unit, catalogRuleId: catalog.id, catalogVersion: catalog.version, note: "Physical count at acquired property checkout"
  } });
  expect(snapshot.checklistItems.length).toBeGreaterThan(0);
  const queued = syncPushInputSchema.parse({ organization_id: organizationId, actor_user_id: field.actorId, device_id: randomUUID(), op_schema_version: 1,
    ops: [count(towel, "9"), count(soap, "4"), { type: "field_task.complete", client_op_id: randomUUID(),
      payload: { taskId: task.id, checklistItemIds: snapshot.checklistItems.map(item => item.id), note: "Housekeeper completed the acquired villa checkout" } }] });
  expect((await pushSyncOps(field, queued, deps)).results.map(item => item.status)).toEqual(["APPLIED", "APPLIED", "APPLIED"]);
  expect((await pushSyncOps(field, queued, deps)).results.map(item => item.status)).toEqual(["DUPLICATE", "DUPLICATE", "DUPLICATE"]);
  const completed = await withTenant(db, organizationId, async tx => {
    const saved = await tx.operationTask.findUniqueOrThrow({ where: { id: task.id }, include: { checklistItems: true, inventoryStocktakes: { include: { movement: true, item: true } } } });
    expect(saved).toMatchObject({ state: "COMPLETED", completedByPersonId: field.personId });
    expect(saved.checklistItems.every(item => item.completedAt && item.completedByPersonId === field.personId)).toBe(true);
    expect(saved.inventoryStocktakes).toHaveLength(2);
    const quantities = new Map<string, bigint>([["bath_towel", 9n], ["golden_hand_soap", 4n]]);
    for (const observation of saved.inventoryStocktakes) {
      expect(observation.movement).toBeTruthy();
      expect(observation.configRuleId).toBe(catalog.id);
      expect(observation.countedQuantity).toBe(quantities.get(observation.item.key));
      const movements = await tx.inventoryMovement.aggregate({ where: { itemId: observation.itemId, locationId: observation.locationId }, _sum: { quantityDelta: true } });
      expect(movements._sum.quantityDelta?.toFixed(0)).toBe(observation.countedQuantity.toString());
      expect(await tx.auditLog.count({ where: { action: "inventory.stocktake.record", resourceId: observation.id, actorId: field.actorId } })).toBe(1);
    }
    expect(await tx.outboxEvent.count({ where: { type: "TaskCompleted", payload: { path: ["taskId"], equals: task.id } } })).toBe(1);
    return tx.operationTask.findUniqueOrThrow({ where: { id: task.id } });
  });
  expect(field.personId).not.toBe(coordinator.personId);
  const followUp = await createOperationTask(coordinator, { propertyId, reservationId, dueDate, type: "CLEANING",
    title: { en: "Follow-up cleaning", fr: "Ménage de suivi" }, priority: "NORMAL", checklistTemplateKey: "activation_readiness",
    idempotencyKey: randomUUID(), reason: "Schedule a separately validated housekeeping follow-up" }, deps);
  const next = await assignOperationTask(coordinator, { taskId: followUp.id, expectedVersion: followUp.version,
    personId: field.personId, startMinute: 900, reason: "Assign the same housekeeper for the follow-up", idempotencyKey: randomUUID() }, deps);
  const review = await pullFieldWork(coordinator, { organization_id: organizationId, actor_user_id: coordinator.actorId, mode: "supervised", known_tasks: [], only_known: false }, deps);
  const supervised = review.tasks.find(item => item.id === next.id);
  if (!supervised) throw new Error("The independent supervisor must see the follow-up task");
  expect(supervised.proxyValidation).toMatchObject({ performedByPersonId: field.personId, expectedVersion: next.version });
  const reason = "The independent supervisor verified the housekeeper's reported follow-up and checklist";
  const command = { taskId: next.id, expectedVersion: next.version, performedByPersonId: field.personId,
    checklistItemIds: supervised.checklistItems.map(item => item.id), reason };
  await expect(proxyCompleteOperationTask(field, { ...command, idempotencyKey: randomUUID() }, deps)).rejects.toBeInstanceOf(ReservationAuthorizationError);
  await expect(proxyCompleteOperationTask(coordinator, { ...command, performedByPersonId: coordinator.personId, idempotencyKey: randomUUID() }, deps)).rejects.toBeInstanceOf(ReservationConflictError);
  const validation = syncPushInputSchema.parse({ organization_id: organizationId, actor_user_id: coordinator.actorId, device_id: randomUUID(), op_schema_version: 1,
    ops: [{ type: "field_task.proxy_validate", client_op_id: randomUUID(), payload: command }] });
  const receipts = await Promise.all([pushSyncOps(coordinator, validation, deps), pushSyncOps(coordinator, validation, deps)]);
  expect(receipts.map(item => item.results[0].status).sort()).toEqual(["APPLIED", "DUPLICATE"]);
  await withTenant(db, organizationId, async tx => {
    const saved = await tx.operationTask.findUniqueOrThrow({ where: { id: next.id }, include: { checklistItems: true } });
    expect(saved).toMatchObject({ state: "COMPLETED", completionSource: "PROXY", completedByPersonId: field.personId,
      completedByUserAccountId: field.actorId, validatedByPersonId: coordinator.personId, validatedByUserAccountId: coordinator.actorId, validationReason: reason });
    expect(saved.checklistItems.every(item => item.completedAt && item.completedByPersonId === field.personId)).toBe(true);
    const audit = await tx.auditLog.findMany({ where: { action: "task.proxy_validation.created", resourceId: next.id } });
    expect(audit).toMatchObject([{ actorId: coordinator.actorId, reason }]);
    expect(await tx.outboxEvent.count({ where: { type: "ProxyValidated", payload: { path: ["taskId"], equals: next.id } } })).toBe(1);
    expect(await tx.operationTask.findUniqueOrThrow({ where: { id: task.id } })).toEqual(completed);
    expect(await tx.airbnbSettlement.findUniqueOrThrow({ where: { id: settlementId } })).toEqual(source.settlement);
  });
}
