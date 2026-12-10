import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { recoverObjects } from "../../scripts/object-storage-recovery";

const snapshot = "0192c8a8-d876-7c11-a6b0-805cfab98e5a";
const primaryBucket = "recovery-primary";
const backupBucket = "recovery-backup";
const restoreBucket = "recovery-restore";
const prefix = `alvillas-backup:${backupBucket}/snapshots/${snapshot}`;
const source = `alvillas-primary:${primaryBucket}`;
const objects = `${prefix}/objects`;
const destination = `alvillas-restore:${restoreBucket}`;
const capture = { count: 3, bytes: 587 };
const verified = {
  ...capture, snapshot, primaryBucket, version: 1,
  startedAt: "2026-12-04T12:00:00.000Z", verifiedAt: "2026-12-04T12:01:00.000Z",
};

describe("Object storage recovery", () => {
  it("publishes a private receipt after verifying a new snapshot", async () => {
    const run = vi.fn(async ([command, path]: string[]) => {
      if (command === "size") return JSON.stringify(path === prefix ? { count: 0, bytes: 0 } : capture);
      if (command === "copyto") expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ ...capture, snapshot });
      return "";
    });

    await expect(recoverObjects({ mode: "backup", snapshot, primaryBucket, backupBucket }, run))
      .resolves.toMatchObject({ ...capture, snapshot });
    expect(run).toHaveBeenNthCalledWith(3, ["copy", source, objects, "--immutable", "--metadata"]);
    expect(run).toHaveBeenNthCalledWith(4, ["check", source, objects, "--download"]);
    expect(run).toHaveBeenLastCalledWith(["copyto", expect.any(String), `${prefix}/verified.json`, "--immutable"]);
  });

  it("leaves a failed copy check without a receipt", async () => {
    const run = vi.fn(([command, path]: string[]) => {
      if (command === "size") return Promise.resolve(JSON.stringify(path === prefix ? { count: 0, bytes: 0 } : capture));
      if (command === "check") return Promise.reject(new Error("Byte mismatch"));
      return Promise.resolve("");
    });

    await expect(recoverObjects({ mode: "backup", snapshot, primaryBucket, backupBucket }, run)).rejects.toThrow("Byte mismatch");
    expect(run.mock.calls.map(([args]) => args[0])).toEqual(["size", "size", "copy", "check"]);
  });

  it("rejects primary or occupied restore targets before writing", async () => {
    const run = vi.fn(([command]: string[]) => Promise.resolve(JSON.stringify(command === "cat" ? verified : capture)));
    const options = { mode: "restore" as const, snapshot, primaryBucket, backupBucket };

    await expect(recoverObjects({ ...options, restoreBucket: primaryBucket }, run)).rejects.toThrow("isolated bucket");
    expect(run).not.toHaveBeenCalled();
    await expect(recoverObjects({ ...options, restoreBucket }, run)).rejects.toThrow("must be empty");
    expect(run.mock.calls.map(([args]) => args[0])).toEqual(["cat", "size", "size"]);
  });

  it("restores a complete receipt to an empty target and compares downloaded bytes", async () => {
    let copied = false;
    const run = vi.fn(([command, path]: string[]) => {
      if (command === "cat") return Promise.resolve(JSON.stringify(verified));
      if (command === "size") return Promise.resolve(JSON.stringify(path === destination && !copied ? { count: 0, bytes: 0 } : capture));
      if (command === "copy") copied = true;
      return Promise.resolve("");
    });

    const restored = await recoverObjects({ mode: "restore", snapshot, primaryBucket, backupBucket, restoreBucket }, run);
    expect(restored).toMatchObject(verified);
    expect("restoredAt" in restored && typeof restored.restoredAt).toBe("string");
    expect(run).toHaveBeenNthCalledWith(4, ["copy", objects, destination, "--immutable", "--metadata"]);
    expect(run).toHaveBeenNthCalledWith(5, ["check", objects, destination, "--download"]);
  });
});
