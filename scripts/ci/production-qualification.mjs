import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { browserJobName, browserProjects, browserShards, postgresJobName, postgresShards } from "./workflow-evidence.mjs";

const requiredJobs = [
  "static", "unit", "postgres", "restore-build",
  ...postgresShards.map(postgresJobName),
  ...browserProjects.flatMap(project => browserShards.map(shard => browserJobName(project, shard))),
  "checks",
  "deploy-staging"
];
const stagingSteps = ["Apply verified preview migrations", "Smoke staging deployment", "Assign stable staging alias"];
const read = file => JSON.parse(readFileSync(file, "utf8"));

export function assertQualifiedMain(sha, run) {
  assert.match(sha, /^[a-f0-9]{40}$/u);
  assert(run.headSha === sha && run.headBranch === "main" && run.event === "push" && run.name === "CI" &&
    run.status === "completed" && run.conclusion === "success", "Exact main CI must pass before production promotion");
  for (const name of requiredJobs) {
    const matches = run.jobs.filter(job => job.name === name);
    assert(matches.length === 1 && matches[0].status === "completed" && matches[0].conclusion === "success",
      `Required main job ${name} did not pass`);
  }
  const staging = run.jobs.find(job => job.name === "deploy-staging");
  for (const name of stagingSteps) {
    assert(staging.steps.some(step => step.name === name && step.conclusion === "success"),
      `Required staging step ${name} did not pass`);
  }
}

export function assertReadyDeployment(sha, environment, health, readiness, version) {
  assert.match(sha, /^[a-f0-9]{40}$/u);
  assert(environment === "preview" || environment === "production", "Expected a protected release environment");
  assert(health.service === "alvillas-os" && health.status === "ok" && health.version === sha,
    "Release health must identify the exact candidate");
  assert(readiness.status === "ready", "Release candidate is not ready");
  assert(version.service === "alvillas-os" && version.environment === environment &&
    version.version === sha && version.commitRef === "main" && /^dpl_[a-z0-9]+$/iu.test(version.deploymentId),
    "Release deployment identity does not match the exact candidate and environment");
  const readyService = readiness.service;
  assert(readyService?.service === version.service && readyService.environment === version.environment &&
    readyService.version === version.version && readyService.commitRef === version.commitRef &&
    readyService.deploymentId === version.deploymentId, "Release readiness belongs to a different deployment");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [operation, first, ...files] = process.argv.slice(2);
  const sha = process.env.GITHUB_SHA ?? "";
  if (operation === "main-ci") assertQualifiedMain(sha, read(first));
  else if (operation === "deployment") assertReadyDeployment(sha, first, ...files.map(read));
  else throw new Error("Expected main-ci or deployment qualification");
}
