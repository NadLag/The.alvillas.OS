import { createHash } from "node:crypto";

export const qaAcceptanceTarget = "qa-acceptance";
const qaStorageBucket = "alvillas-os-qa-acceptance";

const outboundCredentials = [
  "RESEND_API_KEY", "RESEND_WEBHOOK_SECRET", "EMAIL_FROM",
  "INNGEST_EVENT_KEY", "INNGEST_SIGNING_KEY", "INNGEST_EVENT_URL", "INNGEST_ENV", "INNGEST_DEV",
  "DOCUMENSO_URL", "DOCUMENSO_API_TOKEN", "DOCUMENSO_WEBHOOK_SECRET",
  "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT", "NEXT_PUBLIC_WHATSAPP_NUMBER",
  "PAYPAL_CLIENT_ID", "PAYPAL_SECRET", "PAYPAL_BASE_URL",
  "SENTRY_DSN", "NEXT_PUBLIC_SENTRY_DSN", "SENTRY_AUTH_TOKEN",
  "PDF_RENDERER_ENDPOINT", "PDF_RENDERER_TOKEN"
] as const;

const storageCredentials = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"] as const;
const extraDatabaseCredentials = [
  "DIRECT_DATABASE_URL", "DATABASE_URL_UNPOOLED", "PGHOST", "PGHOST_UNPOOLED", "PGPASSWORD",
  "POSTGRES_URL", "POSTGRES_URL_NON_POOLING", "POSTGRES_URL_NO_SSL", "POSTGRES_PRISMA_URL", "POSTGRES_PASSWORD"
] as const;

export function isQaAcceptance(source: NodeJS.ProcessEnv = process.env): boolean {
  return source.VERCEL_ENV === "preview" && source.VERCEL_TARGET_ENV === qaAcceptanceTarget;
}

export function qaRuntimeEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!isQaAcceptance(source) || source.APP_URL || !source.VERCEL_URL) return source;
  return { ...source, APP_URL: `https://${source.VERCEL_URL}` };
}

export function assertQaIsolation(source: NodeJS.ProcessEnv = process.env): void {
  if (source.VERCEL_TARGET_ENV !== qaAcceptanceTarget && !source.ALVILLAS_QA_DATABASE_IDENTITY) return;
  if (!isQaAcceptance(source)) throw new Error("QA configuration requires the protected QA Preview target");

  let database: URL;
  try {
    database = new URL(source.DATABASE_URL ?? "");
  } catch {
    throw new Error("QA requires its dedicated database URL");
  }
  const identity = createHash("sha256")
    .update(database.hostname.replace(/-pooler(?=\.)/u, "") + database.pathname)
    .digest("hex");
  if (!["postgresql:", "postgres:"].includes(database.protocol) ||
      database.searchParams.get("sslmode") !== "require" ||
      database.username !== "alvillas_qa_runtime" || identity !== source.ALVILLAS_QA_DATABASE_IDENTITY) {
    throw new Error("QA database identity or runtime role does not match its isolated configuration");
  }
  if (extraDatabaseCredentials.some(key => source[key]) ||
      Object.keys(source).some(key => key.startsWith("QA_BOOTSTRAP_") && source[key])) {
    throw new Error("QA runtime cannot hold migration or database owner credentials");
  }
  if (!source.VERCEL_URL?.endsWith(".vercel.app") ||
      (source.APP_URL && source.APP_URL !== `https://${source.VERCEL_URL}`) ||
      (source.AUTH_URL && source.AUTH_URL !== `https://${source.VERCEL_URL}`)) {
    throw new Error("QA must use its own protected deployment origin");
  }
  if (source.RESERVATION_ADAPTER_MODE !== "none" || outboundCredentials.some(key => source[key])) {
    throw new Error("QA outbound integrations and reservation sync must be disabled");
  }
  if ((source.ALVILLAS_QA_STORAGE_BUCKET || storageCredentials.some(key => source[key])) &&
      (!storageCredentials.every(key => source[key]) ||
       source.R2_BUCKET !== qaStorageBucket || source.ALVILLAS_QA_STORAGE_BUCKET !== qaStorageBucket)) {
    throw new Error("QA storage requires credentials for its dedicated bucket");
  }
}
