import { describe, expect, it } from "vitest";
import { summarizeInfrastructureCosts } from "../../scripts/infrastructure-costs";

const selection = { account: "team_Preview", project: "prj_Alvillas", from: "2026-12-01", to: "2027-01-01" };

function charge(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    BillingAccountId: selection.account,
    Tags: { ProjectId: selection.project },
    BillingCurrency: "USD",
    ServiceName: "Functions",
    ChargePeriodStart: "2026-12-05T00:00:00.000Z",
    ChargePeriodEnd: "2026-12-06T00:00:00.000Z",
    BilledCost: 0.004,
    EffectiveCost: 0.009,
    ...overrides
  });
}

describe("isolated infrastructure cost monitoring", () => {
  it("aggregates below-cent provider costs before rounding and leaves other projects out", async () => {
    const result = await summarizeInfrastructureCosts([
      charge(), charge(),
      charge({ ServiceName: "Edge Requests", BilledCost: -0.005, EffectiveCost: -0.01 }),
      charge({ BillingCurrency: "EUR", BilledCost: 12, EffectiveCost: 10 }),
      charge({ Tags: { ProjectId: "prj_Other", ProjectName: "Alvillas" }, BilledCost: 500 }),
      charge({ Tags: null, BilledCost: 100 })
    ], selection);
    expect(result).toMatchObject({ project: selection.project, matchedCharges: 4, unattributedCharges: 1 });
    expect(result.totals).toEqual([
      { currency: "EUR", billed: "12.00", effective: "10.00" },
      { currency: "USD", billed: "0.00", effective: "0.01" }
    ]);
    expect(result.services).toContainEqual({ service: "Functions", currency: "USD", billed: "0.01", effective: "0.02" });
  });

  it("preserves provider numeric values too precise to represent as JavaScript floats", async () => {
    const preciseCharge = charge().replace('"BilledCost":0.004', '"BilledCost":9007199254740993.07');
    const report = await summarizeInfrastructureCosts([preciseCharge], selection);
    expect(report.totals).toEqual([{ currency: "USD", billed: "9007199254740993.07", effective: "0.01" }]);
  });

  it("counts provider buckets by their close and rejects malformed or wrong-account charges", async () => {
    await expect(summarizeInfrastructureCosts([charge({ BillingAccountId: "team_Other" })], selection)).rejects.toThrow("different account");
    const result = await summarizeInfrastructureCosts([
      charge({ ChargePeriodStart: "2026-11-30T08:00:00Z", ChargePeriodEnd: "2026-12-01T08:00:00Z" }),
      charge({ ChargePeriodStart: "2026-12-31T00:00:00Z", ChargePeriodEnd: "2027-01-01T00:00:00Z" })
    ], selection);
    expect(result).toMatchObject({ matchedCharges: 1, outsidePeriodCharges: 1, firstChargeStart: "2026-11-30T08:00:00.000Z", lastChargeEnd: "2026-12-01T08:00:00.000Z" });
    await expect(summarizeInfrastructureCosts([charge({ ChargePeriodStart: "2027-01-01T00:00:00Z" })], selection)).rejects.toThrow("invalid period");
    await expect(summarizeInfrastructureCosts([charge({ BilledCost: "unknown" })], selection)).rejects.toThrow();
  });
});
