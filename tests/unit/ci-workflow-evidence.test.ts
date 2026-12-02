import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const runId = 1234;
const sourceHead = "a".repeat(40);
const reference = { job: "checks", stage: "start", sourceHead, expectedHead: sourceHead, runId: String(runId), runAttempt: "2" };
const names = { static: "static", "restore-build": "restore-build", "playwright-chromium": "playwright (chromium)",
  "playwright-field-mobile": "playwright (field-mobile)" };
const original = Object.entries(names).map(([manifest, name], index) => ({ manifest, name, id: index + 10,
  run_id: runId, run_attempt: 1, workflow_name: "CI", head_sha: sourceHead, status: "completed", conclusion: "success",
  runner_id: index + 100, started_at: "2026-12-02T01:00:00Z", completed_at: "2026-12-02T02:00:00Z" }));
const carried = original.map(job => ({ ...job, id: job.id + 200, run_attempt: 2 }));
const artifacts = original.map(job => ({ name: `verification-${job.manifest}-${runId}-1`, id: job.id + 300,
  expired: false, workflow_run: { id: runId, head_sha: sourceHead } }));

function select(jobs = [...original, ...carried], retained = artifacts) {
  const module = pathToFileURL(resolve("scripts/ci/workflow-evidence.mjs")).href;
  const code = `import { selectWorkflowArtifacts } from ${JSON.stringify(module)};
    try { console.log(JSON.stringify(selectWorkflowArtifacts(...JSON.parse(process.argv[1])))); }
    catch (error) { console.log(JSON.stringify({ error: error.message })); }`;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", code, JSON.stringify([reference, jobs, retained])],
    { encoding: "utf8", windowsHide: true })) as { error?: string; selected?: Record<string, { runAttempt: string; artifactId: number }> };
}

describe("same-run evidence for targeted CI retries", () => {
  it("retains original successful coverage when another gate is retried", () => {
    const result = select();
    expect(result.error).toBeUndefined();
    expect(Object.values(result.selected ?? {}).map(value => value.runAttempt)).toEqual(["1", "1", "1", "1"]);
  });

  it("requires the new artifact when a coverage producer actually runs again", () => {
    const rerun = { ...carried[0], started_at: "2026-12-02T03:00:00Z", completed_at: "2026-12-02T04:00:00Z" };
    const jobs = [...original, rerun, ...carried.slice(1)];
    expect(select(jobs).error).toContain("verification-static-1234-2");
    const updated = { ...artifacts[0], name: "verification-static-1234-2", id: 900 };
    expect(select(jobs, [...artifacts, updated]).selected?.static).toMatchObject({ runAttempt: "2", artifactId: 900 });
  });

  it("rejects missing, duplicate, expired and mismatched exact-run artifacts", () => {
    const malformed = [artifacts.slice(1), [...artifacts, artifacts[0]],
      [{ ...artifacts[0], expired: true }, ...artifacts.slice(1)],
      [{ ...artifacts[0], workflow_run: { id: 99, head_sha: sourceHead } }, ...artifacts.slice(1)],
      [{ ...artifacts[0], workflow_run: { id: runId, head_sha: "b".repeat(40) } }, ...artifacts.slice(1)]];
    for (const evidence of malformed) expect(select(undefined, evidence).error).toBeDefined();
  });

  it("requires one successful current workflow execution of each original producer", () => {
    const malformed = [[...original, ...carried.slice(1)], [...original, ...carried, carried[0]],
      [...original, { ...carried[0], conclusion: "failure" }, ...carried.slice(1)],
      [...original, { ...carried[0], workflow_name: "Other workflow" }, ...carried.slice(1)],
      [...original, { ...carried[0], head_sha: "b".repeat(40) }, ...carried.slice(1)]];
    for (const jobs of malformed) expect(select(jobs).error).toBeDefined();
  });
});
