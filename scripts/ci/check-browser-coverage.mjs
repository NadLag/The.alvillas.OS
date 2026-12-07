import assert from "node:assert/strict";
import console from "node:console";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { browserProjects, browserShards, readSelectedEvidence } from "./workflow-evidence.mjs";
import { planFieldMobileShards } from "./plan-field-mobile-shards.mjs";

const read = file => JSON.parse(readFileSync(file, "utf8"));

function browserCases(report) {
  const result = [];
  function visit(suite, parents = []) {
    const titles = [...parents, suite.title];
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const id = JSON.stringify([test.projectName, spec.file ?? suite.file, spec.line, spec.column, ...titles, spec.title]);
        result.push({ id, file: spec.file ?? suite.file, test });
      }
    }
    for (const child of suite.suites ?? []) visit(child, titles);
  }
  for (const suite of report.suites ?? []) visit(suite);
  return result;
}

export function verifyBrowserProject(project, reports) {
  assert.deepEqual(reports.map(entry => entry.shard), browserShards);
  const allActual = [];
  const shards = [];
  let expectedIds;

  for (const { shard, expected, report, runAttempt } of reports) {
    const discovered = browserCases(expected);
    const ids = discovered.map(item => item.id).sort();
    assert(ids.length > 0);
    assert.equal(new Set(ids).size, ids.length);
    assert(discovered.every(({ test }) => test.projectName === project));
    assert(expected.config.shard == null, "Discovery must include the full original project");
    if (expectedIds === undefined) expectedIds = ids;
    else assert.deepEqual(ids, expectedIds, "Every shard must discover the same full original project");

    const actual = browserCases(report);
    assert(actual.length > 0);
    if (project === "field-mobile") {
      assert(report.config.shard == null, "Field Mobile uses the planned file assignment");
      const actualFiles = [...new Set(actual.map(item => item.file))].sort();
      assert.deepEqual(actualFiles, planFieldMobileShards(expected)[shard - 1], "Each Field Mobile runner must execute its assigned files");
    } else {
      assert.deepEqual(report.config.shard, { current: shard, total: browserShards.length });
    }
    assert.equal(report.config.workers, 1);
    assert.equal(report.config.projects.find(value => value.name === project)?.retries, 0);
    assert.equal(report.stats.skipped, 0);
    assert.equal(report.stats.unexpected, 0);
    assert.equal(report.stats.flaky, 0);
    assert.equal(report.stats.expected, actual.length);
    for (const { id, test } of actual) {
      assert.equal(test.projectName, project);
      assert.equal(test.expectedStatus, "passed");
      assert.equal(test.status, "expected");
      assert.equal(test.results.length, 1, "Browser retries cannot satisfy mandatory acceptance");
      assert.equal(test.results[0].status, "passed");
      assert.equal(test.results[0].retry, 0);
      allActual.push(id);
    }
    shards.push({ shard, runAttempt, cases: actual.length });
  }

  assert.deepEqual(allActual.sort(), expectedIds, "Every discovered original case must be reported exactly once");
  const caseIdentitySha256 = createHash("sha256").update(JSON.stringify(expectedIds)).digest("hex");
  return { project, cases: allActual.length, caseIdentitySha256, shards, browserRetries: 0 };
}

function checkBrowserCoverage() {
  const directory = process.argv[2] ?? "ci-typecheck-evidence";
  const reference = read("ci-evidence/checks-start.json");
  const selected = readSelectedEvidence(reference, directory);
  const projects = browserProjects.map(project => verifyBrowserProject(project, browserShards.map(shard => {
    const { folder, runAttempt } = selected[`playwright:${project}:${shard}`];
    for (const stage of ["start", "end"]) {
      assert.equal(read(join(folder, `playwright-${project}-${stage}.json`)).browserRetries, 0);
    }
    return {
      shard, runAttempt,
      expected: read(join(folder, "playwright-expected.json")),
      report: read(join(folder, "playwright.json"))
    };
  })));
  const result = {
    at: new Date().toISOString(), sourceHead: reference.sourceHead,
    sourceTree: reference.sourceTree, testContentSha256: reference.testContentSha256, lockSha256: reference.lockSha256,
    projects, totalPassed: projects.reduce((sum, project) => sum + project.cases, 0),
    skipped: 0, unexpected: 0, flaky: 0, browserRetries: 0
  };
  writeFileSync("ci-evidence/browser-coverage.json", JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) checkBrowserCoverage();
