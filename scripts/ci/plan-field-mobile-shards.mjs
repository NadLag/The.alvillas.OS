import assert from "node:assert/strict";
import {readFileSync,writeFileSync} from "node:fs";
import {resolve} from "node:path";
import process from "node:process";
import {fileURLToPath,URL} from "node:url";
import {browserShards} from "./workflow-evidence.mjs";

const baseline = JSON.parse(readFileSync(new URL("field-mobile-case-weights.json", import.meta.url), "utf8"));
const compare = (first,second) => first < second ? -1 : first > second ? 1 : 0;

export function planFieldMobileShards(discovery) {
  const counts = new Map();
  function collect(suites) {
    for (const suite of suites ?? []) {
      for (const spec of suite.specs ?? []) {
        const file = spec.file ?? suite.file;
        assert(typeof file === "string" && !/[\r\n<>›\\]/u.test(file) && !file.startsWith("/") && !file.split("/").includes(".."));
        assert(spec.tests.length > 0 && spec.tests.every(test => test.projectName === "field-mobile"));
        counts.set(file, (counts.get(file) ?? 0) + spec.tests.length);
      }
      collect(suite.suites);
    }
  }
  assert(discovery.config.shard == null);
  collect(discovery.suites);
  assert(counts.size >= browserShards.length);

  const files = [...counts].map(([file,cases]) => ({
    file, seconds: cases * (Object.hasOwn(baseline.secondsPerCase,file) ? baseline.secondsPerCase[file] : baseline.defaultCaseSeconds),
  })).sort((first,second) => second.seconds - first.seconds || compare(first.file,second.file));
  const shards = browserShards.map(() => ({files:[],seconds:0}));
  for (const {file,seconds} of files) {
    const lightest = shards.reduce((first,second) => first.seconds <= second.seconds ? first : second);
    lightest.files.push(file);
    lightest.seconds += seconds;
  }
  return shards.map(shard => shard.files.sort(compare));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const shard = Number(process.env.CI_BROWSER_SHARD);
  assert(browserShards.includes(shard) && process.env.CI_BROWSER_PROJECT === "field-mobile");
  const discovery = JSON.parse(readFileSync("ci-evidence/playwright-expected.json", "utf8"));
  const files = planFieldMobileShards(discovery)[shard - 1];
  writeFileSync("ci-evidence/field-mobile-files.txt", files.map(file => `[field-mobile] > ${file}`).join("\n") + "\n", {flag:"wx"});
}
