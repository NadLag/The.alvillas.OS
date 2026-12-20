import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const sha = "a".repeat(40);
const evidence = mkdtempSync(join(tmpdir(), "alvillas-promotion-test-"));
afterAll(() => rmSync(evidence, { recursive: true, force: true }));

function qualify(operation: string[], ...payloads: object[]) {
  const files = payloads.map((payload, index) => {
    const path = join(evidence, `${index}.json`);
    writeFileSync(path, JSON.stringify(payload));
    return path;
  });
  const result = spawnSync(process.execPath, ["scripts/ci/production-qualification.mjs", ...operation, ...files], {
    env: { ...process.env, GITHUB_SHA: sha, GITHUB_REPOSITORY_OWNER_ID: "732" }, encoding: "utf8", windowsHide: true
  });
  if (result.error) throw result.error;
  return result;
}

function assertQualifiedMain(run: object) {
  const result = qualify(["main-ci"], run);
  if (result.status !== 0) throw new Error(result.stderr);
}

function assertReadyDeployment(environment: string, health: object, readiness: object, version: object) {
  const result = qualify(["deployment", environment], health, readiness, version);
  if (result.status !== 0) throw new Error(result.stderr);
}

const steps = [
  "Verify staging branch and provider isolation before migrations", "Apply verified preview migrations",
  "Verify the Prisma engine in the prebuilt Preview", "Smoke staging deployment", "Assign stable staging alias",
  "Verify staging Inngest signature"
].map(name => ({
  name, status: "completed", conclusion: "success"
}));
const successfulRun = () => ({
  headSha: sha, headBranch: "main", event: "push", name: "CI", status: "completed", conclusion: "success",
  jobs: ["static", "unit", "postgres", "restore-build", "playwright (chromium)", "playwright (chromium, shard 2)", "playwright (chromium, shard 3)",
    "playwright (field-mobile)", "playwright (field-mobile, shard 2)", "playwright (field-mobile, shard 3)", "postgres-execution (shard 1)",
    "postgres-execution (shard 2)", "checks",
    "deploy-staging"].map(name => ({ name, status: "completed", conclusion: "success", steps: name === "deploy-staging" ? steps : [] }))
});

describe("production release qualification", () => {
  it("requires an owner approval for the production environment with bypass disabled", () => {
    const owner = { id: 732 };
    const environment = { id: 106, name: "Production", can_admins_bypass: false,
      deployment_branch_policy: { protected_branches: true }, protection_rules: [
        { type: "required_reviewers", reviewers: [{ type: "User", reviewer: owner }] }
      ] };
    const review = { state: "approved", user: owner, environments: [{ id: environment.id }] };
    expect(qualify(["approval"], environment, [review]).status).toBe(0);
    expect(qualify(["approval"], { ...environment, can_admins_bypass: true }, [review]).status).toBe(1);
    expect(qualify(["approval"], { ...environment, protection_rules: [] }, [review]).status).toBe(1);
    for (const reviews of [[], [{ ...review, state: "rejected" }], [{ ...review, user: { id: 88 } }],
      [{ ...review, environments: [{ id: 107 }] }]]) {
      expect(qualify(["approval"], environment, reviews).status).toBe(1);
    }
  });

  it("accepts a successful exact main run after staging deployment", () => {
    expect(() => assertQualifiedMain(successfulRun())).not.toThrow();
  });

  it("rejects unrelated CI and a missing, duplicate, or unsuccessful mandatory job", () => {
    const run = successfulRun();
    expect(() => assertQualifiedMain({ ...run, headSha: "b".repeat(40) })).toThrow(/exact main/i);
    expect(() => assertQualifiedMain({ ...run, event: "pull_request" })).toThrow(/exact main/i);
    for (const jobs of [run.jobs.slice(1), [...run.jobs, run.jobs[0]],
      run.jobs.map(job => job.name === "playwright (field-mobile)" ? { ...job, conclusion: "failure" } : job)]) {
      expect(() => assertQualifiedMain({ ...run, jobs })).toThrow(/required main job/i);
    }
    for (const shard of ["playwright (chromium, shard 2)", "playwright (chromium, shard 3)", "playwright (field-mobile, shard 2)", "playwright (field-mobile, shard 3)",
      "postgres-execution (shard 1)", "postgres-execution (shard 2)"]) {
      expect(() => assertQualifiedMain({ ...run, jobs: run.jobs.filter(job => job.name !== shard) }))
        .toThrow(shard);
      expect(() => assertQualifiedMain({ ...run, jobs: run.jobs.map(job => job.name === shard ? { ...job, conclusion: "failure" } : job) }))
        .toThrow(shard);
    }
  });

  it("requires exactly one completed isolation, migration, package, smoke, alias and signature check", () => {
    const run = successfulRun();
    for (const required of steps) {
      for (const changed of [steps.filter(step => step !== required), [...steps, required],
        steps.map(step => step === required ? { ...step, conclusion: "skipped" } : step)]) {
        const jobs = run.jobs.map(job => job.name === "deploy-staging" ? { ...job, steps: changed } : job);
        expect(() => assertQualifiedMain({ ...run, jobs })).toThrow(/required staging step/i);
      }
    }
  });

  it("binds both probes to one tested Preview even when the commit was deployed twice", () => {
    const health = { service: "alvillas-os", status: "ok", version: sha };
    const version = { service: "alvillas-os", environment: "preview", version: sha, commitRef: "main", deploymentId: "dpl_New" };
    const old = { ...version, deploymentId: "dpl_Old" };
    const checks = ["email", "signature", "sentry", "storage", "inngest", "reservation_adapter"].map(name => ({ name: "provider:" + name, status: "ok" }));
    const readiness = { service: version, status: "ready", checks };
    expect(qualify(["staging"], health, readiness, version).status).toBe(0);
    expect(qualify(["staging-alias"], health, readiness, version, version).status).toBe(0);
    expect(qualify(["staging-alias"], health, readiness, version).status).toBe(1);
    expect(qualify(["staging-alias"], health, { ...readiness, service: old }, old, version).stderr).toMatch(/alias differs/i);
    expect(qualify(["staging"], health, { ...readiness, service: old }, version).stderr).toMatch(/different deployment/i);
    expect(qualify(["staging"], { ...health, status: "error" }, readiness, version).stderr).toMatch(/health must/i);
    for (const check of checks) {
      const others = checks.filter(candidate => candidate !== check);
      for (const revised of [others, [...others, { ...check, status: "missing" }], [...checks, check]]) {
        const input = { ...readiness, checks: revised };
        expect(qualify(["staging"], health, input, version).stderr).toContain("Missing staging provider");
        expect(qualify(["staging-alias"], health, input, version, version).stderr).toContain("Missing staging provider");
      }
    }
  });

  it("accepts only a healthy and ready candidate serving the approved sha and environment", () => {
    const health = { service: "alvillas-os", status: "ok", version: sha };
    const version = { service: "alvillas-os", environment: "production", version: sha, commitRef: "main", deploymentId: "dpl_QualifiedRelease" };
    const readiness = { service: version, status: "ready" };
    const preview = { ...version, environment: "preview" };
    expect(() => assertReadyDeployment("production", health, readiness, version)).not.toThrow();
    expect(() => assertReadyDeployment("preview", health, { ...readiness, service: preview }, preview)).not.toThrow();
    expect(() => assertReadyDeployment("preview", health, readiness, version)).toThrow(/identity/i);
    expect(() => assertReadyDeployment("production", health, { ...readiness, status: "not_ready" }, version)).toThrow(/not ready/i);
    expect(() => assertReadyDeployment("production", { ...health, version: "b".repeat(40) }, readiness, version)).toThrow(/health/i);
    expect(() => assertReadyDeployment("production", health, readiness, { ...version, deploymentId: "" })).toThrow(/identity/i);
    expect(() => assertReadyDeployment("production", health, { ...readiness, service: { ...version, deploymentId: "dpl_Other" } }, version)).toThrow(/different deployment/i);
  });
});
