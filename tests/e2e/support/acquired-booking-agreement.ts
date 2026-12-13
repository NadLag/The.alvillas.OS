import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { expect } from "@playwright/test";
import { nativeGuestAgreementDocumentAuthority } from "@/app/api/guest-hub/agreement/native-document-authority";
import { downloadNativeGuestAgreement } from "@/app/api/guest-hub/agreement/native-document-download";
import { admitGuestAgreementSignatureReference, executeComposedSignatureDistributionReference } from "@/app/api/guest-hub/agreement/native-signature-distribution";
import { signatureDistributionOutboxKey } from "@/modules/documents/application/document-signature-distribution";
import { requestGuestHubAgreementSignature, reviewGuestHubAgreementRequest, viewGuestHubAgreement } from "@/modules/guest-hub/application/guest-hub-agreement-requests";
import { recordGuestHubAgreementRelease, reviewGuestHubAgreementRelease } from "@/modules/guest-hub/application/guest-hub-agreement-releases";
import { issueGuestHubLink, reviewGuestHubIssue } from "@/modules/guest-hub/application/guest-hub-service";
import type { AccountActorContext } from "@/platform/authz/session-context";
import { withTenant } from "@/platform/db/tenant";
import { nativeDocumentObjectFixture } from "../../integration/support/document-object-store-fixture";
import type { ownedSignatureProvider } from "../../integration/support/document-signature-provider";
import { completeOwnedNativeGuestAgreement, prepareNativeGuestAgreementForReservation } from "../../integration/support/guest-hub-agreement-fixture";

export async function verifyAcquiredBookingAgreement(db: PrismaClient, actor: AccountActorContext & { personId: string }, reservationId: string, settlementId: string) {
  const { organizationId, actorId } = actor;
  const source = await withTenant(db, organizationId, async tx => {
    const reservation = await tx.reservation.findUniqueOrThrow({ where: { id: reservationId } });
    const property = await tx.property.findUniqueOrThrow({ where: { id: reservation.propertyId } });
    const account = await tx.userAccount.findUniqueOrThrow({ where: { id: actorId } });
    const person = await tx.person.findUniqueOrThrow({ where: { id: actor.personId } });
    const settlement = await tx.airbnbSettlement.findUniqueOrThrow({ where: { id: settlementId } });
    expect(settlement.reservationId).toBe(reservationId);
    expect(await tx.guestHubProfileRevision.count({ where: { reservationId } })).toBe(1);
    return { reservation, property, account, person, settlement };
  });
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test", APP_URL: "http://localhost", DOCUMENSO_WEBHOOK_SECRET: randomBytes(32).toString("base64url") };
  const storage = await nativeDocumentObjectFixture(env);
  const providers: Array<Awaited<ReturnType<typeof ownedSignatureProvider>>> = [];
  try {
    const { reservation, property, account, person } = source;
    const ctx = { ...actor, authContext: { ...actor.authContext, personId: actor.personId } };
    const prepared = await prepareNativeGuestAgreementForReservation({ organizationId, reservation, property, account, person, ctx }, db, env, storage.objects, "fr", providers, { existingFixture: true });
    const deps = { db, env, objects: storage.objects, agreementDocuments: nativeGuestAgreementDocumentAuthority };
    const draft = { reservationId };
    const checked = await reviewGuestHubIssue(prepared.ctx, draft, deps);
    const link = await issueGuestHubLink(prepared.ctx, {
      ...draft, idempotencyKey: randomUUID(), reviewFingerprint: checked.reviewFingerprint, reason: "Release the synthetic guest agreement for the original booking"
    }, deps);
    if (!link.token) throw new Error("Guest agreement release requires an authorized signed link");
    const capability = { token: link.token };
    const visit = { ...deps, verificationOrganizationId: organizationId, clientKey: `acquired-booking-agreement-${reservationId}` };
    const selection = { linkId: link.id, selection: { decision: "GRANTED" as const, preparationId: prepared.prepared.id, locale: "fr" as const } };
    const release = await reviewGuestHubAgreementRelease(prepared.ctx, selection, deps);
    await recordGuestHubAgreementRelease(prepared.ctx, {
      ...selection, idempotencyKey: randomUUID(), reviewFingerprint: release.reviewFingerprint, reason: "Release the retained French copy to this test guest"
    }, deps);
    const request = { idempotencyKey: randomUUID(), locale: "fr" as const, acknowledged: true as const };
    const review = await reviewGuestHubAgreementRequest(capability, request, visit);
    const receipt = await requestGuestHubAgreementSignature(capability, { ...request, reviewFingerprint: review.reviewFingerprint }, visit);
    const row = await withTenant(db, organizationId, tx => tx.guestHubAgreementRequest.findUniqueOrThrow({ where: { id: receipt.id } }));
    const native = { ...deps, provider: prepared.http.provider, providerOrigin: prepared.http.origin };
    await admitGuestAgreementSignatureReference({ organizationId, outboxEventId: row.outboxEventId }, native);
    const event = await withTenant(db, organizationId, tx => tx.outboxEvent.findUniqueOrThrow({
      where: { organizationId_idempotencyKey: { organizationId, idempotencyKey: signatureDistributionOutboxKey(actorId, row.id) } }
    }));
    expect((await executeComposedSignatureDistributionReference({ organizationId, outboxEventId: event.id }, native)).state).toBe("SENT");
    const sent = await viewGuestHubAgreement(capability, visit);
    expect(sent.progress).toEqual({ state: "EMAIL_SENT", complete: false });
    await completeOwnedNativeGuestAgreement(prepared, db, env, storage.objects, async () => {
      expect((await viewGuestHubAgreement(capability, visit)).progress.complete).toBe(false);
    });
    expect((await viewGuestHubAgreement(capability, visit)).progress).toEqual({ state: "SIGNED", complete: true });

    const signed = await downloadNativeGuestAgreement(capability, { kind: "SIGNED_ORIGINAL" }, visit);
    const certificate = await downloadNativeGuestAgreement(capability, { kind: "CERTIFICATE" }, visit);
    const unsigned = await downloadNativeGuestAgreement(capability, { kind: "ORIGINAL" }, visit);
    try {
      expect(signed.bytes).toEqual(Buffer.from(prepared.http.state.signedPdf!));
      expect(certificate.bytes).toEqual(Buffer.from(prepared.http.state.certificatePdf!));
      expect(createHash("sha256").update(unsigned.bytes).digest("hex")).toBe(sent.original.document.sha256);
      expect(createHash("sha256").update(signed.bytes).digest("hex")).not.toBe(sent.original.document.sha256);
      expect(prepared.http.calls.filter(call => call.method === "POST" && call.path === "/api/v2/envelope/distribute")).toHaveLength(1);
      expect(await withTenant(db, organizationId, tx => tx.airbnbSettlement.findUniqueOrThrow({ where: { id: settlementId } }))).toEqual(source.settlement);
    } finally {
      signed.bytes.fill(0);
      certificate.bytes.fill(0);
      unsigned.bytes.fill(0);
    }
  } finally {
    for (const provider of providers) await provider.close();
    await storage.close();
  }
}
