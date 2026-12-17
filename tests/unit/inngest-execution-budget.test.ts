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

  it("prices lone first pages, extra pages, sparse drains, actions and retries separately", () => {
    const args = ["--events-per-property-per-day", "5", "--feed-only-fraction", "0.75", "--events-per-drain", "1",
      "--executions-per-event", "4", "--retry-attempts-per-event", "1", "--other-executions", "1031"];
    expect(forecast(...args)[6]).toMatchObject({ properties: 10, feedPages: 8928, sharedFeedPages: 6696,
      feedSteps: 2232, drainSteps: 1550, eventExecutions: 6200, retrySteps: 1550, monthly: 45299 });
    expect(forecast(...args, "--feed-pages-per-wake", "5")[9]).toMatchObject({ properties: 500, feedPages: 44640, sharedFeedPages: 0, feedSteps: 44640 });
    expect(forecast(...args, "--organizations", "2")[6]).toMatchObject({ sharedFeedPages: 0, feedSteps: 17856 });
  });

  it.each([["--feed-only-fraction", "1.01"], ["--feed-pages-per-wake", "21"], ["--events-per-drain", "0"],
    ["--executions-per-event", "0"], ["--retry-attempts-per-event", "-1"], ["--organizations", "0"], ["--organizations", "1.5"], ["--calendar-wake-fraction", "1.01"],
    ["--other-executions", "-1"], ["--events-per-property-per-day", "1e20"]])("rejects unsafe %s %s", (key, value) => {
    expect(() => forecast(key, value)).toThrow();
  });
});
