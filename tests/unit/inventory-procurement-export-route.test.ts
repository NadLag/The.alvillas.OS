import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import { POST } from "@/app/api/inventory/procurement/[operation]/route";
import { InventoryCatalogRateLimitError } from "@/modules/inventory/domain/catalog-errors";

const mocks = vi.hoisted(() => ({ list: vi.fn<() => Promise<unknown>>() }));
vi.mock("@/platform/auth/session", () => ({ auth: () => Promise.resolve({}) }));
vi.mock("@/platform/authz/session-context", () => ({
  accountActorContextFromSession: () => Promise.resolve({ organizationId: "organization", actorId: "exporter" })
}));
vi.mock("@/modules/inventory/application/procurement-service", () => ({ inventoryProcurementList: mocks.list }));

it("returns a private 429 and retry interval for a throttled procurement export", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
  try {
    mocks.list.mockRejectedValueOnce(new InventoryCatalogRateLimitError(new Date(112_500)));
    const response = await POST(new NextRequest("http://localhost/api/inventory/procurement/export", {
      method: "POST",
      headers: {
        origin: "http://localhost",
        "content-type": "application/json",
        "x-alvillas-inventory-scope": "organization.exporter"
      },
      body: "{}"
    }), { params: Promise.resolve({ operation: "export" }) });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("13");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ error: "rate_limited" });
  } finally {
    clock.mockRestore();
  }
});
