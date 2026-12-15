import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { bucketName, rclone, recoverObjects, size } from "./object-storage-recovery";

const bytes = z.number().int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const receiptSchema = z.object({
  version: z.literal(1), snapshot: z.uuid(), source: digest, primaryBucket: bucketName,
  databaseStartedAt: z.iso.datetime(), objectsStartedAt: z.iso.datetime(), verifiedAt: z.iso.datetime(),
  databaseBytes: bytes, databaseSha256: digest, objects: bytes, objectBytes: bytes
}).strict();
type Pair = z.infer<typeof receiptSchema>;
const configuration = z.object({
  ALVILLAS_STORAGE_PRIMARY_BUCKET: bucketName, ALVILLAS_STORAGE_BACKUP_BUCKET: bucketName,
  ALVILLAS_BACKUP_SOURCE: digest, ALVILLAS_BACKUP_MAX_BYTES: z.coerce.number().int().positive(),
  ALVILLAS_BACKUP_MAX_AGE_SECONDS: z.coerce.number().int().positive().max(900),
  RCLONE_CONFIG: z.string().min(1)
});
type Settings = z.infer<typeof configuration>;

// A protected copy of the schedule lives outside the bucket. Expired holds
// need a decision by the custodian. They never authorize deletion here.
const retentionPolicy = z.object({
  version: z.literal(1), source: digest, primaryBucket: bucketName,
  copies: z.array(z.object({
    snapshot: z.uuid(), receiptSha256: digest,
    retainUntil: z.union([z.iso.datetime(), z.literal("hold")])
  }).strict()).min(1)
}).strict();

export function retentionChecks(value: unknown, settings: Settings, now: number) {
  const policy = retentionPolicy.parse(value);
  if (policy.source !== settings.ALVILLAS_BACKUP_SOURCE || policy.primaryBucket !== settings.ALVILLAS_STORAGE_PRIMARY_BUCKET ||
      new Set(policy.copies.map(copy => copy.snapshot.toLowerCase())).size !== policy.copies.length) {
    throw new Error("Unexpected retention scope");
  }
  return policy.copies.map(copy => ({
    ...copy, reviewDue: copy.retainUntil !== "hold" && Date.parse(copy.retainUntil) <= now
  }));
}

export function verifyPair(value: unknown, settings: Settings, snapshot: string, now: number) {
  const pair = receiptSchema.parse(value);
  const start = Date.parse(pair.databaseStartedAt);
  const second = Date.parse(pair.objectsStartedAt);
  const end = Date.parse(pair.verifiedAt);
  if (pair.source !== settings.ALVILLAS_BACKUP_SOURCE || pair.primaryBucket !== settings.ALVILLAS_STORAGE_PRIMARY_BUCKET ||
      pair.snapshot !== snapshot || !(start <= second && second <= end && end <= now)) throw new Error("Unexpected pair");
  return { pair, ageMs: now - start, fresh: now - start <= settings.ALVILLAS_BACKUP_MAX_AGE_SECONDS * 1000 };
}

// Reserve for the encrypted files, block tags and receipts. Keep a separate
// allowance for other accounts, other buckets, in-flight writes and operations.
export function checkSpace(used: number, files: number, payload: number, limit: number) {
  const total = used + payload;
  const required = total + Math.ceil(total / 65536) * 16 + files * 48 + 32768;
  if (![used, files, payload, required, limit].every(n => Number.isSafeInteger(n) && n >= 0) ||
      required > limit) throw new Error("Insufficient reserved storage");
  return limit - required;
}

async function sha256(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function pg(command: "pg_dump" | "pg_restore" | "createdb", args: string[]) {
  const result = spawnSync(command, ["--no-password", ...args], {
    windowsHide: true, stdio: "ignore", timeout: 30 * 60_000
  });
  if (result.status !== 0) throw new Error(command + " failed");
}

function validateSource(settings: Settings) {
  const { PGHOST: host, PGPORT: port, PGDATABASE: db, PGUSER: user, PGSSLMODE: tls } = process.env;
  if (!host || !/^[a-z0-9.-]+$/u.test(host) || !port || !/^\d{1,5}$/u.test(port) ||
      !db || !/^[a-zA-Z0-9_-]+$/u.test(db) || !user || host.includes("-pooler.") ||
      (host !== "127.0.0.1" && tls !== "verify-full") ||
      createHash("sha256").update([host, port, db].join("/")).digest("hex") !== settings.ALVILLAS_BACKUP_SOURCE) {
    throw new Error("Unexpected database");
  }
}

async function capture(settings: Settings, scratch: string, snapshot: string, prefix: string, used: { bytes: number; count: number }) {
  validateSource(settings);
  const primaryBucket = settings.ALVILLAS_STORAGE_PRIMARY_BUCKET;
  const backupBucket = settings.ALVILLAS_STORAGE_BACKUP_BUCKET;
  const source = "alvillas-primary:" + primaryBucket;
  const before = await size(source, rclone);
  if (!before.count || !before.bytes) throw new Error("No private objects");
  const dump = join(scratch, "database.dump");
  const databaseStartedAt = new Date().toISOString();
  pg("pg_dump", ["--format=custom", "--file", dump]);
  pg("pg_restore", ["--list", dump]);
  const databaseBytes = (await stat(dump)).size;
  const databaseSha256 = await sha256(dump);
  checkSpace(used.bytes, used.count + before.count + 3, before.bytes + databaseBytes, settings.ALVILLAS_BACKUP_MAX_BYTES);
  // Filesystem-backed crypt remotes require the directory to exist before
  // the empty-prefix check. Object stores can treat this as a no-op.
  await rclone(["mkdir", prefix]);
  const objects = await recoverObjects({ mode: "backup", primaryBucket, backupBucket, snapshot });
  if (objects.bytes !== before.bytes || objects.count !== before.count) throw new Error("Source changed");
  await rclone(["copyto", dump, prefix + "/database.dump", "--immutable"]);
  const copy = join(scratch, "download.dump");
  await rclone(["copyto", prefix + "/database.dump", copy, "--immutable"]);
  if (await sha256(copy) !== databaseSha256) throw new Error("Database copy changed");
  const pair = receiptSchema.parse({
    version: 1, source: settings.ALVILLAS_BACKUP_SOURCE, primaryBucket, snapshot,
    databaseStartedAt, objectsStartedAt: objects.startedAt, verifiedAt: new Date().toISOString(),
    databaseBytes, databaseSha256, objects: objects.count, objectBytes: objects.bytes
  });
  const manifest = join(scratch, "pair.json");
  await writeFile(manifest, JSON.stringify(pair), { mode: 0o600, flag: "wx" });
  await rclone(["copyto", manifest, prefix + "/pair.json", "--immutable"]);
}

async function restore(pair: Pair, settings: Settings, scratch: string, prefix: string) {
  // Create a fresh isolated local target every time. Never connect to an
  // existing business database to execute the archive.
  if (process.env.PGHOST !== "127.0.0.1" || process.env.PGDATABASE !== "postgres" ||
      !/^\d{1,5}$/u.test(process.env.PGPORT ?? "") || !process.env.PGUSER) throw new Error("Local drill only");
  const restoreBucket = bucketName.parse(process.env.ALVILLAS_STORAGE_RESTORE_BUCKET);
  const copy = join(scratch, "download.dump");
  await rclone(["copyto", prefix + "/database.dump", copy, "--immutable"]);
  if ((await stat(copy)).size !== pair.databaseBytes || await sha256(copy) !== pair.databaseSha256) throw new Error("Corrupt dump");
  const result = await recoverObjects({ mode: "restore", snapshot: pair.snapshot, primaryBucket: pair.primaryBucket,
    backupBucket: settings.ALVILLAS_STORAGE_BACKUP_BUCKET, restoreBucket });
  if (result.startedAt !== pair.objectsStartedAt || result.count !== pair.objects || result.bytes !== pair.objectBytes) {
    throw new Error("Objects do not match pair");
  }
  const database = "alvillas_recovery_" + randomUUID().replaceAll("-", "");
  pg("createdb", ["--template=template0", database]);
  pg("pg_restore", ["--single-transaction", "--exit-on-error", "--dbname", database, copy]);
  return database;
}

async function inspectSnapshot(root: string, snapshot: string, settings: Settings, pinnedDigest?: string) {
  const prefix = root + "/snapshots/" + snapshot;
  const receipt = await rclone(["cat", prefix + "/pair.json", "--count", "8193"]);
  const receiptSha256 = createHash("sha256").update(receipt).digest("hex");
  if (pinnedDigest && receiptSha256 !== pinnedDigest) throw new Error("Changed receipt");
  const { pair } = verifyPair(JSON.parse(receipt) as unknown, settings, snapshot, Date.now());
  const objects = await size(prefix + "/objects", rclone);
  const db = await size(prefix + "/database.dump", rclone);
  if (objects.count !== pair.objects || objects.bytes !== pair.objectBytes ||
      db.count !== 1 || db.bytes !== pair.databaseBytes) throw new Error("Incomplete capture");
  return { pair, receiptSha256 };
}

async function main() {
  const [mode, argument, ...extra] = process.argv.slice(2);
  const state = process.env.ALVILLAS_BACKUP_STATE;
  if (state && !isAbsolute(state)) throw new Error("Absolute state path required");
  const id = mode === "monitor" && !argument && state ? (await readFile(state, "utf8")).trim() : argument;
  if (!["capture", "monitor", "restore", "retention"].includes(mode) || extra.length ||
      (mode === "capture" || mode === "retention" ? id !== undefined : !id) ||
      process.env.PGSERVICE || process.env.PGHOSTADDR || process.env.PGOPTIONS ||
      Object.keys(process.env).some(key => key.toUpperCase().startsWith("RCLONE_CONFIG_") && key !== "RCLONE_CONFIG_PASS")) throw new Error("Invalid execution environment");
  const settings = configuration.parse(process.env);
  if (settings.ALVILLAS_STORAGE_PRIMARY_BUCKET === settings.ALVILLAS_STORAGE_BACKUP_BUCKET) throw new Error("Separate buckets required");
  const remotes = z.array(z.object({ name: z.string(), type: z.string() })).parse(JSON.parse(await rclone(["listremotes", "--json"])));
  if (!remotes.some(remote => remote.name === "alvillas-backup" && remote.type === "crypt")) throw new Error("Encrypted remote required");
  const snapshot = z.uuid().parse(id ?? randomUUID());
  const root = "alvillas-backup:" + settings.ALVILLAS_STORAGE_BACKUP_BUCKET;
  if (mode === "retention") {
    const file = process.env.ALVILLAS_BACKUP_RETENTION_FILE;
    if (!file || !isAbsolute(file)) throw new Error("Protected retention policy required");
    const checks = retentionChecks(JSON.parse(await readFile(file, "utf8")) as unknown, settings, Date.now());
    for (const copy of checks) await inspectSnapshot(root, copy.snapshot, settings, copy.receiptSha256);
    const reviewDue = checks.filter(check => check.reviewDue).length;
    console.log(JSON.stringify({ mode, verified: checks.length, reviewDue }));
    if (reviewDue) process.exitCode = 1;
    return;
  }
  const prefix = root + "/snapshots/" + snapshot;
  const scratch = await mkdtemp(join(tmpdir(), "alvillas-pair-"));
  const started = Date.now();
  try {
    const usage = await size(root, rclone);
    if (mode === "capture") await capture(settings, scratch, snapshot, prefix, usage);
    const { pair, receiptSha256 } = await inspectSnapshot(root, snapshot, settings);
    const database = mode === "restore" ? await restore(pair, settings, scratch, prefix) : undefined;
    const total = mode === "capture" ? await size(root, rclone) : usage;
    const withinBudget = total.bytes + Math.ceil(total.bytes / 65536) * 16 + total.count * 48 <= settings.ALVILLAS_BACKUP_MAX_BYTES;
    const { ageMs, fresh } = verifyPair(pair, settings, snapshot, Date.now());
    if (mode === "capture" && state && fresh && withinBudget) {
      const next = state + "." + snapshot;
      await writeFile(next, snapshot, { mode: 0o600, flag: "wx" });
      await rename(next, state);
    }
    console.log(JSON.stringify({ mode, snapshot, receiptSha256, ageMs, fresh, database, objects: pair.objects,
      databaseBytes: pair.databaseBytes, objectBytes: pair.objectBytes, storedPayloadBytes: total.bytes,
      withinBudget, elapsedMs: Date.now() - started }));
    if (mode !== "restore" && (!fresh || !withinBudget)) process.exitCode = 1;
  } finally {
    for (const name of ["pair.json", "database.dump", "download.dump"]) await rm(join(scratch, name), { force: true });
    await rmdir(scratch);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch(() => {
    console.error("Paired recovery failed. Inspect protected database, storage, snapshot and quota controls.");
    process.exitCode = 2;
  });
}
