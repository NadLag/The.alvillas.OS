import { randomUUID } from "node:crypto";
import { writeAuditEvent } from "@/platform/audit/audit-writer";
import { present } from "@/platform/authz/present";
import type { AccountActorContext } from "@/platform/authz/session-context";
import { prisma } from "@/platform/db/client";
import { withTenant, type TenantTransactionRunner } from "@/platform/db/tenant";
import { approvedContacts, guestPrivacyDecision, guestPrivacyExport, guestPrivacyIntent, guestPrivacyReceipt, guestPrivacyResolution } from "../domain/guest-privacy";
import { privacyDecided, privacyExported, privacyRequested } from "../infrastructure/guest-privacy-repository";
import { checkPrivacyActor, GuestPrivacyConflict, GuestPrivacyDenied, privacyChecks } from "./guest-privacy-access";
import { privacyBasis } from "./guest-privacy-review";

export async function processGuestPrivacy(actor: AccountActorContext, mode: "request" | "decision" | "download",
  input: unknown, db: TenantTransactionRunner = prisma) {
  const command = mode === "request" ? { mode, ...guestPrivacyIntent.parse(input) } as const
    : mode === "decision" ? { mode, ...guestPrivacyDecision.parse(input) } as const
    : { mode, ...guestPrivacyExport.parse(input) } as const;
  const { organizationId, actorId } = actor;
  const { reservationId, caseId, review } = command;
  return withTenant(db, organizationId, async tx => {
    const basis = await privacyBasis(tx, actor, reservationId, caseId);
    if (!basis || review !== basis.summary.review) throw new GuestPrivacyConflict();
    const { guest, summary, rule, repo, personId, recheck } = basis;
    const events = await repo.events(caseId);
    const log = (action: string, occurredAt: Date, after: unknown) => writeAuditEvent(tx, {
      organizationId, actorId, action, resourceType: "guest", resourceId: guest.id, requestId: randomUUID(),
      occurredAt, after, reason: "GUEST_DIRECTORY_CONTACT_ONLY"
    });

    if (command.mode === "request") {
      const { operation } = command;
      if (events.length) throw new GuestPrivacyConflict();
      const fields = operation === "EXPORT" ? summary.exportFields : summary.eraseFields;
      if (!fields.length) throw new GuestPrivacyDenied();
      const expiresAt = new Date(basis.now.getTime() + rule.policy.request_validity_seconds * 1000).toISOString();
      const receipt = guestPrivacyReceipt.parse({ caseId, operation, guestId: guest.id, reservationId, personId,
        policyId: rule.policyId, policyVersion: rule.policyVersion, fields, review, expiresAt, identityChecked: command.identityChecked });
      await log(privacyRequested, await recheck(expiresAt, operation), receipt);
      return { status: "PENDING" as const };
    }

    const state = summary.cases.find(row => row.caseId === caseId);
    const request = events.find(event => event.action === privacyRequested);
    if (!state || !request?.actorId || request.resourceId !== guest.id) throw new GuestPrivacyConflict();
    const receipt = guestPrivacyReceipt.parse(request.after);
    const { expiresAt, operation } = receipt;
    const allowed = basis.plan[operation];
    if (receipt.caseId !== caseId || receipt.fields.length !== allowed.length ||
        receipt.fields.some((field, index) => field !== allowed[index]) ||
        receipt.reservationId !== reservationId || receipt.guestId !== guest.id || receipt.review !== review ||
      receipt.policyId !== rule.policyId || receipt.policyVersion !== rule.policyVersion) throw new GuestPrivacyConflict();

    if (command.mode === "decision") {
      const { decision, reference } = command;
      if (events.length !== 1) throw new GuestPrivacyConflict();
      if (!(decision === "APPROVE" ? state.canApprove : state.canDecline)) throw new GuestPrivacyDenied();
      const resolution = guestPrivacyResolution.parse({ caseId, requestEventId: request.id, personId, decision, reference, review });
      if (decision === "APPROVE") {
        await checkPrivacyActor(tx, organizationId, request.actorId, receipt.personId, privacyChecks(organizationId, operation));
        if (operation === "ERASE" && !await repo.erase(guest.id, receipt.fields)) throw new GuestPrivacyConflict();
      }
      await log(privacyDecided, await recheck(expiresAt, operation, decision), resolution);
      return { status: decision === "DECLINE" ? "DECLINED" as const : operation === "ERASE" ? "ERASED" as const : "APPROVED" as const };
    }

    const approved = events.find(event => event.action === privacyDecided);
    if (events.length !== 2 || operation !== "EXPORT" || !state.canDownload || !approved?.actorId ||
        approved.resourceId !== guest.id || approved.actorId === actorId) throw new GuestPrivacyDenied();
    const resolution = guestPrivacyResolution.parse(approved.after);
    if (resolution.caseId !== caseId || resolution.requestEventId !== request.id || resolution.personId === personId || resolution.review !== review ||
        resolution.decision !== "APPROVE") throw new GuestPrivacyDenied();
    await checkPrivacyActor(tx, organizationId, approved.actorId, resolution.personId, privacyChecks(organizationId, operation, "APPROVE"));
    const now = await recheck(expiresAt, operation);
    const data = Object.fromEntries(receipt.fields.map(field => [field, guest[field]]));
    const policy = { dataClass: "guest", requiredPermission: "guest:export", mask: "omit" } as const;
    const presented = present({ ...actor.authContext, visibleDataClasses: new Set() }, "export",
      { type: "guest", dataClass: "guest", organizationId, id: guest.id, data },
      { displayName: policy, email: policy, phone: policy }, now);
    const contacts = approvedContacts(presented, receipt.fields);
    if (!contacts) throw new GuestPrivacyDenied();
    await log(privacyExported, now, { caseId, requestEventId: request.id, decisionEventId: approved.id, fields: receipt.fields });
    return { status: "DOWNLOADED" as const, contacts };
  });
}
