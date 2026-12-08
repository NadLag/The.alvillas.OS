import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/audit/export/route";
import * as auditService from "@/modules/audit/application/audit-service";

const mocks = vi.hoisted(() => ({ exportCsv: vi.fn<() => Promise<string>>() }));
vi.mock("@/platform/auth/session", () => ({ auth: () => Promise.resolve({}) }));
vi.mock("@/modules/audit/application/audit-access", () => ({
  auditActorContextFromSession: () => Promise.resolve({})
}));
vi.mock("@/modules/audit/application/audit-service", async (importOriginal) => ({
  ...await importOriginal<typeof auditService>(),
  exportAuditHistoryCsv: mocks.exportCsv
}));

describe("Audit CSV export admission response", () => {
  it("returns a private 429 response with the limiter's retry interval", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
    try {
      mocks.exportCsv.mockRejectedValueOnce(new auditService.AuditExportRateLimitError(new Date(112_500)));
      const response = await GET(new NextRequest("http://localhost/api/audit/export"));
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe("13");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("content-disposition")).toBeNull();
      expect(await response.json()).toEqual({ error: "rate_limited" });
    } finally {
      clock.mockRestore();
    }
  });
});
