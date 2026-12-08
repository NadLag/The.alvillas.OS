import { createReadStream } from "node:fs";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import Decimal from "decimal.js";
import { z } from "zod";
import { Money } from "../src/platform/money/money";

const selectionSchema = z.object({
  account: z.string().regex(/^team_[A-Za-z0-9]+$/u),
  project: z.string().regex(/^prj_[A-Za-z0-9]+$/u),
  from: z.iso.date(),
  to: z.iso.date()
}).refine(selection => selection.from < selection.to, "The end date must be after the start date");

const identitySchema = z.object({ BillingAccountId: z.string().min(1), Tags: z.object({ ProjectId: z.string().min(1).optional() }).nullish() });
const decimalText = z.string().max(80).regex(/^-?\d+(?:\.\d+)?(?:e[+-]?\d{1,2})?$/iu);
const chargeSchema = z.object({
  BillingCurrency: z.string().regex(/^[A-Z]{3}$/u),
  ServiceName: z.string().trim().min(1).max(200),
  ChargePeriodStart: z.iso.datetime({ offset: true }),
  ChargePeriodEnd: z.iso.datetime({ offset: true }),
  BilledCost: decimalText,
  EffectiveCost: decimalText
});
const BillingDecimal = Decimal.clone({ precision: 210 });

type Selection = z.infer<typeof selectionSchema>;
type Cost = { billed: Decimal; effective: Decimal };

const emptyCost = (): Cost => ({ billed: new BillingDecimal(0), effective: new BillingDecimal(0) });

function accumulate(cost: Cost, charge: z.infer<typeof chargeSchema>) {
  cost.billed = cost.billed.plus(charge.BilledCost);
  cost.effective = cost.effective.plus(charge.EffectiveCost);
}

function present(cost: Cost, currency: string) {
  return {
    currency,
    billed: Money.of(cost.billed.toFixed(), currency).toJSON().amount,
    effective: Money.of(cost.effective.toFixed(), currency).toJSON().amount
  };
}

export async function summarizeInfrastructureCosts(lines: AsyncIterable<string> | Iterable<string>, rawSelection: unknown) {
  const selection: Selection = selectionSchema.parse(rawSelection);
  const start = Date.parse(selection.from + "T00:00:00Z");
  const end = Date.parse(selection.to + "T00:00:00Z");
  const totals = new Map<string, Cost>();
  const services = new Map<string, Map<string, Cost>>();
  let matchedCharges = 0;
  let unattributedCharges = 0;
  let outsidePeriodCharges = 0;
  let firstChargeStart = Infinity;
  let lastChargeEnd = -Infinity;
  for await (const line of lines) {
    if (!line.trim()) continue;
    const row: unknown = JSON.parse(line, (key: string, value: unknown, context?: { source?: string }) => {
      if ((key === "BilledCost" || key === "EffectiveCost") && typeof value === "number") {
        // Preserve provider precision while parsing numeric JSON tokens.
        if (!context?.source) throw new Error("The Node runtime cannot preserve billing precision");
        return context.source;
      }
      return value;
    });
    const identity = identitySchema.parse(row);
    if (identity.BillingAccountId !== selection.account) throw new Error("Billing export contains a different account");
    if (!identity.Tags?.ProjectId) {
      unattributedCharges++;
      continue;
    }
    if (identity.Tags.ProjectId !== selection.project) continue;
    const charge = chargeSchema.parse(row);
    const chargeStart = Date.parse(charge.ChargePeriodStart);
    const chargeEnd = Date.parse(charge.ChargePeriodEnd);
    if (chargeStart >= chargeEnd) throw new Error("Project charge has an invalid period");
    // Provider usage buckets can straddle midnight UTC. Assign each whole bucket once by its close.
    if (chargeEnd < start || chargeEnd >= end) {
      outsidePeriodCharges++;
      continue;
    }
    firstChargeStart = Math.min(firstChargeStart, chargeStart);
    lastChargeEnd = Math.max(lastChargeEnd, chargeEnd);

    const total = totals.get(charge.BillingCurrency) ?? emptyCost();
    accumulate(total, charge);
    totals.set(charge.BillingCurrency, total);
    const currencies = services.get(charge.ServiceName) ?? new Map<string, Cost>();
    const service = currencies.get(charge.BillingCurrency) ?? emptyCost();
    accumulate(service, charge);
    currencies.set(charge.BillingCurrency, service);
    services.set(charge.ServiceName, currencies);
    matchedCharges++;
  }

  return {
    project: selection.project, closedFrom: selection.from, closedToExclusive: selection.to, matchedCharges, unattributedCharges, outsidePeriodCharges,
    firstChargeStart: matchedCharges ? new Date(firstChargeStart).toISOString() : null,
    lastChargeEnd: matchedCharges ? new Date(lastChargeEnd).toISOString() : null,
    totals: [...totals].sort(([left], [right]) => left.localeCompare(right)).map(([currency, cost]) => present(cost, currency)),
    services: [...services].sort(([left], [right]) => left.localeCompare(right)).flatMap(([service, currencies]) =>
      [...currencies].sort(([left], [right]) => left.localeCompare(right)).map(([currency, cost]) => ({ service, ...present(cost, currency) })))
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    account: { type: "string" }, project: { type: "string" }, from: { type: "string" }, to: { type: "string" }, file: { type: "string" }
  } });
  const { file, ...selection } = values;
  const source = file ? createReadStream(file, "utf8") : process.stdin;
  const lines = createInterface({ input: source, crlfDelay: Infinity });
  try {
    const report = await summarizeInfrastructureCosts(lines, selection);
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } finally {
    lines.close();
  }
}

if (process.argv[1] && pathToFileURL(await realpath(resolve(process.argv[1]))).href === import.meta.url) {
  await main().catch(error => {
    const diagnostic = error instanceof Error && ["Billing export contains a different account", "Project charge has an invalid period"].includes(error.message)
      ? error.message : "Invalid or unreadable infrastructure billing export or report options";
    process.stderr.write(diagnostic + "\n");
    process.exitCode = 1;
  });
}
