import { createHash, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { expect } from "@playwright/test";
import { listAuditHistory } from "@/modules/audit/application/audit-service";
import type { AccountActorContext } from "@/platform/authz/session-context";
import { withTenant } from "@/platform/db/tenant";

export async function verifyAcquiredBookingAudit(db: PrismaClient, reader: AccountActorContext & { personId: string }, input: {
  ownerId: string; propertyId: string; expenseId: string; payoutId: string; settlementId: string;
}) {
  const { organizationId } = reader;
  const evidence = await withTenant(db, organizationId, async tx => {
    const activation = await tx.propertyOnboardingActivationRequest.findFirstOrThrow({ where: { organizationId, propertyId: input.propertyId, ownerId: input.ownerId } });
    const conversion = await tx.leadConversion.findFirstOrThrow({ where: { organizationId, ownerId: input.ownerId } });
    const crm = await tx.leadStageRevision.findMany({ where: { organizationId, leadId: conversion.leadId } });
    const onboarding = await tx.propertyOnboardingRevision.findMany({ where: { organizationId, sessionId: activation.sessionId } });
    const actors = [...new Set([...crm, ...onboarding].map(revision => revision.createdBy).filter((id): id is string => typeof id === "string"))];
    const events = await tx.auditLog.findMany({ where: { organizationId, OR: [
      { resourceId: { in: [conversion.leadId, input.propertyId, input.expenseId, input.payoutId, input.settlementId] } },
      { actorId: { in: actors }, action: { in: ["crm.lead_stage_recorded", "onboarding.step_recorded"] } }
    ] } });
    const event = (action: string, resourceId: string) => {
      const matching = events.find(row => row.action === action && row.resourceId === resourceId);
      if (!matching) throw new Error(`Missing audit event for ${action}`);
      expect(matching).toMatchObject({ resourceType: expect.any(String), occurredAt: expect.any(Date), requestId: expect.any(String), after: expect.any(Object) });
      return matching;
    };
    const lead = await tx.lead.findFirstOrThrow({ where: { organizationId, id: conversion.leadId } });
    expect(lead.channel).toBe("WEBSITE");
    expect(events.filter(row => row.action === "crm.lead_captured" && row.resourceId === lead.id)).toHaveLength(1);
    expect(event("crm.lead_captured", lead.id)).toMatchObject({
      actorId: null, requestId: lead.requestId, occurredAt: lead.createdAt,
      after: { channel: "WEBSITE", leadId: lead.id, principalId: lead.createdBy, commandHash: lead.commandHash, payloadSha256: lead.payloadSha256 }
    });
    expect(event("crm.lead_converted", conversion.leadId).actorId).toBe(conversion.createdBy);
    expect(crm.length).toBeGreaterThan(1);
    for (const revision of crm) {
      const row = events.find(item => item.action === "crm.lead_stage_recorded" && (item.after as { revisionId?: string } | null)?.revisionId === revision.id);
      expect(row).toMatchObject({ actorId: revision.createdBy, requestId: revision.requestId, after: {
        fromStage: revision.fromStage, toStage: revision.toStage, reasonSha256: createHash("sha256").update(revision.reasonCipher).digest("hex")
      } });
    }
    expect(onboarding).toHaveLength(11);
    for (const revision of onboarding) {
      const row = events.find(item => item.action === "onboarding.step_recorded" && (item.after as { revisionId?: string } | null)?.revisionId === revision.id);
      expect(row).toMatchObject({ actorId: revision.createdBy, requestId: revision.requestId, occurredAt: revision.createdAt, after: {
        step: revision.step, payloadSha256: createHash("sha256").update(revision.encryptedPayload).digest("hex")
      } });
      expect((row?.after as { previousRevisionId?: string | null } | undefined)?.previousRevisionId ?? null).toBe(revision.previousId);
    }
    for (const action of ["finance.owner_payout.approved", "finance.owner_payout.scheduled", "finance.owner_payout.paid", "finance.owner_payout.reversed"]) {
      expect(event(action, input.payoutId)).toMatchObject({ propertyScopeId: input.propertyId, actorId: expect.any(String), before: expect.any(Object), reason: expect.any(String) });
    }
    const imported = event("airbnb.settlement.imported", input.settlementId);
    expect(imported.actorId).toBeTruthy();
    const posted = event("expense.posted", input.expenseId);
    expect(posted).toMatchObject({ propertyScopeId: input.propertyId, actorId: expect.any(String), before: expect.any(Object), reason: expect.any(String) });
    return posted;
  });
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
