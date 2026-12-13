import { z } from "zod";
import { commandFingerprint } from "@/platform/http/command-fingerprint";
import { Money } from "@/platform/money/money";
import { reconciliationEvidencePlan } from "./reconciliation";
import { moneyReconciliationMeasure } from "./reconciliation-money";
import { reconciliationEvidenceSnapshotSchema } from "./reconciliation-snapshot";

import { id,digest,walletCount,walletCorrection } from "./wallet-count-input";
export { walletCount,walletCorrection,walletQuery } from "./wallet-count-input";
export const walletReceipt=z.strictObject({
  command:walletCount,walletId:id,personId:id,movements:digest,
  minorUnit:z.number().int().min(0).max(2),plan:reconciliationEvidenceSnapshotSchema
});
export const walletCorrectionReceipt=z.strictObject({command:walletCorrection,transactionId:id});
export const walletCountAction="wallet.reconciliation.recorded";
export const walletCorrectionAction="wallet.adjustment.created";

export function walletCountPlan(command:z.infer<typeof walletCount>,balance:string,movements:string,minorUnit:number) {
  const {currency,accountId,actual,commandId,reason,varianceAction}=command;
  const expectedKey="wallet:"+accountId, actualKey="count:"+commandId;
  const zero=Money.zero(currency);
  function allocation(sourceKey:string,value:string) {
    const original=Money.of(value,currency);
    return original.equals(zero)?[]:[{sourceKey,original,allocatedBefore:zero,
      amount:original.amount.isNegative()?zero.subtract(original):original}];
  }
  return reconciliationEvidencePlan(moneyReconciliationMeasure(currency,minorUnit),{
    expected:allocation(expectedKey,balance),actual:allocation(actualKey,actual),reason,varianceAction:varianceAction??null,
    evidence:[{side:"EXPECTED",sourceKey:expectedKey,fingerprint:movements},
      {side:"ACTUAL",sourceKey:actualKey,fingerprint:commandFingerprint(command)}]
  });
}

export function walletCorrectionTransfer(input:z.infer<typeof walletCorrection>,receipt:z.infer<typeof walletReceipt>) {
  const difference=Money.of(receipt.plan.variance,receipt.command.currency);
  if(input.accountId!==receipt.command.accountId || input.currency!==difference.currency ||
      input.counterpartId===input.accountId || difference.amount.isZero()) throw new Error("invalid_wallet_correction");
  const advance=difference.amount.isPositive();
  return {kind:advance?"ADVANCE" as const:"RETURN" as const,
    fromAccountId:advance?input.counterpartId:input.accountId,toAccountId:advance?input.accountId:input.counterpartId,
    currency:input.currency,amount:difference.amount.abs().toFixed(2),purpose:input.purpose,reason:input.reason,idempotencyKey:input.commandId};
}
