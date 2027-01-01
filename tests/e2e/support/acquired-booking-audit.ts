import { createHash, randomUUID } from "node:crypto";
import type { AuditLog, PrismaClient } from "@prisma/client";
import { expect } from "@playwright/test";
import { listAuditHistory } from "@/modules/audit/application/audit-service";
import type { AccountActorContext } from "@/platform/authz/session-context";
import { withTenant } from "@/platform/db/tenant";

export function chronological(first: AuditLog, second: AuditLog) {
  const label = `${first.action} before ${second.action}`;
  if (!first.recordingOrder || !second.recordingOrder) throw Error("Missing native recording position");
  expect(first.organizationId, label).toBe(second.organizationId);
  for (const row of [first, second]) {
    expect(row.recordingTransaction, label).toMatch(/^\d+$/u);
    expect(row.requestId, label).toMatch(/\S/u);
    expect(row.statementAt, label).toBeInstanceOf(Date);
  }
  expect(first.recordingOrder.lt(second.recordingOrder), label).toBe(true);
  expect(second.occurredAt.getTime(), label).toBeGreaterThanOrEqual(first.occurredAt.getTime());
  expect(second.createdAt.getTime(), label).toBeGreaterThanOrEqual(first.createdAt.getTime());
}

type BookingAuditInput = {
  ownerId: string; propertyId: string; expenseId: string; payoutId: string; settlementId: string;
  reservationId: string; coordinatorId: string; approverId: string;
};

export async function verifyAcquiredBookingAudit(db: PrismaClient, reader: AccountActorContext & { personId: string }, input: BookingAuditInput) {
  const { organizationId } = reader;
  const evidence = await verifyBookingHistory(db, organizationId, input);
  const restricted = await listAuditHistory(reader, { action: "expense.posted", resourceType: "expense", resourceId: input.expenseId }, { db, requestId: randomUUID() });
  expect(restricted.rows).toHaveLength(1);
  expect(restricted.rows[0].after).not.toEqual(evidence.after);
  expect(restricted.rows[0].reason).not.toBe(evidence.reason);
  await expect(withTenant(db, organizationId, async tx => {
    await tx.$executeRaw`UPDATE audit_log SET reason='synthetic change must be rejected' WHERE organization_id=${organizationId}::uuid AND id=${evidence.id}::uuid`;
    throw new Error("Rollback the isolated audit mutation if the append-only boundary did not reject it");
  })).rejects.toThrow(/audit_log is append-only/u);
  expect(await withTenant(db, organizationId, tx => tx.auditLog.findUniqueOrThrow({ where: { id: evidence.id } }))).toEqual(evidence);
}

export async function verifyBookingHistory(db: PrismaClient, organizationId: string, input: BookingAuditInput) {
  return withTenant(db, organizationId, async tx => {
    const activation = await tx.propertyOnboardingActivationRequest.findFirstOrThrow({ where: { organizationId, propertyId: input.propertyId, ownerId: input.ownerId } });
    const conversion = await tx.leadConversion.findFirstOrThrow({ where: { organizationId, ownerId: input.ownerId } });
    const crm = await tx.leadStageRevision.findMany({ where: { organizationId, leadId: conversion.leadId }, orderBy: { number: "asc" } });
    const onboarding = await tx.propertyOnboardingRevision.findMany({ where: { organizationId, sessionId: activation.sessionId }, orderBy: { number: "asc" } });
    const effects = await tx.propertyOnboardingActivationEvent.findMany({ where: { organizationId, activationId: activation.id }, orderBy: { sequence: "asc" } });
    const tasks = await tx.operationTask.findMany({ where: { organizationId, propertyId: input.propertyId, reservationId: input.reservationId } });
    const taskIds = tasks.map(task => task.id);
    const versions = await tx.operationTaskEvent.findMany({ where: { organizationId, taskId: { in: taskIds } }, orderBy: { version: "asc" } });
    const events = await tx.auditLog.findMany({ where: { organizationId, resourceId: { in: [
      conversion.leadId, activation.sessionId, input.reservationId, input.expenseId, input.payoutId, input.settlementId, ...taskIds
    ] } } });
    for (const row of events) {
      expect(row.recordingTransaction).toMatch(/^\d+$/u);
      expect(row.statementAt).toBeInstanceOf(Date);
      expect(row.recordingOrder).not.toBeNull();
      expect(row.requestId.trim().length).toBeGreaterThan(0);
    }
    // Bind document checks to the original decision, including the post-write recheck.
    const decisions = events.filter(row => ["crm.lead_stage_reviewed","crm.lead_stage_recorded",
      "crm.lead_conversion_reviewed","crm.lead_converted"].includes(row.action));
    const reads = await tx.auditLog.findMany({ where: { organizationId,
      action: { in: ["documents.history_read","documents.signature.history_read"] },
      requestId: { in: decisions.map(row => row.requestId) } } });
    for (const decision of decisions) {
      const evidence = reads.filter(row => row.requestId === decision.requestId &&
        row.recordingTransaction === decision.recordingTransaction);
      for (const read of evidence) {
        if (!read.recordingOrder || !decision.recordingOrder) throw Error("Missing decision provenance");
        if (read.recordingOrder.lt(decision.recordingOrder)) chronological(read, decision);
        else chronological(decision, read);
      }
    }
    const event = (action: string, resourceId: string) => {
      const rows = events.filter(row => row.action === action && row.resourceId === resourceId);
      expect(rows, action).toHaveLength(1);
      const [matching] = rows;
      if (!matching) throw new Error(`Missing audit event for ${action}`);
      expect(matching).toMatchObject({ resourceType: expect.any(String), occurredAt: expect.any(Date), requestId: expect.any(String), after: expect.any(Object) });
      return matching;
    };
    const lead = await tx.lead.findFirstOrThrow({ where: { organizationId, id: conversion.leadId } });
    expect(lead.channel).toBe("WEBSITE");
    const captured = event("crm.lead_captured", lead.id);
    expect(captured).toMatchObject({
      actorId: null, requestId: lead.requestId, occurredAt: lead.createdAt,
      after: { channel: "WEBSITE", leadId: lead.id, principalId: lead.createdBy, commandHash: lead.commandHash, payloadSha256: lead.payloadSha256 }
    });
    const converted = event("crm.lead_converted", conversion.leadId);
    expect(converted).toMatchObject({ actorId: conversion.createdBy, requestId: conversion.requestId, occurredAt: conversion.createdAt,
      after: { ownerId: input.ownerId, leadId: lead.id, signedStageId: conversion.signedStageId, signedArchiveId: conversion.signedArchiveId } });
    expect(crm).toHaveLength(10);
    expect(crm.find(revision => revision.toStage === "SIGNED")?.id).toBe(conversion.signedStageId);
    let previous = captured;
    for (const [index, revision] of crm.entries()) {
      expect(revision.previousId).toBe(crm[index - 1]?.id ?? null);
      const row = events.find(item => item.action === "crm.lead_stage_recorded" && (item.after as { revisionId?: string } | null)?.revisionId === revision.id);
      expect(row).toMatchObject({ actorId: revision.createdBy, requestId: revision.requestId, occurredAt: revision.createdAt, after: {
        fromStage: revision.fromStage, toStage: revision.toStage, reasonSha256: createHash("sha256").update(revision.reasonCipher).digest("hex")
      } });
      chronological(previous, row!);
      previous = row!;
      if (revision.id === conversion.signedStageId) {
        chronological(previous, converted);
        previous = converted;
      }
    }
    expect(crm.at(-1)?.toStage).toBe("GO_LIVE");
    const live = previous;
    previous = converted;
    expect(onboarding).toHaveLength(11);
    for (const [index, revision] of onboarding.entries()) {
      expect(revision.previousId).toBe(onboarding[index - 1]?.id ?? null);
      const row = events.find(item => item.action === "onboarding.step_recorded" && (item.after as { revisionId?: string } | null)?.revisionId === revision.id);
      expect(row).toMatchObject({ actorId: revision.createdBy, requestId: revision.requestId, occurredAt: revision.createdAt, after: {
        step: revision.step, payloadSha256: createHash("sha256").update(revision.encryptedPayload).digest("hex")
      } });
      expect((row?.after as { previousRevisionId?: string | null } | undefined)?.previousRevisionId ?? null).toBe(revision.previousId);
      chronological(previous, row!);
      previous = row!;
    }
    expect(effects.filter(effect => effect.type === "SUCCEEDED").map(effect => effect.effectKind).sort())
      .toEqual(["DOCUMENTS", "EMAIL", "NOTIFICATION", "TASKS", "WORKFLOWS"]);
    expect(effects.at(-1)?.type).toBe("ACTIVATED");
    let head = event("onboarding.activation_requested", activation.sessionId);
    for (const [index, effect] of effects.entries()) {
      expect(effect).toMatchObject({ previousId: effects[index - 1]?.id ?? null, sequence: index + 1 });
      const row = index === 0 ? head : events.find(item => item.action === "onboarding.activation_event" &&
        (item.after as { eventId?: string } | null)?.eventId === effect.id);
      expect(row).toMatchObject({ actorId: effect.actorId, requestId: effect.requestId, occurredAt: effect.occurredAt,
        propertyScopeId: input.propertyId, after: { activationId: activation.id } });
      if (index) chronological(head, row!);
      head = row!;
    }
    chronological(previous, head);
    chronological(head, live);
    const booked = event("reservation.create", input.reservationId);
    chronological(live, booked);
    const imported = event("airbnb.settlement.imported", input.settlementId);
    expect(imported.actorId).toBeTruthy();
    expect(imported).toMatchObject({ propertyScopeId: input.propertyId, after: { reservationId: input.reservationId } });
    chronological(booked, imported);
    expect(tasks.filter(task => task.state === "COMPLETED")).toHaveLength(4);
    for (const task of tasks) {
      const completed = task.state === "COMPLETED";
      const actions = completed ? ["task.create", "task.assigned", task.validatedAt ? "task.proxy_validation.created" : "task.complete"] : ["task.create"];
      const history = versions.filter(version => version.taskId === task.id);
      expect(history).toHaveLength(completed ? 4 : 1);
      const rows = actions.map(action => event(action, task.id));
      chronological(booked, rows[0]);
      for (const [index, row] of rows.entries()) {
        expect(row).toMatchObject({ propertyScopeId: input.propertyId, actorId: expect.any(String), after: { id: task.id, state: ["PLANNED", "ASSIGNED", "COMPLETED"][index] } });
        expect(row.reason).toMatch(/\S/u);
        if (index) {
          expect(row.before).toMatchObject({ state: index === 1 ? "PLANNED" : "ASSIGNED" });
          chronological(rows[index - 1], row);
        }
      }
      for (const [index, version] of history.entries()) {
        // The completion command records IN_PROGRESS and COMPLETED in one transaction.
        const row = rows[Math.min(index, 2)];
        expect(version).toMatchObject({ version: index + 1, actorId: row.actorId, reason: row.reason, requestId: row.requestId,
          after: { reservation_id: input.reservationId, property_id: input.propertyId, state: ["PLANNED", "ASSIGNED", "IN_PROGRESS", "COMPLETED"][index] } });
        expect(version.before).toEqual(history[index - 1]?.after ?? null);
      }
    }
    expect(input.approverId).not.toBe(input.coordinatorId);
    previous = imported;
    for (const [prefix, resource, tail] of [
      ["expense", input.expenseId, ["posted"]],
      ["finance.owner_payout", input.payoutId, ["scheduled", "paid", "reversed"]]
    ] as const) {
      for (const stage of ["created", "submitted", "approval_stage_decided", "approved", ...tail]) {
        const row = event(`${prefix}.${stage}`, resource);
        const approval = stage === "approval_stage_decided" || stage === "approved";
        expect(row).toMatchObject({ propertyScopeId: input.propertyId, actorId: approval ? input.approverId : input.coordinatorId,
          before: stage === "created" ? null : expect.any(Object), reason: expect.any(String) });
        expect(row.reason).toMatch(/\S/u);
        chronological(previous, row);
        if (stage === "approved") {
          expect(row.requestId).toBe(previous.requestId);
          expect(previous.after).toMatchObject({ state: "APPROVED" });
          expect(row.before).toMatchObject({ state: "PENDING_APPROVAL" });
          expect(row.after).toMatchObject({ state: "APPROVED" });
        }
        previous = row;
      }
    }
    const posted = event("expense.posted", input.expenseId);
    expect(posted).toMatchObject({ propertyScopeId: input.propertyId, actorId: expect.any(String), before: expect.any(Object), reason: expect.any(String) });
    for (const task of tasks) {
      let last = task.createdAt;
      for (const version of versions.filter(entry => entry.taskId === task.id)) {
        expect(version.occurredAt.getTime(), `${task.type} v${version.version} history clock`).toBeGreaterThanOrEqual(last.getTime());
        last = version.occurredAt;
      }
    }
    return posted;
  });
}
