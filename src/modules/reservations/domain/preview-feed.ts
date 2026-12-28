import { createHash } from "node:crypto";
import { z } from "zod";

export const previewFeedEvent = "reservations.feed.occurrence_requested";
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
export const previewFeedReference = z.strictObject({
  deploymentId: z.string().regex(/^dpl_[a-zA-Z0-9]+$/u),
  organizationId: z.uuid(),
  propertyId: z.uuid(),
  reservationId: z.uuid(),
  reservationVersion: z.number().int().positive(),
  feedId: z.uuid(),
  connectionAuditId: z.uuid(),
  endpointSha256: digest,
  contentSha256: digest
});

export type PreviewFeedOccurrence = z.infer<typeof previewFeedReference> & { releaseAt: Date };

export function parsePreviewFeedOccurrence(input: unknown, env: Record<string, string | undefined>): PreviewFeedOccurrence {
  const reference = previewFeedReference.parse(input);
  const releaseAt = new Date(z.iso.datetime().parse(env.ALVILLAS_INNGEST_RELEASE_AT));
  if (env.VERCEL_ENV !== "preview" || env.ALVILLAS_INNGEST_SCHEDULES !== "event-only" ||
      reference.deploymentId !== env.VERCEL_DEPLOYMENT_ID || !(releaseAt.getTime() <= Date.now())) {
    throw new Error("preview_feed_release_mismatch");
  }
  return { ...reference, releaseAt };
}

export function matchesCalendarDigest(value: string, expected: string) {
  return createHash("sha256").update(value, "utf8").digest("hex") === expected;
}
