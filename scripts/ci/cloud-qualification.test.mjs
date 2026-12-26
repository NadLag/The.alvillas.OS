import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { stagingTarget } from "../staging-target.ts";
import { verifyHeldStaging } from "./held-staging.mjs";
import { alias, verifyDiscovery } from "./staging-discovery.mjs";

const env = {
  GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REPOSITORY: stagingTarget.repository,
  GITHUB_SHA: "a".repeat(40), GITHUB_REF: "refs/heads/main", GITHUB_REF_PROTECTED: "true",
  STAGING_SHA: "b".repeat(40), STAGING_DEPLOYMENT_ID: "dpl_fixture",
  VERCEL_ORG_ID: stagingTarget.orgId, VERCEL_PROJECT_ID: stagingTarget.projectId,
  STAGING_DEPLOYMENTS_PAUSED: "true", ALVILLAS_INNGEST_SCHEDULES: "event-only",
  GH_TOKEN: "fixture", INNGEST_SIGNING_KEY: "signkey-test-" + "ab".repeat(32)
};

function transport(options = {}) {
  const version = { service: "alvillas-os", environment: "preview", version: env.STAGING_SHA,
    deploymentId: env.STAGING_DEPLOYMENT_ID, commitRef: "main" };
  const checks = ["database", "timezone_data", ...["email", "signature", "sentry", "storage", "inngest",
    "reservation_adapter"].map(key => "provider:" + key)].map(name => ({ name, status: "ok" }));
  let branches = 0, versions = 0, signed = 0;
  const request = async (url, init) => {
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    const headers = init.headers ?? {};
    const prefix = "https://api.github.com/repos/" + stagingTarget.repository + "/branches/";
    if (url.startsWith(prefix)) {
      assert.deepEqual(headers, { Authorization: "Bearer " + env.GH_TOKEN });
      const name = url.slice(prefix.length);
      assert(["main", stagingTarget.credentialBranch].includes(name));
      branches++;
      const sha = name === "main" ? env.GITHUB_SHA : env.STAGING_SHA;
      return globalThis.Response.json({ name, protected: !options.unprotected,
        commit: { sha: options.moved && branches === 4 ? "c".repeat(40) : sha } });
    }
    const api = "https://" + alias + "/api/";
    assert(url.startsWith(api));
    assert(!headers.Authorization);
    switch (url.slice(api.length)) {
      case "version":
        versions++;
        return globalThis.Response.json(options.changed && versions > 1 ? { ...version, deploymentId: "dpl_other" } : version);
      case "health":
        return globalThis.Response.json({ ...version, status: "ok" });
      case "readiness":
        return globalThis.Response.json({ status: "ready", service: version,
          checks: checks.filter(check => check.name !== options.missing) });
      case "inngest": {
        const proof = headers["x-inngest-signature"];
        if (!proof) return new globalThis.Response(null, { status: options.unsigned ?? 401 });
        const seconds = /^t=(\d+)&s=/u.exec(proof)?.[1];
        assert(seconds);
        const digest = createHmac("sha256", "ab".repeat(32)).update(seconds).digest("hex");
        assert.deepEqual(headers, { "x-inngest-signature": "t=" + seconds + "&s=" + digest });
        signed++;
        return globalThis.Response.json({ function_count: options.functions ?? 19 }, { status: options.status ?? 200 });
      }
      default: assert.fail("Unexpected operation");
    }
  };
  return { request, counts: () => ({ branches, versions, signed }) };
}

test("a held release can be verified from newer main without event dispatch", async () => {
  const { request, counts } = transport();
  const receipt = await verifyHeldStaging(env, request);
  assert.equal(receipt.sha, env.STAGING_SHA);
  assert.equal(receipt.deploymentId, env.STAGING_DEPLOYMENT_ID);
  assert.deepEqual(counts(), { branches: 4, versions: 2, signed: 1 });
});

test("invalid scope stops before network access", async () => {
  let calls = 0;
  for (const change of [{ GITHUB_EVENT_NAME: "pull_request" }, { GITHUB_REF_PROTECTED: "false" },
    { GITHUB_REF: "refs/heads/other" }, { GITHUB_REPOSITORY: "other/repo" }, { VERCEL_PROJECT_ID: "other" },
    { STAGING_DEPLOYMENTS_PAUSED: "false" }, { ALVILLAS_INNGEST_SCHEDULES: "on" },
    { STAGING_SHA: "main" }, { STAGING_DEPLOYMENT_ID: "dpl_other/" }]) {
    await assert.rejects(verifyHeldStaging({ ...env, ...change }, () => { calls++; }));
  }
  await assert.rejects(verifyDiscovery({ ...env, STAGING_ALIAS: "other.example" }, () => { calls++; }));
  assert.equal(calls, 0);
});

test("ref, database, provider, alias and unsigned checks precede a signed GET", async () => {
  for (const change of [{ unprotected: true }, { missing: "database" }, { missing: "provider:email" },
    { missing: "provider:signature" }, { unsigned: 200 }, { unsigned: 302 }, { wrongId: true }]) {
    const { request, counts } = transport(change);
    const input = change.wrongId ? { ...env, STAGING_DEPLOYMENT_ID: "dpl_other" } : env;
    await assert.rejects(verifyHeldStaging(input, request));
    assert.equal(counts().signed, 0);
  }
});

test("reject a changed release or an unauthenticated or scheduled catalog", async () => {
  for (const change of [{ moved: true }, { changed: true }, { status: 401 }, { functions: 20 }, { functions: 21 }]) {
    await assert.rejects(verifyHeldStaging(env, transport(change).request));
  }
});

test("release discovery retains all three existing schedule modes", async () => {
  for (const [mode, functions] of [["event-only", 19], ["off", 20], ["on", 21]]) {
    const settings = { ...env, STAGING_ALIAS: alias, ALVILLAS_INNGEST_SCHEDULES: mode };
    await verifyDiscovery(settings, transport({ functions }).request);
    await assert.rejects(verifyDiscovery(settings, transport({ functions: functions + 1 }).request));
  }
});
