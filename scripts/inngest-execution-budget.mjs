import console from "node:console";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const freeExecutions = 50_000;
const { values } = parseArgs({ options: {
  "events-per-property-per-day": { type: "string", default: "1" },
  "feed-wake-fraction": { type: "string", default: "1" },
  "feed-only-fraction": { type: "string", default: "0" },
  "feed-pages-per-wake": { type: "string", default: "1" },
  "events-per-drain": { type: "string", default: "5" },
  "executions-per-event": { type: "string", default: "2.2" },
  "retry-attempts-per-event": { type: "string", default: "0" },
  "calendar-wake-fraction": { type: "string", default: "0" },
  "other-executions": { type: "string", default: "0" },
  "organizations": { type: "string", default: "1" },
  "staging-recovery": { type: "boolean", default: false },
  "json": { type: "boolean", default: false },
  "observed-staging": { type: "boolean", default: false }
} });
const parseAssumption = (value, upperBound = Infinity) => {
  const result = Number(value);
  if (!value.trim() || !Number.isFinite(result) || result < 0 || result > upperBound) {
    throw new Error("Execution assumptions must be finite nonnegative numbers within their documented range");
  }
  return result;
};
const eventRate = parseAssumption(values["events-per-property-per-day"]);
const feedWakeFraction = parseAssumption(values["feed-wake-fraction"], 1);
const feedOnlyFraction = parseAssumption(values["feed-only-fraction"], 1);
const feedPagesPerWake = parseAssumption(values["feed-pages-per-wake"], 20);
const eventsPerDrain = parseAssumption(values["events-per-drain"], 100);
const executionsPerEvent = parseAssumption(values["executions-per-event"]);
const retryAttemptsPerEvent = parseAssumption(values["retry-attempts-per-event"]);
if (feedPagesPerWake < 1 || eventsPerDrain < 1 || executionsPerEvent < 1) {
  throw new Error("Pages, events per drain and executions per event must be at least one");
}
const calendarWakeFraction = parseAssumption(values["calendar-wake-fraction"], 1);
const otherExecutions = parseAssumption(values["other-executions"]);
if (!Number.isSafeInteger(otherExecutions)) throw new Error("Other executions must be an exact integer");
const organizations = parseAssumption(values.organizations);
if (!Number.isSafeInteger(organizations) || !organizations) throw new Error("Organizations must be a positive integer");
if (values.json && values["observed-staging"]) throw new Error("Run the offline forecast separately from staging Insights");

// The recovery and business functions each cost a run and a lookup step.
// Reminders, finance and property discovery run even for empty organizations.
// Spread properties evenly, rounding operations pages and drains per tenant.
const expected = (properties, days) => {
  const minutes = days * 24 * 60;
  const dispatchTicks = minutes / 5;
  const businessTicks = minutes / 15;
  const operationsTicks = minutes / 30;
  const active = Math.min(organizations, properties);
  const feedWakes = active * Math.ceil(dispatchTicks * feedWakeFraction);
  const feedPages = Math.ceil(feedWakes * feedPagesPerWake);
  const calendarSteps = organizations * Math.ceil(dispatchTicks * calendarWakeFraction);
  let pages = 0, drainSteps = 0, events = 0;
  for (let index = 0; index < active; index++) {
    const count = Math.floor(properties / organizations) + Number(index < properties % organizations);
    pages += Math.ceil(count / 100);
    const handled = Math.ceil(count * days * eventRate);
    events += handled;
    drainSteps += Math.min(dispatchTicks, Math.ceil(handled / eventsPerDrain));
  }
  // A first page shares discovery only on ticks with no other work due.
  // Bound the supplied share even if drain and calendar ticks fully overlap.
  const availableTicks = dispatchTicks - Math.max(drainSteps, calendarSteps);
  const sharedFeedPages = organizations === 1 ? Math.min(availableTicks, Math.floor(feedWakes * feedOnlyFraction)) : 0;
  const feedSteps = feedPages - sharedFeedPages;
  const scheduled = dispatchTicks * 2 + businessTicks * (2 + 2 * organizations)
    + operationsTicks * (organizations + pages);
  // The optional staging poll only adds its idle cost. Add actual extra
  // actions, slow page continuations and other environments separately.
  const staging = values["staging-recovery"] ? businessTicks * 2 : 0;
  if (!Number.isSafeInteger(events * 11)) throw new Error("The event estimate exceeds the exact integer range");
  const retrySteps = Math.ceil(events * retryAttemptsPerEvent);
  const eventExecutions = executionsPerEvent === 2.2 ? Math.ceil(events * 11 / 5) : Math.ceil(events * executionsPerEvent);
  const variable = feedSteps + calendarSteps + drainSteps + eventExecutions + retrySteps;
  const monthly = scheduled + variable + staging + otherExecutions;
  if (!Number.isSafeInteger(monthly)) throw new Error("Monthly executions exceed the exact integer range");
  return { days, properties, scheduled, feedWakes, feedPages, sharedFeedPages, feedSteps, retrySteps, eventExecutions, calendarSteps, drainSteps, events, variable, staging,
    monthly, freeHeadroom: freeExecutions - monthly };
};

const properties = [2, 10, 50, 100, 500];
const assumptions = { organizations, feedOnlyFraction, feedPagesPerWake, eventsPerDrain, executionsPerEvent, retryAttemptsPerEvent, eventsPerPropertyPerDay: eventRate, fractionOfRecoveryTicksWithFeeds: feedWakeFraction,
  fractionOfRecoveryTicksWithCalendarRefresh: calendarWakeFraction, otherExecutions, stagingRecovery: values["staging-recovery"] };
const forecast = [30, 31].flatMap(days => properties.map(count => expected(count, days)));
if (values.json) console.log(JSON.stringify({ assumptions, forecast }));
else {
  console.log(assumptions);
  console.table(forecast);
}

if (values["observed-staging"]) {
  const key = process.env.INNGEST_SIGNING_KEY;
  if (process.env.INNGEST_ENV !== "staging" || typeof key !== "string" || !/^signkey-\w+-[a-f0-9]+$/iu.test(key)) {
    throw new Error("Set INNGEST_ENV=staging and the staging signing key to read hosted usage");
  }
  const range = "now() - INTERVAL 30 DAY";
  const app = "app_id = 'alvillas-os'";
  async function readInsights(query) {
    const request = () => globalThis.fetch("https://api.inngest.com/v2/insights/query", {
      method: "POST", redirect: "error", signal: globalThis.AbortSignal.timeout(20_000),
      headers: { Authorization: `Bearer ${key}`, "X-Inngest-Env": "staging", "Content-Type": "application/json" },
      body: JSON.stringify({ query })
    });
    let response = await request();
    if (response.status === 429) {
      const retryAfter = response.headers.get("retry-after");
      const seconds = retryAfter === null ? 5 : /^\d+$/u.test(retryAfter) ? Number(retryAfter)
        : Math.max(0, (Date.parse(retryAfter) - Date.now()) / 1000);
      if (!Number.isFinite(seconds) || seconds > 60) throw new Error("Inngest staging Insights is rate limited");
      await sleep(Math.max(1, seconds) * 1000);
      response = await request();
    }
    if (!response.ok) throw new Error(`Inngest staging Insights returned HTTP ${response.status}`);
    const { data } = await response.json();
    if (!data || data.info?.limited || !Array.isArray(data.rows ?? [])) {
      throw new Error("Inngest staging Insights returned incomplete data");
    }
    return (data.rows ?? []).map(row => row.values);
  }

  const queries = {
    startedRuns: `SELECT function_id, count() FROM runs WHERE ${app} AND started_at >= ${range} GROUP BY function_id`,
    startedStepAttempts: `SELECT function_id, count(), countIf(attempt > 0) FROM step_attempts
      WHERE ${app} AND started_at >= ${range} GROUP BY function_id`,
    finishedEvents: `SELECT data.function_id, count() FROM events WHERE name = 'inngest/function.finished'
      AND received_at_dt >= ${range} GROUP BY data.function_id`
  };
  const coverage = await readInsights(`SELECT count(), min(received_at_dt), max(received_at_dt)
    FROM events WHERE received_at_dt >= ${range}`);
  if (coverage.length !== 1) throw new Error("Inngest staging Insights returned no event window");
  const [rawCount, firstReceivedAt, lastReceivedAt] = coverage[0];
  const retainedEvents = Number(rawCount);
  if (!Number.isSafeInteger(retainedEvents) || retainedEvents < 0) throw new Error("Invalid staging event count");

  const functions = new Map();
  for (const [field, query] of Object.entries(queries)) {
    for (const [id, total, retries = 0] of await readInsights(query)) {
      if (typeof id !== "string" || !/^alvillas-os-[a-z0-9-]+$/u.test(id)) continue;
      if (![total, retries].every(count => Number.isSafeInteger(Number(count)) && Number(count) >= 0)) {
        throw new Error("Inngest staging Insights returned an invalid execution count");
      }
      const totals = functions.get(id) ?? { functionId: id, startedRuns: 0, startedStepAttempts: 0, retries: 0, finishedEvents: 0 };
      totals[field] = Number(total);
      if (field === "startedStepAttempts") totals.retries = Number(retries);
      functions.set(id, totals);
    }
  }
  console.log({ environment: "staging", requestedDays: 30, retainedEvents,
    firstReceivedAt: retainedEvents > 0 ? firstReceivedAt : null,
    lastReceivedAt: retainedEvents > 0 ? lastReceivedAt : null });
  console.table([...functions.values()].sort((a, b) =>
    (b.startedRuns + b.startedStepAttempts) - (a.startedRuns + a.startedStepAttempts) || b.finishedEvents - a.finishedEvents));
}
