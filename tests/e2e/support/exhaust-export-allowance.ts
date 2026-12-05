import { PrismaClient } from "@prisma/client";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { withTenant } from "@/platform/db/tenant";
import { exportRateLimitSchema } from "@/platform/rate-limit/export-policy";
import { hashRateLimitKey, rateLimitWindowStart } from "@/platform/rate-limit/postgres-rate-limiter";

// Seed only the synthetic actor's allowance after the first native export.
// Both adjacent windows cover a rollover between setup and the next click.
export async function exhaustExportAllowance(input: { organizationId: string; ruleKey: string; actorBucket: string }) {
  const target = new URL(process.env.DATABASE_URL ?? "invalid:");
  if (process.env.VERCEL || process.env.VERCEL_ENV || !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)) {
    throw new Error("An isolated browser fixture database is required");
  }

  const db = new PrismaClient();
  try {
    const { organizationId, ruleKey, actorBucket } = input;
    return await withTenant(db, organizationId, async tx => {
      const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
      const rule = await new ConfigRuleRepository(tx, organizationId).resolve({
        key: ruleKey, scopes: [{ scopeType: "organization", scopeId: null }], asOf: now
      });
      const { requests, window_seconds: windowSeconds } = exportRateLimitSchema.parse(rule?.value);
      const keyHash = hashRateLimitKey(actorBucket);
      const currentWindow = rateLimitWindowStart(now, windowSeconds);
      const nextWindow = new Date(currentWindow.getTime() + windowSeconds * 1000);
      for (const windowStart of [currentWindow, nextWindow]) {
        const identity = { organizationId, keyHash, windowStart, windowSeconds };
        await tx.rateLimitBucket.upsert({
          where: { organizationId_keyHash_windowStart_windowSeconds: identity },
          create: { ...identity, count: requests }, update: { count: requests }
        });
      }
      return windowSeconds;
    });
  } finally {
    await db.$disconnect();
  }
}
