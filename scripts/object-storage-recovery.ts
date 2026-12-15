import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

const objectCount = z.object({
  count: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
export const bucketName = z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
const receipt = objectCount.extend({
  version: z.literal(1),
  snapshot: z.uuid(),
  primaryBucket: bucketName,
  startedAt: z.iso.datetime(),
  verifiedAt: z.iso.datetime(),
});

type Rclone = (args: string[]) => Promise<string>;

export const rclone: Rclone = (args) => new Promise((resolve, reject) => {
  const child = spawn("rclone", [...args, "--s3-no-check-bucket"], {
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
    if (output.length > 8192) child.kill();
  });
  child.on("error", reject);
  child.on("close", (code) => {
    if (code === 0 && output.length <= 8192) resolve(output);
    else reject(new Error(`rclone ${args[0]} failed with exit code ${code ?? "unknown"}`));
  });
});

export async function size(path: string, run: Rclone) {
  return objectCount.parse(JSON.parse(await run(["size", path, "--json"])));
}

function verifyTotals(actual: z.infer<typeof objectCount>, expected: z.infer<typeof objectCount>) {
  if (actual.count !== expected.count || actual.bytes !== expected.bytes) {
    throw new Error("The stored object count or byte count differs from the expected capture.");
  }
}

export async function recoverObjects(
  options: { primaryBucket: string; backupBucket: string } & (
    | { mode: "backup"; snapshot?: string }
    | { mode: "restore"; snapshot: string; restoreBucket: string }
  ),
  run: Rclone = rclone,
) {
  const primaryBucket = bucketName.parse(options.primaryBucket);
  const backupBucket = bucketName.parse(options.backupBucket);
  if (primaryBucket === backupBucket) throw new Error("The backup requires a separate bucket.");
  const snapshot = z.uuid().parse(options.snapshot ?? randomUUID());
  const prefix = `alvillas-backup:${backupBucket}/snapshots/${snapshot}`;
  const objects = `${prefix}/objects`;
  const receiptPath = `${prefix}/verified.json`;

  if (options.mode === "restore") {
    const restoreBucket = bucketName.parse(options.restoreBucket);
    if ([primaryBucket, backupBucket].includes(restoreBucket)) {
      throw new Error("Restore requires an isolated bucket.");
    }
    const destination = `alvillas-restore:${restoreBucket}`;
    const evidence = receipt.parse(JSON.parse(await run(["cat", receiptPath, "--count", "8193"])));
    if (evidence.snapshot !== snapshot || evidence.primaryBucket !== primaryBucket || evidence.count === 0
      || evidence.verifiedAt < evidence.startedAt) {
      throw new Error("The verified snapshot receipt does not match the requested restore.");
    }
    verifyTotals(await size(objects, run), evidence);
    if ((await size(destination, run)).count !== 0) throw new Error("The restore bucket must be empty.");
    await run(["copy", objects, destination, "--immutable", "--metadata"]);
    await run(["check", objects, destination, "--download"]);
    verifyTotals(await size(destination, run), evidence);
    return { ...evidence, restoredAt: new Date().toISOString() };
  }

  const startedAt = new Date().toISOString();
  const source = `alvillas-primary:${primaryBucket}`;
  const expected = await size(source, run);
  if (expected.count === 0) throw new Error("The source bucket has no objects to back up.");
  if ((await size(prefix, run)).count !== 0) throw new Error("The snapshot prefix is already in use.");
  await run(["copy", source, objects, "--immutable", "--metadata"]);
  await run(["check", source, objects, "--download"]);
  verifyTotals(await size(source, run), expected);
  verifyTotals(await size(objects, run), expected);
  const evidence = receipt.parse({
    version: 1, snapshot, primaryBucket, ...expected, startedAt, verifiedAt: new Date().toISOString(),
  });
  const scratch = await mkdtemp(join(tmpdir(), "alvillas-object-backup-"));
  const receiptFile = join(scratch, "verified.json");
  try {
    await writeFile(receiptFile, JSON.stringify(evidence), { flag: "wx", mode: 0o600 });
    await run(["copyto", receiptFile, receiptPath, "--immutable"]);
  } finally {
    await rm(receiptFile, { force: true });
    await rmdir(scratch);
  }
  return evidence;
}

async function main() {
  const [mode, snapshot, ...extra] = process.argv.slice(2);
  const primaryBucket = process.env.ALVILLAS_STORAGE_PRIMARY_BUCKET ?? "";
  const backupBucket = process.env.ALVILLAS_STORAGE_BACKUP_BUCKET ?? "";
  if (extra.length || (mode === "backup" ? snapshot : mode !== "restore" || !snapshot)) {
    throw new Error("Usage: npm run ops:object-storage -- backup | restore <snapshot-id>");
  }
  const evidence = mode === "restore" && snapshot
    ? await recoverObjects({ mode, primaryBucket, backupBucket, snapshot,
      restoreBucket: process.env.ALVILLAS_STORAGE_RESTORE_BUCKET ?? "" })
    : await recoverObjects({ mode: "backup", primaryBucket, backupBucket });
  console.log(JSON.stringify({
    snapshot: evidence.snapshot, count: evidence.count, bytes: evidence.bytes,
    startedAt: evidence.startedAt, verifiedAt: evidence.verifiedAt,
    ...(mode === "restore" && "restoredAt" in evidence ? { restoredAt: evidence.restoredAt } : {}),
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof z.ZodError || error instanceof SyntaxError || !(error instanceof Error)
      ? "Invalid bucket, snapshot, or object-storage evidence."
      : error.message);
    process.exitCode = 1;
  });
}
