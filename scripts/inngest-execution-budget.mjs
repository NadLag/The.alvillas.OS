import console from "node:console";

const freeExecutions = 50_000;

// One active hosted environment and one company tenant. Run the Dev Server
// locally for development and testing. A second hosted schedule adds its own cost.
const expected = (properties, days) => {
  const minutes = days * 24 * 60;
  const dispatchTicks = minutes / 5;
  const businessTicks = minutes / 15;
  const operationsTicks = minutes / 30;
  const cleanupTicks = minutes / 60;
  const previousIdle = minutes * (22 + properties);
  const scheduled = dispatchTicks * 2 + businessTicks * 4
    + operationsTicks * (1 + Math.ceil(properties / 100)) + cleanupTicks * 3;
  const feedSteps = dispatchTicks;
  // One handled event per property per day, 2.2 executions including retries,
  // and five new events per active outbox drain. Normal application writes
  // append outbox markers and the recovery poll drains them in batches.
  const events = properties * days;
  const drainSteps = Math.min(dispatchTicks, Math.ceil(events / 5));
  const variable = feedSteps + drainSteps + Math.ceil(events * 11 / 5);
  const monthly = scheduled + variable;
  return { days, properties, previousIdle, scheduled, variable, monthly, freeHeadroom: freeExecutions - monthly };
};

const properties = [10, 50, 100, 500];
console.table([30, 31].flatMap(days => properties.map(count => expected(count, days))));
