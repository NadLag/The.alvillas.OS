import { describe, expect, it } from "vitest";
import { matchesProductionBinding } from "../../scripts/check-production-binding";
import { stagingDatabaseIdentity } from "../../scripts/staging-migrate";

const host = "ep-example.eu-central-1.aws.neon.tech";
const tls = "sslmode=require&sslaccept=strict";
const direct = "postgresql://migration:fixture@" + host + "/alvillas?" + tls;
const pooled = direct.replace("migration", "runtime").replace("example.", "example-pooler.");
const approved = {
  NODE_ENV: "test" as const,
  PRODUCTION_DATABASE_IDENTITY: stagingDatabaseIdentity(direct),
  STAGING_DATABASE_IDENTITY: stagingDatabaseIdentity(direct.replace("ep-example", "ep-preview")),
  PRODUCTION_RUNTIME_ROLE: "runtime", PRODUCTION_MIGRATION_ROLE: "migration"
};

describe("F-FND-05 private production binding preflight", () => {
  it("checks each role independently against the same approved database without the other credential", () => {
    expect(matchesProductionBinding("runtime", { ...approved, DATABASE_URL: pooled + "&connection_limit=4&pgbouncer=true" })).toBe(true);
    expect(matchesProductionBinding("migration", { ...approved, DIRECT_DATABASE_URL: direct + "&schema=public" })).toBe(true);
    expect(matchesProductionBinding("migration", { ...approved, DATABASE_URL: pooled })).toBe(false);
    expect(matchesProductionBinding("runtime", { ...approved, DIRECT_DATABASE_URL: direct })).toBe(false);
    expect(matchesProductionBinding("other", { ...approved, DIRECT_DATABASE_URL: direct })).toBe(false);
  });

  it("rejects mismatched endpoint, role, schema, TLS and alternate connection parameters", () => {
    for (const url of ["invalid", direct, pooled.replace("-pooler", ""), pooled.replace("runtime", "migration"),
      pooled.replace("fixture", ""), pooled.replace("ep-example", "ep-preview"), pooled.replace("/alvillas?", "/other?"),
      pooled.replace("require", "prefer"), pooled.replace("strict", "accept_invalid_certs"), pooled.replace("&sslaccept=strict", ""),
      pooled.replace(".tech/", ".tech:6543/"), pooled + "&sslmode=disable", pooled + "&schema=other", pooled + "&host=other",
      pooled + "&options=unsafe", pooled + "#fragment", pooled + "&connection_limit=wrong"]) {
      expect(matchesProductionBinding("runtime", { ...approved, DATABASE_URL: url })).toBe(false);
    }
    for (const url of [pooled, direct.replace("example.", "example-pooler."), direct + "&pgbouncer=true"]) {
      expect(matchesProductionBinding("migration", { ...approved, DIRECT_DATABASE_URL: url })).toBe(false);
    }
  });

  it("refuses missing, shared or unapproved identities even for syntactically valid input", () => {
    for (const change of [{ STAGING_DATABASE_IDENTITY: approved.PRODUCTION_DATABASE_IDENTITY },
      { STAGING_DATABASE_IDENTITY: "" }, { PRODUCTION_DATABASE_IDENTITY: "unverified" },
      { PRODUCTION_MIGRATION_ROLE: "runtime" }, { PRODUCTION_RUNTIME_ROLE: "other" }]) {
      expect(matchesProductionBinding("runtime", { ...approved, DATABASE_URL: pooled, ...change })).toBe(false);
    }
  });
});
