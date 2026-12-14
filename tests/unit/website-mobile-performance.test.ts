import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "@playwright/test";
import { describe, expect, it, vi } from "vitest";
import { measureStagedWebsite } from "../../scripts/load/measure-website-performance";
import { origin as staging, profile } from "../../scripts/load/mobile-browser";

const revision = "c".repeat(40);
const locales = ["en", "fr", "ar"];
const origin = "https://website.example";
const deploymentId = "dpl_TestRevision";
const interactions = locales.map(locale => ({ locale, count: 2, inpUpperBoundMs: 199 }));

function home(locale: string, host = origin) {
  return {
    finalDisplayedUrl: host + "/" + locale,
    configSettings: { formFactor: "mobile" },
    categories: { performance: { score: 0.9 }, accessibility: { score: 1 }, seo: { score: 0.92 } },
    audits: {
      "largest-contentful-paint": { numericValue: 2499 },
      "cumulative-layout-shift": { numericValue: 0.09 },
      "network-requests": { details: { items: [
        { url: host + "/_next/static/vendor.js", transferSize: 150000, statusCode: 200 },
        { url: host + "/_next/static/page.js?v=1", transferSize: 50000, statusCode: 200 },
        { url: host + "/_next/static/page.css", transferSize: 12000, statusCode: 200 }
      ] } }
    }
  };
}

function pageScript(row: ReturnType<typeof home>) {
  const script = row.audits["network-requests"].details.items.at(1);
  if (!script) throw new Error("Missing page script");
  return script;
}

function run(reports: ReturnType<typeof home>[], budget?: number, readings = interactions,
  receipt?: { origin: string; profile: typeof profile; deploymentId: string }, deployment?: string) {
  const directory = mkdtempSync(join(tmpdir(), "public-vitals-"));
  try {
    const save = (name: string, value: unknown) => {
      const path = join(directory, name + ".json");
      writeFileSync(path, JSON.stringify(value));
      return path;
    };
    const args = budget === undefined ? ["scripts/check-public-performance.mjs"] : [
      "scripts/load/check-web-performance.mjs", "--surface", "website", "--revision", revision,
      "--javascript-budget-bytes", String(budget), "--website-interactions", save("interactions", {
        source: revision, formFactor: "mobile", interactions: readings, ...receipt
      })
    ];
    if (deployment) args.push("--deployment", deployment);
    return spawnSync(process.execPath, [...args, ...reports.map((value, index) => save(String(index), value))],
      { encoding: "utf8", windowsHide: true });
  } finally {
    rmSync(directory, { recursive: true });
  }
}

describe("mobile website transfer ceiling", () => {
  it("allows exactly one second of the 1600 kbps profile and honours stricter budgets", () => {
    const fr = home("fr");
    const reports = [home("en"), fr, home("ar")];
    for (const result of [run(reports), run(reports, 200000)]) {
      expect(result.status).toBe(0);
      expect(result.stdout.match(/"scriptBytes":200000/gu)).toHaveLength(3);
    }
    expect(run(reports, 199999).status).toBe(1);
    expect(run(reports, 200001).status).toBe(1);
    pageScript(fr).transferSize++;
    expect(run(reports).status).toBe(1);
    expect(run(reports, 200000).stdout).toContain('"failed":["initial JavaScript transfer"]');
  });

  it("requires complete measurements for three homepages on the same origin", () => {
    expect(run([home("fr"), home("en"), home("en")]).status).toBe(1);
    for (const change of [
      (row: ReturnType<typeof home>) => { row.finalDisplayedUrl += "/app"; },
      (row: ReturnType<typeof home>) => {
        row.finalDisplayedUrl = "https://other.example/fr";
        for (const asset of row.audits["network-requests"].details.items) asset.url = asset.url.replace(origin, "https://other.example");
      },
      (row: ReturnType<typeof home>) => { pageScript(row).statusCode = 404; },
      (row: ReturnType<typeof home>) => { pageScript(row).transferSize = 0; },
      (row: ReturnType<typeof home>) => { row.audits["network-requests"].details.items = []; },
      (row: ReturnType<typeof home>) => { row.categories.performance.score = 0.89; }
    ]) {
      const fr = home("fr");
      change(fr);
      expect(run([home("en"), fr, home("ar")], 200000).status).toBe(1);
    }
  });

  it("keeps a second slow website interaction even after a passing first sample", () => {
    const result = run(locales.map(locale => home(locale)), 200000, [...interactions, { locale: "ar", count: 1, inpUpperBoundMs: 200 }]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('"failed":["INP"]');
  });
});


describe("staging mobile website evidence", () => {
  const receipt = { origin: staging, profile, deploymentId };
  const reports = locales.map(locale => home(locale, staging));
  const measurements = () => interactions.map(row => ({
    ...row, count: 3, responseStartMs: 200, width: profile.width, overflow: false,
    direction: row.locale === "ar" ? "rtl" : "ltr", initialNextJavaScript: { requests: 10, transferBytes: 192000 },
    metrics: { LCP: 2200, INP: row.inpUpperBoundMs, CLS: 0 }
  }));

  it("binds the browser, network profile and all Lighthouse origins to the requested deployment", () => {
    const rows = measurements();
    const result = run(reports, 200000, rows, receipt, deploymentId);
    expect(result.status).toBe(0);
    expect(result.stdout.match(/"failed":\[\]/gu)).toHaveLength(6);
    expect(run(reports, 200000, rows, receipt).status).toBe(1);
    expect(run(reports, 200000, rows, receipt, "dpl_Other").status).toBe(1);
    expect(run(locales.map(locale => home(locale)), 200000, rows, receipt, deploymentId).status).toBe(1);
    expect(run(reports, 200000, rows, { ...receipt, profile: { ...profile, cpuSlowdown: 1 } }, deploymentId).status).toBe(1);
  });

  it("retains a slow first response even if every Lighthouse result and subsequent interaction passes", () => {
    const rows = measurements();
    rows.unshift({ ...rows[0], responseStartMs: 2859, metrics: { ...rows[0].metrics, LCP: 4356 } });
    const result = run(reports, 200000, rows, receipt, deploymentId);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('"responseStartMs":2859,"failed":["LCP"]');
  });

  it("rejects incomplete observations and checks each browser budget", () => {
    for (const change of [
      { count: 2 }, { responseStartMs: 0 }, { direction: "ltr" }, { overflow: true }, { width: 1280 },
      { inpUpperBoundMs: 8 }, { initialNextJavaScript: { requests: 1, transferBytes: 200001 } },
      { metrics: { LCP: Number.NaN, INP: 199, CLS: 0 } }, { metrics: { LCP: 1800, INP: 199, CLS: 0.1 } }
    ]) {
      const rows = measurements();
      Object.assign(rows[2], change);
      expect(run(reports, 200000, rows, receipt, deploymentId).status).toBe(1);
    }
  });

  it("rejects a different deployment before navigating and closes the fresh context", async () => {
    const close = vi.fn(), newPage = vi.fn();
    const browser = { newContext: () => ({ close, newPage, request: { get: () => ({
      status: () => 200, json: () => ({ service: "alvillas-os", environment: "preview", commitRef: "main",
        version: revision, deploymentId: "dpl_Different" })
    }) } }) } as unknown as Browser;
    await expect(measureStagedWebsite(browser, { revision, deploymentId })).rejects.toThrow("Staging release mismatch");
    expect(newPage).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });
});
