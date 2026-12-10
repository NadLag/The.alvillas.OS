import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { PrismaClient } from "@prisma/client";
import { chromium } from "@playwright/test";
import { z } from "zod";
import { withTenant } from "@/platform/db/tenant";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";
import { issueGuestHubLink, reviewGuestHubIssue } from "@/modules/guest-hub/application/guest-hub-service";
import { nativeGuestHubFixture } from "../integration/support/guest-hub-fixture";
import { provisionIntegrationRole } from "../integration/support/database-role";

const require = createRequire(import.meta.url);
const vitalVersion = "5.1.0";
const vitalBundleSha256 = "8890ec954757ea8e4801f49958afb76e2b8837c47fec5b16598fc20cbd49c220";
const versionSchema = z.object({ version: z.string() });
const vitalSchema = z.enum(["LCP", "INP", "CLS"]);
const metricSampleSchema = z.object({ name: vitalSchema, value: z.number().finite() });
const vitalReadbackSchema = z.partialRecord(vitalSchema, z.number().finite());
const input = z.object({
  origin: z.url(), database: z.url(), locale: z.enum(["en", "fr", "ar"]),
  revision: z.string().regex(/^[a-f0-9]{40}$/u), bundlePath: z.string().min(1), output: z.string().min(1)
}).parse({
  origin: process.env.APP_URL, database: process.env.TEST_DATABASE_URL, locale: process.env.PRF_LOCALE,
  revision: process.env.PRF_APPLICATION_REVISION, bundlePath: process.env.PRF_WEB_VITALS_BUNDLE,
  output: process.env.PRF_OUTPUT
});
const origin = new URL(input.origin);
const database = new URL(input.database);
const loopback = (url: URL) => ["localhost", "127.0.0.1"].includes(url.hostname);
if (!loopback(origin) || !["http:", "https:"].includes(origin.protocol) || origin.username || origin.password ||
    !loopback(database) || database.protocol !== "postgresql:" || database.pathname !== "/alvillas_automation_prf03_guest") {
  throw Error("Owned local Guest Hub performance fixture required");
}
const versionResponse = await fetch(new URL("/api/version", origin), { redirect: "error", signal: AbortSignal.timeout(10_000) });
if (!versionResponse.ok || versionSchema.parse(await versionResponse.json()).version !== input.revision) {
  throw Error("The loopback application must serve the requested performance revision");
}
const admin = new PrismaClient({ datasourceUrl: database.toString() });
const { pathname } = database;
const restricted = new URL(database);
restricted.username = restricted.password = "alvillas_ops_tests";
const db = new PrismaClient({ datasourceUrl: restricted.toString() });

type Vital = z.infer<typeof vitalSchema>;
const thresholds = { LCP: 2500, INP: 200, CLS: 0.1 };
const profile = { width: 412, height: 823, deviceScaleFactor: 1.75, latencyMs: 150, downKbps: 1600, upKbps: 750, cpuSlowdown: 4 };
let token = "";

try {
  await provisionIntegrationRole(admin, "alvillas_ops_tests");
  await admin.organization.upsert({ where: { id: bootstrapOrganizationId }, update: {},
    create: { id: bootstrapOrganizationId, name: "Synthetic Guest Hub performance organization" } });
  const actor = await withTenant(admin, bootstrapOrganizationId, async tx => {
    const person = await tx.person.create({ data: { organizationId: bootstrapOrganizationId, displayName: "Synthetic Guest Hub operator" } });
    const account = await tx.userAccount.create({ data: { organizationId: bootstrapOrganizationId, personId: person.id } });
    return { organizationId: bootstrapOrganizationId, personId: person.id, accountId: account.id, guestLocale: input.locale };
  });
  const fixture = await nativeGuestHubFixture(admin, db, {}, actor);
  const requested = { reservationId: fixture.reservation.id };
  const review = await reviewGuestHubIssue(fixture.ctx, requested, { db });
  const link = await issueGuestHubLink(fixture.ctx, { ...requested, idempotencyKey: randomUUID(), reviewFingerprint: review.reviewFingerprint,
    reason: "Measure the original native Guest Hub on an isolated synthetic reservation" }, { db });
  if (!link.token) throw Error("A native guest capability was not issued");
  token = link.token;

  const bundle = await readFile(input.bundlePath, "utf8");
  if (createHash("sha256").update(bundle).digest("hex") !== vitalBundleSha256) throw Error("The pinned browser Web Vitals bundle differs");
  const observer = `(() => {
    ${bundle}
    const observed = window.__prfLabObserved = {};
    const send = ({ name, value }) => { observed[name] = value; void window.__prfLabMetric({ name, value }); };
    webVitals.onLCP(send, { reportAllChanges: true });
    webVitals.onCLS(send, { reportAllChanges: true });
    webVitals.onINP(send, { reportAllChanges: true, durationThreshold: 16 });
  })();`;

  const browser = await chromium.launch();
  try {
    const samples = [];
    for (let run = 1; run <= 3; run++) {
      const context = await browser.newContext({ viewport: { width: profile.width, height: profile.height }, deviceScaleFactor: profile.deviceScaleFactor,
        isMobile: true, hasTouch: true, locale: input.locale, userAgent: "Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36" });
      try {
        const observed: Partial<Record<Vital, number>> = {};
        await context.exposeBinding("__prfLabMetric", (_source, sample: unknown) => {
          const parsed = metricSampleSchema.safeParse(sample);
          if (parsed.success) observed[parsed.data.name] = parsed.data.value;
        });
        await context.addInitScript({ content: observer });
        const page = await context.newPage();
        const tools = await context.newCDPSession(page);
        await tools.send("Network.enable");
        await tools.send("Network.emulateNetworkConditions", { offline: false, latency: profile.latencyMs, downloadThroughput: profile.downKbps * 1000 / 8,
          uploadThroughput: profile.upKbps * 1000 / 8, connectionType: "cellular4g" });
        await tools.send("Emulation.setCPUThrottlingRate", { rate: profile.cpuSlowdown });
        const initialVisit = page.waitForResponse(response => new URL(response.url()).pathname === "/api/guest-hub/visit" && response.request().method() === "POST");
        const navigation = await page.goto(new URL(`/${input.locale}/guest#${token}`, origin).toString(), { waitUntil: "domcontentloaded" });
        const initialStatus = (await initialVisit).status();
        if (navigation?.status() !== 200 || initialStatus !== 200) throw Error("Native Guest Hub navigation returned " + navigation?.status() + "/" + initialStatus);
        if (!await page.evaluate(() => Reflect.has(window, "__prfLabObserved"))) throw Error("The pinned browser metric observer did not initialize");
        const home = page.getByTestId("guest-stay-home");
        await home.waitFor({ state: "visible" });
        const { stayHomeVisibleMs, initialNextJavaScript, initialVisitTiming } = await page.evaluate(() => {
          const stayHomeVisibleMs = performance.now();
          const navigation = performance.getEntriesByType("navigation").find(entry => entry instanceof PerformanceNavigationTiming);
          const resources = performance.getEntriesByType("resource").filter((entry): entry is PerformanceResourceTiming =>
            entry instanceof PerformanceResourceTiming && new URL(entry.name).origin === location.origin);
          const visit = resources.find(entry => new URL(entry.name).pathname === "/api/guest-hub/visit");
          if (!navigation || !visit) throw Error("Native Guest Hub startup timing is unavailable");
          const scripts = resources.filter(entry => {
            const path = new URL(entry.name).pathname;
            return path.startsWith("/_next/static/") && path.endsWith(".js");
          });
          return { stayHomeVisibleMs, initialVisitTiming: {
            htmlFirstByteMs: navigation.responseStart,
            beforeVisitRequestMs: visit.requestStart - navigation.responseEnd,
            visitFirstByteMs: visit.responseStart - visit.requestStart,
            visitDownloadMs: visit.responseEnd - visit.responseStart,
            afterVisitResponseMs: stayHomeVisibleMs - visit.responseEnd
          }, initialNextJavaScript: { requests: scripts.length,
            transferBytes: scripts.reduce((sum, entry) => sum + entry.transferSize, 0), encodedBodyBytes: scripts.reduce((sum, entry) => sum + entry.encodedBodySize, 0) } };
        });
        const refresh = page.waitForResponse(response => new URL(response.url()).pathname === "/api/guest-hub/links/" + link.id + "/visit" && response.request().method() === "POST");
        await page.getByTestId("guest-access-refresh").tap();
        const refreshStatus = (await refresh).status();
        if (refreshStatus !== 200) throw Error("Native Guest Hub Refresh visit returned " + refreshStatus);
        await home.waitFor({ state: "visible" });
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const readback = await page.evaluate((): unknown => Reflect.get(window, "__prfLabObserved"));
        Object.assign(observed, vitalReadbackSchema.parse(readback));
        await page.goto("about:blank");
        const metrics = { LCP: observed.LCP ?? null, INP: observed.INP ?? null, CLS: observed.CLS ?? null };
        samples.push({ run, initialStatus, refreshStatus, stayHomeVisibleMs, initialNextJavaScript, initialVisitTiming, metrics,
          thresholdChecks: Object.fromEntries(Object.entries(metrics).map(([name, value]) => [name, value === null ? null : value < thresholds[name as Vital]])) });
      } finally {
        await context.close();
      }
    }
    const report = { evidenceType: "synthetic-local-chromium", productionFieldPercentile: null, applicationRevision: input.revision,
      buildId: process.env.PRF_BUILD_ID, browserVersion: browser.version(), nextVersion: versionSchema.parse(require("next/package.json")).version, postgresFixture: pathname,
      route: `/${input.locale}/guest`, scenario: "Fresh browser context, native link and first guest home, then one guest Refresh interaction", fixtureMedia: "Guest Hub photo placeholder",
      profile, thresholds, webVitalsLibrary: { version: vitalVersion, bundleSha256: vitalBundleSha256 }, samples };
    await writeFile(input.output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
  }
} catch (error) {
  const message = String(error).replaceAll(input.database, "[fixture database]");
  console.error(token ? message.replaceAll(token, "[redacted]") : message);
  process.exitCode = 1;
} finally {
  await db.$disconnect();
  await admin.$disconnect();
}
