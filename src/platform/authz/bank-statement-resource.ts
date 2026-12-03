/** Bank statement history covers both the retained source and its ledger location. */
export function bankStatementAccountResources(organizationId: string, accountId: string) {
  const statement = { type: "bank_statement", organizationId, id: accountId, financialRecordId: accountId, dataClass: "financial" } as const;
  return [statement, { ...statement, type: "financial_transaction" }] as const;
}
