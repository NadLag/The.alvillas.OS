import { automationEvents } from "@/platform/automation/events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { NonRetriableError } from "inngest";
import { createHmac } from "node:crypto";
import { consumeAutomations, consumeInventoryMinimums, dispatchOutbox, dispatchRequestOrganization, inngestFunctions, outboxDispatchEvent, recognizeSupplierInvoices, failSupplierInvoiceRecognitions, generateDocuments, failDocumentGenerations, prepareSignatures, distributeSignatures, admitGuestAgreementSignatures, observeSignatureWebhooks, recoverSignatureIdentities, archiveSignedDocuments,advanceNativeOnboarding,reconcileInventoryMinimums, scheduledBusinessWork, scheduledBusinessWorkTick } from "@/platform/events/inngest-functions";
import { OutboxRepository, type OutboxDatabase } from "@/platform/events/outbox-repository";
import { inngestDispatchCadence, inngestSchedulesEnabled } from "@/platform/events/inngest-runtime";
import { outboxRecovery, startFeedRecovery } from "@/platform/events/inngest-functions";
import * as feeds from "@/modules/reservations/application/reservation-management-service";
import * as operations from "@/modules/reservations/application/operation-automation";

const organizationId = "018f0a0b-0000-7000-9000-000000000001";
const outboxEventId = "018f0a0b-0000-7000-9000-000000000011";
function database(found: object | null) {
  const findFirst = vi.fn(() => Promise.resolve(found));
  const tx = { $executeRaw: vi.fn(() => Promise.resolve(1)), outboxEvent: { findFirst } };
  return { db: { $transaction: (work: (value: unknown) => unknown) => Promise.resolve(work(tx)) } as unknown as OutboxDatabase, findFirst };
}
afterEach(() => vi.unstubAllEnvs());

describe("Inngest signed outbox dispatcher", () => {
  it("registers the dispatcher and durable automation consumer", () => {
    expect(inngestFunctions).toHaveLength(21);
    expect(inngestFunctions).toContain(admitGuestAgreementSignatures);
    expect(admitGuestAgreementSignatures.opts.id).toBe("native-guest-agreement-signature-admission");
    expect(admitGuestAgreementSignatures.opts.triggers).toEqual([{event:"guest_hub.agreement_signature_requested"}]);
    expect(admitGuestAgreementSignatures.opts.concurrency).toEqual({limit:1});
    expect(admitGuestAgreementSignatures.opts.retries).toBe(3);
    expect(inngestFunctions).toContain(reconcileInventoryMinimums);expect(reconcileInventoryMinimums.opts.triggers).toEqual([{event:"inventory.reorder.configuration.requested"}]);expect(reconcileInventoryMinimums.opts.concurrency).toEqual({limit:1});expect(reconcileInventoryMinimums.opts.retries).toBe(3);
    expect(inngestFunctions).toContain(advanceNativeOnboarding);expect(advanceNativeOnboarding.opts.triggers).toEqual([{event:"onboarding.activation_requested"},{event:"onboarding.activation_continue_requested"}]);expect(advanceNativeOnboarding.opts.concurrency).toEqual({limit:1});expect(advanceNativeOnboarding.opts.retries).toBe(3);
    expect(inngestFunctions).toContain(archiveSignedDocuments);expect(archiveSignedDocuments.opts.triggers).toEqual([{event:"documents.signature.signed_archive_requested"}]);expect(archiveSignedDocuments.opts.concurrency).toEqual({limit:1});expect(archiveSignedDocuments.opts.retries).toBe(3);
    expect(inngestFunctions).toContain(recoverSignatureIdentities);expect(recoverSignatureIdentities.opts.triggers).toEqual([{event:"documents.signature.identity_recovery_requested"}]);expect(recoverSignatureIdentities.opts.concurrency).toEqual({limit:1});expect(recoverSignatureIdentities.opts.retries).toBe(3);
    expect(inngestFunctions).toContain(generateDocuments);expect(inngestFunctions).toContain(failDocumentGenerations);
    expect(inngestFunctions).toContain(prepareSignatures);expect(prepareSignatures.opts.triggers).toEqual([{event:"documents.signature.prepare_requested"}]);expect(prepareSignatures.opts.concurrency).toEqual({limit:1});expect(prepareSignatures.opts.retries).toBe(3);
    expect(inngestFunctions).toContain(observeSignatureWebhooks);expect(observeSignatureWebhooks.opts.triggers).toEqual([{event:"documents.signature.webhook_received"}]);expect(observeSignatureWebhooks.opts.concurrency).toEqual({limit:1});expect(observeSignatureWebhooks.opts.retries).toBe(3);
    expect(inngestFunctions).toContain(distributeSignatures);expect(distributeSignatures.opts.triggers).toEqual([{event:"documents.signature.distribute_requested"}]);expect(distributeSignatures.opts.concurrency).toEqual({limit:1});expect(distributeSignatures.opts.retries).toBe(3);
    expect(generateDocuments.opts.triggers).toEqual([{event:"documents.instance.requested"}]);expect(generateDocuments.opts.concurrency).toEqual({limit:1});expect(generateDocuments.opts.retries).toBe(3);
    expect(failDocumentGenerations.opts.triggers).toEqual([{event:"inngest/function.failed",if:"event.data.function_id == 'alvillas-os-native-document-generation'"}]);expect(failDocumentGenerations.opts.concurrency).toEqual({limit:1});expect(failDocumentGenerations.opts.retries).toBe(3);
    expect(recognizeSupplierInvoices.opts.triggers).toEqual([{ event: "SupplierInvoiceRecognitionRequested" }, { event: "SupplierInvoiceReversalRequested" },{event:"EmployeeCompensationSubmissionRequested"},{event:"EmployeeCompensationRecognitionRequested"},{event:"EmployeeMonthlyRunRequested"},{event:"EmployeeEarningRunRequested"},{event:"ExternalPaymentCaptureRequested"},{event:"ExternalPaymentRefundRequested"}]);
    expect(recognizeSupplierInvoices.opts.concurrency).toEqual({ limit: 1 });
    expect(recognizeSupplierInvoices.opts.retries).toBe(3);
    expect(failSupplierInvoiceRecognitions.opts.triggers).toEqual([{ event: "inngest/function.failed", if: "event.data.function_id == 'alvillas-os-supplier-invoice-recognition'" }]);
    expect(failSupplierInvoiceRecognitions.opts.concurrency).toEqual({ limit: 1 });
    expect(failSupplierInvoiceRecognitions.opts.retries).toBe(3);
    for(const consumer of consumeAutomations) expect(consumer.opts.triggers!.length).toBeLessThanOrEqual(10);
    const registered = [...consumeAutomations, consumeInventoryMinimums].flatMap(consumer =>
      consumer.opts.triggers!.flatMap(trigger => "event" in trigger ? [trigger.event] : []));
    expect(registered.sort()).toEqual([...automationEvents].sort());
    expect(consumeInventoryMinimums.opts.triggers).toEqual([{ event: "InventoryBelowMinimum" }]);
    expect(consumeInventoryMinimums.opts.batchEvents).toEqual({ maxSize: 5, timeout: "5s", key: "event.data.organizationId" });
    expect(dispatchOutbox.opts.triggers).toEqual([{ event: outboxDispatchEvent }]);
    expect(dispatchOutbox.opts.concurrency).toEqual({ limit: 1 });
    expect(scheduledBusinessWork.opts.triggers).toEqual([{ cron: "14-59/15 * * * *" }]);
    expect(scheduledBusinessWork.opts.concurrency).toEqual({ limit: 1 });
    expect(scheduledBusinessWork.opts.retries).toBe(3);
    const hour = Date.parse("2026-12-07T12:00:00Z");
    const ticks = [14, 29, 44, 59].map(minute => scheduledBusinessWorkTick(hour + minute * 60_000));
    expect(ticks.map(tick => tick.temporaryUploads)).toEqual([true, false, false, false]);
    expect(ticks.map(tick => tick.operations)).toEqual([false, true, false, true]);
  });

  it("registers recurring recovery and automation consumers within staging concurrency limits", async () => {
    vi.stubEnv("INNGEST_SIGNING_KEY", `signkey-test-${"1".repeat(64)}`);
    const { PUT } = await import("@/app/api/inngest/route");
    const url = "http://localhost:3000/api/inngest";
    const body = JSON.stringify({ url });
    const seconds = String(Math.floor(Date.now() / 1000));
    const digest = createHmac("sha256", "1".repeat(64)).update(body).update(seconds).digest("hex");
    const response = await PUT(new NextRequest(url, { method: "PUT", body, headers: {
      "content-type": "application/json", "x-inngest-sync-kind": "in_band", "x-inngest-signature": `t=${seconds}&s=${digest}`
    } }), {});
    expect(response.status).toBe(200);
    const registration = await response.json() as { functions: Array<{ id: string; triggers: Array<{event?: string; cron?: string}>; idempotency?: string; rateLimit?: unknown; concurrency?: { limit: number } | Array<{ limit: number }>; steps: { step: { retries: { attempts: number } } } }> };
    // The terminal-failure consumer has its own explicit concurrency limit.
    expect(registration.functions).toHaveLength(21);
    expect(registration.functions.some(fn => fn.id === "alvillas-os-cleanup-field-upload-parts")).toBe(false);
    expect(registration.functions.find(fn => fn.id === "alvillas-os-recover-due-outbox")?.triggers).toEqual([{ cron: "*/5 * * * *" }]);
    expect(registration.functions.find(fn => fn.id === "alvillas-os-scheduled-business-work")?.triggers).toEqual([{ cron: "14-59/15 * * * *" }]);
    expect(registration.functions.map(fn => fn.id)).not.toContain("alvillas-os-report-scheduled-delivery");
    expect(registration.functions.map(fn => fn.id)).not.toContain("alvillas-os-reporting-calendar-refresh");
    expect(registration.functions.find(fn=>fn.id==="alvillas-os-native-inventory-minimum-reconciliation")).toMatchObject({triggers:[{event:"inventory.reorder.configuration.requested"}],concurrency:{limit:1},steps:{step:{retries:{attempts:3}}}});
    expect(registration.functions.find(fn => fn.id === "alvillas-os-automation-inventory-minimums")).toMatchObject({
      triggers: [{ event: "InventoryBelowMinimum" }], batchEvents: { maxSize: 5, timeout: "5s", key: "event.data.organizationId" },
      concurrency: { limit: 5 }, steps: { step: { retries: { attempts: 3 } } }
    });
    expect(registration.functions.find(fn=>fn.id==="alvillas-os-native-guest-agreement-signature-admission")).toMatchObject({
      triggers:[{event:"guest_hub.agreement_signature_requested"}],
      concurrency:{limit:1},steps:{step:{retries:{attempts:3}}}
    });
    // Cloud validates each emitted function against the existing staging plan.
    // Rejecting one consumer prevents synchronization of the whole application.
    for (const fn of registration.functions) {
      const limits = Array.isArray(fn.concurrency) ? fn.concurrency : [fn.concurrency];
      expect(limits.length).toBeGreaterThan(0);
      for (const limit of limits) {
        expect(limit?.limit).toBeGreaterThan(0);
        expect(limit?.limit).toBeLessThanOrEqual(5);
      }
    }
    expect(registration.functions[0].idempotency).toBeUndefined();
    expect(registration.functions[0].rateLimit).toBeUndefined();
    expect(registration.functions[0].steps.step.retries.attempts).toBe(3);
  });

  it("loads the canonical reference under the claimed tenant", async () => {
    const { db, findFirst } = database({ id: outboxEventId, organizationId, type: outboxDispatchEvent, status: "DISPATCHED" });
    await expect(dispatchRequestOrganization({ organizationId, outboxEventId }, db)).resolves.toBe(organizationId);
    expect(findFirst).toHaveBeenCalledWith({ where: { organizationId, id: outboxEventId } });
  });

  it("denies missing, forged, terminal and non-dispatch event references", async () => {
    for (const found of [null, { type: "notification.requested", status: "PENDING" }, { type: outboxDispatchEvent, status: "FAILED" }]) {
      await expect(dispatchRequestOrganization({ organizationId, outboxEventId }, database(found).db)).rejects.toBeInstanceOf(NonRetriableError);
    }
    const { db, findFirst } = database(null);
    await expect(dispatchRequestOrganization({ organizationId, outboxEventId, payload: "untrusted" }, db)).rejects.toBeInstanceOf(NonRetriableError);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("authenticates discovery and rejects unsigned, tampered and expired requests through the real SDK", async () => {
    vi.stubEnv("INNGEST_SIGNING_KEY", `signkey-test-${"1".repeat(64)}`);
    const { GET, POST } = await import("@/app/api/inngest/route");
    const signature = (body: string, seconds = Math.floor(Date.now() / 1000)) => {
      const digest = createHmac("sha256", "1".repeat(64)).update(body).update(String(seconds)).digest("hex");
      return { "x-inngest-signature": `t=${seconds}&s=${digest}` };
    };
    expect((await GET(new NextRequest("http://localhost:3000/api/inngest"), {})).status).toBe(401);
    const discovery = await GET(new NextRequest("http://localhost:3000/api/inngest", { headers: signature("") }), {});
    expect(discovery.status).toBe(200);
    const body = await discovery.json() as { function_count: number }; expect(body.function_count).toBe(21);
    expect(JSON.stringify(body)).not.toContain(process.env.INNGEST_SIGNING_KEY!);
    const execution = await POST(new NextRequest("http://localhost:3000/api/inngest?fnId=alvillas-os-dispatch-outbox&stepId=step", { method: "POST", body: "{}" }), {});
    expect(execution.status).toBe(401);
    const expired = await GET(new NextRequest("http://localhost:3000/api/inngest", { headers: signature("", Math.floor(Date.now() / 1000) - 600) }), {});
    expect(expired.status).toBe(401);
    const tampered = await POST(new NextRequest("http://localhost:3000/api/inngest?fnId=alvillas-os-dispatch-outbox&stepId=step", { method: "POST", body: '{"forged":true}', headers: signature("{}") }), {});
    expect(tampered.status).toBe(401);
  });

  it("keeps unconfigured local builds closed outside the Dev Server", async () => {
    vi.stubEnv("INNGEST_SIGNING_KEY", "");
    vi.stubEnv("INNGEST_DEV", "0");
    vi.stubEnv("NODE_ENV", "production");
    const { GET, PUT, POST } = await import("@/app/api/inngest/route");
    for (const [method, handler] of [["GET", GET], ["PUT", PUT], ["POST", POST]] as const) {
      expect((await handler(new NextRequest("http://localhost:3000/api/inngest", { method }), {})).status).toBe(404);
    }
  });

  it("keeps sandbox builds out of hosted scheduling and signed execution", async () => {
    const staging = { VERCEL: "1", VERCEL_REGION: "iad1", VERCEL_DEPLOYMENT_ID: "dpl_testWitness",
      VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "main", INNGEST_ENV: "staging" };
    expect(inngestDispatchCadence(staging)).toBe("*/15 * * * *");
    expect(inngestSchedulesEnabled(staging)).toBe(false);
    expect(inngestDispatchCadence({ ...staging, ALVILLAS_INNGEST_SCHEDULES: "on" })).toBe("*/5 * * * *");
    expect(inngestDispatchCadence({ ...staging, ALVILLAS_INNGEST_SCHEDULES: "event-only" })).toBeUndefined();
    expect(inngestDispatchCadence({ ...staging, VERCEL_TARGET_ENV: "qa-acceptance", ALVILLAS_INNGEST_SCHEDULES: "on" })).toBeUndefined();
    expect(inngestDispatchCadence({ ...staging, VERCEL_REGION: undefined })).toBeUndefined();
    for (const flags of [{ VITEST: "true" }, { INNGEST_DEV: "1" }, { CI: "TRUE" }, { NODE_TEST_CONTEXT: "child-v8" }]) {
      expect(inngestDispatchCadence({ ...staging, ALVILLAS_INNGEST_SCHEDULES: "on", ...flags })).toBeUndefined();
    }
    expect(inngestDispatchCadence({ ...staging, INNGEST_DEV: "0", CI: "false" })).toBe("*/15 * * * *");
    expect(inngestDispatchCadence({ ...staging, VERCEL_ENV: "production", VERCEL_TARGET_ENV: "production", INNGEST_ENV: "production" })).toBe("*/5 * * * *");

    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("VERCEL_GIT_COMMIT_REF", "main");
    vi.stubEnv("VERCEL_TARGET_ENV", "qa-acceptance");
    vi.stubEnv("INNGEST_ENV", "staging");
    const { GET, PUT, POST } = await import("@/app/api/inngest/route");
    for (const [method, handler] of [["GET", GET], ["PUT", PUT], ["POST", POST]] as const) {
      expect((await handler(new NextRequest("http://localhost:3000/api/inngest", { method }), {})).status).toBe(404);
    }
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VERCEL_TARGET_ENV", "production");
    vi.stubEnv("INNGEST_ENV", "production");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PLAYWRIGHT_PRODUCTION", "1");
    expect((await POST(new NextRequest("http://localhost:3000/api/inngest", { method: "POST" }), {})).status).toBe(404);
  });

  it("checkpoints slow property batches and retries only the property that failed", async () => {
    const properties = ["018f0a0b-0000-7000-9000-000000000012", "018f0a0b-0000-7000-9000-000000000013"];
    const schedule = vi.spyOn(operations, "scheduleOperationTasks")
      .mockRejectedValueOnce(new Error("Temporary local failure"))
      .mockResolvedValue({ generated: 1 });
    const list = vi.spyOn(operations, "operationSchedulerProperties").mockResolvedValue(properties);
    let tick = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => tick += 100_000);
    const steps: string[] = [];
    const handler = Reflect.get(scheduledBusinessWork, "fn") as (input: {
      event: { ts: number };
      step: { run: (name: string, execute: () => Promise<unknown>) => Promise<unknown> };
    }) => Promise<unknown>;
    try {
      const result = await handler({ event: { ts: Date.parse("2026-12-07T12:29:00Z") }, step: {
        run: async (name, execute) => {
          steps.push(name);
          if (name === "list-organizations") return [{ id: organizationId }];
          if (name.startsWith("schedule-reminders-") || name.startsWith("schedule-finance-")) return undefined;
          return execute();
        }
      } });
      expect(result).toEqual({ organizations: 1 });
      expect(steps).toEqual([
        "list-organizations", `schedule-reminders-${organizationId}`, `schedule-finance-${organizationId}`,
        `operations-properties-${organizationId}`, `schedule-operations-${organizationId}-0`,
        `schedule-operations-${organizationId}-1`, `retry-operations-${organizationId}-${properties[0]}`
      ]);
      expect(schedule.mock.calls).toEqual([
        [organizationId, { propertyId: properties[0] }], [organizationId, { propertyId: properties[1] }],
        [organizationId, { propertyId: properties[0] }]
      ]);
    } finally {
      clock.mockRestore();
      list.mockRestore();
      schedule.mockRestore();
    }
  });
});

describe("due feed recovery", () => {
  const work = { id: organizationId, outbox: false, feeds: true, calendar: false, dueThrough: Date.parse("2026-12-17T00:00:00Z") };
  const full = { attempted: 100, failed: 1, more: true };
  const last = { ...full, more: false };
  afterEach(() => vi.restoreAllMocks());

  function recover(steps: string[], due = [work], failDispatch = false) {
    const handler = Reflect.get(outboxRecovery!, "fn") as (input: {
      step: { run: (name: string, execute: () => Promise<unknown>) => Promise<unknown> };
    }) => Promise<unknown>;
    return handler({ step: { run: async (name, execute) => {
      steps.push(name);
      if (name === "find-due-organizations") return startFeedRecovery(due);
      if (name.startsWith("drain-due-outbox-")) {
        if (failDispatch) throw new Error("exhausted retries");
        return { dispatched: 1, failed: 0, skipped: 0 };
      }
      if (name.startsWith("refresh-calendar-")) return 1;
      return execute();
    } } });
  }

  it("handles a lone due page inside discovery and checkpoints each continuation with the same cutoff", async () => {
    const sync = vi.spyOn(feeds, "scheduleReservationSyncs").mockResolvedValue(last);
    const steps: string[] = [];
    await expect(recover(steps)).resolves.toMatchObject({ feeds: { pages: 1, attempted: 100 } });
    expect(steps).toEqual(["find-due-organizations"]);
    steps.length = 0;
    for (let page = 0; page < 4; page++) sync.mockResolvedValueOnce(full);
    await expect(recover(steps)).resolves.toMatchObject({ feeds: { pages: 5, attempted: 500, failed: 5, deferred: 0 } });
    expect(steps).toEqual(["find-due-organizations", ...[1, 2, 3, 4].map(i => `sync-reservation-feeds-${organizationId}-${i}`)]);
    expect(sync.mock.calls).toEqual(Array(6).fill([organizationId, { dueThrough: new Date(work.dueThrough) }]));
  });

  it("isolates transient discovery failure and preserves the durable feed retry step", async () => {
    const sync = vi.spyOn(feeds, "scheduleReservationSyncs").mockRejectedValueOnce(new Error("DB unavailable")).mockResolvedValue(last);
    const steps: string[] = [];
    await recover(steps);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(steps).toEqual(["find-due-organizations", `sync-reservation-feeds-${organizationId}`]);
  });

  it("does not share when other work is due and finishes independent recovery before surfacing failure", async () => {
    const sync = vi.spyOn(feeds, "scheduleReservationSyncs").mockRejectedValueOnce(new Error("page failed")).mockResolvedValue(last);
    const steps: string[] = [];
    await expect(recover(steps, [{ ...work, outbox: true, calendar: true }, { ...work, id: outboxEventId }], true))
      .rejects.toThrow("Scheduled recovery failed: outbox, feeds");
    expect(steps).toEqual(["find-due-organizations", `drain-due-outbox-${organizationId}`, `sync-reservation-feeds-${organizationId}`,
      `refresh-calendar-${organizationId}`, `sync-reservation-feeds-${outboxEventId}`]);
    expect(sync.mock.calls.map(([id]) => id)).toEqual([organizationId, outboxEventId]);
  });

  it("bounds a persistent backlog and leaves the remainder eligible at the next tick", async () => {
    const sync = vi.spyOn(feeds, "scheduleReservationSyncs").mockResolvedValue(full);
    await expect(recover([])).resolves.toMatchObject({ feeds: { pages: 20, deferred: 1 } });
    expect(sync).toHaveBeenCalledTimes(20);
  });
});

describe("durable worker execution counts", () => {
  afterEach(() => vi.restoreAllMocks());

  it("shares admission but retains all five action checkpoints, including after a failure", async () => {
    for (const worker of [...consumeAutomations, consumeInventoryMinimums]) {
      expect(worker.opts.batchEvents).toEqual({ maxSize: 5, timeout: "5s", key: "event.data.organizationId" });
      const handler = Reflect.get(worker, "fn") as (args: {
        events: unknown[]; step: { run: (name: string) => Promise<unknown> }
      }) => Promise<unknown>;
      const runs = ["a", "b", "c", "d", "e"];
      const steps: string[] = [];
      const invoke = (fail: boolean) => handler({ events: Array(5).fill({}), step: { run: name => {
        steps.push(name);
        if (name === "resolve-durable-sources") return Promise.resolve({ organizationId, rejected: 0, runs, retry: fail ? [2] : [] });
        if (fail && (name === "retry-source-2" || name === "execute-b")) return Promise.reject(new Error("unavailable"));
        return Promise.resolve();
      } } });
      await expect(invoke(false)).resolves.toEqual({ runs: 5, rejected: 0 });
      expect(steps).toEqual(["resolve-durable-sources", ...runs.map(id => "execute-" + id)]);
      steps.length = 0;
      await expect(invoke(true)).rejects.toThrow("automation_batch_incomplete");
      expect(steps).toEqual(["resolve-durable-sources", "retry-source-2", ...runs.map(id => "execute-" + id)]);
    }
  });

  it.each([false, true])("shares single tenant property discovery and recovers lookup failure (%s)", async fail => {
    vi.spyOn(OutboxRepository, "organizations").mockResolvedValue([{ id: organizationId }]);
    const lookup = vi.spyOn(operations, "operationSchedulerProperties").mockResolvedValue([outboxEventId]);
    if (fail) lookup.mockRejectedValueOnce(new Error("temporary"));
    const handler = Reflect.get(scheduledBusinessWork, "fn") as (args: {
      event: { ts: number }; step: { run: (name: string, execute: () => Promise<unknown>) => Promise<unknown> }
    }) => Promise<unknown>;
    const steps: string[] = [];
    await handler({ event: { ts: Date.parse("2026-12-17T12:29:00Z") }, step: { run: async (name, execute) => {
      steps.push(name);
      if (name.startsWith("schedule-operations-")) return { processed: 1, retry: [] };
      if (!name.startsWith("schedule-")) return execute();
    } } });
    expect(steps).toEqual(["list-organizations", `schedule-reminders-${organizationId}`, `schedule-finance-${organizationId}`,
      ...(fail ? [`operations-properties-${organizationId}`] : []), `schedule-operations-${organizationId}-0`]);
    expect(lookup).toHaveBeenCalledTimes(fail ? 2 : 1);
  });
});
