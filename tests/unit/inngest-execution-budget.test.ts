import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

function forecast(...args: string[]) {
  const output = execFileSync(process.execPath, ["scripts/inngest-execution-budget.mjs", "--json", ...args],
    { encoding: "utf8", stdio: "pipe" });
  return (JSON.parse(output) as { forecast: { days: number; monthly: number }[] }).forecast;
}

describe("offline Inngest execution estimates", () => {
  it("accounts for recovery, business schedules, operation pages and active drains", () => {
    const rows = forecast().filter(row => row.days === 31);
    expect(rows.map(row => row.monthly)).toEqual([41814, 42408, 45384, 49104, 84816]);
    expect(rows[0]).toMatchObject({ scheduled: 32736, feedSteps: 8928, calendarSteps: 0, drainSteps: 13, staging: 0 });
  });

  it("includes every tenant lookup but no operations pages or feed steps for empty tenants", () => {
    const rows = forecast("--organizations", "6", "--staging-recovery", "--calendar-wake-fraction", "1",
      "--events-per-property-per-day", "0", "--other-executions", "50");
    expect(rows[0]).toMatchObject({ days: 30, properties: 2, staging: 5760, drainSteps: 0 });
    expect(rows[5]).toMatchObject({ days: 31, properties: 2, scheduled: 71424, calendarSteps: 53568,
      feedSteps: 17856, staging: 5952, monthly: 148850, freeHeadroom: -98850 });
  });

  it("rounds pages and active drains independently for each tenant", () => {
    const rows = forecast("--organizations", "2", "--staging-recovery");
    expect(rows[5]).toMatchObject({ properties: 2, drainSteps: 14, monthly: 65623 });
    expect(rows[9]).toMatchObject({ properties: 500, scheduled: 47616 });
  });

  it.each([["--organizations", "0"], ["--organizations", "1.5"], ["--calendar-wake-fraction", "1.01"],
    ["--other-executions", "-1"], ["--events-per-property-per-day", "1e20"]])("rejects unsafe %s %s", (key, value) => {
    expect(() => forecast(key, value)).toThrow();
  });
});
