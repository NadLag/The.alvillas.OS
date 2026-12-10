import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptBytes, decryptSecret, encryptBytes, encryptSecret } from "@/platform/auth/secret-encryption";

const oldKey = "old:isolated-binary-old-key";
const newKey = "new:isolated-binary-new-key";
const testEnv = (keys: string): NodeJS.ProcessEnv => ({ NODE_ENV: "test", ENCRYPTION_KEYS: keys });
const context = JSON.stringify([
  "staff-document-v1",
  "tenant-a",
  "person-a",
  "object-a",
  "application/pdf",
  5
]);

describe("versioned binary encryption", () => {
  it("round-trips arbitrary bytes with independent nonces and authenticates record context", () => {
    const bytes = Buffer.from([0, 255, 10, 128, 42]);
    const env = testEnv(oldKey);
    const encrypted = encryptBytes(bytes, context, env);
    expect(encryptBytes(bytes, context, env)).not.toEqual(encrypted);
    expect(decryptBytes(encrypted, context, env)).toEqual(bytes);
    for (const field of ["tenant-a", "person-a", "object-a", "application/pdf"])
      expect(() => decryptBytes(encrypted, context.replace(field, "different"), env)).toThrow();
    encrypted[encrypted.length - 1] ^= 1;
    expect(() => decryptBytes(encrypted, context, env)).toThrow();
  });

  it("keeps earlier files readable after rotation while encrypting with the active key", () => {
    const bytes = Buffer.from("private staff document");
    const encrypted = encryptBytes(bytes, context, testEnv(oldKey));
    const rotated = testEnv(`${newKey},${oldKey}`);
    expect(decryptBytes(encrypted, context, rotated)).toEqual(bytes);
    expect(encryptBytes(bytes, context, rotated).subarray(0, 64).toString()).toContain(":new:");
    expect(() => decryptBytes(encrypted, context, testEnv(newKey))).toThrow();
  });

  it.each([
    { encoding: "passphrase", originalSecret: "isolated-session-fixture", originalKey: createHash("sha256").update("isolated-session-fixture").digest() },
    { encoding: "Base64", originalSecret: Buffer.alloc(32, 36).toString("base64"), originalKey: Buffer.alloc(32, 36) }
  ])("retains legacy identity and archive records across session rotation and rollback with $encoding", ({ originalSecret, originalKey }) => {
    const fixture = { NODE_ENV: "test", AUTH_SECRET: originalSecret } as const;
    const retained = `v1:${originalKey.toString("base64")}`;
    const replacement = `v2:${Buffer.alloc(32, 45).toString("base64")}`;
    const rotated = { ...testEnv(`${replacement},${retained}`), AUTH_SECRET: "isolated-replacement-session-fixture" };
    const rollback = { ...rotated, ENCRYPTION_KEYS: `${retained},${replacement}` };
    const note = "fictional identity fixture";
    const bytes = Buffer.from("fictional archive fixture");
    const oldIdentity = encryptSecret(note, fixture);
    const oldArchive = encryptBytes(bytes, context, fixture);
    const newArchive = encryptBytes(bytes, context, rotated);

    expect(oldIdentity.startsWith("v1:")).toBe(true);
    expect(newArchive.subarray(0, 64).toString()).toContain(":v2:");
    for (const env of [rotated, rollback]) {
      expect(decryptSecret(oldIdentity, env)).toBe(note);
      expect(decryptBytes(oldArchive, context, env)).toEqual(bytes);
      expect(decryptBytes(newArchive, context, env)).toEqual(bytes);
    }
    expect(() => decryptSecret(oldIdentity, testEnv(replacement))).toThrow();
    expect(encryptBytes(bytes, context, rollback).subarray(0, 64).toString()).toContain(":v1:");
  });

  it.each([
    Buffer.from("%PDF-plain"),
    Buffer.alloc(1000, 65),
    Buffer.from("alvillas-binary-v1:v1:x:y\n")
  ])("rejects malformed or plaintext storage objects", (bytes) => {
      expect(() => decryptBytes(bytes, context, testEnv(oldKey))).toThrow();
  });
});
