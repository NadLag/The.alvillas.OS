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
    env: { ...process.env, GITHUB_SHA: sha }, encoding: "utf8", windowsHide: true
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

const steps = ["Apply verified preview migrations", "Smoke staging deployment", "Assign stable staging alias"].map(name => ({
  name, status: "completed", conclusion: "success"
}));
const successfulRun = () => ({
  headSha: sha, headBranch: "main", event: "push", name: "CI", status: "completed", conclusion: "success",
  jobs: ["static", "unit", "postgres", "restore-build", "playwright (chromium)", "playwright (chromium, shard 2)",
    "playwright (field-mobile)", "playwright (field-mobile, shard 2)", "postgres-execution (shard 1)",
    "postgres-execution (shard 2)", "checks",
    "deploy-staging"].map(name => ({ name, status: "completed", conclusion: "success", steps: name === "deploy-staging" ? steps : [] }))
});

describe("production release qualification", () => {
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
    for (const shard of ["playwright (chromium, shard 2)", "playwright (field-mobile, shard 2)",
      "postgres-execution (shard 1)", "postgres-execution (shard 2)"]) {
      expect(() => assertQualifiedMain({ ...run, jobs: run.jobs.filter(job => job.name !== shard) }))
        .toThrow(shard);
      expect(() => assertQualifiedMain({ ...run, jobs: run.jobs.map(job => job.name === shard ? { ...job, conclusion: "failure" } : job) }))
        .toThrow(shard);
    }
  });

  it("rejects a staging job that skipped a migration or alias check", () => {
    const run = successfulRun();
    const jobs = run.jobs.map(job => ({ ...job, steps: job.steps.filter(step => step.name !== "Assign stable staging alias") }));
    expect(() => assertQualifiedMain({ ...run, jobs })).toThrow(/required staging step/i);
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
