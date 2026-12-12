import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { IdentityRepository } from "@/modules/identity/infrastructure/identity-repository";
import { withTenant } from "@/platform/db/tenant";
import { provisionIntegrationRole } from "./support/database-role";

let admin: PrismaClient;
let db: PrismaClient;

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "invalid:");
  if (!["127.0.0.1", "localhost"].includes(url.hostname) ||
    !(url.pathname.startsWith("/alvillas_automation_") || process.env.GITHUB_ACTIONS === "true" && url.pathname === "/alvillas_os")) {
    throw new Error("Owned PostgreSQL session activity database required");
  }
  admin = new PrismaClient({ datasourceUrl: url.href });
  await provisionIntegrationRole(admin, "alvillas_ops_tests");
  url.username = url.password = "alvillas_ops_tests";
  db = new PrismaClient({ datasourceUrl: url.href });
});

afterAll(async () => {
  await Promise.all([db?.$disconnect(), admin?.$disconnect()]);
});

it("validates recently active sessions during a concurrent activity write and retains native denial checks", async () => {
  const organization = await admin.organization.create({ data: { name: "Synthetic session activity" } });
  const person = await admin.person.create({ data: { organizationId: organization.id, displayName: "Synthetic session user" } });
  const account = await admin.userAccount.create({ data: { organizationId: organization.id, personId: person.id } });
  const now = new Date();
  const initial = { organizationId: organization.id, userAccountId: account.id, sessionVersion: account.sessionVersion,
    lastSeenAt: now, expiresAt: new Date(now.getTime() + 300_000) };
  const session = await admin.authSession.create({ data: { ...initial, deviceId: randomUUID() } });
  const input = { sessionId: session.id, userAccountId: account.id, sessionVersion: account.sessionVersion };
  const validate = (candidate = input, at = now, tenant = organization.id) => withTenant(db, tenant, tx =>
    new IdentityRepository(tx, tenant).validateActiveSession(candidate, at));

  let lockAcquired!: () => void;
  let releaseLock!: () => void;
  const acquired = new Promise<void>(resolve => { lockAcquired = resolve; });
  const release = new Promise<void>(resolve => { releaseLock = resolve; });
  const lock = admin.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM auth_session WHERE id = ${session.id}::uuid FOR UPDATE`;
    lockAcquired();
    await release;
  }, { timeout: 10_000 });
  try {
    await Promise.race([acquired, lock]);
    const results = await Promise.race([
      Promise.all([validate(), validate()]),
      delay(4_000, "waiting for the session writer", { ref: false })
    ]);
    expect(results).toEqual([true, true]);
  } finally {
    releaseLock();
    await lock;
  }

  const stale = new Date(now.getTime() - 60_000);
  await admin.authSession.update({ where: { id: session.id }, data: { lastSeenAt: stale } });
  expect(await Promise.all([validate(), validate()])).toEqual([true, true]);
  expect((await admin.authSession.findUniqueOrThrow({ where: { id: session.id } })).lastSeenAt).toEqual(now);
  expect(await validate(input, new Date(now.getTime() + 1_000))).toBe(true);
  expect((await admin.authSession.findUniqueOrThrow({ where: { id: session.id } })).lastSeenAt).toEqual(now);

  expect(await validate({ ...input, sessionVersion: input.sessionVersion + 1 })).toBe(false);
  expect(await validate(input, now, randomUUID())).toBe(false);
  expect(await validate(input, initial.expiresAt)).toBe(false);
  await admin.authSession.update({ where: { id: session.id }, data: { revokedAt: now } });
  expect(await validate()).toBe(false);
});
