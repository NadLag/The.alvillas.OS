import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const alias = "the-alvillas-os-staging.vercel.app";
const expectedByMode = new Map([["event-only", 19], ["off", 20], ["on", 21]]);

export async function verifyDiscovery(env, request = globalThis.fetch) {
  const key = env.INNGEST_SIGNING_KEY;
  const mode = env.ALVILLAS_INNGEST_SCHEDULES;
  assert(env.STAGING_ALIAS === alias, "Unexpected staging alias");
  assert(/^signkey-\w+-[0-9a-f]+$/iu.test(key ?? ""), "Staging signing key is missing or invalid");
  assert(expectedByMode.has(mode), "Staging schedule mode is invalid");
  const get = headers => request("https://" + alias + "/api/inngest", {
    method: "GET", headers, redirect: "error", cache: "no-store", signal: globalThis.AbortSignal.timeout(15000)
  });
  const unsigned = await get();
  await unsigned.body?.cancel();
  assert(unsigned.status === 401, "Unsigned discovery must be denied");
  const seconds = Math.floor(Date.now() / 1000).toString();
  const digest = createHmac("sha256", key.replace(/^signkey-\w+-/u, "")).update(seconds).digest("hex");
  const discovery = await get({ "x-inngest-signature": "t=" + seconds + "&s=" + digest });
  assert(discovery.status === 200, "Signed staging discovery must be available");
  const catalog = await discovery.json();
  assert(catalog.function_count === expectedByMode.get(mode), "Unexpected Inngest catalog");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await verifyDiscovery(process.env);
    process.stdout.write("Verified staging Inngest discovery and signature enforcement\n");
  } catch {
    process.stderr.write("Staging signature or catalog verification failed\n");
    process.exitCode = 1;
  }
}
