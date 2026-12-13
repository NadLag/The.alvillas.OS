import { z } from "zod";

export const id=z.uuid().transform(value=>value.toLowerCase());
export const digest=z.string().regex(/^[a-f0-9]{64}$/u);
const amount=z.string().regex(/^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/u);
const reason=z.string().trim().min(6).max(500);
const wallet={accountId:id,currency:z.string().regex(/^[A-Z]{3}$/u)};
export const walletQuery=z.strictObject({...wallet,after:id.optional()});
export const walletCount=z.strictObject({...wallet,review:digest,commandId:id,actual:amount,reason,
  varianceAction:reason.optional()});
export const walletCorrection=z.strictObject({...wallet,countId:id,commandId:id,counterpartId:id,reason,
  purpose:z.string().trim().min(3).max(500)});
