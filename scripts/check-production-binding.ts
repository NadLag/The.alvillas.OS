import { pathToFileURL } from "node:url";
import { stagingDatabaseIdentity } from "./staging-migrate";

const identity = /^[0-9a-f]{64}$/u;
const role = /^[a-z_][a-z0-9_]{0,62}$/u;
const tuning = new Set(["connection_limit", "connect_timeout", "pool_timeout", "socket_timeout"]);

// Inspect each private binding where it is held. Never connect, combine secrets or print a URL.
export function matchesProductionBinding(kind: string, env: NodeJS.ProcessEnv): boolean {
  const { PRODUCTION_DATABASE_IDENTITY: production, STAGING_DATABASE_IDENTITY: staging,
    PRODUCTION_RUNTIME_ROLE: runtime, PRODUCTION_MIGRATION_ROLE: migration } = env;
  if (!production || !staging || !identity.test(production) || !identity.test(staging) || production === staging ||
      !runtime || !migration || !role.test(runtime) || !role.test(migration) || runtime === migration ||
      (kind !== "runtime" && kind !== "migration")) return false;
  const pooled = kind === "runtime";
  const binding = pooled ? env.DATABASE_URL : env.DIRECT_DATABASE_URL;
  if (!binding || /[\s\\#]/u.test(binding)) return false;
  try {
    const url = new URL(binding);
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.password ||
        url.username !== (pooled ? runtime : migration) || (url.port && url.port !== "5432") ||
        !/^\/[a-zA-Z0-9_-]+$/u.test(url.pathname)) return false;
    // The proposed Neon endpoint differs only by the pooler suffix of the first DNS label.
    const [endpoint, ...domain] = url.hostname.split(".");
    const direct = endpoint.replace(/-pooler$/u, "");
    if (!/^ep-[a-z0-9-]+$/u.test(direct) || direct.includes("-pooler") ||
        !/^(?:[a-z0-9-]+\.)+neon\.tech$/u.test(domain.join(".")) || pooled !== (endpoint !== direct)) return false;
    const params = url.searchParams;
    if (params.get("sslmode") !== "require" || params.get("sslaccept") !== "strict") return false;
    for (const [key, value] of params) {
      if (params.getAll(key).length !== 1) return false;
      if (key === "sslmode" || key === "sslaccept" || (key === "schema" && value === "public")) continue;
      if (pooled && key === "pgbouncer" && value === "true") continue;
      if (!tuning.has(key) || !/^[0-9]+$/u.test(value)) return false;
    }
    return stagingDatabaseIdentity(binding) === production;
  } catch {
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length === 3 && matchesProductionBinding(process.argv[2], process.env)) {
    console.log("Offline connection settings match. Server identity, privileges and recovery still require verification.");
  } else {
    console.error("Private database settings did not match the approved target and roles.");
    process.exitCode = 1;
  }
}
