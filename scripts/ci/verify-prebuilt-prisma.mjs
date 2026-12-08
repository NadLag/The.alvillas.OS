import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import process from "node:process";

const client = "node_modules/.prisma/client";
const engine = `${client}/libquery_engine-rhel-openssl-3.0.x.so.node`;
const schema = `${client}/schema.prisma`;
const modules = [`${client}/index.js`, `${client}/default.js`];
const requiredRoutes = ["api/readiness", "api/inngest", "api/auth/[...nextauth]"];
const root = realpathSync(process.cwd());
const functions = join(root, ".vercel/output/functions");
const manifest = ".vc-config.json";

function within(directory, path) {
  const location = relative(directory, path);
  return location !== ".." && !location.startsWith(`..${sep}`) && !isAbsolute(location);
}

const hashes = new Map();
function fileHash(path) {
  const resolved = realpathSync(path);
  if (!within(root, resolved)) throw new Error(`File is outside the build root: ${relative(root, path)}`);
  if (!hashes.has(resolved)) {
    const info = statSync(resolved);
    if (!info.isFile() || info.size === 0) throw new Error(`Missing file contents: ${relative(root, path)}`);
    hashes.set(resolved, createHash("sha256").update(readFileSync(resolved)).digest("hex"));
  }
  return hashes.get(resolved);
}

const generatedEngine = fileHash(join(root, engine));
const clients = new Set();
const manifests = readdirSync(functions, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name === manifest)
  .map(entry => join(entry.parentPath, entry.name));

for (const path of manifests) {
  const bundle = dirname(path);
  const { filePathMap = {} } = JSON.parse(readFileSync(path, "utf8"));
  const includes = file => Object.hasOwn(filePathMap, file) || existsSync(join(bundle, file));
  // Vercel's default prebuilt output stores traced files in filePathMap.
  // Standalone output embeds those same files directly in the function directory.
  const locate = file => {
    if (!Object.hasOwn(filePathMap, file)) return join(bundle, file);
    const reference = filePathMap[file];
    if (typeof reference !== "string" || isAbsolute(reference) || !within(root, resolve(root, reference))) {
      throw new Error(`Invalid filePathMap entry for ${file} in ${relative(functions, bundle)}`);
    }
    return resolve(root, reference);
  };

  if (!includes(schema) && !modules.some(includes)) continue;
  if (!includes(schema) || !includes(engine) || fileHash(locate(engine)) !== generatedEngine) {
    throw new Error(`Missing Prisma schema or the generated Vercel engine in ${relative(functions, bundle)}`);
  }
  fileHash(locate(schema));
  clients.add(realpathSync(path));
}

for (const route of requiredRoutes) {
  const path = join(functions, `${route}.func`, manifest);
  if (!existsSync(path) || !clients.has(realpathSync(path))) {
    throw new Error(`The ${route} function has no verified Prisma client`);
  }
}

process.stdout.write(`Verified the Vercel engine in ${clients.size} packaged Prisma clients\n`);
