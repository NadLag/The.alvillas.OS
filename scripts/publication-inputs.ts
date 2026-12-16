import { leadCapturePolicySchema } from "@/modules/crm/domain/lead-capture";
import { jsonbFingerprint } from "@/platform/http/command-fingerprint";
import { websiteLegalPolicySchema } from "@/platform/website/website-policy";

// Compare native policy values with a separately held review record. No authority to publish.
export function checkPublicationInputs(legal: unknown, capture: unknown, reviewed: unknown) {
  const { pages } = websiteLegalPolicySchema.parse(legal);
  const policy = leadCapturePolicySchema.parse(capture);
  const notice = policy.website_notice;
  if (!policy.channels.includes("WEBSITE") || !notice?.form) throw new Error("missing_assessment");
  const assessment = jsonbFingerprint(notice.form.notice_content);
  if (notice.notice_sha256 !== assessment) throw new Error("assessment_mismatch");
  const controls = {
    ...Object.fromEntries(Object.entries(pages).map(([key, { approval_reference, en, fr, ar }]) => [
      key, { approval_reference, sha256: jsonbFingerprint({ en, fr, ar }) }
    ])),
    assessment: { approval_reference: notice.approval_reference, sha256: assessment }
  };
  const digest = jsonbFingerprint(controls);
  if (jsonbFingerprint(reviewed) !== digest) throw new Error("review_mismatch");
  return { matched: true, published: false, pages: Object.keys(pages).length, digest };
}
