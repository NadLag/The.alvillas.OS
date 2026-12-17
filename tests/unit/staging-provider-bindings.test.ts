import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { assertStagingBindings, stagingProviderKeys, verifyStagingBindings } from "../../scripts/staging-provider-bindings";
import { stagingTarget } from "../../scripts/staging-target";

const credentialBranch = "alvillas-staging";
const sha = "7".repeat(40);
const github = "github-synthetic-test";
const vercel = "vercel-synthetic-test";
const env = {
  NODE_ENV: "test", GITHUB_REPOSITORY: stagingTarget.repository, GITHUB_SHA: sha, GITHUB_REF: "refs/heads/main",
  VERCEL_PROJECT_ID: stagingTarget.projectId, VERCEL_ORG_ID: stagingTarget.orgId,
  GH_TOKEN: github, VERCEL_TOKEN: vercel
} as const;
const rows = stagingProviderKeys.map(key => ({
  key, gitBranch: credentialBranch, target: ["preview"], customEnvironmentIds: [] as string[],
  type: key === "DOCUMENSO_URL" ? "encrypted" : "sensitive", value: "unused"
}));
const release = { name: credentialBranch, protected: true, commit: { sha } };
const rules = ["creation", "update", "deletion", "non_fast_forward"].map(type => ({ type }));
function transport(head: unknown = release, main: unknown = { sha }, protection = rules) {
  return vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(head))
    .mockResolvedValueOnce(Response.json(main))
    .mockResolvedValueOnce(Response.json(protection))
    .mockResolvedValueOnce(Response.json({ hiddenProductionEnvCount: 0, envs: rows }));
}

describe("F-FND-10 protected staging bindings", () => {
  it("keeps approved main as the source and reads only metadata with service-specific credentials", async () => {
    const request = transport();
    await verifyStagingBindings(env, request);
    expect(stagingTarget.credentialBranch).toBe(credentialBranch);
    expect(stagingProviderKeys).toHaveLength(9);
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      "https://api.github.com/repos/" + stagingTarget.repository + "/branches/" + credentialBranch,
      "https://api.github.com/repos/" + stagingTarget.repository + "/commits/main",
      "https://api.github.com/repos/" + stagingTarget.repository + "/rules/branches/" + credentialBranch,
      "https://api.vercel.com/v10/projects/" + stagingTarget.projectId + "/env?teamId=" + stagingTarget.orgId
    ]);
    request.mock.calls.forEach(([, init], index) => {
      expect(init).toMatchObject({ method: "GET", redirect: "error", cache: "no-store",
        headers: { Authorization: "Bearer " + (index < 3 ? github : vercel) } });
    });
  });

  it.each(stagingProviderKeys)("blocks missing, exposed, duplicate or wrongly stored %s", key => {
    const rest = rows.filter(row => row.key !== key);
    const one = rows.find(row => row.key === key)!;
    expect(() => assertStagingBindings({ hiddenProductionEnvCount: 0, envs: rest })).toThrow();
    expect(() => assertStagingBindings({ hiddenProductionEnvCount: 0, envs: [...rows, { ...one, gitBranch: null }] })).toThrow();
    for (const override of [{ gitBranch: null }, { gitBranch: "main" }, { gitBranch: "fork" },
      { target: ["preview", "production"] }, { target: ["development"] }, { target: [] },
      { customEnvironmentIds: ["qa"] }, { type: "plain" }]) {
      expect(() => assertStagingBindings({ hiddenProductionEnvCount: 0, envs: [...rest, { ...one, ...override }] })).toThrow();
    }
  });

  it("requires private routing and credential binding together on the protected branch", () => {
    const endpoint = { ...rows[0], key: "INNGEST_BASE_URL", type: "encrypted" };
    const binding = { ...rows[0], key: "ALVILLAS_INNGEST_BINDING_SHA256", type: "sensitive" };
    const check = (...extra: unknown[]) => assertStagingBindings({ hiddenProductionEnvCount: 0, envs: [...rows, ...extra] });
    expect(() => check(endpoint, binding)).not.toThrow();
    expect(() => check(endpoint)).toThrow();
    expect(() => check(binding)).toThrow();
    expect(() => check(endpoint, { ...binding, type: "encrypted" })).toThrow();
    expect(() => check({ ...endpoint, gitBranch: null }, binding)).toThrow();
    expect(() => check(endpoint, binding, binding)).toThrow();
    expect(() => check({ ...endpoint, key: "INNGEST_API_BASE_URL" })).toThrow();
  });

  it("accepts separate QA resources without reading their values", () => {
    const data = { hiddenProductionEnvCount: 0, envs: [...rows, { key: "R2_BUCKET", type: "sensitive", target: [], customEnvironmentIds: ["qa"] }] };
    expect(() => assertStagingBindings(data)).not.toThrow();
    expect(() => assertStagingBindings({ ...data, hiddenProductionEnvCount: 1 })).toThrow();
  });

  it.each(rules)("rejects a protected ref missing $type restrictions", async ({ type }) => {
    const request = transport(release, { sha }, rules.filter(rule => rule.type !== type));
    await expect(verifyStagingBindings(env, request)).rejects.toThrow(/restrictions/u);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it.each([
    [{ ...release, name: "main" }, { sha }], [{ ...release, protected: false }, { sha }],
    [{ ...release, commit: { sha: "3".repeat(40) } }, { sha }], [release, { sha: "a".repeat(40) }]
  ])("stops before Vercel for a mismatched branch or stale SHA", async (head, main) => {
    const request = transport(head, main);
    await expect(verifyStagingBindings(env, request)).rejects.toThrow(/verified commit/u);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("refuses PRs and a missing credential before making requests", async () => {
    const request = transport();
    for (const override of [{ GITHUB_REF: "refs/heads/alvillas-staging" }, { GITHUB_REF: "refs/pull/1/merge" },
      { VERCEL_PROJECT_ID: "unrelated" }, { GH_TOKEN: "" }, { VERCEL_TOKEN: "" }]) {
      await expect(verifyStagingBindings({ ...env, ...override }, request)).rejects.toThrow();
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("does not forward response bodies, credential values or exceptions", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(vercel, { status: 403 }))
      .mockRejectedValueOnce(new Error(github));
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(verifyStagingBindings(env, request)).rejects.toThrow(/^Staging metadata unavailable$/u);
    }
  });

  it("keeps staging paused when requested and revalidates before each remote change", () => {
    const steps = readFileSync(".github/workflows/ci.yml", "utf8").split("  deploy-staging:")[1];
    expect(steps).toContain("vars.STAGING_DEPLOYMENTS_PAUSED != 'true'");
    expect(steps).toContain("--git-branch=" + credentialBranch);
    expect(steps).toContain("git switch --create " + credentialBranch + ' "$GITHUB_SHA"');
    expect(steps).toContain("--meta githubCommitRef=" + credentialBranch);
    expect(steps).toContain("vercel deploy --prebuilt");
    const stages = steps.split("npx tsx scripts/staging-provider-bindings.ts");
    expect(stages).toHaveLength(4);
    for (const [i, action] of ["scripts/staging-migrate.ts", "vercel deploy --prebuilt", "vercel alias set"].entries()) {
      expect(stages[i+1]).toContain(action);
    }
    expect(stages[2]).toContain("production-qualification.mjs staging /tmp/health.json /tmp/readiness.json /tmp/version.json");
    expect(readFileSync("scripts/ci/production-qualification.mjs", "utf8")).toContain("Missing staging provider");
    expect(stages[3]).toContain("version.deploymentId === candidate.deploymentId");
    expect(stages[3]).toContain("production-qualification.mjs staging-alias /tmp/staging-health.json /tmp/staging-readiness.json /tmp/staging-version.json /tmp/version.json");
  });
});
