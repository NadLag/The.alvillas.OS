import type { Prisma } from "@prisma/client";
import { Money } from "@/platform/money/money";
import type { Resource } from "./authorize";

/** Bank statement history covers both the retained source and its ledger location. */
export function bankStatementAccountResources(organizationId: string, accountId: string) {
  const statement = { type: "bank_statement", organizationId, id: accountId, financialRecordId: accountId, dataClass: "financial" } as const;
  return [statement, { ...statement, type: "financial_transaction" }] as const;
}

type BankPostingAuthorityFact = {
  transactionId: string;
  currency: string;
  amount: Prisma.Decimal;
  transaction: { occurredAt: Date };
};

/** Authorization covers the full original bank legs selected for each journal and currency. */
export function bankReconciliationPostingResources(organizationId: string, postings: readonly BankPostingAuthorityFact[]): Resource[] {
  const exposure = new Map<string, { id: string; amount: Money; occurredAt: Date }>();
  for (const posting of postings) {
    const key = posting.transactionId + ":" + posting.currency;
    const amount = (exposure.get(key)?.amount ?? Money.zero(posting.currency)).add(Money.of(posting.amount.toFixed(2), posting.currency));
    exposure.set(key, { id: posting.transactionId, amount, occurredAt: posting.transaction.occurredAt });
  }
  return [...exposure.values()].map(({ id, amount, occurredAt }) => ({
    type: "financial_transaction", organizationId, id, financialRecordId: id, dataClass: "financial", amount: amount.toJSON().amount, occurredAt
  }));
}
