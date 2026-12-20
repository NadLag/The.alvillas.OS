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
const stagingSteps = [
  "Verify staging branch and provider isolation before migrations",
  "Apply verified preview migrations",
  "Verify the Prisma engine in the prebuilt Preview",
  "Smoke staging deployment",
  "Assign stable staging alias",
  "Verify staging Inngest signature"
];
const read = file => JSON.parse(readFileSync(file, "utf8"));

export function assertProductionApproval(environment, reviews, ownerId) {
  assert(Number.isSafeInteger(ownerId) && ownerId > 0, "Repository owner identity is required");
  assert(Number.isSafeInteger(environment?.id) && environment.id > 0 && environment.name?.toLowerCase() === "production" &&
    environment.can_admins_bypass === false && environment.deployment_branch_policy?.protected_branches === true,
    "Production must require protected branches and prohibit administrator bypass");
  const rules = environment.protection_rules?.filter(rule => rule.type === "required_reviewers") ?? [];
  assert(rules.length === 1 && rules[0].reviewers.length === 1 && rules[0].reviewers[0].type === "User" &&
    rules[0].reviewers[0].reviewer.id === ownerId, "Production must require review by the repository owner");
  assert(Array.isArray(reviews) && reviews.some(review => review.state === "approved" && review.user?.id === ownerId &&
    review.environments?.some(approved => approved.id === environment.id)), "The repository owner must approve this production run");
}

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
    const matches = staging.steps.filter(step => step.name === name);
    assert(matches.length === 1 && matches[0].status === "completed" && matches[0].conclusion === "success",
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

export function assertStagingDeployment(sha, health, readiness, version, candidate = version) {
  assertReadyDeployment(sha, "preview", health, readiness, version);
  assert(candidate?.deploymentId === version.deploymentId, "Staging alias differs from the tested deployment");
  for (const name of ["email", "signature", "sentry", "storage", "inngest", "reservation_adapter"]) {
    const matches = readiness.checks?.filter(check => check.name === "provider:" + name);
    assert(matches?.length === 1 && matches[0].status === "ok", "Missing staging provider " + name);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [operation, first, ...files] = process.argv.slice(2);
  const sha = process.env.GITHUB_SHA ?? "";
  if (operation === "main-ci") assertQualifiedMain(sha, read(first));
  else if ((operation === "staging" && files.length === 2) || (operation === "staging-alias" && files.length === 3)) {
    const [health, readiness, version, candidate] = [first, ...files].map(read);
    assertStagingDeployment(sha, health, readiness, version, candidate);
    process.stdout.write(JSON.stringify({ operation, version: sha, deploymentId: version.deploymentId }) + "\n");
  } else if (operation === "deployment") assertReadyDeployment(sha, first, ...files.map(read));
  else if (operation === "approval" && files.length === 1) assertProductionApproval(read(first), read(files[0]), Number(process.env.GITHUB_REPOSITORY_OWNER_ID));
  else throw new Error("Expected main-ci, staging, staging-alias, deployment or approval qualification");
}
