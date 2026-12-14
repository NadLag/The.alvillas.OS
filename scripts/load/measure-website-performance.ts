import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { chromium, expect, type Browser } from "@playwright/test";
import { z } from "zod";
import {
  initialMobilePage, locales, mobileObserver, origin, profile, releaseSchema, requireRelease, throttleMobile,
  type Release, type Vitals
} from "./mobile-browser";

type MeasuredWindow = Window & { __mobileVitals?: Vitals };
type InteractionTiming = Performance & { interactionCount?: number };

const measurement = z.object({
  count: z.number().int().min(3),
  metrics: z.object({ LCP: z.number().positive(), INP: z.number().nonnegative(), CLS: z.number().nonnegative() }),
  responseStartMs: z.number().positive(),
  requestStartMs: z.number().nonnegative(),
  connectMs: z.number().nonnegative()
});

export async function measureStagedWebsite(browser: Browser, release: Release) {
  releaseSchema.parse(release);
  const { observer, bundleSha256 } = await mobileObserver();
  const interactions = [];
  for (const locale of locales) {
    const context = await browser.newContext({ baseURL: origin, viewport: { width: profile.width, height: profile.height },
      isMobile: true, hasTouch: true, deviceScaleFactor: 2, serviceWorkers: "block", locale,
      extraHTTPHeaders: { DNT: "1", "Sec-GPC": "1" } });
    try {
      await requireRelease(context, release);
      await context.route("**/*", route => {
        const request = route.request();
        return request.method() === "GET" && new URL(request.url()).origin === origin ? route.continue() : route.abort();
      });
      await context.addInitScript({ content: observer });
      const page = await context.newPage();
      await throttleMobile(page);
      const path = "/" + locale;
      const response = await page.goto(path, { timeout: 45000, waitUntil: "load" });
      if (response?.status() !== 200 || page.url() !== origin + path) throw new Error("Unexpected homepage navigation");
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      const initial = await initialMobilePage(page);
      if (initial.width !== profile.width || initial.overflow || initial.direction !== (locale === "ar" ? "rtl" : "ltr")) {
        throw new Error("Homepage layout mismatch");
      }
      await page.keyboard.press("Tab");
      await expect(page.getByRole("link").and(page.locator(":focus"))).toHaveAttribute("href", "#website-main");
      await page.keyboard.press("Enter");
      const main = page.getByRole("main");
      await expect(main).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(main.locator(":focus")).toHaveCount(1);

      // Wait for Event Timing delivery. A missing observer reading is never a zero latency interaction.
      await page.waitForFunction(() => {
        const metrics = (window as MeasuredWindow).__mobileVitals;
        return ((performance as InteractionTiming).interactionCount ?? 0) >= 3 &&
          metrics && [metrics.LCP, metrics.INP, metrics.CLS].every(Number.isFinite);
      }, undefined, { timeout: 15000 });
      const reading = measurement.parse(await page.evaluate(() => {
        const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
        return {
          count: (performance as InteractionTiming).interactionCount,
          metrics: (window as MeasuredWindow).__mobileVitals,
          responseStartMs: navigation.responseStart,
          requestStartMs: navigation.requestStart,
          connectMs: navigation.connectEnd - navigation.connectStart
        };
      }));
      const cache = z.enum(["MISS", "HIT", "STALE", "BYPASS", "PRERENDER", "REVALIDATED", "UNKNOWN"])
        .catch("UNKNOWN").parse(response.headers()["x-vercel-cache"]);
      await requireRelease(context, release);
      interactions.push({ locale, ...initial, ...reading, cache, inpUpperBoundMs: reading.metrics.INP });
    } finally {
      await context.close();
    }
  }
  return { source: release.revision, deploymentId: release.deploymentId, origin, profile, formFactor: "mobile",
    browserVersion: browser.version(), bundleSha256, checkedAt: new Date().toISOString(), interactions };
}

async function main() {
  const { values } = parseArgs({ options: {
    revision: { type: "string" }, deployment: { type: "string" }, output: { type: "string" }
  } });
  const release = releaseSchema.parse({ revision: values.revision, deploymentId: values.deployment });
  if (!values.output) throw new Error("Pass a new receipt path with --output");
  const browser = await chromium.launch();
  try {
    const receipt = await measureStagedWebsite(browser, release);
    await writeFile(values.output, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
