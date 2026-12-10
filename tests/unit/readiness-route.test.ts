import { describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/readiness/route";
import { checkReadiness } from "@/platform/health/readiness";
import { readServiceInfo } from "@/platform/health/service-info";

vi.mock("@/platform/health/readiness", () => ({ checkReadiness: vi.fn() }));

describe("public readiness response", () => {
  it.each([
    { status: "ready", database: "ok", http: 200 },
    { status: "not_ready", database: "error", http: 503 }
  ] as const)("returns $http with probe status and no internal details", async ({ status, database, http }) => {
    const service = readServiceInfo({}, new Date("2026-10-11T12:00:00.000Z"));
    vi.mocked(checkReadiness).mockResolvedValueOnce({
      status,
      service,
      checks: [
        { name: "database", status: database, detail: "Private database diagnostic" },
        { name: "provider:email", status: "missing", required: false, detail: "Private provider diagnostic" }
      ]
    });

    const response = await GET();

    expect(response.status).toBe(http);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      status,
      service,
      checks: [
        { name: "database", status: database },
        { name: "provider:email", status: "missing", required: false }
      ]
    });
  });
});
