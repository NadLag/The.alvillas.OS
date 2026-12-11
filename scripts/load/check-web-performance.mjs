import console from "node:console";
import { readFileSync } from "node:fs";
import process from "node:process";
import { URL } from "node:url";
import { parseArgs } from "node:util";

const limits = { LCP: 2500, INP: 200, CLS: 0.1 };
const locales = ["en", "fr", "ar"];
const lighthouseCategories = ["performance", "accessibility", "seo"];
const readReport = (path) => JSON.parse(readFileSync(path, "utf8"));

function localeFor(path) {
  const [locale] = path.split("/").filter(Boolean);
  if (!locales.includes(locale)) throw new Error("Expected an EN, FR or AR route");
  return locale;
}

function requireAllLocales(samples) {
  for (const locale of locales) {
    if (!samples.some((sample) => sample.locale === locale)) throw new Error(`Missing ${locale} measurement`);
  }
  return samples;
}

function websiteSamples(reports, interactionReport, expectedRevision) {
  if (interactionReport.source !== expectedRevision || interactionReport.formFactor !== "mobile") {
    throw new Error("Website interactions must identify the requested mobile release");
  }

  return reports.map((report) => {
    if (report.runtimeError || report.configSettings?.formFactor !== "mobile") {
      throw new Error("Expected a successful mobile Lighthouse measurement");
    }
    const url = new URL(report.finalDisplayedUrl);
    const locale = localeFor(url.pathname);
    const interaction = interactionReport.interactions?.find((entry) => entry.locale === locale);
    const networkRequests = report.audits?.["network-requests"]?.details?.items;
    if (!Array.isArray(networkRequests) || !Number.isSafeInteger(interaction?.count) || interaction.count < 1) {
      throw new Error(`Missing browser interaction or request evidence for ${locale}`);
    }
    const scripts = networkRequests.filter((entry) => {
      const asset = new URL(entry.url, url);
      return asset.origin === url.origin && asset.pathname.startsWith("/_next/static/") && asset.pathname.endsWith(".js");
    });
    if (!scripts.length || scripts.some((script) => !Number.isSafeInteger(script.transferSize) || script.transferSize < 0)) {
      throw new Error(`Missing initial JavaScript transfer evidence for ${locale}`);
    }
    return {
      locale,
      LCP: report.audits?.["largest-contentful-paint"]?.numericValue,
      INP: interaction.inpUpperBoundMs,
      CLS: report.audits?.["cumulative-layout-shift"]?.numericValue,
      scriptBytes: scripts.reduce((total, entry) => total + entry.transferSize, 0),
      lighthouse: Object.fromEntries(lighthouseCategories.map(category => [category, report.categories?.[category]?.score]))
    };
  });
}

function guestSamples(reports, expectedRevision) {
  return reports.flatMap((report) => {
    if (report.applicationRevision !== expectedRevision || !Array.isArray(report.samples) || !report.samples.length) {
      throw new Error("Guest Hub measurements must identify the requested release");
    }
    const locale = localeFor(report.route);
    return report.samples.map((sample) => {
      if (sample.initialStatus !== 200 || sample.refreshStatus !== 200 || !(sample.initialNextJavaScript?.requests > 0)) {
        throw new Error(`Missing successful native Guest Hub browser evidence for ${locale}`);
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
    "javascript-budget-bytes": { type: "string" },
    "website-interactions": { type: "string" }
  }
});
const { surface, revision } = options;
const javascriptBudget = Number(options["javascript-budget-bytes"]);
if (!["website", "guest"].includes(surface) || !/^[a-f0-9]{40}$/u.test(revision ?? "") ||
    !Number.isSafeInteger(javascriptBudget) || javascriptBudget < 1 || files.length === 0) {
  throw new Error("Pass a surface, the exact revision, a positive transfer-byte budget and the mobile reports");
}
if (surface === "website" && !options["website-interactions"]) throw new Error("Pass the verified Website interaction receipt");

const reports = files.map(readReport);
const samples = requireAllLocales(surface === "website"
  ? websiteSamples(reports, readReport(options["website-interactions"]), revision)
  : guestSamples(reports, revision));

for (const sample of samples) {
  const failed = Object.entries(limits)
    .filter(([key, limit]) => !Number.isFinite(sample[key]) || sample[key] < 0 || sample[key] >= limit)
    .map(([key]) => key);
  for (const [category, score] of Object.entries(sample.lighthouse ?? {})) {
    if (!Number.isFinite(score) || score < 0.9 || score > 1) failed.push(`Lighthouse ${category}`);
  }
  if (!Number.isSafeInteger(sample.scriptBytes) || sample.scriptBytes < 1 || sample.scriptBytes > javascriptBudget) {
    failed.push("initial JavaScript transfer");
  }
  console.log(JSON.stringify({ surface, revision, ...sample, failed }));
  if (failed.length) process.exitCode = 1;
}
