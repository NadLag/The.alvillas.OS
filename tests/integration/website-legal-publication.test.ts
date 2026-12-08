import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { withTenant } from "@/platform/db/tenant";
import { readWebsiteLegalPublication } from "@/platform/website/legal-publication";
import { websiteLegalPolicyKey } from "@/platform/website/website-policy";
import { provisionIntegrationRole } from "./support/database-role";
import { nativeGuestHubFixture } from "./support/guest-hub-fixture";

let admin: PrismaClient;
let database: PrismaClient;

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "invalid:");
  const isolated = url.pathname.startsWith("/alvillas_automation_") || process.env.GITHUB_ACTIONS === "true" && url.pathname === "/alvillas_os";
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || !isolated) throw new Error("An isolated legal publication test database is required");
  admin = new PrismaClient({ datasourceUrl: url.toString() });
  await provisionIntegrationRole(admin, "alvillas_ops_tests");
  url.username = url.password = "alvillas_ops_tests";
  database = new PrismaClient({ datasourceUrl: url.toString() });
});

afterAll(async () => {
  await database?.$disconnect();
  await admin?.$disconnect();
});

it("publishes only an effective reviewed document from the configured tenant and withdraws it through version history", async () => {
  const tenant = await nativeGuestHubFixture(admin, database);
  const foreign = await nativeGuestHubFixture(admin, database);
  const now = new Date("2026-04-04T10:00:00Z");
  const env = { ALVILLAS_PUBLIC_ORGANIZATION_ID: tenant.organizationId };
  const copy = (title: string) => ({ title, sections: [{ paragraphs: [`${title} test copy`] }] });
  const privacy = { en: copy("Tenant policy"), fr: copy("Politique du compte"), ar: copy("سياسة الحساب") };
  const value = { pages: { privacy: { ...privacy, approval_reference: "Internal approval fixture" } } };
  const write = (target: typeof tenant, lifecycle: "ACTIVE" | "DRAFT", effectiveFrom: Date, input = value) =>
    withTenant(database, target.organizationId, tx => new ConfigRuleRepository(tx, target.organizationId).createVersion({
      key: websiteLegalPolicyKey, scopeType: "organization", value: input, lifecycle, effectiveFrom,
      createdBy: target.account.id, reason: "Create isolated test publication history"
    }));

  await write(foreign, "ACTIVE", new Date("2026-04-01T00:00:00Z"), {
    pages: { privacy: { ...value.pages.privacy, en: copy("Other tenant policy") } }
  });
  await write(tenant, "DRAFT", new Date("2026-04-01T00:00:00Z"));
  const approved = await write(tenant, "ACTIVE", new Date("2026-04-05T00:00:00Z"));
  expect(await readWebsiteLegalPublication(database, { env, now })).toEqual([]);
  const afterApproval = new Date("2026-04-06T00:00:00Z");
  expect(await readWebsiteLegalPublication(database, { env: {}, now: afterApproval })).toEqual([]);
  const published = await readWebsiteLegalPublication(database, { env, now: afterApproval });
  expect(published).toEqual([{ document: "privacy", ...privacy }]);

  await withTenant(database, tenant.organizationId, tx => new ConfigRuleRepository(tx, tenant.organizationId).retireVersion({
    ruleId: approved.id, effectiveFrom: new Date("2026-04-07T00:00:00Z"), createdBy: tenant.account.id,
    reason: "Withdraw the isolated test publication"
  }));
  expect(await readWebsiteLegalPublication(database, { env, now: new Date("2026-04-08T00:00:00Z") })).toEqual([]);
  expect(await readWebsiteLegalPublication(database, { env, now: afterApproval })).toEqual(published);
});
