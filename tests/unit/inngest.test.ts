import { createHash } from "node:crypto";
import { hostedInngestTarget, inngestRuntime } from "@/platform/events/inngest-runtime";
import { readProviderStatuses } from "@/platform/providers/status";
import { describe, expect, it, vi } from "vitest";
import { readEnv } from "@/platform/env/env";
import {
  createInngestOutboxHandlers,
  createInngestOutboxHandler,
  InngestConfigurationError,
  type InngestTransport
} from "@/platform/events/inngest";

const event = {
  id: "018f0a0b-0000-7000-9000-000000000011",
  organizationId: "018f0a0b-0000-7000-9000-000000000001",
  type: "reservation.created",
  payload: { reservationId: "018f0a0b-0000-7000-9000-000000000101" },
  status: "PENDING",
  idempotencyKey: "reservation-created-101",
  occurredAt: new Date("2026-10-11T00:00:00.000Z"),
  processedAt: null,
  attemptCount: 0,
  nextAttemptAt: null,
  lastError: null,
  createdAt: new Date("2026-10-11T00:00:00.000Z"),
  updatedAt: new Date("2026-10-11T00:00:00.000Z")
};

const host = { VERCEL: "1", VERCEL_REGION: "iad1", VERCEL_DEPLOYMENT_ID: "dpl_testWitness" };
const staging = { ...host, NODE_ENV: "production" as const, VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "main", INNGEST_ENV: "staging" };

describe("Inngest outbox forwarding", () => {
  it("requires an event key", () => {
    expect(() => createInngestOutboxHandler(staging)).toThrow(InngestConfigurationError);
  });

  it.each([
    { NODE_ENV: "development" },
    { NODE_ENV: "test" },
    { NODE_ENV: "production", PLAYWRIGHT_PRODUCTION: "1" },
    { NODE_ENV: "production", GITHUB_ACTIONS: "true" },
    { NODE_ENV: "production", CI: "true" },
    { NODE_ENV: "production", CI: "1" },
    { NODE_ENV: "production", CI: " YES " },
    { NODE_ENV: "production", GITHUB_ACTIONS: "1" },
    { NODE_ENV: "production", PLAYWRIGHT_PRODUCTION: "true" },
    { NODE_ENV: "production", INNGEST_DEV: "1" },
    { NODE_ENV: "production", VITEST: "true" },
    { NODE_ENV: "production", NODE_TEST_CONTEXT: "child-v8" },
    { NODE_ENV: "production", VERCEL_REGION: undefined },
    { NODE_ENV: "production", VERCEL_DEPLOYMENT_ID: undefined }
  ] as const)("keeps hosted event forwarding disabled after parsing test settings %j", flags => {
    const transport = vi.fn<InngestTransport>();
    const env = readEnv({ ...host, VERCEL_ENV: "production", INNGEST_ENV: "production", INNGEST_EVENT_KEY: "inherited-test-fixture", ...flags });
    expect(() => createInngestOutboxHandler(env, transport)).toThrow(InngestConfigurationError);
    expect(transport).not.toHaveBeenCalled();
  });

  it("posts outbox events to the Inngest Event API", async () => {
    const transport = vi.fn<InngestTransport>(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ids: ["evt_1"], status: 200 }),
        text: () => Promise.resolve("")
      })
    );
    const handler = createInngestOutboxHandler(
      readEnv({ ...staging, INNGEST_EVENT_KEY: "event-key" }),
      transport
    );

    await expect(handler(event)).resolves.toEqual({ ids: ["evt_1"], status: 200 });
    expect(transport).toHaveBeenCalledWith(
      "https://inn.gs/e/event-key",
      expect.objectContaining({
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-inngest-env": "staging"
        }
      })
    );
    const transportCalls = transport.mock.calls;
    const transportCall = transportCalls[0];

    expect(transportCall).toBeDefined();
    expect(JSON.parse(transportCall?.[1].body)).toMatchObject({
      id: `${event.organizationId}:${event.id}`,
      name: "reservation.created",
      data: {
        organizationId: event.organizationId,
        outboxEventId: event.id
      },
      ts: new Date("2026-10-11T00:00:00.000Z").getTime()
    });
    expect((JSON.parse(transportCall?.[1].body) as { data: unknown }).data).toEqual({ organizationId: event.organizationId, outboxEventId: event.id });
  });

  it("uses only loopback in development or CI even when inherited cloud credentials exist", async () => {
    const transport = vi.fn<InngestTransport>(() => Promise.resolve({
      ok: true, status: 200, json: () => Promise.resolve({ ids: ["local_ack"], status: 200 }), text: () => Promise.resolve("")
    }));
    const inherited = { INNGEST_EVENT_KEY: "cloud-fixture", INNGEST_ENV: "production" };
    await createInngestOutboxHandler(inherited, transport)(event);
    expect(transport).toHaveBeenCalledWith("http://127.0.0.1:8288/e/local", expect.objectContaining({
      redirect: "error", headers: { "Content-Type": "application/json" }
    }));
    for (const origin of ["https://inn.gs", "http://127.0.0.1.example.com:8288", "http://127.0.0.1:8288/another-path"]) {
      expect(() => createInngestOutboxHandler({ ...inherited, INNGEST_BASE_URL: origin }, transport)).toThrow(InngestConfigurationError);
    }
    for (const env of [
      { ...staging, VERCEL_GIT_COMMIT_REF: "qa-test" },
      { ...staging, VERCEL_TARGET_ENV: "qa-acceptance" },
      { ...staging, INNGEST_ENV: "production" },
      { ...staging, VERCEL_ENV: "production" },
      { ...staging, NODE_ENV: "development" },
      { VERCEL_ENV: "production", INNGEST_ENV: "production", VERCEL_TARGET_ENV: "qa-acceptance" },
      { VERCEL_ENV: "production", INNGEST_ENV: "production", NODE_ENV: "test" },
      { VERCEL_ENV: "production", INNGEST_ENV: "production", NODE_ENV: "production", PLAYWRIGHT_PRODUCTION: "1" }
    ]) {
      expect(() => createInngestOutboxHandler({ ...env, INNGEST_EVENT_KEY: "cloud-fixture" }, transport)).toThrow(InngestConfigurationError);
    }
    expect(transport).toHaveBeenCalledOnce();
  });

  it("scopes duplicate keys to the immutable tenant event and excludes payload secrets and forged references", async () => {
    const messages: Array<{ id: string; data: unknown }> = [];
    const transport: InngestTransport = (_url, init) => { messages.push(JSON.parse(init.body) as { id: string; data: unknown }); return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ids: ["ack"], status: 200 }), text: () => Promise.resolve("") }); };
    const send = createInngestOutboxHandler({ INNGEST_EVENT_KEY: "test-key" }, transport);
    await send({ ...event, payload: { organizationId: "forged", outboxEventId: "forged", code: "private-recovery-code", password: "private" } });
    await send({ ...event, organizationId: "018f0a0b-0000-7000-9000-000000000002" });
    await send(event);
    expect(messages[0].data).toEqual({ organizationId: event.organizationId, outboxEventId: event.id });
    expect(messages[0].id).not.toBe(messages[1].id); expect(messages[0].id).toBe(messages[2].id);
    expect(JSON.stringify(messages)).not.toContain("private");
  });

  it("rejects malformed acknowledgements and redacts transport failures", async () => {
    const invalid = createInngestOutboxHandler({ INNGEST_EVENT_KEY: "test-key" }, () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ids: [], status: 200 }), text: () => Promise.resolve("") }));
    await expect(invalid(event)).rejects.toThrow("Inngest event response did not acknowledge delivery");
    const failed = createInngestOutboxHandler({ INNGEST_EVENT_KEY: "private-event-key" }, () => Promise.reject(new Error("https://inn.gs/e/private-event-key")));
    await expect(failed(event)).rejects.toThrow(/^Inngest event transport did not acknowledge delivery$/u);
  });

  it("creates a wildcard outbox handler for every event type", async () => {
    const transport = vi.fn<InngestTransport>(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ids: ["evt_1"], status: 200 }),
        text: () => Promise.resolve("")
      })
    );
    const handlers = createInngestOutboxHandlers({ INNGEST_EVENT_KEY: "event-key" }, transport);

    await expect(handlers["*"]?.(event)).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledOnce();
    await expect(handlers["alvillas/outbox.dispatch.requested"]?.(event)).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledOnce();
  });
});

describe("private Inngest routing", () => {
  const origin = "https://jobs.staging.example.test";
  function instance(url = origin) {
    const env = { ...staging, INNGEST_BASE_URL: url, INNGEST_EVENT_KEY: "private-qa-event", INNGEST_SIGNING_KEY: "private-qa-signature" };
    return { ...env, ALVILLAS_INNGEST_BINDING_SHA256: createHash("sha256").update(JSON.stringify([
      env.INNGEST_ENV, url, env.INNGEST_EVENT_KEY, env.INNGEST_SIGNING_KEY
    ])).digest("hex") };
  }

  it("routes worker API and reference-only outbox traffic to the same pinned instance", async () => {
    const transport = vi.fn<InngestTransport>(() => Promise.resolve({
      ok: true, status: 200, json: () => Promise.resolve({ ids: ["receipt"], status: 200 }), text: () => Promise.resolve("")
    }));
    const env = readEnv(instance());
    expect(hostedInngestTarget(env)).toEqual({ events: origin, baseUrl: origin });
    expect(inngestRuntime(env)).toBe("hosted");
    expect(readProviderStatuses(env).find(row => row.name === "inngest")?.status).toBe("configured");
    await createInngestOutboxHandler(env, transport)(event);
    const [url, request] = transport.mock.calls[0];
    expect(url).toBe(origin + "/e/private-qa-event");
    expect(request.redirect).toBe("error");
    expect(JSON.parse(request.body)).toEqual({ id: event.organizationId + ":" + event.id, name: event.type,
      ts: event.occurredAt.getTime(), data: { organizationId: event.organizationId, outboxEventId: event.id } });
  });

  it("denies mixed credentials, cross-environment reuse, split endpoints and partial rollback", () => {
    for (const patch of [
      { INNGEST_BASE_URL: "" }, { ALVILLAS_INNGEST_BINDING_SHA256: "" }, { INNGEST_BASE_URL: "https://other.example.test" },
      { INNGEST_API_BASE_URL: origin }, { INNGEST_EVENT_API_BASE_URL: origin }, { INNGEST_EVENT_URL: origin },
      { INNGEST_SIGNING_KEY: "changed" }, { INNGEST_EVENT_KEY: "changed" },
      { VERCEL_ENV: "production", INNGEST_ENV: "production" }
    ]) {
      const env = readEnv({ ...instance(), ...patch });
      expect(inngestRuntime(env)).toBe("disabled");
      expect(readProviderStatuses(env).find(row => row.name === "inngest")?.status).toBe("missing");
      expect(() => createInngestOutboxHandler(env)).toThrow(InngestConfigurationError);
    }
  });

  it.each(["http://jobs.example.test", "https://127.0.0.1", "https://[::1]", "https://localhost", "https://inn.gs",
    "https://api.inngest.com", origin + "/", origin + "/e", origin + "?key", "https://user@jobs.example.test"])(
    "denies an unsafe or ambiguous private host even if pinned: %s", url => {
      expect(inngestRuntime(instance(url))).toBe("disabled");
    });
});
