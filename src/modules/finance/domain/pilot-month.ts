import { z } from "zod";
import { calendarDateAt } from "@/i18n/format";
import { spreadsheetCsvCell, spreadsheetText } from "@/platform/exports/spreadsheet-cell";
import { commandFingerprint } from "@/platform/http/command-fingerprint";
import { parseCsv } from "@/platform/imports/csv";
import { Money } from "@/platform/money/money";
import {
  AccountantExportCapacityError, AccountantExportChangedError, AccountantExportSourceError,
  accountantExportInputSchema, type AccountantExportDocument
} from "./accountant-export";

export const pilotMonthInput = z.object({
  selection: accountantExportInputSchema.refine(input => {
    const end = new Date(input.fromOn + "T00:00:00Z");
    end.setUTCMonth(end.getUTCMonth() + 1, 0);
    return input.format === "CSV" && input.reason.length <= 900 && input.fromOn.endsWith("-01")
      && end.toISOString().slice(0, 10) === input.toOn
      && (input.kind === "OWNER_STATEMENTS" ? !!input.propertyId : input.kind === "BANK_RECONCILIATION" && !!input.accountId);
  }),
  csv: z.string().min(1).nullable()
}).strict();

export const pilotColumns = ["snapshot", "source", "date", "reference", "currency", "amount", "state",
  "externalId", "externalDate", "externalAmount", "explanation", "difference", "review"] as const;
export type PilotLabels = Record<typeof pilotColumns[number] | "equal" | "open" | "explained", string>;

type Witness = { fixed: string[]; value: Money | null; exception: boolean; comparison: boolean };
const invalid = (): never => { throw new z.ZodError([]); };
const field = z.string().trim().min(1).max(1000).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const decimal = z.string().regex(/^-?(?:0|[1-9]\d{0,29})(?:\.\d{1,2})?$/u);

function collect(document: AccountantExportDocument) {
  const { currency, fromOn, toOn, timezone, scope } = document;
  const snapshot = commandFingerprint({ organization: document.organizationId, kind: document.kind, scope, currency,
    fromOn, toOn, timezone, policy: document.policy, fingerprint: document.sourceFingerprint });
  const facts = new Map<string, Witness>();
  function add(id: string, day: string, reference: string, amount: string | null, state: string, exception = false, comparison = true) {
    if (facts.has(id)) throw new AccountantExportSourceError();
    const value = amount === null ? null : Money.of(amount, currency);
    facts.set(id, { fixed: [snapshot, id, day, spreadsheetText(reference), currency, value?.toJSON().amount ?? "", state],
      value, exception, comparison });
  }
  for (const { identity, cells } of document.rows) {
    const kind = cells.recordType?.value, reference = cells.reference?.value ?? "", state = cells.state?.value ?? "";
    if (kind === "OWNER_SUMMARY") {
      add("OPENING", fromOn, "", cells.opening!.value, kind);
      add("CLOSING", toOn, "", cells.closing!.value, kind);
    } else if (kind === "OWNER_MOVEMENT") {
      const value = Money.of(cells.amount!.value!, currency);
      const signed = cells.side?.value === "CREDIT" ? value : Money.zero(currency).subtract(value);
      add(identity, calendarDateAt(new Date(cells.occurredAt!.value!), timezone), reference, signed.toJSON().amount, kind);
    } else if (kind === "BANK_ACTUAL") {
      // Correction families may include superseded versions and replacements outside this month.
      if (state === "REMOVED" || state === "SUPERSEDED") continue;
      const posted = cells.postedOn?.value;
      if (state !== "ACTIVE" || !posted || cells.actual?.value == null) {
        add(identity, posted ?? "", reference, null, state, true, false);
      } else if (posted >= fromOn && posted <= toOn) {
        const pending = cells.remaining?.value == null || !Money.of(cells.remaining.value, currency).amount.isZero();
        add(identity, posted, reference, cells.actual.value, pending ? "UNALLOCATED" : state, pending);
      }
    } else if (kind === "BANK_EXPECTED" && state !== "MATCHED") {
      add(identity, calendarDateAt(new Date(cells.occurredAt!.value!), timezone), reference, cells.expected!.value, state, true, false);
    } else if (kind === "BANK_MATCH" && state !== "MATCHED" && state !== "RELEASED") {
      add(identity, "", reference, cells.variance!.value, state, true, false);
    }
  }
  if (!facts.size) throw new AccountantExportSourceError();
  return facts;
}

function read(csv: string, header: string[], limit: number) {
  let rows: string[][];
  try { rows = parseCsv(csv, { maxRows: limit + 1 }); } catch { return invalid(); }
  const actual = rows.shift();
  if (!actual || actual.length !== header.length || header.some((name, i) => name !== actual[i])) return invalid();
  return rows;
}

export function comparePilotMonth(document: AccountantExportDocument, capacity: number, csv: string | null, labels: PilotLabels) {
  if (calendarDateAt(new Date(document.generatedAt), document.timezone) <= document.toOn) return invalid();
  const facts = collect(document), limit = Math.min(5000, capacity);
  if (facts.size > limit) throw new AccountantExportCapacityError();
  const header = pilotColumns.map(key => labels[key]);
  const output = [header], reviewed = new Set<string>(), externalIds = new Set<string>();
  let open = 0, explained = 0, equal = 0;
  if (csv === null) {
    for (const { fixed } of facts.values()) output.push([...fixed, "", "", "", "", "", ""]);
  } else {
    for (const row of read(csv, header, limit)) {
      if (row.length !== header.length) return invalid();
      const id = row[1], fact = facts.get(id);
      if (id) {
        if (!fact || fact.fixed.some((value, index) => row[index] !== value)) throw new AccountantExportChangedError();
        if (reviewed.has(id)) return invalid();
        reviewed.add(id);
      } else if (row.slice(0, 7).some(Boolean)) return invalid();
      const [externalId, date, amount, note] = row.slice(7, 11).map(value => value.trim());
      const entered = !!(externalId || date || amount);
      if (entered) {
        if (fact?.comparison === false || externalIds.has(spreadsheetText(externalId)) || !field.safeParse(externalId).success
          || !z.iso.date().safeParse(date).success || date < document.fromOn || date > document.toOn
          || !decimal.safeParse(amount).success) return invalid();
        externalIds.add(spreadsheetText(externalId));
      } else if (!fact) return invalid();
      if (note && !field.safeParse(note).success) return invalid();
      const zero = Money.zero(document.currency);
      const delta = fact?.comparison === false ? null : (fact?.value ?? zero).subtract(entered ? Money.of(amount, document.currency) : zero);
      const matches = !!fact && !fact.exception && entered && date === fact.fixed[2] && delta?.amount.isZero();
      if (matches) equal++; else if (note) explained++; else open++;
      output.push([...row.slice(0, 7), externalId, date, amount, note, delta?.toJSON().amount ?? "",
        matches ? labels.equal : note ? labels.explained : labels.open]);
    }
    if (reviewed.size !== facts.size || !externalIds.size) return invalid();
  }
  const encoded = output.map((row, i) => row.map((value, j) =>
    spreadsheetCsvCell(value, i > 0 && [5, 9, 11].includes(j))).join(",")).join("\r\n");
  return { csv: "\uFEFF" + encoded + "\r\n", open, explained, equal };
}
