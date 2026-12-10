import { describe, expect, it } from "vitest";
import { businessPersonalTransferPolicySchema, shareholderPrincipalBucket } from "@/platform/ledger/business-personal-transfer-policy";
import { Money } from "@/platform/money/money";
import { ShareholderPrincipalConflict, shareholderPrincipalPostings } from "@/modules/finance/domain/shareholder-principal";

const bank = "10000000-0000-4000-8000-000000000001";
const liability = "10000000-0000-4000-8000-000000000002";
const shareholder = "10000000-0000-4000-8000-000000000003";
const bankLine = "10000000-0000-4000-8000-000000000004";
const rule = "10000000-0000-4000-8000-000000000005";
const agreement = "10000000-0000-4000-8000-000000000006";
const household = "10000000-0000-4000-8000-000000000007";
const otherShareholder = "10000000-0000-4000-8000-000000000008";

function source(signedBankAmount: string, availablePrincipal: string) {
  return { bankAccountId: bank, liabilityAccountId: liability, shareholderPersonId: shareholder, bankLineId: bankLine,
    policyRuleId: rule, agreementDocumentId: agreement, signedBankAmount: Money.of(signedBankAmount, "MAD"),
    availablePrincipal: Money.of(availablePrincipal, "MAD") };
}

describe("MAD shareholder principal", () => {
  it("records exact opposite bank and liability legs for a receipt and repayment", () => {
    const receipt = shareholderPrincipalPostings(source("1000.07", "0.00"));
    const repayment = shareholderPrincipalPostings(source("-250.04", "1000.07"));
    expect(receipt.map(line => [line.ledgerAccountId, line.side, line.amount.toJSON().amount])).toEqual([
      [bank, "DEBIT", "1000.07"], [liability, "CREDIT", "1000.07"]
    ]);
    expect(repayment.map(line => [line.ledgerAccountId, line.side, line.amount.toJSON().amount])).toEqual([
      [bank, "CREDIT", "250.04"], [liability, "DEBIT", "250.04"]
    ]);
    expect(repayment[1]).toMatchObject({ bucket: shareholderPrincipalBucket, dimensions: {
      shareholder_person_id: shareholder, bank_statement_line_id: bankLine, policy_rule_id: rule, agreement_document_id: agreement
    } });
  });

  it("accepts exact repayment and rejects one cent over principal, zero and non-MAD sources", () => {
    expect(shareholderPrincipalPostings(source("-750.03", "750.03"))[1].side).toBe("DEBIT");
    for (const fixture of [source("-750.04", "750.03"), source("0.00", "1000.07"),
      { ...source("50.00", "20.00"), signedBankAmount: Money.of("50.00", "EUR") }]) {
      expect(() => shareholderPrincipalPostings(fixture)).toThrow(ShareholderPrincipalConflict);
    }
  });

  it("keeps older mappings compatible and assigns different principal accounts to different shareholders", () => {
    const category = { category: "principal_mad", cash_account_code: "BANK_COMPANY_MAD", company_account_code: "ALVILLAS_SHAREHOLDER_4463_A" };
    const version = { approval_reference: "Synthetic authorized policy", categories: [category] };
    const principal = { shareholder_person_id: shareholder, household_id: household, agreement_document_id: agreement, currency: "MAD" };
    const binding = { ...category, principal };
    expect(businessPersonalTransferPolicySchema.safeParse(version).success).toBe(true);
    expect(businessPersonalTransferPolicySchema.safeParse({ ...version, categories: [binding, { ...binding,
      category: "other_principal_mad", company_account_code: "ALVILLAS_SHAREHOLDER_4463_B", principal: { ...principal, shareholder_person_id: otherShareholder }
    }] }).success).toBe(true);
    expect(businessPersonalTransferPolicySchema.safeParse({ ...version, categories: [binding, { ...binding,
      category: "duplicate_liability", principal: { ...principal, shareholder_person_id: otherShareholder }
    }] }).success).toBe(false);
    expect(businessPersonalTransferPolicySchema.safeParse({ ...version, categories: [binding, { ...binding,
      category: "duplicate_shareholder", company_account_code: "ALVILLAS_SHAREHOLDER_4463_C"
    }] }).success).toBe(false);
  });
});
