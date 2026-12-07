import assert from "node:assert/strict";
import console from "node:console";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { postgresShards, readSelectedEvidence } from "./workflow-evidence.mjs";

const read = file => JSON.parse(readFileSync(file, "utf8"));
function integrationPath(file) {
  assert.equal(typeof file, "string");
  const normalized = file.replaceAll("\\", "/");
  const marker = "/tests/integration/";
  const start = normalized.lastIndexOf(marker);
  assert(start >= 0, "PostgreSQL evidence must refer to the original integration suite");
  return normalized.slice(start + 1);
}

function discoveredFiles(result) {
  assert(Array.isArray(result) && result.length > 0);
  const files = result.map(entry => integrationPath(entry.file)).sort();
  assert.equal(new Set(files).size, files.length, "PostgreSQL discovery reports duplicate files");
  return files;
}

export function verifyPostgresCoverage(executions) {
  assert.deepEqual(executions.map(execution => execution.shard), postgresShards);
  const expected = discoveredFiles(executions[0].original);
  const allFiles = [];
  const shards = [];
  for (const { shard, original, report, runAttempt } of executions) {
    assert.deepEqual(discoveredFiles(original), expected, "Each PostgreSQL job must discover the same original suite");
    assert(report.success && report.numTotalTests > 0 && report.numPassedTests === report.numTotalTests,
      "Every PostgreSQL test must complete successfully");
    assert.equal(report.numFailedTests, 0);
    assert.equal(report.numPendingTests, 0);
    const results = report.testResults.map(file => {
      assert(file.status === "passed" && file.assertionResults.length > 0 &&
        file.assertionResults.every(test => test.status === "passed"), "A PostgreSQL file contains an unverified test");
      return integrationPath(file.name);
    }).sort();
    assert.equal(report.testResults.reduce((sum, file) => sum + file.assertionResults.length, 0), report.numTotalTests);
    allFiles.push(...results);
    shards.push({ shard, runAttempt, files: results.length, tests: report.numTotalTests });
  }
  assert.deepEqual(allFiles.sort(), expected, "The PostgreSQL jobs must cover every original file exactly once");
  return { files: expected.length, tests: shards.reduce((sum, shard) => sum + shard.tests, 0),
    fileIdentitySha256: createHash("sha256").update(JSON.stringify(expected)).digest("hex"), shards };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const reference = read("ci-evidence/checks-start.json");
  const evidence = readSelectedEvidence(reference, "ci-typecheck-evidence");
  const executions = postgresShards.map(shard => {
    const { folder, runAttempt } = evidence[`postgres:${shard}`];
    return { shard, runAttempt, original: read(join(folder, "postgres-original.json")),
      report: read(join(folder, "postgres.json")) };
  });
  const verified = verifyPostgresCoverage(executions);
  writeFileSync("ci-evidence/postgres-coverage.json", JSON.stringify({ ...verified, sourceHead: reference.sourceHead }, null, 2)+"\n", { flag: "wx" });
  console.log(JSON.stringify(verified));
}
