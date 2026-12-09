import assert from "node:assert/strict";
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

export const browserProjects = Object.freeze(["chromium", "field-mobile"]);
export const browserShards = Object.freeze([1, 2, 3]);
export const postgresShards = Object.freeze([1, 2]);
export const browserJobName = (project, shard) => shard === 1 ? `playwright (${project})` : `playwright (${project}, shard ${shard})`;
export const postgresJobName = shard => `postgres-execution (shard ${shard})`;

const sources = {
  static: { job: "static", name: "static", manifest: "static", artifact: "static" },
  "restore-build": { job: "restore-build", name: "restore-build", manifest: "restore-build", artifact: "restore-build" },
  ...Object.fromEntries(postgresShards.map(postgresShard => [
    `postgres:${postgresShard}`, {
      job: "postgres-execution", postgresShard, name: postgresJobName(postgresShard),
      manifest: `postgres-execution-${postgresShard}`, artifact: `postgres-execution-${postgresShard}`
    }
  ])),
  ...Object.fromEntries(browserProjects.flatMap(project => browserShards.map(shard => [
    `playwright:${project}:${shard}`, {
      job: "playwright", project, shard,
      name: browserJobName(project, shard),
      manifest: `playwright-${project}`,
      artifact: `playwright-${project}-${shard}`
    }
  ])))
};
const receiptPath = "ci-evidence/workflow-artifact-selection.json";
const executionFields = ["started_at", "completed_at", "runner_id"];
const sourceFields = ["sourceHead", "expectedHead", "sourceTree", "testContentSha256", "lockSha256", "runId", "event"];
const read = file => JSON.parse(readFileSync(file, "utf8"));
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

function executionAttempt(reference, jobs, name) {
  const history = jobs.filter(job => job.name === name);
  assert(history.every(job => job.workflow_name === "CI" && String(job.run_id) === reference.runId &&
    job.head_sha === reference.sourceHead && positiveInteger(job.id) && positiveInteger(job.run_attempt) &&
    job.run_attempt <= Number(reference.runAttempt)), `Unexpected workflow job identity for ${name}`);
  assert.equal(new Set(history.map(job => job.run_attempt)).size, history.length, `Duplicate execution metadata for ${name}`);
  const current = history.find(job => String(job.run_attempt) === reference.runAttempt);
  assert(current?.status === "completed" && current.conclusion === "success" && positiveInteger(current.runner_id) &&
    Number.isFinite(Date.parse(current.started_at)) && Date.parse(current.completed_at) >= Date.parse(current.started_at),
  `Missing successful ${name} for the current workflow attempt`);
  // GitHub's carried-over jobs have new record IDs but retain the original runner and execution times.
  const matching = history.filter(job => executionFields.every(field => job[field] === current[field]));
  assert(matching.every(job => job.status === "completed" && job.conclusion === "success"), `Conflicting execution metadata for ${name}`);
  return matching.reduce((first, job) => job.run_attempt < first.run_attempt ? job : first, current);
}

export function selectWorkflowArtifacts(reference, jobs, artifacts) {
  assert.equal(reference.job, "checks");
  assert.equal(reference.stage, "start");
  assert.match(reference.sourceHead, /^[a-f0-9]{40}$/u);
  assert.equal(reference.sourceHead, reference.expectedHead);
  for (const key of ["runId", "runAttempt"]) assert(positiveInteger(Number(reference[key])), `Invalid ${key}`);

  const selected = Object.fromEntries(Object.entries(sources).map(([key, source]) => {
    const job = executionAttempt(reference, jobs, source.name);
    const name = `verification-${source.artifact}-${reference.runId}-${job.run_attempt}`;
    const matches = artifacts.filter(artifact => artifact.name === name);
    assert.equal(matches.length, 1, `Expected exactly one artifact ${name}`);
    const artifact = matches[0];
    assert(artifact.expired === false && positiveInteger(artifact.id) &&
      String(artifact.workflow_run?.id) === reference.runId && artifact.workflow_run?.head_sha === reference.sourceHead,
    `Invalid or expired artifact ${name}`);
    return [key, { name, artifactId: artifact.id, jobId: job.id, runAttempt: String(job.run_attempt) }];
  }));
  assert.equal(new Set(Object.values(selected).map(entry => entry.artifactId)).size, Object.keys(sources).length,
    "Every original job must provide its own immutable artifact");
  return { runId: reference.runId, runAttempt: reference.runAttempt, sourceHead: reference.sourceHead, selected };
}

export function readSelectedEvidence(reference, directory) {
  const receipt = read(receiptPath);
  for (const key of ["runId", "runAttempt", "sourceHead"]) assert.equal(receipt[key], reference[key]);
  assert.deepEqual(Object.keys(receipt.selected).sort(), Object.keys(sources).sort());
  assert.deepEqual(readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort(),
    Object.values(receipt.selected).map(entry => entry.name).sort(), "The downloaded evidence must match the selected workflow artifacts");

  return Object.fromEntries(Object.entries(sources).map(([key, source]) => {
    const selected = receipt.selected[key];
    assert(positiveInteger(Number(selected.runAttempt)) && Number(selected.runAttempt) <= Number(reference.runAttempt));
    assert.equal(selected.name, `verification-${source.artifact}-${reference.runId}-${selected.runAttempt}`);
    const folder = join(directory, selected.name);
    for (const stage of ["start", "end"]) {
      const manifest = read(join(folder, `${source.manifest}-${stage}.json`));
      assert.equal(manifest.version, 1);
      assert.equal(manifest.stage, stage);
      assert.equal(manifest.job, source.job);
      assert.equal(manifest.browserProject, source.project ?? null);
      assert.equal(manifest.browserShard, source.shard ?? null);
      assert.equal(manifest.postgresShard ?? null, source.postgresShard ?? null);
      assert.equal(manifest.runAttempt, selected.runAttempt);
      for (const field of sourceFields) assert.equal(manifest[field], reference[field], `Exact ${field} required for ${key}`);
      if (stage === "end") assert.equal(manifest.status, "success");
    }
    return [key, { folder, runAttempt: selected.runAttempt }];
  }));
}

async function readRunRecords(path, name, headers) {
  const records = [];
  for (let page = 1; ; page++) {
    const url = new URL(path);
    url.searchParams.set("per_page", "100");
    url.searchParams.set("page", String(page));
    if (name === "jobs") url.searchParams.set("filter", "all");
    const response = await globalThis.fetch(url, { headers, redirect: "error", signal: globalThis.AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`GitHub rejected workflow ${name} lookup (${response.status})`);
    const { [name]: items, total_count: totalCount } = await response.json();
    assert(Array.isArray(items) && Number.isSafeInteger(totalCount) && totalCount >= 0);
    records.push(...items);
    if (records.length >= totalCount) return records;
    assert.equal(items.length, 100, `Incomplete workflow ${name} lookup`);
  }
}

async function selectEvidenceForWorkflow() {
  const reference = read("ci-evidence/checks-start.json");
  const { GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_OUTPUT, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env;
  assert.match(GITHUB_REPOSITORY ?? "", /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/iu);
  assert(GITHUB_TOKEN && GITHUB_OUTPUT, "Authenticated workflow read access is required");
  assert.match(GITHUB_RUN_ID ?? "", /^\d+$/u);
  assert.equal(GITHUB_RUN_ID, reference.runId);
  assert.equal(GITHUB_RUN_ATTEMPT, reference.runAttempt);
  const path = `https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`;
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${GITHUB_TOKEN}` };
  const [jobs, artifacts] = await Promise.all([
    readRunRecords(`${path}/jobs`, "jobs", headers),
    readRunRecords(`${path}/artifacts`, "artifacts", headers)
  ]);
  const selection = selectWorkflowArtifacts(reference, jobs, artifacts);
  writeFileSync(receiptPath, JSON.stringify(selection, null, 2) + "\n", { flag: "wx" });
  appendFileSync(GITHUB_OUTPUT, `artifact_ids=${Object.values(selection.selected).map(entry => entry.artifactId).join(",")}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await selectEvidenceForWorkflow();
