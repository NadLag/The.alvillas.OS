import { shareholderPrincipalBucket } from "@/platform/ledger/business-personal-transfer-policy";
import { Money } from "@/platform/money/money";

export class ShareholderPrincipalConflict extends Error {
  constructor() {
    super("shareholder_principal_conflict");
  }
}

export function shareholderPrincipalPostings(input: {
  bankAccountId: string;
  liabilityAccountId: string;
  shareholderPersonId: string;
  bankLineId: string;
  policyRuleId: string;
  agreementDocumentId: string;
  signedBankAmount: Money;
  availablePrincipal: Money;
}) {
  const bank = input.signedBankAmount;
  const available = input.availablePrincipal;
  if (bank.currency !== "MAD" || available.currency !== bank.currency || bank.amount.isZero() ||
      available.amount.isNegative() || input.bankAccountId === input.liabilityAccountId) {
    throw new ShareholderPrincipalConflict();
  }
  const repayment = bank.amount.isNegative();
  const amount = repayment ? Money.zero(bank.currency).subtract(bank) : bank;
  if (repayment && amount.amount.gt(available.amount)) throw new ShareholderPrincipalConflict();

  const dimensions = {
    shareholder_person_id: input.shareholderPersonId,
    bank_statement_line_id: input.bankLineId,
    policy_rule_id: input.policyRuleId,
    agreement_document_id: input.agreementDocumentId
  };
  const common = { amount, bucket: shareholderPrincipalBucket, dimensions };
  return [
    { ...common, ledgerAccountId: input.bankAccountId, side: repayment ? "CREDIT" : "DEBIT" },
    { ...common, ledgerAccountId: input.liabilityAccountId, side: repayment ? "DEBIT" : "CREDIT" }
  ] as const;
}
