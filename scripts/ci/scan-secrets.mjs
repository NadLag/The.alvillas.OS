import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

const [scanner] = process.argv.slice(2);
const { GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: eventPath, RUNNER_TEMP: runnerTemp } = process.env;
const commitId = /^[0-9a-f]{40}$/u;
if (!scanner || !eventPath || !["pull_request", "push"].includes(eventName)) {
  throw new Error("The secret scan needs the scanner and the exact GitHub event");
}

const event = JSON.parse(readFileSync(eventPath, "utf8"));
const head = eventName === "pull_request" ? event.pull_request?.head.sha : event.after;
const base = eventName === "pull_request" ? event.pull_request?.base.sha : event.before;
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (!commitId.test(head) || !commitId.test(base) || git("rev-parse", "HEAD") !== head) {
  throw new Error("The secret scan could not verify the checked-out event head and base");
}

const initialPush = eventName === "push" && /^0{40}$/u.test(base);
const shallow = git("rev-parse", "--is-shallow-repository") === "true";
if (shallow) {
  const refs = initialPush ? [head] : [head, base];
  execFileSync("git", ["fetch", "--no-tags", "--unshallow", "origin", ...refs], { stdio: "inherit" });
}
if (git("rev-parse", "--is-shallow-repository") !== "false" ||
    (!initialPush && git("cat-file", "-t", base) !== "commit")) {
  throw new Error("The secret scan requires the complete commit range");
}

const directory = mkdtempSync(join(runnerTemp ?? tmpdir(), "alvillas-secret-scan-"));
const config = join(directory, "defaults.toml");
const ignore = join(directory, "ignore");
writeFileSync(config, "[extend]\nuseDefault = true\n", { flag: "wx" });
writeFileSync(ignore, "", { flag: "wx" });

// Check merge resolutions and commits where a credential was added and later removed.
const range = initialPush ? head : `${base}..${head}`;
const result = spawnSync(scanner, ["git", "--redact=100", "--no-banner", "--no-color", "--ignore-gitleaks-allow",
  "--config", config, "--gitleaks-ignore-path", ignore, `--log-opts=--diff-merges=first-parent ${range}`, "."], {
  stdio: "inherit", windowsHide: true,
});
if (result.error) throw result.error;
if (result.status === null) throw new Error("The secret scanner stopped before completing the commit range");
process.exitCode = result.status;
