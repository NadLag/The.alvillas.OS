import { z } from "zod";

export const websiteAnalyticsPolicyKey = "website.analytics";

export const websiteAnalyticsPolicySchema = z.object({
  enabled: z.boolean(),
  approval_reference: z.string().trim().min(1).max(240),
  window_seconds: z.number().int().positive().max(86400),
  maximum_events: z.number().int().positive().max(2147483647)
}).strict();

export const websiteLegalPolicyKey = "website.legal";
// Only public notices belong here. The assessment form binds its own notice
// digest. Staff and owner contracts remain in the private document archive.
export const websiteLegalPageSchema = z.enum([
  "privacy", "terms", "cookies", "guest-privacy", "retention", "data-rights", "legal-notices"
]);

// These delimiters identify outstanding decisions in the multilingual review pack.
export function resolvedReviewText(value: string) {
  return !/[⟦⟧]|\bDRAFT_ONLY\b/iu.test(value);
}

const reviewedText = (limit: number) => z.string().trim().min(1).max(limit).refine(resolvedReviewText);
const legalCopy = z.object({
  title: reviewedText(240),
  sections: z.array(z.object({
    heading: reviewedText(240).optional(),
    paragraphs: z.array(reviewedText(8000)).min(1).max(12)
  }).strict()).min(1).max(24)
}).strict();

export const websiteLegalPolicySchema = z.object({
  pages: z.partialRecord(websiteLegalPageSchema, z.object({
    approval_reference: reviewedText(240),
    en: legalCopy,
    fr: legalCopy,
    ar: legalCopy
  }).strict()).refine(pages => Object.keys(pages).length > 0)
}).strict();
