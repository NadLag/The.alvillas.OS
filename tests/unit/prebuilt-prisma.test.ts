import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const verifier = fileURLToPath(new URL("../../scripts/ci/verify-prebuilt-prisma.mjs", import.meta.url));
const client = "node_modules/.prisma/client";
const engine = `${client}/libquery_engine-rhel-openssl-3.0.x.so.node`;
const schema = `${client}/schema.prisma`;
const index = `${client}/index.js`;
const routes = ["api/readiness", "api/inngest", "api/auth/[...nextauth]"];

describe("Vercel prebuilt Prisma verification", () => {
  let root: string;
  const bundle = (route: string) => `.vercel/output/functions/${route}.func`;
  const write = (name: string, content: string) => {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  const manifest = (route: string, filePathMap: Record<string, string>) =>
    write(`${bundle(route)}/.vc-config.json`, JSON.stringify({ filePathMap }));
  const verify = () => spawnSync(process.execPath, [verifier], { cwd: root, encoding: "utf8" });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "alvillas-prebuilt-prisma-"));
    write(engine, "generated engine");
    write(schema, "generated schema");
    for (const route of routes) manifest(route, { [schema]: schema, [engine]: engine });
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("verifies project-relative manifest references and files embedded in a function", () => {
    manifest("api/inngest", {});
    write(`${bundle("api/inngest")}/${schema}`, "generated schema");
    write(`${bundle("api/inngest")}/${engine}`, "generated engine");
    const result = verify();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("3 packaged Prisma clients");
  });

  it("requires an engine entry for every function with a generated Prisma client", () => {
    manifest("reports", { [schema]: schema });
    const result = verify();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Missing Prisma schema or the generated Vercel engine in reports.func");
  });

  it("fails if the engine reference has different contents or points outside the build", () => {
    write("wrong.node", "different engine");
    manifest("api/inngest", { [schema]: schema, [engine]: "wrong.node" });
    expect(verify().status).toBe(1);
    manifest("api/inngest", { [schema]: schema, [engine]: "../outside.node" });
    expect(verify().stderr).toContain("Invalid filePathMap entry");
  });

  it("requires the Prisma client in the readiness, jobs and authentication routes", () => {
    for (const route of routes) {
      manifest(route, {});
      expect(verify().stderr).toContain(`The ${route} function has no verified Prisma client`);
      manifest(route, { [schema]: schema, [engine]: engine });
    }
    manifest("reports", { [index]: index, [engine]: engine });
    expect(verify().stderr).toContain("Missing Prisma schema or the generated Vercel engine in reports.func");
  });
});
