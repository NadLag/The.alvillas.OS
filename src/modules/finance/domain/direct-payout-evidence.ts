import { z } from "zod";

const id = z.uuid().toLowerCase();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const receipt = z.strictObject({ receiptId: id, transactionId: id, sha256: digest });
const review = receipt.extend({ previous: id.nullable(), commandId: id });
export const directEvidenceInput = z.discriminatedUnion("operation", [
  receipt.extend({ operation: z.literal("REVIEW") }),
  review.extend({ operation: z.literal("VERIFY"), amount: z.string().trim().regex(/^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/u),
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/u),
    paymentReference: z.string().trim().min(3).max(160), confirmed: z.literal(true) }),
  review.extend({ operation: z.literal("WITHDRAW"), reason: z.string().trim().min(6).max(500) })
]);
export const directEvidenceView = z.strictObject({
  state: z.enum(["OPEN", "VERIFIED", "WITHDRAWN", "REPLACED"]), previous: id.nullable(),
  verifiedHere: z.boolean(), downloaded: z.boolean()
});
export const directEvidenceRecorded = z.strictObject({
  commandId: id, previous: id.nullable(), sequence: z.number().int().positive(), payoutId: id, transactionId: id,
  sha256: digest, version: z.number().int().positive(), state: z.enum(["VERIFIED", "WITHDRAWN"]),
  methodSnapshotHash: digest, policyFingerprint: digest
});
export const directEvidenceAction = "finance.financial_attachment.direct_payout_reviewed";

export const frozenDirectTerms = z.object({
  schemaVersion: z.literal(1), payoutId: id, ownerId: id, propertyId: id, reservationId: id,
  fundingAccountId: id, methodSnapshotHash: digest, expectedSettlementAt: z.iso.datetime(),
  amount: z.object({ currency: z.string(), amount: z.string() }),
  payout: z.object({ cadence: z.literal("OTA_SPLIT_EXPECTED_SETTLEMENT") })
});
