import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { parsePreviewFeedOccurrence, matchesCalendarDigest, previewFeedEvent } from "@/modules/reservations/domain/preview-feed";
import { previewFeedSync, inngestFunctions } from "@/platform/events/inngest-functions";

const env = {
  VERCEL_ENV: "preview", VERCEL_DEPLOYMENT_ID: "dpl_approved", ALVILLAS_INNGEST_SCHEDULES: "event-only",
  ALVILLAS_INNGEST_RELEASE_AT: "2026-01-01T00:00:00Z"
};
const reference = {
  deploymentId: env.VERCEL_DEPLOYMENT_ID, organizationId: randomUUID(), propertyId: randomUUID(),
  reservationId: randomUUID(), reservationVersion: 1, feedId: randomUUID(), connectionAuditId: randomUUID(),
  endpointSha256: "2".repeat(64), contentSha256: createHash("sha256").update("CALENDAR\r\n").digest("hex")
};

describe("F-QA-01 supervised calendar occurrence", () => {
  it("binds the deployment, activation time and exact bytes without accepting transport overrides", () => {
    expect(parsePreviewFeedOccurrence(reference, env)).toEqual({
      ...reference, releaseAt: new Date(env.ALVILLAS_INNGEST_RELEASE_AT)
    });
    expect(matchesCalendarDigest("CALENDAR\r\n", reference.contentSha256)).toBe(true);
    expect(matchesCalendarDigest("CALENDAR\n", reference.contentSha256)).toBe(false);
    for (const changes of [
      { deploymentId: "dpl_other" }, { url: "https://example.invalid" }, { content: "calendar" },
      { organizationId: undefined }, { connectionAuditId: null }, { reservationVersion: 0 },
      { dueThrough: new Date().toISOString() }, { endpointSha256: "bad" }, { outboxEventId: randomUUID() }
    ]) expect(() => parsePreviewFeedOccurrence({ ...reference, ...changes }, env)).toThrow();
  });

  it("registers the isolated worker instead of the tenant dispatcher in event-only Preview", async () => {
    vi.resetModules();
    try {
      vi.stubEnv("VERCEL_ENV", "preview");
      vi.stubEnv("ALVILLAS_INNGEST_SCHEDULES", "event-only");
      const catalog = await import("@/platform/events/inngest-functions");
      expect(catalog.inngestFunctions).toHaveLength(19);
      expect(catalog.inngestFunctions).toContain(catalog.previewFeedSync);
      expect(catalog.inngestFunctions).not.toContain(catalog.dispatchOutbox);
      expect(catalog.inngestFunctions).not.toContain(catalog.scheduledBusinessWork);
      expect(catalog.outboxRecovery).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("denies production, enabled schedules and missing or future releases", () => {
    for (const changes of [
      { VERCEL_ENV: "production" }, { ALVILLAS_INNGEST_SCHEDULES: "on" },
      { ALVILLAS_INNGEST_RELEASE_AT: undefined }, { ALVILLAS_INNGEST_RELEASE_AT: "2099-01-01T00:00:00Z" }
    ]) expect(() => parsePreviewFeedOccurrence(reference, { ...env, ...changes })).toThrow();
    expect(previewFeedSync.opts.triggers).toEqual([{ event: previewFeedEvent }]);
    expect(previewFeedSync.opts.retries).toBe(0);
    expect(inngestFunctions).not.toContain(previewFeedSync);
  });
});
