import assert from "node:assert/strict";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { assertStagingTarget, stagingTarget } from "../staging-target.ts";
import { assertStagingDeployment } from "./production-qualification.mjs";
import { alias, verifyDiscovery } from "./staging-discovery.mjs";

// main may advance while the previously approved Preview is held.
export async function verifyHeldStaging(env, request = globalThis.fetch) {
  assertStagingTarget(env);
  const sha = env.STAGING_SHA;
  const deploymentId = env.STAGING_DEPLOYMENT_ID;
  assert(env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REF_PROTECTED === "true");
  assert(env.STAGING_DEPLOYMENTS_PAUSED === "true" && env.ALVILLAS_INNGEST_SCHEDULES === "event-only");
  assert(/^[a-f0-9]{40}$/u.test(sha ?? "") && /^dpl_[A-Za-z0-9]+$/u.test(deploymentId ?? ""));
  assert(env.GH_TOKEN && !/\s/u.test(env.GH_TOKEN));
  const get = async (url, headers = {}) => {
    const response = await request(url, {
      method: "GET", headers, cache: "no-store", redirect: "error", signal: globalThis.AbortSignal.timeout(20000)
    });
    assert(response.status === 200, "Read-only verification unavailable");
    return response.json();
  };
  const checkRefs = async () => {
    for (const [name, expected] of [["main", env.GITHUB_SHA], [stagingTarget.credentialBranch, sha]]) {
      const ref = await get("https://api.github.com/repos/" + stagingTarget.repository + "/branches/" + name,
        { Authorization: "Bearer " + env.GH_TOKEN });
      assert(ref.protected === true && ref.name === name && ref.commit?.sha === expected, "Protected ref mismatch");
    }
  };
  const api = "https://" + alias + "/api/";
  await checkRefs();
  const version = await get(api + "version");
  assert(version.environment === "preview" && version.version === sha && version.deploymentId === deploymentId);
  const health = await get(api + "health");
  const ready = await get(api + "readiness");
  assertStagingDeployment(sha, health, ready, version, { deploymentId });
  for (const name of ["database", "timezone_data"]) {
    const checks = ready.checks.filter(check => check.name === name);
    assert(checks.length === 1 && checks[0].status === "ok");
  }
  await verifyDiscovery({ ...env, STAGING_ALIAS: alias }, request);
  const finalVersion = await get(api + "version");
  assertStagingDeployment(sha, health, ready, finalVersion, version);
  await checkRefs();
  return { sha, deploymentId, discovery: "event-only", database: "ok", providerConfiguration: "ok" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(JSON.stringify(await verifyHeldStaging(process.env)) + "\n");
  } catch {
    // Never forward provider response bodies, request headers or parsing errors.
    process.stderr.write("Held staging identity, readiness or signed discovery failed. Keep dispatch closed.\n");
    process.exitCode = 1;
  }
}
