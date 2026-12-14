import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "@playwright/test";
import { describe, expect, it, vi } from "vitest";
import { measureStagedGuestHub } from "../../scripts/load/measure-guest-performance";

const revision = "a".repeat(40), deploymentId = "dpl_Test";
function report(locale: string) {
  return { applicationRevision: revision, route: `/${locale}/guest`, evidenceType: "synthetic-staging-chromium", deploymentId,
    profile: { width: 360, height: 800, latencyMs: 150, downKbps: 1600, upKbps: 750, cpuSlowdown: 4 },
    samples: [{ initialStatus: 200, refreshStatus: 200, width: 360, overflow: false,
      direction: locale === "ar" ? "rtl" : "ltr", stayHomeVisibleMs: 2499, initialNextJavaScript: { requests: 3, transferBytes: 45678 },
      metrics: { LCP: 2499, INP: 199, CLS: 0.09 } }] };
}
function check(reports: ReturnType<typeof report>[], hosted = true, budget = "45678") {
  const folder = mkdtempSync(join(tmpdir(), "guest-vitals-"));
  try {
    const files = reports.map((value, index) => {
      const file = join(folder, index + ".json");
      writeFileSync(file, JSON.stringify(value));
      return file;
    });
    return spawnSync(process.execPath, ["scripts/load/check-web-performance.mjs", "--surface", "guest",
      "--revision", revision, "--javascript-budget-bytes", budget, ...(hosted ? ["--deployment", deploymentId] : []), ...files],
    { encoding: "utf8", windowsHide: true });
  } finally {
    rmSync(folder, { recursive: true });
  }
}

describe("mobile Guest Hub performance", () => {
  it("requires one deployment across EN, FR and AR and keeps isolated evidence separate", () => {
    const reports = ["en", "fr", "ar"].map(report);
    expect(check(reports).status).toBe(0);
    expect(check(reports, false).status).toBe(1);
    expect(check(reports.slice(1)).status).toBe(1);
    const isolated = reports.map(row => ({ ...row, evidenceType: "synthetic-local-chromium", deploymentId: "" }));
    expect(check(isolated, false).status).toBe(0);
    expect(check(isolated).status).toBe(1);
    reports[1].deploymentId = "dpl_Different";
    expect(check(reports).status).toBe(1);
  });
  it("rejects a raised transfer ceiling and counts the entire initial download", () => {
    const reports = ["en", "fr", "ar"].map(report);
    const ar = reports.find(row => row.route === "/ar/guest")?.samples.at(0);
    if (!ar) throw new Error("Missing Arabic sample");
    ar.initialNextJavaScript.transferBytes = 200000;
    expect(check(reports, true, "200000").status).toBe(0);
    ar.initialNextJavaScript.transferBytes++;
    expect(check(reports, true, "200000").status).toBe(1);
    expect(check(reports, true, "200001").status).toBe(1);
  });
  it("rejects missing refresh, route substitution, invalid request counts, mismatched mobile settings and stale versions", () => {
    for (const change of [
      (row: ReturnType<typeof report>) => { row.samples[0].refreshStatus = 403; },
      (row: ReturnType<typeof report>) => { row.route = "/fr/app"; },
      (row: ReturnType<typeof report>) => { row.samples[0].initialNextJavaScript.requests = 1.5; },
      (row: ReturnType<typeof report>) => { row.profile.cpuSlowdown = 1; },
      (row: ReturnType<typeof report>) => { row.samples[0].direction = "rtl"; },
      (row: ReturnType<typeof report>) => { row.samples[0].overflow = true; },
      (row: ReturnType<typeof report>) => { row.applicationRevision = "b".repeat(40); }
    ]) {
      const row = report("fr");
      change(row);
      expect(check([report("en"), row, report("ar")]).status).toBe(1);
    }
  });
  it("retains all observed failures when an additional run misses the limits", () => {
    const en = report("en");
    en.samples.push({ ...en.samples[0], initialNextJavaScript: { requests: 3, transferBytes: 45679 },
      metrics: { LCP: 2500, INP: 200, CLS: 0.1 } });
    const result = check([en, report("fr"), report("ar")]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('"failed":["LCP","INP","CLS","initial JavaScript transfer"]');
  });
  it("stops before sending a capability to a different release and closes the fresh context", async () => {
    const close = vi.fn(), newPage = vi.fn();
    const browser = { newContext: () => ({ close, newPage, request: { get: () => ({
      status: () => 200, json: () => ({ service: "alvillas-os", environment: "preview", commitRef: "main",
        version: revision, deploymentId: "dpl_Different" })
    }) } }) } as unknown as Browser;
    await expect(measureStagedGuestHub(browser, { revision, deploymentId },
      { id: randomUUID(), token: "alvillas-guest-v1.fake.test.only" })).rejects.toThrow("release verification (en)");
    expect(newPage).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });
});
