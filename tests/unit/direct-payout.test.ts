import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { directEvidenceInput, frozenDirectTerms } from "@/modules/finance/domain/direct-payout-evidence";

const terms = { schemaVersion: 1, payoutId: randomUUID(), ownerId: randomUUID(), propertyId: randomUUID(), reservationId: randomUUID(),
  fundingAccountId: randomUUID(), methodSnapshotHash: "1".repeat(64), expectedSettlementAt: "2026-01-20T09:00:00.000Z",
  amount: { amount: "20.03", currency: "MAD" }, payout: { cadence: "OTA_SPLIT_EXPECTED_SETTLEMENT" } };
const verify = { operation: "VERIFY", receiptId: randomUUID(), transactionId: randomUUID(), sha256: "a".repeat(64),
  previous: null, commandId: randomUUID(), confirmed: true, amount: "20.03", currency: "MAD", paymentReference: "ABC-20" };

describe("Direct platform payment evidence", () => {
  it("binds exact currency, cents, payment and predecessor without accepting caller-supplied terms", () => {
    expect(directEvidenceInput.parse({ ...verify, currency: "mad" })).toEqual(verify);
    expect(directEvidenceInput.parse({ ...verify, amount: "9999999999999999.99" })).toMatchObject({ amount: "9999999999999999.99" });
    expect(frozenDirectTerms.parse(terms)).toEqual(terms);
  });
  it.each([{ amount: 20 }, { amount: "20.030" }, { amount: "2e3" }, { amount: "-20" }, { previous: undefined },
    { confirmed: false }, { paymentReference: " " }, { sha256: "abc" }, { ownerId: randomUUID() }, { terms }])("rejects a malformed or over-specified confirmation %#", changes => {
      expect(directEvidenceInput.safeParse({ ...verify, ...changes }).success).toBe(false);
    });
  it.each([{ payout: { cadence: "PER_BOOKING" } }, { expectedSettlementAt: null }, { reservationId: null },
    { methodSnapshotHash: null }, { schemaVersion: 2 }])("fails closed on unbound or unrelated terms %#", changes => {
      expect(frozenDirectTerms.safeParse({ ...terms, ...changes }).success).toBe(false);
    });
});
