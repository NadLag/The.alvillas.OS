import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { parseCsv } from "@/platform/imports/csv";
import { spreadsheetCsvCell } from "@/platform/exports/spreadsheet-cell";
import { comparePilotMonth, pilotMonthInput } from "@/modules/finance/domain/pilot-month";
import { accountantExportRow, AccountantExportCapacityError, AccountantExportChangedError,
  type AccountantExportDocument } from "@/modules/finance/domain/accountant-export";
import en from "../../messages/en.json";

const labels = en.AccountantExports.pilot;
const accountId = "8371c266-6e8e-4d4f-ae31-782887112537";
const selection = { kind: "BANK_RECONCILIATION", currency: "MAD", fromOn: "2024-02-01", toOn: "2024-02-29",
  format: "CSV", locale: "en", accountId, reason: "Close the pilot month" };
const actual = (id: string, state: string, remaining = "0.00", postedOn = "2024-02-29") =>
  accountantExportRow(id, ["recordType", "state", "actual", "remaining", "reference", "postedOn"],
    { recordType: "BANK_ACTUAL", state, actual: "-20.03", remaining, reference: "=Original", postedOn });
const doc: AccountantExportDocument = { ...selection, kind: "BANK_RECONCILIATION", organizationId: "tenant", timezone: "Europe/Paris",
  policy: { id: "policy", version: 4 }, scope: { accountId, propertyId: null, ownerId: null },
  generatedAt: "2024-02-29T23:00:00Z", sourceFingerprint: "original", columns: [],
  rows: [actual("current", "ACTIVE"), actual("pending", "ACTIVE", "0.01"), actual("old", "SUPERSEDED"),
    actual("withdrawn", "REMOVED"), actual("next", "ACTIVE", "0.00", "2024-03-01"), actual("ambiguous", "AMBIGUOUS"),
    accountantExportRow("posting", ["recordType", "state", "expected", "occurredAt"],
      { recordType: "BANK_EXPECTED", state: "PARTIAL", expected: "1.01", occurredAt: "2024-01-31T23:30:00Z" }),
    accountantExportRow("match", ["recordType", "state", "variance"],
      { recordType: "BANK_MATCH", state: "SOURCE_CHANGED", variance: "-1.00" })] };
function encode(rows: string[][]) {
  return rows.map(row => row.map((cell, i) => spreadsheetCsvCell(cell, [5, 9, 11].includes(i))).join(",")).join("\n");
}
function template() {
  const rows = parseCsv(comparePilotMonth(doc, 100, null, labels).csv);
  rows[1].splice(7, 3, "reference", "2024-02-29", "-20.03");
  return rows;
}

describe("pilot month original bank comparison", () => {
  it("requires an elapsed, complete calendar month, a single account or owner and property, and permitted CSV", () => {
    const accepts = (override: Record<string, unknown>) => pilotMonthInput.safeParse({ selection: { ...selection, ...override }, csv: null }).success;
    expect(accepts({})).toBe(true);
    for (const invalid of [{ toOn: "2024-02-28" }, { fromOn: "2024-02-02" }, { accountId: undefined }, { format: "PDF" },
      { kind: "OWNER_STATEMENTS", accountId: undefined, ownerId: accountId }, { kind: "TRANSACTIONS", accountId: undefined }])
      expect(accepts(invalid)).toBe(false);
    expect(() => comparePilotMonth({ ...doc, generatedAt: "2024-02-29T22:59:59Z" }, 100, null, labels)).toThrow(ZodError);
    expect(() => comparePilotMonth(doc, 4, null, labels)).toThrow(AccountantExportCapacityError);
  });

  it("respects correction families, exceptions, pending amounts, date boundaries and legacy-only money", () => {
    const rows = template();
    expect(rows.slice(1).map(row => row[1])).toEqual(["current", "pending", "ambiguous", "posting", "match"]);
    expect(rows[1][3]).toBe("'=Original");
    expect(rows[4][2]).toBe("2024-02-01");
    rows[2].splice(7, 3, "pending line", "2024-02-29", "-20.03");
    rows[3][10] = "Review the replacement";
    rows.push(["", "", "", "", "", "", "", "original debit", "2024-02-01", "-0.07", "", "", ""]);
    const result = comparePilotMonth(doc, 100, encode(rows), labels);
    expect(result).toMatchObject({ equal: 1, explained: 1, open: 4 });
    const output = parseCsv(result.csv);
    expect(output.at(-1)?.[11]).toBe("0.07");
    expect(output[2][12]).toBe(labels.open);
    output[2][12] = labels.equal;
    output[2][11] = "100.00";
    expect(comparePilotMonth(doc, 100, encode(output), labels)).toEqual(result);
  });

  it("keeps every unexplained cent and date mismatch open, with formula-safe external text", () => {
    const rows = template();
    rows[1].splice(7, 3, "new line", "2024-02-28", "-20.03");
    expect(comparePilotMonth(doc, 100, encode(rows), labels).open).toBe(5);
    rows[1][9] = "-20.04";
    rows[1][10] = "NOTEFIELD";
    const review = comparePilotMonth(doc, 100, encode(rows).replace("NOTEFIELD", "=untrusted"), labels);
    expect(parseCsv(review.csv)[1].slice(10)).toEqual(["'=untrusted", "0.01", labels.explained]);
  });

  it("rejects changed scopes, amounts, identities, policy snapshots, partial uploads and duplicate references", () => {
    for (const change of [{ organizationId: "other" }, { currency: "EUR" }, { sourceFingerprint: "new" },
      { policy: { id: "policy", version: 5 } }, { timezone: "UTC", generatedAt: "2024-03-01T00:01:00Z" }])
      expect(() => comparePilotMonth({ ...doc, ...change }, 100, encode(template()), labels)).toThrow(AccountantExportChangedError);
    for (const mutate of [
      (r: string[][]) => r.pop(), (r: string[][]) => r.push(r[1]), (r: string[][]) => r[2].splice(7, 3, ...r[1].slice(7, 10)),
      (r: string[][]) => r[1].splice(7, 3, "", "", ""), (r: string[][]) => r[1].splice(8, 1, "2024-03-01"),
      (r: string[][]) => r[1].splice(9, 1, "1.005"), (r: string[][]) => r[3].splice(7, 3, "bad", "2024-02-01", "7.00")
    ]) {
      const rows = template(); mutate(rows);
      expect(() => comparePilotMonth(doc, 100, encode(rows), labels)).toThrow(ZodError);
    }
    const rows = template(); rows[1][5] = "-20.04";
    expect(() => comparePilotMonth(doc, 100, encode(rows), labels)).toThrow(AccountantExportChangedError);
  });
});
