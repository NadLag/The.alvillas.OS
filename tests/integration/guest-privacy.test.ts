import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenant } from "@/platform/db/tenant";
import { authContextForAccount } from "@/platform/authz/account-context";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { guestPrivacyPolicyKey } from "@/modules/reservations/domain/guest-privacy";
import { GuestPrivacyConflict, GuestPrivacyDenied } from "@/modules/reservations/application/guest-privacy-access";
import { reviewGuestPrivacy } from "@/modules/reservations/application/guest-privacy-review";
import { processGuestPrivacy } from "@/modules/reservations/application/guest-privacy-service";
import { provisionIntegrationRole } from "./support/database-role";
import { createIndependentFixtureGrants } from "./support/independent-fixture-grants";
import { nativeGuestHubFixture, nativeGuestHubSecondActor } from "./support/guest-hub-fixture";

let admin: PrismaClient, db: PrismaClient;
beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "invalid:");
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || !(url.pathname === "/alvillas_automation_contactprivacy_dec13" ||
    process.env.GITHUB_ACTIONS === "true" && url.pathname === "/alvillas_os")) throw new Error("Owned local fixture required");
  admin = new PrismaClient({ datasourceUrl: url.toString() });
  await provisionIntegrationRole(admin, "alvillas_ops_tests");
  url.username = url.password = "alvillas_ops_tests";
  db = new PrismaClient({ datasourceUrl: url.toString() });
});
afterAll(async () => { await db?.$disconnect(); await admin?.$disconnect(); });

async function fixture() {
  const f = await nativeGuestHubFixture(admin, db), org = f.organizationId;
  const other = await nativeGuestHubSecondActor(db, f);
  const reservationId = f.reservation.id, guestId = f.reservation.guestId!;
  async function enroll(actor: typeof other) {
    const grants = await withTenant(db, org, async tx => {
      await tx.userAccount.update({ where: { id: actor.actorId }, data: { mfaRequired: true } });
      await tx.authCredential.create({ data: { organizationId: org, userAccountId: actor.actorId, type: "TOTP", secretEncrypted: randomUUID() } });
      return createIndependentFixtureGrants(tx, { organizationId: org, userAccountId: actor.actorId, personId: actor.authContext.personId }, {
        rolePrefix: "contact_", roleName: "Contact review ",
        scopes: ["guest:view", "guest:validate", "guest:edit", "guest:void", "guest:approve", "guest:reject", "guest:export", "reservation:view"]
          .map(key => ({ key, propertyId: null }))
      });
    });
    return { ...actor, grants, authContext: { ...await authContextForAccount(org, actor.actorId, { db }), personId: actor.authContext.personId } };
  }
  const requester = await enroll(f.ctx), reviewer = await enroll(other);
  const read = () => reviewGuestPrivacy(requester, { reservationId }, db);
  const configure = (holds: string[] = [], validity = 3600) => withTenant(db, org, tx => new ConfigRuleRepository(tx, org).createVersion({
    key: guestPrivacyPolicyKey, scopeType: "organization", scopeId: null, createdBy: requester.actorId,
    reason: "Fictional directory policy", effectiveFrom: new Date("2020-01-01"),
    value: { scope: "GUEST_DIRECTORY_CONTACT_ONLY", approval_reference: "Fictional test reference",
      export_fields: ["email"], erase_fields: ["email"], minimum_retention_seconds: 1, request_validity_seconds: validity, hold_guest_ids: holds }
  }));
  const start = async (operation: "EXPORT" | "ERASE" = "EXPORT") => {
    const command = { reservationId, caseId: randomUUID(), review: (await read())!.review };
    await processGuestPrivacy(requester, "request", { ...command, operation, identityChecked: true }, db);
    return command;
  };
  const close = () => withTenant(db, org, async tx => {
    const updatedAt = new Date(Date.now() - 86400000);
    await tx.reservation.update({ where: { id: reservationId }, data: { status: "CANCELLED", updatedAt, version: { increment: 1 } } });
    await tx.guestRecord.update({ where: { id: guestId }, data: { updatedAt } });
  });
  const events = () => withTenant(db, org, tx => tx.auditLog.findMany({
    where: { organizationId: org, resourceId: guestId, action: { startsWith: "guest.contact_privacy." } }, orderBy: { occurredAt: "asc" }
  }));
  return { f, org, requester, reviewer, guestId, reservationId, read, configure, start, close, events };
}

describe("F-SEC-05 guest directory with restricted database role", () => {
  it("requires a policy, current MFA, unconditional organization authority and the original tenant", async () => {
    const a = await fixture(), b = await fixture();
    expect(await a.read()).toBeNull();
    await a.configure();
    await expect(reviewGuestPrivacy(a.f.ctx, { reservationId: a.reservationId }, db)).rejects.toThrow(GuestPrivacyDenied);
    await expect(reviewGuestPrivacy(b.requester, { reservationId: a.reservationId }, db)).rejects.toThrow(GuestPrivacyDenied);
    await withTenant(db, a.org, tx => tx.authCredential.updateMany({ where: { userAccountId: a.requester.actorId }, data: { revokedAt: new Date() } }));
    await expect(a.read()).rejects.toThrow(GuestPrivacyDenied);
    expect(await a.events()).toEqual([]);
  });
  it("permits only an independent review and one authorized export across concurrent attempts, without PII in history", async () => {
    const a = await fixture();
    await a.configure();
    expect(await a.read()).toMatchObject({ retained: true, eraseFields: [], exportFields: ["email"] });
    const request = await a.start();
    const decision = { ...request, decision: "APPROVE", reference: randomUUID() };
    await expect(processGuestPrivacy(a.requester, "decision", decision, db)).rejects.toThrow(GuestPrivacyDenied);
    await expect(processGuestPrivacy(a.requester, "download", request, db)).rejects.toThrow(GuestPrivacyDenied);
    await expect(processGuestPrivacy(a.reviewer, "decision", decision, db)).resolves.toEqual({ status: "APPROVED" });
    await expect(processGuestPrivacy(a.reviewer, "download", request, db)).rejects.toThrow(GuestPrivacyDenied);
    const results = await Promise.allSettled([1, 2].map(() => processGuestPrivacy(a.requester, "download", request, db)));
    expect(results.filter(result => result.status === "fulfilled")).toEqual([{ status: "fulfilled",
      value: { status: "DOWNLOADED", contacts: { email: a.f.reservation.guestEmail } } }]);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    const log = await a.events();
    expect(log).toHaveLength(3);
    expect(JSON.stringify(log)).not.toContain(a.f.reservation.guestEmail);
    expect(JSON.stringify(log)).not.toContain(a.f.reservation.guestName);
    expect((await a.read())?.cases[0].status).toBe("DOWNLOADED");
  });
  it("protects linked stays and policy holds, rejects stale approval and clears only the agreed directory field", async () => {
    const a = await fixture();
    await a.configure();
    await expect(a.start("ERASE")).rejects.toThrow(GuestPrivacyDenied);
    await a.close();
    const first = await a.start("ERASE");
    await a.configure([a.guestId]);
    await expect(processGuestPrivacy(a.reviewer, "decision", { ...first, decision: "APPROVE", reference: randomUUID() }, db))
      .rejects.toThrow(GuestPrivacyConflict);
    expect((await a.read())?.eraseFields).toEqual([]);
    await a.configure();
    const next = await a.start("ERASE");
    const decision = { ...next, decision: "APPROVE", reference: randomUUID() };
    await expect(processGuestPrivacy(a.reviewer, "decision", decision, db)).resolves.toEqual({ status: "ERASED" });
    await expect(processGuestPrivacy(a.reviewer, "decision", decision, db)).rejects.toThrow(GuestPrivacyConflict);
    await withTenant(db, a.org, async tx => {
      expect(await tx.guestRecord.findUniqueOrThrow({ where: { id: a.guestId } })).toMatchObject({
        email: null, displayName: a.f.reservation.guestName, archivedAt: null });
      expect(await tx.reservation.findUniqueOrThrow({ where: { id: a.reservationId } })).toMatchObject({
        guestId: a.guestId, guestEmail: a.f.reservation.guestEmail, guestName: a.f.reservation.guestName });
    });
    expect((await a.read())?.cases.map(row => row.status)).toEqual(["ERASED", "STALE"]);
    expect(await a.events()).toHaveLength(3);
  });
  it("refuses old revisions and expired requests and permits an independent refusal", async () => {
    const a = await fixture();
    await a.configure();
    const first = await a.start();
    await withTenant(db, a.org, tx => tx.guestRecord.update({ where: { id: a.guestId }, data: { phone: "000" } }));
    await expect(processGuestPrivacy(a.reviewer, "decision", { ...first, decision: "APPROVE", reference: randomUUID() }, db))
      .rejects.toThrow(GuestPrivacyConflict);
    const second = await a.start();
    await expect(processGuestPrivacy(a.reviewer, "decision", { ...second, decision: "DECLINE", reference: randomUUID() }, db))
      .resolves.toEqual({ status: "DECLINED" });
    await a.configure([], 1);
    const third = await a.start();
    await new Promise(resolve => setTimeout(resolve, 1100));
    await expect(processGuestPrivacy(a.reviewer, "decision", { ...third, decision: "APPROVE", reference: randomUUID() }, db))
      .rejects.toThrow(GuestPrivacyDenied);
    expect((await a.read())?.cases.map(row => row.status)).toEqual(["EXPIRED", "DECLINED", "STALE"]);
  });
  it("withdraws export after approval if requester authority or policy changes", async () => {
    const a = await fixture();
    await a.configure();
    const first = await a.start();
    await processGuestPrivacy(a.reviewer, "decision", { ...first, decision: "APPROVE", reference: randomUUID() }, db);
    await a.configure();
    await expect(processGuestPrivacy(a.requester, "download", first, db)).rejects.toThrow(GuestPrivacyConflict);
    const second = await a.start();
    await processGuestPrivacy(a.reviewer, "decision", { ...second, decision: "APPROVE", reference: randomUUID() }, db);
    await withTenant(db, a.org, tx => tx.roleAssignment.update({
      where: { id: a.requester.grants["guest:export"] }, data: { archivedAt: new Date() }
    }));
    await expect(processGuestPrivacy(a.requester, "download", second, db)).rejects.toThrow(GuestPrivacyDenied);
    expect(await a.events()).toHaveLength(4);
    expect((await a.read())?.cases.every(row => !row.canDownload)).toBe(true);
  });
  it("requires reviewer authority to remain effective until download", async () => {
    const a = await fixture();
    await a.configure();
    const request = await a.start();
    await processGuestPrivacy(a.reviewer, "decision", { ...request, decision: "APPROVE", reference: randomUUID() }, db);
    await withTenant(db, a.org, tx => tx.roleAssignment.update({ where: { id: a.reviewer.grants["guest:approve"] }, data: { archivedAt: new Date() } }));
    await expect(processGuestPrivacy(a.requester, "download", request, db)).rejects.toThrow(GuestPrivacyDenied);
    expect(await a.events()).toHaveLength(2);
  });
});
