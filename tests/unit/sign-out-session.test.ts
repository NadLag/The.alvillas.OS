import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { endSignedInSession } from "@/platform/auth/identity-auth";

const db = vi.hoisted(() => ({
  update: vi.fn<(args: { data: { revokedAt: Date } }) => Promise<{ count: number }>>(),
  audit: vi.fn<(args: { data: unknown }) => Promise<void>>(),
  tenant: vi.fn(),
  transaction: vi.fn<(work: (tx: unknown) => Promise<void>) => Promise<void>>()
}));
vi.mock("@/platform/db/client", () => ({ prisma: { $transaction: db.transaction } }));

describe("logout of the authenticated session", () => {
  const claims = {
    userId: randomUUID(), organizationId: randomUUID(), authSessionId: randomUUID(), sessionVersion: 4
  };

  beforeEach(() => {
    vi.resetAllMocks();
    db.transaction.mockImplementation(work => work({
      $executeRaw: db.tenant,
      authSession: { updateMany: db.update },
      auditLog: { create: db.audit }
    }));
  });

  it("uses the verified session identity and audits only the first transition", async () => {
    db.update.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await endSignedInSession({ ...claims, email: "ignored@example.invalid" });
    await endSignedInSession(claims);
    const now = db.update.mock.calls[0][0].data.revokedAt;
    expect(now).toBeInstanceOf(Date);
    expect(db.update).toHaveBeenNthCalledWith(1, {
      where: {
        id: claims.authSessionId, organizationId: claims.organizationId, userAccountId: claims.userId,
        sessionVersion: claims.sessionVersion, revokedAt: null, expiresAt: { gt: now }
      },
      data: { revokedAt: now }
    });
    expect(db.audit).toHaveBeenCalledTimes(1);
    expect(db.audit.mock.calls[0][0].data).toMatchObject({
      actorId: claims.userId, organizationId: claims.organizationId, action: "identity.session.revoke",
      resourceId: claims.userId, after: { sessionId: claims.authSessionId, revokedAt: now.toISOString() }
    });
    expect(JSON.stringify(db.audit.mock.calls)).not.toContain("ignored@example.invalid");
  });

  it("ignores absent or incomplete claims without selecting an account", async () => {
    for (const value of [null, {}, { ...claims, authSessionId: undefined }, { ...claims, userId: "" },
      { ...claims, organizationId: "unscoped" }, { ...claims, sessionVersion: null }]) {
      await endSignedInSession(value);
    }
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("propagates audit failure to the session transaction", async () => {
    db.update.mockResolvedValueOnce({ count: 1 });
    db.audit.mockRejectedValueOnce(new Error("audit unavailable"));
    await expect(endSignedInSession(claims)).rejects.toThrow("audit unavailable");
  });
});
