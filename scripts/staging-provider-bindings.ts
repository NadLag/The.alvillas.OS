import { pathToFileURL } from "node:url";
import { z } from "zod";
import { assertStagingTarget, stagingTarget } from "./staging-target";

export const stagingProviderKeys = [
  "DOCUMENSO_URL", "DOCUMENSO_API_TOKEN", "DOCUMENSO_WEBHOOK_SECRET",
  "RESEND_API_KEY", "EMAIL_FROM", "RESEND_WEBHOOK_SECRET", "SENTRY_DSN",
  "INNGEST_SIGNING_KEY", "INNGEST_EVENT_KEY"
] as const;

const metadata = z.object({
  hiddenProductionEnvCount: z.literal(0),
  envs: z.array(z.object({
    key: z.string(), type: z.string(), target: z.array(z.string()).nullish(),
    gitBranch: z.string().nullish(), customEnvironmentIds: z.array(z.string()).nullish()
  }))
});

export function assertStagingBindings(payload: unknown) {
  // Strip values, editor identities and comments before inspecting any scopes.
  const parsed = metadata.safeParse(payload);
  if (!parsed.success) throw new Error("Invalid provider metadata");
  const privateWorker = ["INNGEST_BASE_URL", "ALVILLAS_INNGEST_BINDING_SHA256"];
  const usesPrivateWorker = parsed.data.envs.some(row => privateWorker.includes(row.key));
  if (parsed.data.envs.some(row => ["INNGEST_EVENT_URL", "INNGEST_API_BASE_URL", "INNGEST_EVENT_API_BASE_URL"].includes(row.key)
      && row.target?.includes("preview"))) throw new Error("Split worker routing is unavailable");
  for (const key of [...stagingProviderKeys, ...usesPrivateWorker ? privateWorker : []]) {
    const found = parsed.data.envs.filter(item => item.key === key);
    const row = found[0];
    if (found.length !== 1 || row.target?.length !== 1 || row.target[0] !== "preview" ||
        row.gitBranch !== stagingTarget.credentialBranch || row.customEnvironmentIds?.length ||
        row.type !== (key === "DOCUMENSO_URL" || key === "INNGEST_BASE_URL" ? "encrypted" : "sensitive")) {
      throw new Error("Invalid provider scope for " + key);
    }
  }
}

export async function verifyStagingBindings(env: NodeJS.ProcessEnv, request: typeof fetch = fetch) {
  assertStagingTarget(env);
  if (!env.VERCEL_TOKEN || /\s/u.test(env.VERCEL_TOKEN) || !env.GH_TOKEN || /\s/u.test(env.GH_TOKEN)) {
    throw new Error("Missing staging verification credentials");
  }
  const get = async (url: string, token: string): Promise<unknown> => {
    try {
      const response = await request(url, {
        method: "GET", cache: "no-store", redirect: "error", headers: { Authorization: "Bearer " + token },
        signal: AbortSignal.timeout(15_000)
      });
      if (response.ok) return await response.json();
      await response.body?.cancel();
    } catch { /* Do not forward provider errors or response contents. */ }
    throw new Error("Staging metadata unavailable");
  };
  if (!env.GITHUB_SHA) throw new Error("Missing verified commit");
  const github = "https://api.github.com/repos/" + stagingTarget.repository;
  const branch = z.object({ name: z.literal(stagingTarget.credentialBranch), protected: z.literal(true),
    commit: z.object({ sha: z.literal(env.GITHUB_SHA) }) });
  const release = await get(github + "/branches/" + stagingTarget.credentialBranch, env.GH_TOKEN);
  const main = await get(github + "/commits/main", env.GH_TOKEN);
  if (!branch.safeParse(release).success || !z.object({ sha: z.literal(env.GITHUB_SHA) }).safeParse(main).success) {
    throw new Error("Protected release and main must both match the verified commit");
  }
  const rules = z.array(z.object({ type: z.string() })).safeParse(
    await get(github + "/rules/branches/" + stagingTarget.credentialBranch, env.GH_TOKEN)
  );
  const required = ["creation", "update", "deletion", "non_fast_forward"];
  if (!rules.success || required.some(type => !rules.data.some(rule => rule.type === type))) {
    throw new Error("Staging branch restrictions are incomplete");
  }
  const url = "https://api.vercel.com/v10/projects/" + stagingTarget.projectId + "/env?teamId=" + stagingTarget.orgId;
  assertStagingBindings(await get(url, env.VERCEL_TOKEN));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await verifyStagingBindings(process.env);
    console.log("Verified protected staging branch, source commit and provider scopes");
  } catch {
    console.error("Staging release blocked. Check protected branch, commit, provider scope and read access.");
    process.exitCode = 1;
  }
}
