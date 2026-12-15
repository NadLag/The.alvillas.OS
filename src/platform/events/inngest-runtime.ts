type InngestEnv = Record<string, string | undefined>;

function enabled(flag: string | undefined) {
  return Boolean(flag?.trim() && !/^(?:0|false|off|no)$/iu.test(flag.trim()));
}

export function inngestRuntime(env: InngestEnv = process.env) {
  const hostedDeployment = env.VERCEL_ENV === "preview" || env.VERCEL_ENV === "production";
  const localExecution = env.NODE_ENV === "development" || env.NODE_ENV === "test" ||
    [env.PLAYWRIGHT_PRODUCTION, env.GITHUB_ACTIONS, env.CI, env.INNGEST_DEV, env.VITEST,
      env.NODE_TEST_CONTEXT].some(enabled);
  const vercelRuntime = env.VERCEL === "1" && Boolean(env.VERCEL_REGION?.trim()) && /^dpl_[A-Za-z0-9]+$/u.test(env.VERCEL_DEPLOYMENT_ID ?? "");
  if (hostedDeployment && (localExecution || !vercelRuntime)) return "disabled";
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

export function inngestDispatchCadence(env: InngestEnv = process.env) {
  if (inngestRuntime(env) === "disabled" || (env.VERCEL_ENV === "preview" && env.ALVILLAS_INNGEST_SCHEDULES === "event-only")) return undefined;
  return inngestSchedulesEnabled(env) ? "*/5 * * * *" : "*/15 * * * *";
}
