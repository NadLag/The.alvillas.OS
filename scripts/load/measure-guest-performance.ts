import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import type { Browser, BrowserContext, Response } from "@playwright/test";
import { z } from "zod";
import { guestHubIdSchema, guestHubPublicViewSchema, guestHubTokenTextSchema } from "@/modules/guest-hub/domain/guest-hub-contract";
import { guestHubCapabilityCookie } from "@/modules/guest-hub/domain/guest-hub-cookie";
import { serviceName } from "@/platform/health/service-info";
import profile from "./guest-mobile-profile.json" with { type: "json" };

const origin = "https://the-alvillas-os-staging.vercel.app";
const locales = ["en", "fr", "ar"] as const;
const releaseSchema = z.object({
  revision: z.string().regex(/^[0-9a-f]{40}$/u),
  deploymentId: z.string().regex(/^dpl_[a-zA-Z0-9]+$/u)
});
type Release = z.infer<typeof releaseSchema>;
type Capability = { id: string; token: string };
type Vitals = { LCP: number | null; INP: number | null; CLS: number | null };

async function requireRelease(context: BrowserContext, release: Release) {
  const options = { maxRedirects: 0, timeout: 20000 };
  const [version, readiness] = await Promise.all([
    context.request.get("/api/version", options), context.request.get("/api/readiness", options)
  ]);
  const expected = z.object({
    service: z.literal(serviceName), version: z.literal(release.revision), environment: z.literal("preview"),
    commitRef: z.literal("main"), deploymentId: z.literal(release.deploymentId)
  });
  const ready = z.object({ status: z.literal("ready"), service: expected });
  if (readiness.status() !== 200 || version.status() !== 200 || !expected.safeParse(await version.json()).success ||
      !ready.safeParse(await readiness.json()).success) {
    throw new Error("Staging release mismatch");
  }
}

async function requireVisit(response: Response, id: string) {
  const cache = response.headers()["cache-control"]?.split(",").map(value => value.trim().toLowerCase());
  if (response.status() !== 200 || !cache?.includes("private") || !cache.includes("no-store")) {
    throw new Error("Guest visit was not verified");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const body: unknown = await Promise.race([response.json(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Guest response timeout")), 45000);
    })]);
    const parsed = guestHubPublicViewSchema.safeParse(body);
    if (!parsed.success || parsed.data.id !== id) throw new Error("Guest visit was not verified");
  } finally {
    clearTimeout(timer);
  }
}

// The caller owns the reviewed synthetic capability and revokes it in its cleanup block.
// Never pass Office cookies into a Guest context or include private URLs in returned evidence.
export async function measureStagedGuestHub(browser: Browser, release: Release, capability: Capability) {
  if (!releaseSchema.safeParse(release).success || !guestHubIdSchema.safeParse(capability.id).success ||
      !guestHubTokenTextSchema.safeParse(capability.token).success) throw new Error("Invalid Guest measurement input");
  const bundle = await readFile(createRequire(import.meta.url).resolve("next/dist/compiled/web-vitals"), "utf8");
  const bundleSha256 = createHash("sha256").update(bundle).digest("hex");
  const observer = `(() => {
    const module = { exports: {} }, __dirname = "";
    ${bundle}
    const metrics = window.__guestVitals = { LCP: null, INP: null, CLS: null };
    const remember = ({name, value}) => { metrics[name] = value; };
    module.exports.onLCP(remember, {reportAllChanges: true});
    module.exports.onCLS(remember, {reportAllChanges: true});
    module.exports.onINP(remember, {reportAllChanges: true, durationThreshold: 16});
  })();`;
  const cookie = guestHubCapabilityCookie(capability.id, { APP_URL: origin, NODE_ENV: "production" });
  const reports = [];
  for (const locale of locales) {
    const route = `/${locale}/guest`;
    const context = await browser.newContext({ baseURL: origin, viewport: { width: profile.width, height: profile.height },
      isMobile: true, hasTouch: true, deviceScaleFactor: 2, serviceWorkers: "block", locale });
    let phase = "release verification";
    try {
      await requireRelease(context, release);
      await context.addInitScript({ content: observer });
      const page = await context.newPage();
      page.setDefaultTimeout(45000);
      const cdp = await context.newCDPSession(page);
      await cdp.send("Network.enable");
      await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: profile.latencyMs,
        downloadThroughput: profile.downKbps * 125, uploadThroughput: profile.upKbps * 125, connectionType: "cellular4g" });
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.cpuSlowdown });
      const visit = (path: string) => page.waitForResponse(response =>
        response.url() === origin + path && response.request().method() === "POST");
      phase = "initial visit";
      const [initial, navigation] = await Promise.all([
        visit("/api/guest-hub/visit"), page.goto(route + "#" + capability.token, { waitUntil: "domcontentloaded" })
      ]);
      if (navigation?.status() !== 200) throw new Error("Unexpected Guest navigation");
      await requireVisit(initial, capability.id);
      const home = page.getByTestId("guest-stay-home");
      await home.waitFor({ state: "visible" });
      if (page.url() !== origin + route + "/" + capability.id ||
          !(await context.cookies()).some(value => value.name === cookie.name && value.path === cookie.path &&
            value.httpOnly && value.secure && value.sameSite === "Strict")) throw new Error("Guest cookie was not verified");
      phase = "mobile rendering";
      const initialPage = await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        const scripts = performance.getEntriesByType("resource").filter((entry): entry is PerformanceResourceTiming => {
          const url = new URL(entry.name);
          return entry instanceof PerformanceResourceTiming && url.origin === location.origin &&
            url.pathname.startsWith("/_next/static/") && url.pathname.endsWith(".js");
        });
        if (!scripts.length || scripts.some(entry => !Number.isSafeInteger(entry.transferSize) || entry.transferSize < 1)) {
          throw new Error("Missing initial JavaScript transfer evidence");
        }
        return { stayHomeVisibleMs: performance.now(), width: innerWidth, overflow: document.documentElement.scrollWidth > innerWidth,
          direction: document.documentElement.dir, initialNextJavaScript: { requests: scripts.length,
            transferBytes: scripts.reduce((total, entry) => total + entry.transferSize, 0) } };
      });
      if (initialPage.width !== profile.width || initialPage.overflow || initialPage.direction !== (locale === "ar" ? "rtl" : "ltr")) {
        throw new Error("Guest layout mismatch");
      }
      phase = "authenticated refresh";
      const [refresh] = await Promise.all([visit(cookie.path + "/visit"), home.getByTestId("guest-access-refresh").tap()]);
      await requireVisit(refresh, capability.id);
      await home.waitFor({ state: "visible" });
      await page.waitForFunction(() => {
        const metrics = (window as Window & { __guestVitals?: Vitals }).__guestVitals;
        return metrics && Object.values(metrics).every(value => Number.isFinite(value));
      });
      const metrics = await page.evaluate(() => {
        const current = (window as Window & { __guestVitals?: Vitals }).__guestVitals;
        if (!current) throw new Error("Guest metrics unavailable");
        const { LCP, INP, CLS } = current;
        return { LCP, INP, CLS };
      });
      phase = "final release verification";
      await requireRelease(context, release);
      reports.push({ evidenceType: "synthetic-staging-chromium", applicationRevision: release.revision,
        deploymentId: release.deploymentId, browserVersion: browser.version(), bundleSha256, profile, route,
        samples: [{ initialStatus: initial.status(), refreshStatus: refresh.status(), ...initialPage, metrics }] });
    } catch {
      // Browser errors can contain the navigation fragment or the private link identifier.
      throw new Error(`Guest Hub measurement failed during ${phase} (${locale})`);
    } finally {
      await context.close();
    }
  }
  return reports;
}
