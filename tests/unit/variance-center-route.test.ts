import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { VarianceWorkflowConfigurationError, VarianceWorkflowSourceError } from "@/modules/finance/domain/variance-workflow";

const boundary = vi.hoisted(() => ({ read: vi.fn(), capture: vi.fn() }));
vi.mock("@/platform/auth/session", () => ({ auth: () => Promise.resolve({ user: { id: randomUUID() } }) }));
vi.mock("@/modules/finance/application/finance-access", () => ({
  financeActorContextFromSession: () => Promise.resolve({ organizationId: randomUUID(), actorId: randomUUID() })
}));
vi.mock("@/modules/finance/application/variance-center-service", () => ({ readVarianceCenter: boundary.read }));
vi.mock("@/platform/reconciliation/variance-source-authority", () => ({ authorizeVarianceSource: vi.fn() }));
vi.mock("@/platform/observability/sentry", () => ({ captureException: boundary.capture }));
import { POST } from "@/app/api/finance/variance-center/read/route";

describe("private variance queue failures", () => {
  it.each([
    [new VarianceWorkflowConfigurationError(), 409, "configuration_unavailable"],
    [new VarianceWorkflowSourceError(), 403, "forbidden"],
    [new Error("private invoice detail"), 503, "unavailable"]
  ] as const)("keeps %s private and returns %i", async (failure, status, reason) => {
    boundary.capture.mockClear();
    boundary.read.mockRejectedValueOnce(failure);
    const origin = "http://localhost:3138";
    const response = await POST(new NextRequest(origin + "/api/finance/variance-center/read", {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "LAUNDRY", status: "ALL" })
    }));
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ error: reason });
    expect(boundary.capture).toHaveBeenCalledTimes(status === 503 ? 1 : 0);
  });
});
