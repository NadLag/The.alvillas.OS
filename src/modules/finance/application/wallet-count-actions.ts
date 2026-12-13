"use server";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { auth } from "@/platform/auth/session";
import { captureException } from "@/platform/observability/sentry";
import { financeActorContextFromSession } from "./finance-access";
import { FinancialTransferAccessError,FinancialTransferConfigurationError,FinancialTransferConflictError } from "./financial-transfer-service";
import { AccountingPeriodClosedError } from "../domain/accounting-period";
import { ReconciliationSourceError } from "../domain/reconciliation";
import { correctWalletCount,recordWalletCount,WalletCountAccessError,WalletCountConflictError } from "./wallet-count-service";

export async function submitWalletCount(kind:"count"|"correction",command:unknown) {
  const requestId=crypto.randomUUID();
  try {
    const actor=await financeActorContextFromSession(await auth());
    if(!actor || (kind!=="count"&&kind!=="correction"))throw new WalletCountAccessError();
    if(kind==="count")await recordWalletCount(actor,command,{requestId});
    else await correctWalletCount(actor,command,{requestId});
    for(const path of ["finance/accounts/[accountId]/reconciliation","finance/transfers","team/[personId]","field/wallet"])
      revalidatePath("/[locale]/app/"+path,"page");
    return "saved" as const;
  } catch(error) {
    if(error instanceof WalletCountAccessError || error instanceof FinancialTransferAccessError)return "forbidden" as const;
    if(error instanceof WalletCountConflictError || error instanceof FinancialTransferConflictError)return "conflict" as const;
    if(error instanceof z.ZodError || error instanceof ReconciliationSourceError || error instanceof FinancialTransferConfigurationError)return "validation" as const;
    if(error instanceof AccountingPeriodClosedError)return "closed" as const;
    await captureException(error,{source:"api",requestId,tags:{feature:"wallet-count"}});
    return "error" as const;
  }
}
