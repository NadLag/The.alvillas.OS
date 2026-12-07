import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const runId = 1234;
const sourceHead = "a".repeat(40);
const reference = { job: "checks", stage: "start", sourceHead, expectedHead: sourceHead, runId: String(runId), runAttempt: "2" };
const names = {
  static: "static",
  "restore-build": "restore-build",
  "postgres-execution-1": "postgres-execution (shard 1)",
  "postgres-execution-2": "postgres-execution (shard 2)",
  "playwright-chromium-1": "playwright (chromium)",
  "playwright-chromium-2": "playwright (chromium, shard 2)",
  "playwright-chromium-3": "playwright (chromium, shard 3)",
  "playwright-field-mobile-1": "playwright (field-mobile)",
  "playwright-field-mobile-2": "playwright (field-mobile, shard 2)",
  "playwright-field-mobile-3": "playwright (field-mobile, shard 3)"
};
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

function verifyBrowserReports(project: string, reports: unknown) {
  const module = pathToFileURL(resolve("scripts/ci/check-browser-coverage.mjs")).href;
  const code = `import { verifyBrowserProject } from ${JSON.stringify(module)};
    try { console.log(JSON.stringify(verifyBrowserProject(...JSON.parse(process.argv[1])))); }
    catch (error) { console.log(JSON.stringify({ error: error.message })); }`;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", code, JSON.stringify([project, reports])],
    { encoding: "utf8", windowsHide: true })) as { error?: string; cases?: number; browserRetries?: number };
}

function verifyBrowserShards(change?: "duplicate" | "missing" | "retry" | "wrong-shard" | "partial-discovery") {
  const project = "chromium";
  const first = "new-journey-a.spec.ts", second = "new-journey-b.spec.ts", third = "new-journey-c.spec.ts";
  const spec = (file: string, line: number, retry = 0) => ({
    file, line, column: 1, title: `Journey ${line}`,
    tests: [{ projectName: project, expectedStatus: "passed", status: "expected", results: [{ status: "passed", retry }] }]
  });
  const heavy = { title: first, specs: [spec(first, 1), spec(first, 2)] };
  const light = { title: second, specs: [spec(second, 3)] };
  const extra = { title: third, specs: [spec(third, 4)] };
  const full = { config: {}, suites: [heavy, light, extra] };
  const heavyActual = { ...heavy, specs: change === "missing" ? [spec(first, 1)] :
    [spec(first, 1, change === "retry" ? 1 : 0), spec(first, change === "duplicate" ? 1 : 2)] };
  const reports = [
    { shard: 1, expected: full, suite: change === "wrong-shard" ? light : heavyActual },
    {
      shard: 2,
      expected: change === "partial-discovery" ? { ...full, suites: [light] } : full,
      suite: change === "wrong-shard" ? heavy : light
    },
    { shard: 3, expected: full, suite: extra }
  ].map(({ shard, expected, suite }) => ({
    shard, expected, runAttempt: "1",
    report: {
      config: { workers: 1, projects: [{ name: project, retries: 0 }] },
      suites: [suite],
      stats: { expected: suite.specs.length, skipped: 0, unexpected: 0, flaky: 0 }
    }
  }));
  return verifyBrowserReports(project, reports);
}

describe("same-run evidence for targeted CI retries", () => {
  it("retains original successful coverage when another gate is retried", () => {
    const result = select();
    expect(result.error).toBeUndefined();
    expect(Object.values(result.selected ?? {}).map(value => value.runAttempt)).toEqual(Object.keys(names).map(() => "1"));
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

  it("rejects an otherwise complete run missing one browser shard", () => {
    for (const jobName of [names["playwright-field-mobile-2"], names["playwright-field-mobile-3"], names["playwright-chromium-3"]]) {
      expect(select([...original, ...carried].filter(job => job.name !== jobName)).error).toContain(jobName);
    }
  });

  it("rejects an otherwise complete run missing one PostgreSQL shard", () => {
    const jobName = names["postgres-execution-2"];
    expect(select([...original, ...carried].filter(job => job.name !== jobName)).error).toContain(jobName);
  });
});

function verifyPostgresReports(change?: "duplicate" | "unexpected" | "partial" | "skipped") {
  const first = "/runner/repo/tests/integration/example-one.test.ts";
  const second = "/runner/repo/tests/integration/example-two.test.ts";
  const discovered = [first, second].map(file => ({ file }));
  const executions = [first, change === "duplicate" ? first : second].map((file, index) => ({
    shard: index + 1, runAttempt: "1", original: change === "partial" && index === 1 ? [{ file }] : discovered,
    report: {
      success: true, numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0,
      testResults: [{ name: change === "unexpected" && index === 1 ? first.replace("-one", "-three") : file,
        status: "passed", assertionResults: [{ status: change === "skipped" ? "skipped" : "passed" }] }]
    }
  }));
  const module = pathToFileURL(resolve("scripts/ci/check-postgres-coverage.mjs")).href;
  const code = `import { verifyPostgresCoverage } from ${JSON.stringify(module)};
    try { console.log(JSON.stringify(verifyPostgresCoverage(JSON.parse(process.argv[1])))); }
    catch (error) { console.log(JSON.stringify({ error: error.message })); }`;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", code, JSON.stringify(executions)],
    { encoding: "utf8", windowsHide: true })) as { error?: string; files?: number; tests?: number };
}

describe("complete original PostgreSQL coverage", () => {
  it("accepts all original assigned files from both independent databases", () => {
    expect(verifyPostgresReports()).toMatchObject({ files: 2, tests: 2 });
  });

  it.each(["duplicate", "unexpected", "partial", "skipped"] as const)("rejects %s evidence", change => {
    expect(verifyPostgresReports(change).error).toBeDefined();
  });
});

describe("complete browser coverage across isolated shards", () => {
  it("accepts each discovered case passing exactly once across the two shards", () => {
    expect(verifyBrowserShards()).toMatchObject({ cases: 4, browserRetries: 0 });
  });

  it.each(["duplicate", "missing", "retry", "wrong-shard", "partial-discovery"] as const)(
    "rejects %s evidence", change => {
      expect(verifyBrowserShards(change).error).toBeDefined();
    }
  );

  it("requires each Field Mobile file to appear in its planned job", () => {
    const project = "field-mobile";
    const suites = ["new-journey-a.spec.ts", "new-journey-b.spec.ts", "new-journey-c.spec.ts"].map(file => ({
      title: file,
      specs: [{ file, line: 1, column: 1, title: "Field visit", tests: [{
        projectName: project, expectedStatus: "passed", status: "expected", results: [{ status: "passed", retry: 0 }],
      }] }],
    }));
    const expected = { config: {}, suites };
    const report = (swap: boolean) => [1, 2, 3].map(shard => ({ shard, expected, runAttempt: "1", report: {
      config: { workers: 1, projects: [{ name: project, retries: 0 }] },
      suites: [suites[swap ? 3 - shard : shard - 1]],
      stats: { expected: 1, skipped: 0, unexpected: 0, flaky: 0 },
    } }));
    expect(verifyBrowserReports(project, report(false))).toMatchObject({ cases: 3, browserRetries: 0 });
    expect(verifyBrowserReports(project, report(true)).error).toContain("assigned files");
  });
});
