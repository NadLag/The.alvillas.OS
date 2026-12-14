import { z } from "zod";

export const guestPrivacyPolicyKey = "privacy.guest_contact";
export const guestContactFields = ["displayName", "phone", "email"] as const;
const selectedFields = z.array(z.enum(guestContactFields)).max(guestContactFields.length)
  .refine(values => new Set(values).size === values.length);
const seconds = z.number().int().positive().max(2147483647);

// Each operation is opt-in. A hold always overrides an otherwise effective erase rule.
export const guestPrivacyPolicySchema = z.strictObject({
  scope: z.literal("GUEST_DIRECTORY_CONTACT_ONLY"),
  approval_reference: z.string().trim().min(1).max(240),
  export_fields: selectedFields,
  erase_fields: selectedFields,
  minimum_retention_seconds: seconds,
  request_validity_seconds: seconds,
  hold_guest_ids: z.array(z.uuid().toLowerCase()).max(10000)
    .refine(ids => new Set(ids).size === ids.length)
});
export type GuestPrivacyPolicy = z.infer<typeof guestPrivacyPolicySchema>;

export const guestPrivacyQuery = z.strictObject({ reservationId: z.uuid().toLowerCase() });
const operation = z.enum(["EXPORT", "ERASE"]);
const reference = z.uuid().toLowerCase();
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/u);
export const guestPrivacyIntent = guestPrivacyQuery.extend({
  caseId: reference, operation, identityChecked: z.literal(true), review: fingerprint
});
export const guestPrivacyDecision = guestPrivacyQuery.extend({
  caseId: reference, decision: z.enum(["APPROVE", "DECLINE"]), reference, review: fingerprint
});
export const guestPrivacyExport = guestPrivacyQuery.extend({ caseId: reference, review: fingerprint });

export const guestPrivacyReceipt = z.strictObject({
  caseId: reference, operation, guestId: reference, reservationId: reference, personId: reference,
  policyId: reference, policyVersion: z.number().int().positive(), review: fingerprint,
  fields: selectedFields.refine(fields => fields.length > 0), expiresAt: z.iso.datetime(), identityChecked: z.literal(true)
});
export const guestPrivacyResolution = z.strictObject({
  caseId: reference, requestEventId: reference, personId: reference,
  decision: z.enum(["APPROVE", "DECLINE"]), reference, review: fingerprint
});

const contactExport = z.strictObject({
  displayName: z.string().optional(),
  email: z.string().optional(),
  phone: z.string().optional()
});

// Both the serializer and the downloaded file must match the entire approved selection.
export function approvedContacts(input: unknown, fields: readonly (typeof guestContactFields)[number][]) {
  const parsed = contactExport.safeParse(input);
  if (!parsed.success || !fields.length || new Set(fields).size !== fields.length ||
      Object.keys(parsed.data).length !== fields.length || !fields.every(field => typeof parsed.data[field] === "string")) {
    return null;
  }
  return parsed.data;
}

export function contactPrivacyPlan(policy: GuestPrivacyPolicy, guest: {
  id: string;
  displayName: string | null;
  email: string | null;
  phone: string | null;
  lastActivity: Date;
  protectedReferences: boolean;
}, now: Date) {
  const fields = guestContactFields.filter(field => guest[field] !== null);
  const exportable = fields.filter(field => policy.export_fields.includes(field));
  const erasable = fields.filter(field => policy.erase_fields.includes(field));
  const eligibleAt = new Date(guest.lastActivity.getTime() + policy.minimum_retention_seconds * 1000);
  const hold = guest.protectedReferences || policy.hold_guest_ids.includes(guest.id.toLowerCase());
  const retained = hold || !(eligibleAt.getTime() <= now.getTime());
  return { EXPORT: exportable, ERASE: retained ? [] : erasable, retained: retained && erasable.length > 0 };
}
