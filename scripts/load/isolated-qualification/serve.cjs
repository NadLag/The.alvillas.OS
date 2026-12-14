// All instances share one production build, one session authority and one loopback port.
// No proxy, response cache, database replicas or changes to the workload.
const cluster = require("node:cluster");
const os = require("node:os");
const { resolve } = require("node:path");
const fs = require("node:fs");
const assert = require("node:assert/strict");
assert.equal(process.env.NODE_ENV, "production");
assert.equal(process.env.APP_URL, "http://localhost:55515");
assert.equal(process.env.PGHOST, "127.0.0.1");
assert.equal(process.env.PGPORT, "55550");
assert.equal(process.env.PGDATABASE, "alvillas_load_hosted_qa_dec11");
assert.equal(cluster.isPrimary, true);
const cpus = os.availableParallelism();
// The four-CPU runner averaged more than one CPU per application process under the full
// profile. Keep the process count below the CPU count on this host.
const size = cpus >= 4 ? 3 : 2;
const pids = new Set();
const started = new Set();
const target = process.argv[2];
assert.equal(target, resolve(process.env.RUNNER_TEMP, "alvillas-capacity-evidence/worker-counts.json"));
let closing = false;
function close(code) {
  if (closing) return;
  closing = true;
  process.exitCode = code;
  for (const worker of Object.values(cluster.workers)) worker?.process.kill("SIGTERM");
  setTimeout(() => {
    for (const worker of Object.values(cluster.workers)) worker?.process.kill("SIGKILL");
  }, 8000).unref();
}
process.on("SIGTERM", () => close(0));
process.on("SIGINT", () => close(0));
cluster.on("exit", () => { if (!closing) close(1); });
cluster.on("listening", (worker, address) => {
  if (address.address !== "127.0.0.1" || address.port !== 55515) return close(1);
  started.add(worker.id);
  if (started.size === size) {
    fs.writeFileSync(resolve(process.env.RUNNER_TEMP, "app-workers.txt"), [...pids].join("\n")+"\n", { flag: "wx" });
    fs.writeFileSync(target, JSON.stringify({ availableCpus: cpus, processes: size }), { flag: "wx" });
  }
});
cluster.schedulingPolicy = cluster.SCHED_RR;
cluster.setupPrimary({ execArgv:["--require",resolve(__dirname,"replicas.cjs")], exec: resolve("node_modules/next/dist/bin/next"), args: ["start", "-H", "127.0.0.1", "-p", "55515"] });
for (let i = 0; i < size; i++) pids.add(cluster.fork().process.pid);
