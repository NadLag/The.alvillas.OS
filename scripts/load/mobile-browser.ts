import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import type { BrowserContext, Page } from "@playwright/test";
import { z } from "zod";
import { serviceName } from "@/platform/health/service-info";
import profile from "./guest-mobile-profile.json" with { type: "json" };

export const origin = "https://the-alvillas-os-staging.vercel.app";
export const locales = ["en", "fr", "ar"] as const;
export const releaseSchema = z.object({
  revision: z.string().regex(/^[0-9a-f]{40}$/u),
  deploymentId: z.string().regex(/^dpl_[a-zA-Z0-9]+$/u)
});
export type Release = z.infer<typeof releaseSchema>;
export { profile };
export type Vitals = { LCP: number | null; INP: number | null; CLS: number | null };

export async function requireRelease(context: BrowserContext, release: Release) {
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

export async function mobileObserver() {
  const bundle = await readFile(createRequire(import.meta.url).resolve("next/dist/compiled/web-vitals"), "utf8");
  const bundleSha256 = createHash("sha256").update(bundle).digest("hex");
  const observer = `(() => {
    const module = { exports: {} }, __dirname = "";
    ${bundle}
    const metrics = window.__mobileVitals = { LCP: null, INP: null, CLS: null };
    const remember = ({name, value}) => { metrics[name] = value; };
    module.exports.onLCP(remember, {reportAllChanges: true});
    module.exports.onCLS(remember, {reportAllChanges: true});
    module.exports.onINP(remember, {reportAllChanges: true, durationThreshold: 16});
  })();`;
  return { observer, bundleSha256 };
}

export async function throttleMobile(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: profile.latencyMs,
    downloadThroughput: profile.downKbps * 125, uploadThroughput: profile.upKbps * 125, connectionType: "cellular4g" });
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.cpuSlowdown });
}

export async function initialMobilePage(page: Page) {
  return page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const scripts = performance.getEntriesByType("resource").filter((entry): entry is PerformanceResourceTiming => {
      const url = new URL(entry.name);
      return entry instanceof PerformanceResourceTiming && url.origin === location.origin &&
        (url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/guest-view/")) &&
        url.pathname.endsWith(".js");
    });
    if (!scripts.length || scripts.some(entry => !Number.isSafeInteger(entry.transferSize) || entry.transferSize < 1)) {
      throw new Error("Missing initial JavaScript transfer evidence");
    }
    return { visibleMs: performance.now(), width: innerWidth, overflow: document.documentElement.scrollWidth > innerWidth,
      direction: document.documentElement.dir, initialNextJavaScript: { requests: scripts.length,
        transferBytes: scripts.reduce((total, entry) => total + entry.transferSize, 0) } };
  });
}
