import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/jobs/outbox/route";
import * as environment from "@/platform/env/env";
import * as dispatch from "@/platform/events/outbox-dispatcher";
import { dispatchOrganization } from "@/platform/events/inngest-functions";

const deploymentId = "dpl_verified";
const key = randomUUID();
const event = { deploymentId, organizationId: randomUUID(), outboxEventId: randomUUID(),
  eventType: "onboarding.activation_continue_requested" };
const releaseAt = new Date(Date.now() - 10_000).toISOString();

function setup() {
  const env = environment.readEnv({
    NODE_ENV: "production", VERCEL: "1", VERCEL_REGION: "fra1", VERCEL_GIT_COMMIT_REF: "main",
    VERCEL_ENV: "preview", VERCEL_DEPLOYMENT_ID: deploymentId, INNGEST_ENV: "staging",
    ALVILLAS_INNGEST_SCHEDULES: "event-only", ALVILLAS_INNGEST_RELEASE_AT: releaseAt,
    INNGEST_SIGNING_KEY: key, INNGEST_EVENT_KEY: randomUUID()
  });
  vi.spyOn(environment, "readEnv").mockReturnValue(env);
  const batch = vi.spyOn(dispatch, "dispatchOutboxBatch").mockResolvedValue({ dispatched: 1, failed: 0, skipped: 0 });
  const all = vi.spyOn(dispatch, "dispatchOutboxForAllOrganizations").mockRejectedValue(new Error("unexpected drain"));
  return { env, batch, all };
}

function request(body?: unknown, token = key) {
  return POST(new NextRequest("http://localhost/api/jobs/outbox", {
    method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(body)
  }));
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
describe("protected event-only dispatch", () => {
  it("retains job authentication, the release boundary and strict source selection", async () => {
    const { env, batch, all } = setup();
    expect((await request(event, randomUUID())).status).toBe(401);
    for (const input of [undefined, {}, { organizationId: event.organizationId, limit: 1 },
      { ...event, deploymentId: "dpl_prior" }, { ...event, eventType: "alvillas/outbox.dispatch.requested" },
      { ...event, eventType: "PaymentReceived" }, { ...event, limit: 1 }, { ...event, payload: {} },
      { ...event, releaseAt }, { ...event, organizationId: undefined }, { ...event, outboxEventId: "invalid" }
    ]) expect((await request(input)).status).toBe(400);
    for (const cutoff of [undefined, "invalid", new Date(Date.now() + 60_000).toISOString()]) {
      env.ALVILLAS_INNGEST_RELEASE_AT = cutoff;
      expect((await request(event)).status).toBe(400);
    }
    expect(all).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  });

  it("does not acknowledge a missing row or an unsuccessful send", async () => {
    const { batch, all } = setup();
    batch.mockResolvedValueOnce({ dispatched: 0, failed: 0, skipped: 0 })
      .mockResolvedValueOnce({ dispatched: 0, failed: 1, skipped: 0 });
    expect((await request(event)).status).toBe(409);
    expect((await request(event)).status).toBe(502);
    for (const eventType of [event.eventType, "documents.signature.webhook_received", "documents.signature.signed_archive_requested",
      "InventoryBelowMinimum", "guest_hub.link_email_requested", "onboarding.owner_package.delivery_requested"]) {
      const result = await request({ ...event, eventType });
      expect(result.status).toBe(200);
      expect(batch.mock.calls.at(-1)?.[1]).toBe(event.organizationId);
      expect(batch.mock.calls.at(-1)?.[3]).toEqual({ selection: {
        outboxEventId: event.outboxEventId, eventType, releaseAt: new Date(releaseAt)
      } });
    }
    expect(all).not.toHaveBeenCalled();
  });

  it("rejects tenant-wide worker wake-ups and never downgrades scoped input to a batch", async () => {
    const { env, batch, all } = setup();
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("ALVILLAS_INNGEST_SCHEDULES", "event-only");
    await expect(dispatchOrganization(event.organizationId)).rejects.toThrow("outbox_batch_disabled");
    env.ALVILLAS_INNGEST_SCHEDULES = "on";
    expect((await request(event)).status).toBe(400);
    expect(batch).not.toHaveBeenCalled();
    expect(all).not.toHaveBeenCalled();
    expect((await request({ organizationId: event.organizationId, limit: 2 })).status).toBe(200);
    expect(batch.mock.calls[0][3]).toEqual({ limit: 2 });
  });
});
