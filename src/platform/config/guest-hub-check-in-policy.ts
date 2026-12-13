import { z } from "zod";
import { guestHubCheckInReadinessSchema, guestHubCheckInRequirementSchema } from "./guest-hub-disclosed-information";

export const guestHubCheckInPolicyKey = "guest_hub.check_in";
export { guestHubCheckInReadinessSchema, guestHubCheckInRequirementSchema };
export type GuestHubCheckInRequirement = z.infer<typeof guestHubCheckInRequirementSchema>;

export const guestHubCheckInPolicySchema = z.object({
  source: z.literal("NATIVE_GUEST_FORM_EVIDENCE"),
  enabled: z.boolean(),
  required_forms: z.array(guestHubCheckInRequirementSchema).max(guestHubCheckInRequirementSchema.options.length)
    .refine(forms => new Set(forms).size === forms.length, "guest_check_in_requires_distinct_forms")
}).strict().refine(policy => !policy.enabled || policy.required_forms.length > 0, {
  path: ["required_forms"], message: "enabled_guest_check_in_requires_explicit_forms"
});

export type GuestHubCheckInReadiness = z.infer<typeof guestHubCheckInReadinessSchema>;
