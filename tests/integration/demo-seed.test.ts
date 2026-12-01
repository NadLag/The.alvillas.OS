import { execFileSync } from "node:child_process";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { demoOrganizationId, demoTransactionId, seedDemoData } from "../../prisma/seed";
import { withTenant } from "@/platform/db/tenant";

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("deterministic PostgreSQL demo seed", () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    const target = new URL(databaseUrl!);
    const ciDatabase = process.env.GITHUB_ACTIONS === "true" && target.pathname === "/alvillas_os";
    if (!["127.0.0.1", "localhost"].includes(target.hostname)
      || !(ciDatabase || target.pathname.startsWith("/alvillas_automation_"))) {
      throw new Error("Demo seed integration requires a dedicated local test database");
    }
    execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], {
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: "pipe"
    });
    prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  function storedHistory() {
    return withTenant(prisma, demoOrganizationId, async (tx) => ({
      transaction: await tx.financialTransaction.findUniqueOrThrow({
        where: { id: demoTransactionId },
        include: { postings: { orderBy: { side: "asc" } } }
      }),
      paths: await tx.configRule.findMany({
        where: { organizationId: demoOrganizationId, key: "demo.localized_paths" },
        orderBy: { version: "asc" }
      })
    }));
  }

  it("retains one balanced opening transaction and one configuration version through concurrent and sequential replay", async () => {
    const initialSeeds = await Promise.all([seedDemoData(prisma), seedDemoData(prisma)]);
    expect(initialSeeds[0]).toEqual({
      organizationId: demoOrganizationId,
      owners: 1,
      properties: 1,
      reservations: 1,
      tasks: 1,
      ledgerTransactions: 1,
      localizedPaths: 5
    });
    expect(initialSeeds[1]).toEqual(initialSeeds[0]);
    const original = await storedHistory();
    expect(original.transaction.postings.map((posting) => [posting.side, posting.amount.toFixed(2), posting.currency]))
      .toEqual([["CREDIT", "25000.00", "MAD"], ["DEBIT", "25000.00", "MAD"]]);
    expect(original.paths).toHaveLength(1);
    expect(original.paths[0].version).toBe(1);
    expect(await seedDemoData(prisma)).toEqual(initialSeeds[0]);
    expect(await storedHistory()).toEqual(original);
  });
});
