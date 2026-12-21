import { createHash } from "node:crypto";

type InngestEnv = Record<string, string | undefined>;

function enabled(flag: string | undefined) {
  return Boolean(flag?.trim() && !/^(?:0|false|off|no)$/iu.test(flag.trim()));
}

// Pin the environment, canonical origin and both private keys as one operator
// decision. A partial change must never forward cloud credentials to a new host
// or fall back to Cloud with a private instance's credentials.
export function hostedInngestTarget(env: InngestEnv) {
  if (env.INNGEST_EVENT_URL || env.INNGEST_API_BASE_URL || env.INNGEST_EVENT_API_BASE_URL) return null;
  const origin = env.INNGEST_BASE_URL, binding = env.ALVILLAS_INNGEST_BINDING_SHA256;
  if (!origin && !binding) return { events: "https://inn.gs", baseUrl: undefined };
  if (!origin || !binding || !env.INNGEST_EVENT_KEY?.trim() || !env.INNGEST_SIGNING_KEY?.trim() ||
      !["staging", "production"].includes(env.INNGEST_ENV ?? "")) return null;
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.origin !== origin || !url.hostname.includes(".") ||
        /(^|\.)(localhost|local|inn\.gs|inngest\.com)$|\.$|\.\d+$/u.test(url.hostname)) return null;
    const digest = createHash("sha256").update(JSON.stringify([
      env.INNGEST_ENV, origin, env.INNGEST_EVENT_KEY, env.INNGEST_SIGNING_KEY
    ])).digest("hex");
    return digest === binding ? { events: origin, baseUrl: origin } : null;
  } catch { return null; }
}

export function inngestRuntime(env: InngestEnv = process.env) {
  const hostedDeployment = env.VERCEL_ENV === "preview" || env.VERCEL_ENV === "production";
  const localExecution = env.NODE_ENV === "development" || env.NODE_ENV === "test" ||
    [env.PLAYWRIGHT_PRODUCTION, env.GITHUB_ACTIONS, env.CI, env.INNGEST_DEV, env.VITEST,
      env.NODE_TEST_CONTEXT].some(enabled);
  const vercelRuntime = env.VERCEL === "1" && Boolean(env.VERCEL_REGION?.trim()) && /^dpl_[A-Za-z0-9]+$/u.test(env.VERCEL_DEPLOYMENT_ID ?? "");
  if (hostedDeployment && (localExecution || !vercelRuntime || !hostedInngestTarget(env))) return "disabled";
  if (env.VERCEL_ENV === "preview") {
    return env.VERCEL_GIT_COMMIT_REF === "main" && env.INNGEST_ENV === "staging" &&
      (!env.VERCEL_TARGET_ENV || env.VERCEL_TARGET_ENV === "preview") ? "hosted" : "disabled";
  }
  if (env.VERCEL_ENV === "production") {
    return env.INNGEST_ENV === "production" &&
      (!env.VERCEL_TARGET_ENV || env.VERCEL_TARGET_ENV === "production") ? "hosted" : "disabled";
  }
  return "local";
}

export function localInngestOrigin(env: InngestEnv = process.env): string | undefined {
  try {
    const url = new URL(env.INNGEST_EVENT_URL || env.INNGEST_BASE_URL || "http://127.0.0.1:8288");
    if (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) &&
      url.pathname === "/" && !url.username && !url.password && !url.search && !url.hash) return url.origin;
  } catch { /* An invalid address disables event forwarding. */ }
}

export function inngestSchedulesEnabled(env: InngestEnv = process.env) {
  const runtime = inngestRuntime(env);
  return runtime === "local" || (runtime === "hosted" &&
    (env.VERCEL_ENV === "production" || env.ALVILLAS_INNGEST_SCHEDULES === "on"));
}

export function eventOnlyPreview(env: InngestEnv = process.env) {
  return env.VERCEL_ENV === "preview" && env.ALVILLAS_INNGEST_SCHEDULES === "event-only";
}

export function inngestDispatchCadence(env: InngestEnv = process.env) {
  if (inngestRuntime(env) === "disabled" || eventOnlyPreview(env)) return undefined;
  return inngestSchedulesEnabled(env) ? "*/5 * * * *" : "*/15 * * * *";
}
