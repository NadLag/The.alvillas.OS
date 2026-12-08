import console from "node:console";
import { parseArgs } from "node:util";

const freeExecutions = 50_000;
const { values } = parseArgs({ options: {
  "events-per-property-per-day": { type: "string", default: "1" },
  "feed-wake-fraction": { type: "string", default: "1" }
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

// One active hosted environment and one company tenant. Run the Dev Server
// locally for development and testing. A second hosted schedule adds its own cost.
const expected = (properties, days) => {
  const minutes = days * 24 * 60;
  const dispatchTicks = minutes / 5;
  const businessTicks = minutes / 15;
  const operationsTicks = minutes / 30;
  const scheduled = dispatchTicks * 2 + businessTicks * 4
    + operationsTicks * (1 + Math.ceil(properties / 100));
  const feedSteps = Math.ceil(dispatchTicks * feedWakeFraction);
  // Default to one handled event per property per day, 2.2 executions including retries,
  // and five new events per active outbox drain. Normal application writes
  // append outbox markers and the recovery poll drains them in batches.
  const events = Math.ceil(properties * days * eventRate);
  if (!Number.isSafeInteger(events * 11)) throw new Error("The event estimate exceeds the exact integer range");
  const drainSteps = Math.min(dispatchTicks, Math.ceil(events / 5));
  const variable = feedSteps + drainSteps + Math.ceil(events * 11 / 5);
  const monthly = scheduled + variable;
  return { days, properties, scheduled, variable, monthly, freeHeadroom: freeExecutions - monthly };
};

const properties = [10, 50, 100, 500];
console.log({ eventsPerPropertyPerDay: eventRate, fractionOfRecoveryTicksWithFeeds: feedWakeFraction });
console.table([30, 31].flatMap(days => properties.map(count => expected(count, days))));
