import console from "node:console";
import process from "node:process";
import { readFileSync } from "node:fs";
import { pathToFileURL, URL } from "node:url";
import mobileProfile from "./load/guest-mobile-profile.json" with { type: "json" };

// One second of the configured mobile downlink, in decimal kilobits per second.
export const mobileJavaScriptBytes = mobileProfile.downKbps * 1000 / 8;
export const mobileLocales = ["en", "fr", "ar"];

export function requireAllLocales(samples) {
  for (const locale of mobileLocales) {
    if (!samples.some((sample) => sample.locale === locale)) throw new Error(`Missing ${locale} measurement`);
  }
  return samples;
}

export const mobileWebVitalLimits = { LCP: 2500, INP: 200, CLS: 0.1 };

export function readPublicPerformance(report) {
  const url = new URL(report.finalDisplayedUrl);
  const locale = mobileLocales.find((value) => url.pathname === "/" + value);
  if (!locale) throw new Error("Expected a localized public homepage");
  const scripts = report.audits?.["network-requests"]?.details?.items?.filter((entry) => {
    const asset = new URL(entry.url, url);
    return asset.origin === url.origin && asset.pathname.startsWith("/_next/static/") && asset.pathname.endsWith(".js");
  });
  if (!scripts?.length || scripts.some((entry) => entry.statusCode !== 200 ||
      !Number.isSafeInteger(entry.transferSize) || entry.transferSize < 1)) {
    throw new Error(`Missing initial JavaScript transfer evidence for ${locale}`);
  }
  const scriptBytes = scripts.reduce((total, entry) => total + entry.transferSize, 0);
  const scores = Object.fromEntries(["performance", "accessibility", "seo"].map(category => [
    category, report.categories?.[category]?.score
  ]));
  const largestPaint = report.audits?.["largest-contentful-paint"]?.numericValue;
  const layoutShift = report.audits?.["cumulative-layout-shift"]?.numericValue;
  const failedCategories = Object.entries(scores)
    .filter(([, score]) => !Number.isFinite(score) || score < 0.9 || score > 1)
    .map(([category]) => category);
  return { origin: url.origin, locale, scriptBytes, scores, largestPaint, layoutShift, failedCategories,
    mobile: !report.runtimeError && report.configSettings?.formFactor === "mobile" };
}

export function publicHomepageSamples(reports) {
  const samples = requireAllLocales(reports.map(readPublicPerformance));
  if (new Set(samples.map((entry) => entry.origin)).size !== 1) throw new Error("Expected a single website origin");
  return samples;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const reports = process.argv.slice(2);
  if (reports.length === 0) {
    console.error("Pass a Lighthouse mobile JSON report for each public homepage locale.");
    process.exit(1);
  }
  const samples = publicHomepageSamples(reports.map((file) => JSON.parse(readFileSync(file, "utf8"))));
  for (const { origin, locale, scores, largestPaint, layoutShift, failedCategories, scriptBytes, mobile } of samples) {
    console.log(JSON.stringify({ url: origin + "/" + locale, scores, largestPaint, layoutShift, scriptBytes }));
    if (!mobile || failedCategories.length || scriptBytes > mobileJavaScriptBytes ||
      !Number.isFinite(largestPaint) || largestPaint < 0 || largestPaint >= mobileWebVitalLimits.LCP ||
      !Number.isFinite(layoutShift) || layoutShift < 0 || layoutShift >= mobileWebVitalLimits.CLS) {
      process.exitCode = 1;
    }
  }
}
