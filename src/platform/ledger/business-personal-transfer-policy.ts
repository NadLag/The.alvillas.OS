import { z } from "zod";

export const businessPersonalTransferPolicyKey = "finance.business_personal_transfers";
export const shareholderPrincipalAccountType = "SHAREHOLDER_LIABILITY";
export const shareholderPrincipalBucket = "SHAREHOLDER_PRINCIPAL";
export const shareholderPrincipalJournalSource = z.object({
  shareholder_person_id: z.uuid(),
  bank_statement_line_id: z.uuid(),
  policy_rule_id: z.uuid(),
  agreement_document_id: z.uuid()
});
export const shareholderPrincipalApprovalSource = z.object({
  policyRuleId: z.uuid(),
  bankLineId: z.uuid(),
  bankReconciliationId: z.uuid(),
  shareholderPersonId: z.uuid(),
  agreementDocumentId: z.uuid(),
  commandFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  reversalOf: z.uuid().nullable()
});

const shareholderPrincipalBinding = z.strictObject({
  shareholder_person_id: z.uuid(),
  household_id: z.uuid(),
  agreement_document_id: z.uuid(),
  currency: z.literal("MAD")
});
const categorySchema = z.strictObject({
  category: z.string().trim().min(1).max(80),
  cash_account_code: z.string().trim().min(1).max(120),
  company_account_code: z.string().trim().min(1).max(120),
  principal: shareholderPrincipalBinding.optional()
}).refine(row => row.cash_account_code !== row.company_account_code);

export const businessPersonalTransferPolicySchema = z.object({
  approval_reference: z.string().trim().min(1).max(240),
  categories: z.array(categorySchema).min(1).max(100)
}).strict().superRefine(({ categories }, ctx) => {
  const names = new Set<string>();
  const shareholders = new Set<string>();
  const liabilities = new Set<string>();
  for (const [index, category] of categories.entries()) {
    if (names.has(category.category)) ctx.addIssue({ code: "custom", path: ["categories", index, "category"], message: "Transfer categories must be unique" });
    names.add(category.category);
    if (!category.principal) continue;

    const { shareholder_person_id: shareholder } = category.principal;
    if (shareholders.has(shareholder)) {
      ctx.addIssue({ code: "custom", path: ["categories", index, "principal", "shareholder_person_id"], message: "Use one principal mapping per shareholder" });
    }
    if (liabilities.has(category.company_account_code)) {
      ctx.addIssue({ code: "custom", path: ["categories", index, "company_account_code"], message: "Each shareholder requires a separate liability account" });
    }
    shareholders.add(shareholder);
    liabilities.add(category.company_account_code);
  }
});
