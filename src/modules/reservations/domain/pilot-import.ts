import { createHash } from "node:crypto";
import { z } from "zod";
import { commandFingerprint, jsonbFingerprint } from "@/platform/http/command-fingerprint";
import { csvTable } from "@/platform/imports/csv";
import { Money } from "@/platform/money/money";
import { normalizeReservationCsv } from "./adapters";
import { reservationImportSchema, reservationSourceSchema, stayDateSchema } from "./reservation";

export const pilotColumns = "external_id,check_in,check_out,status,guest_name,guest_email,guest_phone,adults,children,currency,amount";
const count = z.number().int().nonnegative();
const controls = z.strictObject({
  property: z.string().regex(/^[A-Z0-9][A-Z0-9_-]{0,39}$/u),
  source: reservationSourceSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  confirmed: count, drafts: count, cancelled: count, blocks: count, cancelledBlocks: count,
  confirmedNights: count,
  confirmedGross: z.record(z.string().regex(/^[A-Z]{3}$/u), z.string().regex(/^(?:0|[1-9]\d{0,17})\.\d{2}$/u))
});
const manifest = z.strictObject({
  month: z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/u),
  files: z.array(controls).nonempty()
});

// Only fixed error codes and positions may leave the private workspace.
export class PilotInputError extends Error {
  constructor(code: string, readonly file?: number, readonly record?: number) { super(code); }
}

type Interval = { start: string; end: string; file: number; record: number };
export async function checkPilotReservations(raw: unknown, read: (name: string) => Promise<Uint8Array>) {
  const { month, files } = manifest.parse(raw);
  const first = Date.parse(month + "-01T00:00:00Z");
  const next = new Date(first);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const occupied = new Map<string, Interval[]>();
  const names = new Set<string>(), hashes = new Set<string>();
  const batches: string[] = [];
  for (const [index, control] of files.entries()) {
    const file = index + 1;
    const { property, source, sha256, ...expected } = control;
    const name = property + "-" + source + ".csv";
    if (names.has(name) || hashes.has(sha256)) throw new PilotInputError("duplicate_file", file);
    names.add(name);
    hashes.add(sha256);
    const bytes = await read(name);
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new PilotInputError("changed_file", file);
    const content = reservationImportSchema.shape.csv.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const { columns, records } = csvTable(content);
    if (columns.length !== pilotColumns.split(",").length || columns.join(",") !== pilotColumns) throw new PilotInputError("columns", file);
    const seen = new Set<string>();
    for (const [i, row] of records.entries()) {
      if (!row.external_id || seen.has(row.external_id)) throw new PilotInputError("identity", file, i + 1);
      seen.add(row.external_id);
      if (!stayDateSchema.safeParse(row.check_in).success || !stayDateSchema.safeParse(row.check_out).success ||
          row.check_out <= row.check_in) throw new PilotInputError("dates", file, i + 1);
      if (![row.adults, row.children].every(value => /^(?:0|[1-9]\d*)?$/u.test(value))) throw new PilotInputError("counts", file, i + 1);
    }
    let entries;
    try {
      entries = normalizeReservationCsv({ content, source, timezone: "Africa/Casablanca", dateFormat: "ISO" });
    } catch { throw new PilotInputError("reservation_csv", file); }
    const totals = { confirmed: 0, drafts: 0, cancelled: 0, blocks: 0, cancelledBlocks: 0, confirmedNights: 0 };
    const gross = new Map<string, Money>();
    const intervals = occupied.get(property) ?? [];
    for (const [i, entry] of entries.entries()) {
      const record = i + 1;
      if (entry.kind === "block") {
        if (entry.quote) throw new PilotInputError("priced_block", file, record);
        if (entry.cancelled) { totals.cancelledBlocks++; continue; }
        totals.blocks++;
      } else {
        if (entry.cancelled) { totals.cancelled++; continue; }
        if (entry.initialState === "IMPORTED") { totals.drafts++; continue; }
        if (!entry.quote || entry.adultCount === null || entry.childCount === null) throw new PilotInputError("incomplete_booking", file, record);
        totals.confirmed++;
        const { currency, amount } = entry.quote;
        gross.set(currency, (gross.get(currency) ?? Money.zero(currency)).add(Money.of(amount, currency)));
        const from = Math.max(first, Date.parse(entry.checkIn)), to = Math.min(next.getTime(), Date.parse(entry.checkOut));
        totals.confirmedNights += Math.max(0, to - from) / 86400000;
      }
      intervals.push({ start: entry.checkIn, end: entry.checkOut, file, record });
    }
    occupied.set(property, intervals);
    const confirmedGross = Object.fromEntries([...gross].map(([currency, sum]) => [currency, sum.toJSON().amount]));
    if (jsonbFingerprint({ ...totals, confirmedGross }) !== jsonbFingerprint(expected)) throw new PilotInputError("controls", file);
    batches.push(commandFingerprint(entries));
  }
  for (const intervals of occupied.values()) {
    intervals.sort((a, b) => a.start.localeCompare(b.start));
    for (let i = 1; i < intervals.length; i++) {
      const current = intervals[i];
      if (current.start < intervals[i - 1].end) throw new PilotInputError("overlap", current.file, current.record);
    }
  }
  return { checked: true, imported: false, properties: occupied.size, digest: jsonbFingerprint({ month, files, batches }), batches };
}
