import * as z from "zod/mini";

const phone = z.string().check(z.trim(), z.regex(/^\+?[0-9]{2,15}$/u));
const instructions = z.string().check(z.trim(), z.minLength(1), z.maxLength(1500));

export const guestHubPropertyInformationSchema = z.strictObject({
  wifi: z.optional(z.strictObject({
    network: z.string().check(z.trim(), z.minLength(1), z.maxLength(100)),
    password: z.optional(z.string().check(z.minLength(1), z.maxLength(100)))
  })),
  supportPhone: z.optional(phone),
  emergencyPhone: z.optional(phone),
  instructions: z.optional(z.strictObject({ en: instructions, fr: instructions, ar: instructions }))
});

export const guestHubCheckInRequirementSchema = z.enum([
  "PROFILE", "ARRIVAL_DETAILS", "DEPARTURE_DETAILS", "HOUSE_RULES", "IDENTITY_DOCUMENTS", "SIGNED_AGREEMENT"
]);

export const guestHubCheckInReadinessSchema = z.strictObject({
  ready: z.boolean(),
  requirements: z.array(z.strictObject({ form: guestHubCheckInRequirementSchema, complete: z.boolean() }))
});
