import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { expect } from "@playwright/test";
import { recordGuestHubProfileGrant, reviewGuestHubProfileGrant } from "@/modules/guest-hub/application/guest-hub-profile-grants";
import { recoverGuestHubProfile, reviewGuestHubProfile, submitGuestHubProfile, viewGuestHubProfile } from "@/modules/guest-hub/application/guest-hub-profile";
import { issueGuestHubLink, recoverGuestHubLink, reviewGuestHubIssue } from "@/modules/guest-hub/application/guest-hub-service";
import { visitGuestHubLink } from "@/modules/guest-hub/application/guest-hub-visit";
import { GuestHubInvalidLinkError, guestHubLinkPolicyKey, guestHubVerificationPolicyKey, type GuestHubLinkPolicy } from "@/modules/guest-hub/domain/guest-hub-policy";
import { guestHubProfilePolicyKey } from "@/modules/guest-hub/domain/guest-hub-profile-policy";
import type { AccountActorContext } from "@/platform/authz/session-context";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { withTenant } from "@/platform/db/tenant";
import { ownedGuestHubProfilePolicy } from "../../integration/support/guest-hub-profile-fixture";
import { chronological } from "./acquired-booking-audit";

export async function verifyAcquiredBookingGuestHub(db: PrismaClient, actor: AccountActorContext, reservationId: string) {
  const { organizationId, actorId } = actor;
  const original = await withTenant(db, organizationId, async tx => {
    const reservation = await tx.reservation.findUniqueOrThrow({ where: { id: reservationId } });
    if (!reservation.guestId) throw new Error("The signed link needs the original booking guest");
    const guest = await tx.guestRecord.findUniqueOrThrow({ where: { id: reservation.guestId } });
    const config = new ConfigRuleRepository(tx, organizationId);
    const policy: GuestHubLinkPolicy = {
      source: "NATIVE_RESERVATION_GUEST_LINKS", enabled: true, signature: "PURPOSE_BOUND_VERSIONED_KEY_RING",
      history: "APPEND_ONLY_GUEST_LINK_HISTORY", checkout_local_time: "11:00", checkout_grace_seconds: 3600,
      allowed_reservation_states: ["CONFIRMED", "GUEST_PREPARATION", "CHECKED_IN", "STAYING"],
      processing_approval_reference: "Isolated acquired-property browser fixture",
      issuance: { requests: 100, window_seconds: 3600 }, reads: { requests: 100, window_seconds: 3600 }
    };
    const scope = { scopeType: "property" as const, scopeId: reservation.propertyId, createdBy: actorId, effectiveFrom: new Date("2020-01-01") };
    await config.createVersion({ key: guestHubLinkPolicyKey, ...scope, value: policy, reason: "Configure authorized signed guest access on the test property" });
    await config.createVersion({ key: guestHubProfilePolicyKey, ...scope, value: ownedGuestHubProfilePolicy(), reason: "Configure scoped guest profile fields on the test property" });
    const verification = { scopeType: "organization" as const, scopeId: null };
    const current = await config.resolve({ key: guestHubVerificationPolicyKey, scopes: [verification], asOf: new Date() });
    if (!current) {
      await config.createVersion({ key: guestHubVerificationPolicyKey, ...scope, ...verification,
        value: { source: "NATIVE_GUEST_CAPABILITY_VERIFICATION", enabled: true, checks: { requests: 1000, window_seconds: 3600 }, clients: { requests: 1000, window_seconds: 3600 } },
        reason: "Initialize verification budgets for the isolated browser fixture" });
    }
    return { reservation, guest };
  });

  const draft = { reservationId };
  const deps = { db, requestId: randomUUID() };
  const review = await reviewGuestHubIssue(actor, draft, deps);
  const link = await issueGuestHubLink(actor, {
    ...draft, idempotencyKey: randomUUID(), reviewFingerprint: review.reviewFingerprint, reason: "Issue only for the synthetic acquired-property stay"
  }, deps);
  if (!link.token) throw new Error("An authorized issuance must return the signed capability");
  const capability = { token: link.token };
  const visits = { ...deps, verificationOrganizationId: organizationId, clientKey: `acquired-property-guest-${reservationId}` };
  const opened = await visitGuestHubLink(capability, visits);
  expect(opened).toMatchObject({ reservationId, propertyId: original.reservation.propertyId });
  expect(opened.home.profileAvailable).toBeUndefined();
  expect(JSON.stringify(opened).includes(link.token)).toBe(false);
  await expect(visitGuestHubLink(capability, { ...visits, expectedLinkId: randomUUID() })).rejects.toBeInstanceOf(GuestHubInvalidLinkError);
  await expect(viewGuestHubProfile(capability, visits)).rejects.toBeInstanceOf(GuestHubInvalidLinkError);
  expect(await recoverGuestHubLink(actor, { ...draft, idempotencyKey: link.idempotencyKey }, deps)).toMatchObject({ recorded: true, id: link.id });

  const grant = { linkId: link.id, decision: "GRANTED" as const };
  const grantReview = await reviewGuestHubProfileGrant(actor, grant, deps);
  await recordGuestHubProfileGrant(actor, {
    ...grant, idempotencyKey: randomUUID(), reviewFingerprint: grantReview.reviewFingerprint, reason: "Grant the approved form for this stay only"
  }, deps);
  expect((await visitGuestHubLink(capability, visits)).home.profileAvailable).toBe(true);
  const values = { displayName: "Confirmed synthetic guest profile", email: `${randomUUID()}@owned-golden-path.test`, preferredLocale: "fr" };
  const write = { values, idempotencyKey: randomUUID(), acknowledged: true };
  const reviewedForm = await reviewGuestHubProfile(capability, write, visits);
  const accepted = await submitGuestHubProfile(capability, { ...write, values: reviewedForm.values, reviewFingerprint: reviewedForm.reviewFingerprint }, visits);
  expect(await recoverGuestHubProfile(capability, { idempotencyKey: write.idempotencyKey }, visits)).toMatchObject({ recorded: true, id: accepted.id });
  expect((await viewGuestHubProfile(capability, visits)).values).toMatchObject(values);
  await withTenant(db, organizationId, async tx => {
    const profiles = await tx.guestHubProfileRevision.findMany({ where: { reservationId } });
    expect(profiles).toHaveLength(1);
    expect(Buffer.from(profiles[0].encryptedPayload).includes(Buffer.from(values.email))).toBe(false);
    expect(await tx.guestRecord.findUniqueOrThrow({ where: { id: original.guest.id } })).toEqual(original.guest);
    expect(await tx.reservation.findUniqueOrThrow({ where: { id: reservationId } })).toEqual(original.reservation);
    const profile = profiles[0];
    const chain = await tx.auditLog.findMany({ where: { organizationId, OR: [
      { action: "guest_hub.link_issued", resourceId: link.id },
      { action: "guest_hub.form_grant_recorded", resourceId: profile.grantId },
      { action: "guest_hub.profile_submitted", resourceId: accepted.id }
    ] }, orderBy: { recordingOrder: "asc" } });
    expect(chain).toMatchObject([
      { action: "guest_hub.link_issued", actorId, after: { linkId: link.id, reservationId } },
      { action: "guest_hub.form_grant_recorded", actorId, after: { linkId: link.id, reservationId, decision: "GRANTED" } },
      { action: "guest_hub.profile_submitted", actorId: null, requestId: profile.requestId, occurredAt: profile.createdAt,
        after: { linkId: link.id, reservationId, grantId: profile.grantId, revisionId: profile.id, outboxEventId: profile.outboxEventId } }
    ]);
    chronological(chain[0], chain[1]);
    chronological(chain[1], chain[2]);
  });
}
