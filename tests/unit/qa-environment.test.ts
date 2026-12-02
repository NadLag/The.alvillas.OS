import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { assertQaIsolation, qaAcceptanceTarget, qaRuntimeEnv } from "@/platform/env/qa";

const qa: NodeJS.ProcessEnv = {
  NODE_ENV: "production",
  VERCEL_ENV: "preview",
  VERCEL_TARGET_ENV: qaAcceptanceTarget,
  VERCEL_URL: "alvillas-qa.example.vercel.app",
  DATABASE_URL: "postgresql://alvillas_qa_runtime@ep-qa-pooler.example.com/acceptance?sslmode=require",
  ALVILLAS_QA_DATABASE_IDENTITY: createHash("sha256").update("ep-qa.example.com/acceptance").digest("hex"),
  RESERVATION_ADAPTER_MODE: "none"
};

describe("QA deployment isolation", () => {
  it("accepts only the configured Preview database and derives the deployment origin", () => {
    expect(() => assertQaIsolation(qa)).not.toThrow();
    expect(qaRuntimeEnv(qa).APP_URL).toBe("https://alvillas-qa.example.vercel.app");
    expect(() => assertQaIsolation({ ...qa, VERCEL_ENV: "production" })).toThrow("Preview target");
    expect(() => assertQaIsolation({ ...qa, DATABASE_URL: qa.DATABASE_URL?.replace("ep-qa", "ep-stage") })).toThrow("database identity");
    expect(() => assertQaIsolation({ ...qa, DATABASE_URL: qa.DATABASE_URL?.replace("alvillas_qa_runtime", "owner") })).toThrow("runtime role");
  });

  it("rejects inherited integrations, database owner credentials and shared storage", () => {
    expect(() => assertQaIsolation({ ...qa, INNGEST_SIGNING_KEY: "external" })).toThrow("outbound");
    expect(() => assertQaIsolation({ ...qa, RESERVATION_ADAPTER_MODE: "ical" })).toThrow("outbound");
    expect(() => assertQaIsolation({ ...qa, QA_BOOTSTRAP_DATABASE_URL: "owner" })).toThrow("owner credentials");
    expect(() => assertQaIsolation({ ...qa, R2_BUCKET: "existing-staging" })).toThrow("dedicated bucket");
    expect(() => assertQaIsolation({ ...qa, AUTH_URL: "https://staging.example.vercel.app" })).toThrow("own protected deployment origin");
  });

  it("requires complete credentials for the exact QA receipt bucket", () => {
    const bucket = "alvillas-os-qa-acceptance";
    const storage = { ...qa, R2_ACCOUNT_ID: "test-account", R2_ACCESS_KEY_ID: "test-access", R2_SECRET_ACCESS_KEY: "test-secret",
      R2_BUCKET: bucket, ALVILLAS_QA_STORAGE_BUCKET: bucket };
    expect(() => assertQaIsolation(storage)).not.toThrow();
    expect(() => assertQaIsolation({ ...qa, ALVILLAS_QA_STORAGE_BUCKET: bucket })).toThrow("dedicated bucket");
    expect(() => assertQaIsolation({ ...storage, R2_SECRET_ACCESS_KEY: undefined })).toThrow("dedicated bucket");
    const wrongBucket = "alvillas-os-qa-other";
    expect(() => assertQaIsolation({ ...storage, R2_BUCKET: wrongBucket, ALVILLAS_QA_STORAGE_BUCKET: wrongBucket })).toThrow("dedicated bucket");
  });
});
