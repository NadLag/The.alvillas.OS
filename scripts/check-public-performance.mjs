import console from "node:console";
import process from "node:process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const mobileWebVitalLimits = { LCP: 2500, INP: 200, CLS: 0.1 };

export function readPublicPerformance(report) {
  const scores = Object.fromEntries(["performance", "accessibility", "seo"].map(category => [
    category, report.categories?.[category]?.score
  ]));
  const largestPaint = report.audits?.["largest-contentful-paint"]?.numericValue;
  const layoutShift = report.audits?.["cumulative-layout-shift"]?.numericValue;
  const failedCategories = Object.entries(scores)
    .filter(([, score]) => !Number.isFinite(score) || score < 0.9 || score > 1)
    .map(([category]) => category);
  return { scores, largestPaint, layoutShift, failedCategories,
    mobile: !report.runtimeError && report.configSettings?.formFactor === "mobile" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const reports = process.argv.slice(2);
  if (reports.length === 0) {
    console.error("Pass a Lighthouse mobile JSON report for each public homepage locale.");
    process.exit(1);
  }
  for (const file of reports) {
    const report = JSON.parse(readFileSync(file, "utf8"));
    const { scores, largestPaint, layoutShift, failedCategories, mobile } = readPublicPerformance(report);
    console.log(JSON.stringify({ url: report.finalDisplayedUrl, scores, largestPaint, layoutShift }));
    if (!mobile || failedCategories.length || !Number.isFinite(largestPaint) || largestPaint >= mobileWebVitalLimits.LCP ||
      !Number.isFinite(layoutShift) || layoutShift >= mobileWebVitalLimits.CLS) {
      process.exitCode = 1;
    }
  }
}
