import { Prisma, PrismaClient } from "@prisma/client";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { withTenant, type TenantTransactionRunner } from "@/platform/db/tenant";
import { guestHubVerificationPolicyKey } from "@/modules/guest-hub/domain/guest-hub-policy";
import { nativeGuestCategorizedOrdersFixture, nativeGuestSpecialOrderFixture, nativeGuestServiceOrderFixture,
  prepareGuestServiceOrderCapability } from "../../integration/support/guest-service-order-fixture";
import { nativeChefMenuFixture } from "../../integration/support/chef-menu-fixture";
import { provisionIntegrationRole } from "../../integration/support/database-role";

let phase = "validating the isolated database";
const startedAt = process.hrtime.bigint();
const elapsedMilliseconds = () => Number((process.hrtime.bigint() - startedAt) / 1_000_000n);
const fixtureTransactionTimeoutMs = 65_000;

function recordPhase(next: string) {
  phase = next;
  process.stderr.write(`Guest order fixture ${phase} (${elapsedMilliseconds()} ms)\n`);
}

function fixtureTransactionClient(client: PrismaClient): PrismaClient {
  // The synthetic reservation and catalog use native transactions during setup.
  // Give them time within the worker's 90-second process deadline.
  const transaction: TenantTransactionRunner["$transaction"] = (work, options) =>
    client.$transaction(work, {
      ...options,
      timeout: Math.max(options?.timeout ?? 0, fixtureTransactionTimeoutMs)
    });
  return new Proxy(client, {
    get(target, property) {
      return property === "$transaction" ? transaction : Reflect.get(target, property, target);
    }
  });
}

async function prepare() {
  const url = new URL(process.env.DATABASE_URL ?? "postgresql://127.0.0.1/undefined");
  if (!["127.0.0.1", "localhost"].includes(url.hostname) ||
      !(url.pathname === "/alvillas_guest_orders_isolated_20261128" || process.env.GITHUB_ACTIONS === "true" && url.pathname === "/alvillas_os")) {
    throw new Error("Use an isolated native guest-order browser database");
  }
  const admin = new PrismaClient({ datasourceUrl: url.toString() });
  let db: PrismaClient | undefined;
  try {
    recordPhase("provisioning database role");
    await provisionIntegrationRole(admin, "alvillas_ops_tests");
    await withTenant(admin, bootstrapOrganizationId, async tx => {
      const repository = new ConfigRuleRepository(tx, bootstrapOrganizationId);
      const scope = { scopeType: "organization", scopeId: null };
      if (await repository.resolveMetadata({ key: guestHubVerificationPolicyKey, scopes: [scope] })) return;
      const actor = await tx.userAccount.findFirstOrThrow({ where: { organizationId: bootstrapOrganizationId }, select: { id: true } });
      await repository.createVersion({ ...scope, key: guestHubVerificationPolicyKey, createdBy: actor.id,
        effectiveFrom: new Date("2020-01-01"), reason: "Owned native browser verification budget",
        value: { source: "NATIVE_GUEST_CAPABILITY_VERIFICATION", enabled: true, checks: { requests: 1000, window_seconds: 3600 },
          clients: { requests: 1000, window_seconds: 3600 } } });
    });
    url.username = url.password = "alvillas_ops_tests";
    db = new PrismaClient({ datasourceUrl: url.toString() });
    const mode = process.argv[2];
    recordPhase("preparing reservation, catalog and capability");
    const { capability, fixture, decide } = mode === "chef"
      ? await prepareGuestServiceOrderCapability(await nativeChefMenuFixture(admin, db), db, process.env)
      : mode === "categories" ? await nativeGuestCategorizedOrdersFixture(admin, db, process.env)
      : mode === "grocery" || mode === "transfer" ? await nativeGuestSpecialOrderFixture(admin, db, process.env, mode)
      : await nativeGuestServiceOrderFixture(fixtureTransactionClient(admin), fixtureTransactionClient(db), process.env);
    recordPhase("recording publication authority");
    await decide("GRANTED");
    return { token: capability.token, serviceKey: fixture.entry.key };
  } finally {
    process.stderr.write(`Guest order fixture disconnecting database clients (${elapsedMilliseconds()} ms)\n`);
    await db?.$disconnect();
    await admin.$disconnect();
  }
}

void prepare().then(result => {
  process.stdout.write(JSON.stringify(result), error => process.exit(error ? 1 : 0));
}, (error: unknown) => {
  process.stderr.write(JSON.stringify({
    phase,
    durationMs: elapsedMilliseconds(),
    name: error instanceof Error ? error.name : "FixtureError",
    databaseCode: error instanceof Prisma.PrismaClientKnownRequestError ? error.code : undefined
  }) + "\n");
  process.exitCode = 1;
});
