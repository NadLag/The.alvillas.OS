import console from "node:console";
import { readFileSync } from "node:fs";
import process from "node:process";
import { parseArgs } from "node:util";
import { mobileJavaScriptBytes, mobileLocales, mobileWebVitalLimits, publicHomepageSamples, requireAllLocales } from "../check-public-performance.mjs";
import guestProfile from "./guest-mobile-profile.json" with { type: "json" };

const readReport = (path) => JSON.parse(readFileSync(path, "utf8"));

function localeFor(path) {
  const [locale] = path.split("/").filter(Boolean);
  if (!mobileLocales.includes(locale)) throw new Error("Expected an EN, FR or AR route");
  return locale;
}

function websiteSamples(reports, interactionReport, expectedRevision, deployment) {
  if (interactionReport.source !== expectedRevision || interactionReport.formFactor !== "mobile") {
    throw new Error("Website interactions must identify the requested mobile release");
  }

  const homepages = publicHomepageSamples(reports);
  const samples = homepages.map(({ scores, largestPaint, layoutShift, failedCategories, mobile, locale, scriptBytes }) => {
    if (!mobile) throw new Error("Expected a successful mobile Lighthouse measurement");
    const interactions = interactionReport.interactions?.filter((entry) => entry.locale === locale);
    if (!interactions?.length || interactions.some((entry) => !Number.isSafeInteger(entry.count) || entry.count < 1 ||
        !Number.isFinite(entry.inpUpperBoundMs) || entry.inpUpperBoundMs < 0)) {
      throw new Error(`Missing browser interaction evidence for ${locale}`);
    }
    return {
      locale,
      LCP: largestPaint,
      INP: Math.max(...interactions.map((entry) => entry.inpUpperBoundMs)),
      CLS: layoutShift,
      scriptBytes,
      lighthouse: scores,
      failedCategories
    };
  });
  if (deployment || interactionReport.deploymentId !== undefined) {
    if (!deployment || interactionReport.deploymentId !== deployment ||
        interactionReport.origin !== "https://the-alvillas-os-staging.vercel.app" ||
        homepages.some(row => row.origin !== interactionReport.origin) ||
        Object.entries(guestProfile).some(([key, value]) => interactionReport.profile?.[key] !== value)) {
      throw new Error("Pass --deployment with matching mobile Website staging measurements");
    }
    // The mobile browser and Lighthouse each have to pass. A fast navigation cannot erase a slow one.
    for (const row of interactionReport.interactions) {
      const { locale, count, metrics, initialNextJavaScript } = row;
      if (!mobileLocales.includes(locale) || !Number.isSafeInteger(count) || count < 3 ||
          !Number.isFinite(row.responseStartMs) || row.responseStartMs <= 0 ||
          row.width !== guestProfile.width || row.overflow !== false || row.direction !== (locale === "ar" ? "rtl" : "ltr") ||
          !Number.isSafeInteger(initialNextJavaScript?.requests) || initialNextJavaScript.requests < 1 ||
          !Number.isFinite(metrics?.LCP) || metrics.LCP <= 0 || metrics.INP !== row.inpUpperBoundMs) {
        throw new Error("Missing complete Website browser evidence");
      }
      samples.push({ locale, LCP: metrics.LCP, INP: metrics.INP, CLS: metrics.CLS,
        scriptBytes: initialNextJavaScript.transferBytes, responseStartMs: row.responseStartMs });
    }
  }
  return samples;
}

function guestSamples(reports, expectedRevision, deployment) {
  return reports.flatMap((report) => {
    if (report.applicationRevision !== expectedRevision || !Array.isArray(report.samples) || !report.samples.length) {
      throw new Error("Guest Hub measurements must identify the requested release");
    }
    const locale = localeFor(report.route);
    if (report.route !== `/${locale}/guest`) throw new Error("Expected the original Guest Hub entry route");
    if (deployment || report.evidenceType === "synthetic-staging-chromium") {
      if (!deployment || report.evidenceType !== "synthetic-staging-chromium" || report.deploymentId !== deployment ||
          Object.entries(guestProfile).some(([key, expected]) => report.profile?.[key] !== expected)) {
        throw new Error("Pass --deployment with matching mobile staging measurements for every locale");
      }
    }
    return report.samples.map((sample) => {
      if (sample.initialStatus !== 200 || sample.refreshStatus !== 200 ||
          !Number.isSafeInteger(sample.initialNextJavaScript?.requests) || sample.initialNextJavaScript.requests < 1) {
        throw new Error(`Missing successful native Guest Hub browser evidence for ${locale}`);
      }
      if (deployment && (sample.width !== guestProfile.width || sample.overflow !== false ||
          sample.direction !== (locale === "ar" ? "rtl" : "ltr") ||
          !Number.isFinite(sample.stayHomeVisibleMs) || sample.stayHomeVisibleMs <= 0)) {
        throw new Error(`Missing authenticated mobile Guest Hub layout for ${locale}`);
      }
      return {
        locale,
        LCP: sample.metrics?.LCP,
        INP: sample.metrics?.INP,
        CLS: sample.metrics?.CLS,
        scriptBytes: sample.initialNextJavaScript.transferBytes
      };
    });
  });
}

const { values: options, positionals: files } = parseArgs({
  allowPositionals: true,
  options: {
    surface: { type: "string" },
    revision: { type: "string" },
    deployment: { type: "string" },
    "javascript-budget-bytes": { type: "string" },
    "website-interactions": { type: "string" }
  }
});
const { surface, revision } = options;
const javascriptBudget = Number(options["javascript-budget-bytes"]);
if (!["website", "guest"].includes(surface) || !/^[a-f0-9]{40}$/u.test(revision ?? "") ||
    !Number.isSafeInteger(javascriptBudget) || javascriptBudget < 1 || javascriptBudget > mobileJavaScriptBytes || files.length === 0) {
  throw new Error(`Pass a surface, the exact revision, a budget of 1 to ${mobileJavaScriptBytes} bytes and the mobile reports`);
}
if (surface === "website" && !options["website-interactions"]) throw new Error("Pass the verified Website interaction receipt");
if (options.deployment !== undefined && !/^dpl_[a-zA-Z0-9]+$/u.test(options.deployment)) {
  throw new Error("Pass a valid staging deployment ID");
}

const reports = files.map(readReport);
const samples = requireAllLocales(surface === "website"
  ? websiteSamples(reports, readReport(options["website-interactions"]), revision, options.deployment)
  : guestSamples(reports, revision, options.deployment));

for (const { failedCategories = [], ...sample } of samples) {
  const failed = Object.entries(mobileWebVitalLimits)
    .filter(([key, limit]) => !Number.isFinite(sample[key]) || sample[key] < 0 || sample[key] >= limit)
    .map(([key]) => key);
  failed.push(...failedCategories.map(category => `Lighthouse ${category}`));
  if (!Number.isSafeInteger(sample.scriptBytes) || sample.scriptBytes < 1 || sample.scriptBytes > javascriptBudget) {
    failed.push("initial JavaScript transfer");
  }
  console.log(JSON.stringify({ surface, revision, ...sample, failed }));
  if (failed.length) process.exitCode = 1;
}
