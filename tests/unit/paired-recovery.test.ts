import { describe, expect, it } from "vitest";
import { checkSpace, retentionChecks, verifyPair } from "../../scripts/paired-recovery";

const origin = Date.parse("2026-12-15T00:00:00Z");
const snapshot = "0192c8a8-d876-7c11-a6b0-805cfab98e5a";
const settings = {
  ALVILLAS_STORAGE_PRIMARY_BUCKET: "primary-qa", ALVILLAS_STORAGE_BACKUP_BUCKET: "recovery-qa",
  ALVILLAS_BACKUP_SOURCE: "1".repeat(64), ALVILLAS_BACKUP_MAX_BYTES: 500000,
  ALVILLAS_BACKUP_MAX_AGE_SECONDS: 900, RCLONE_CONFIG: "fixture"
};
const pair = {
  version: 1, snapshot, source: settings.ALVILLAS_BACKUP_SOURCE, primaryBucket: "primary-qa",
  databaseStartedAt: new Date(origin).toISOString(), objectsStartedAt: new Date(origin + 1000).toISOString(),
  verifiedAt: new Date(origin + 9000).toISOString(), objects: 3, databaseBytes: 420, objectBytes: 600,
  databaseSha256: "a".repeat(64)
};

describe("F-DRC-02/03/04 paired capture", () => {
  it("retains holds and signals the exact review time without expiring any protected pair", () => {
    const copy = { snapshot, receiptSha256: "d".repeat(64), retainUntil: new Date(origin).toISOString() };
    const hold = { ...copy, snapshot: "0192c8a8-d876-7c11-a6b0-805cfab98e5b", retainUntil: "hold" };
    const policy = { version: 1, source: pair.source, primaryBucket: pair.primaryBucket, copies: [copy, hold] };
    expect(retentionChecks(policy, settings, origin - 1).map(row => row.reviewDue)).toEqual([false, false]);
    expect(retentionChecks(policy, settings, origin)).toEqual([{ ...copy, reviewDue: true }, { ...hold, reviewDue: false }]);
    for (const change of [
      { source: "e".repeat(64) }, { primaryBucket: "foreign" }, { copies: [] }, { copies: [copy, copy] },
      { copies: [{ ...copy, receiptSha256: "" }] }, { copies: [{ ...copy, retainUntil: "never" }] }
    ]) expect(() => retentionChecks({ ...policy, ...change }, settings, origin)).toThrow();
  });

  it("measures the age from the earlier capture and allows an older pair only for historical recovery", () => {
    expect(verifyPair(pair, settings, snapshot, origin + 900000).fresh).toBe(true);
    expect(verifyPair(pair, settings, snapshot, origin + 900001)).toMatchObject({ fresh: false, ageMs: 900001 });
  });

  it("rejects an incomplete, foreign, reversed or future receipt", () => {
    for (const change of [
      { source: "2".repeat(64) }, { snapshot: "0192c8a8-d876-7c11-a6b0-805cfab98e5b" }, { primaryBucket: "foreign" },
      { objects: 0 }, { databaseBytes: -1 }, { databaseSha256: "unknown" }, { objectBytes: 0 },
      { objectsStartedAt: new Date(origin - 1).toISOString() }, { verifiedAt: new Date(origin + 20000).toISOString() }
    ]) expect(() => verifyPair({ ...pair, ...change }, settings, snapshot, origin + 10000)).toThrow();
  });

  it("reserves room for encrypted copies, file framing and verification receipts before upload", () => {
    expect(checkSpace(15000, 10, 3000, 100000)).toBeGreaterThan(0);
    expect(() => checkSpace(15000, 10, 3000, 18000)).toThrow();
    expect(() => checkSpace(15000, 1000, 3000, 90000)).toThrow();
    expect(() => checkSpace(-1, 1, 1, 100000)).toThrow();
    expect(() => checkSpace(Number.MAX_SAFE_INTEGER, 1, 1, Number.MAX_SAFE_INTEGER)).toThrow();
  });
});
