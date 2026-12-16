import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkPilotReservations, pilotColumns } from "@/modules/reservations/domain/pilot-import";
import { normalizeReservationCsv } from "@/modules/reservations/domain/adapters";
import { commandFingerprint } from "@/platform/http/command-fingerprint";

const header = "\ufeff" + pilotColumns + "\r\n";
const first = 'A,2028-01-30,2028-02-03,confirmed,"Private, person",private@example.test,,2,0,MAD,90071992547409.93';
const data = header + [first, "B,2028-02-03,2028-02-05,confirmed,,,,1,0,MAD,0.09",
  "C,2028-02-28,2028-03-03,confirmed,,,,1,1,EUR,50.25", "D,2028-02-02,2028-02-03,cancelled,,,,,,MAD,90",
  "E,2028-02-03,2028-02-04,pending,,,,,,MAD,30", "F,2028-02-10,2028-02-13,blocked,,,,,,,",
  "G,2028-02-10,2028-02-11,blocked cancelled,,,,,,,"].join("\r\n");
const other = header + "A,2028-02-02,2028-02-06,confirmed,,,,1,2,EUR,0.00";
function controls(csv = data) {
  return { property: "ONE", source: "AIRBNB", sha256: createHash("sha256").update(csv).digest("hex"),
    confirmed: 3, drafts: 1, cancelled: 1, blocks: 1, cancelledBlocks: 1, confirmedNights: 6,
    confirmedGross: { EUR: "50.25", MAD: "90071992547410.02" } };
}
const second = { ...controls(other), property: "TWO", source: "BOOKING", confirmed: 1, drafts: 0, cancelled: 0,
  blocks: 0, cancelledBlocks: 0, confirmedNights: 4, confirmedGross: { EUR: "0.00" } };
function check(files: unknown[], csv = data) {
  return checkPilotReservations({ month: "2028-02", files }, name => Promise.resolve(Buffer.from(name === "ONE-AIRBNB.csv" ? csv : other)));
}

describe("F-QA-03 / F-QA-04 offline reservation controls", () => {
  it("bounds leap-month nights, separates currencies, excludes cancellations and drafts, and matches the application batches", async () => {
    const receipt = await check([controls(), second]);
    const entries = normalizeReservationCsv({ content: data, source: "AIRBNB", timezone: "Africa/Casablanca" });
    expect(receipt).toMatchObject({ checked: true, imported: false, properties: 2 });
    expect(receipt.batches[0]).toBe(commandFingerprint(entries));
    expect(JSON.stringify(receipt)).not.toMatch(/Private|example|MAD|AIRBNB|ONE|90071992547410/u);
    expect((await check([controls()])).digest).not.toBe(receipt.digest);
  });
  it("compares calendars across channels only for the same villa", async () => {
    await expect(check([controls(), { ...second, property: "ONE" }])).rejects.toMatchObject({ message: "overlap", file: 2, record: 1 });
    const adjacent = other.replace("02-02", "02-05").replace("02-06", "02-09");
    await expect(checkPilotReservations({month: "2028-02", files: [controls(),
      { ...second, property: "ONE", sha256: controls(adjacent).sha256 }]},
    name => Promise.resolve(Buffer.from(name.endsWith("BOOKING.csv") ? adjacent : data)))).resolves.toMatchObject({ properties: 1 });
  });
  it.each([{ confirmed: 4 }, { confirmedNights: 7 }, { cancelledBlocks: 0 }, { drafts: 0 }, { blocks: 2 },
    { confirmedGross: { MAD: "90071992547410.03", EUR: "50.25" } }, { confirmedGross: { MAD: "90071992547410.02" } }])(
    "requires independent controls %j", async change => {
      await expect(check([{ ...controls(), ...change }])).rejects.toThrow("controls");
    });
  it("rejects altered bytes, duplicate sources, reused files and an untrusted file reference", async () => {
    await expect(check([controls()], data + "\n")).rejects.toThrow("changed_file");
    await expect(check([controls(), { ...second, property: "ONE", source: "AIRBNB" }])).rejects.toThrow("duplicate_file");
    await expect(check([controls(), { ...controls(), property: "TWO" }])).rejects.toThrow("duplicate_file");
    await expect(check([{ ...controls(), property: "../other" }])).rejects.toThrow();
  });
  it.each([
    [data.replace("external_id", "wrong"), "columns"], [data.replace("A,", ","), "identity"],
    [data + "\r\n" + first, "identity"], [data.replace("2028-02-03", "20280203"), "dates"],
    [data.replace("confirmed", "not confirmed"), "reservation_csv"], [data.replace("2,0,MAD", "2e1,0,MAD"), "counts"],
    [data.replace("1,0,MAD,0.09", "1,0,,"), "incomplete_booking"], [data.replace("blocked,,,,,,,", "blocked,,,,,,MAD,1"), "priced_block"]
  ])("refuses invalid controlled input %#", async (csv, error) => {
    await expect(check([controls(csv)], csv)).rejects.toThrow(error);
  });
});
