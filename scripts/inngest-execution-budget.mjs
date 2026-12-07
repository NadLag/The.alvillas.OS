import console from "node:console";

const minutesPerMonth = 30 * 24 * 60;
const dispatchTicks = minutesPerMonth / 5;
const businessTicks = minutesPerMonth / 15;
const operationsTicks = minutesPerMonth / 30;
const cleanupTicks = minutesPerMonth / 60;

// One active hosted environment and one company tenant. Run the Dev Server
// locally for development and testing. A second hosted schedule adds its own cost.
const expected = properties => {
  const previousIdle = minutesPerMonth * (22 + properties);
  const scheduled = dispatchTicks * 2 + businessTicks * 4
    + operationsTicks * (1 + Math.ceil(properties / 100)) + cleanupTicks * 3;
  const feedSteps = dispatchTicks;
  // Scenario inputs: 30 handled events per property, 2.2 executions including
  // retries per handled event, and five new events per active outbox drain.
  const events = properties * 30;
  const drainSteps = Math.min(dispatchTicks, Math.ceil(events / 5));
  const variable = feedSteps + drainSteps + Math.ceil(events * 11 / 5);
  return { properties, previousIdle, scheduled, variable, monthly: scheduled + variable };
};

console.table([10, 50, 100, 500].map(expected));
