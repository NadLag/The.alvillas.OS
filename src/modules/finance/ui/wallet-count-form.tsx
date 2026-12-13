"use client";
import { useState,useTransition } from "react";
import { useFinanceFormReady } from "./use-finance-form-ready";
import { useRouter } from "next/navigation";
import { useLocale,useTranslations } from "next-intl";
import { formatCurrencyAmount } from "@/i18n/format";
import { safeLocale } from "@/i18n/routing";
import { Money } from "@/platform/money/money";
import { normalizeAmountInput } from "@/platform/money/amount-input";
import { submitWalletCount } from "../application/wallet-count-actions";
import { walletCount,walletCorrection } from "../domain/wallet-count-input";

type Correction={countId:string;variance:string;accounts:{id:string;name:string}[]};
type Props={accountId:string;name:string;currency:string;balance:string;review:string;correction?:Correction};
type Draft={reason:string;purpose:string;counterpartId:string;actual:string;varianceAction:string;difference:string;commandId:string};

export function WalletCountForm({accountId,name,currency,balance,review,correction}:Props) {
  const t=useTranslations("WalletCount"),f=useTranslations("FinancialTransfers"),locale=safeLocale(useLocale());
  const router=useRouter(),[pending,start]=useTransition(),ready=useFinanceFormReady();
  const [draft,setDraft]=useState<Draft|null>(null);
  const [result,setResult]=useState<Awaited<ReturnType<typeof submitWalletCount>>|null>(null);
  const format=(value:string)=>formatCurrencyAmount(locale,value,currency);
  const advance=correction&&!correction.variance.startsWith("-");
  const selected=correction?.accounts.find(row=>row.id===draft?.counterpartId)?.name;
  return <form className="resource-form" data-testid={correction?"wallet-correction":"wallet-count"} aria-busy={pending}
    onSubmit={event=>{
      event.preventDefault();
      if(!ready||pending||result==="saved")return;
      const element=event.currentTarget;
      setResult(null);
      if(!draft){
        const form=new FormData(element),text=(key:string)=>{const value=form.get(key);return typeof value==="string"?value.trim():""};
        const actual=normalizeAmountInput(text("actual"));
        const base={accountId,currency,reason:text("reason"),commandId:crypto.randomUUID()};
        const valid=correction?walletCorrection.safeParse({...base,countId:correction.countId,purpose:text("purpose"),counterpartId:text("counterpartId")}):
          walletCount.safeParse({...base,review,actual,varianceAction:text("varianceAction")||undefined});
        if(!valid.success){setResult("validation");return}
        const difference=correction?.variance??Money.of(actual,currency).subtract(Money.of(balance,currency)).toJSON().amount;
        const varianceAction=text("varianceAction");
        if(!correction&&difference!=="0.00"&&varianceAction.length<6){setResult("validation");return}
        setDraft({reason:text("reason"),purpose:text("purpose"),counterpartId:text("counterpartId"),actual,
          varianceAction,difference,commandId:base.commandId});
        return;
      }
      start(async()=>{
        const base={accountId,currency,reason:draft.reason,commandId:draft.commandId};
        try{
          const status=correction?
            await submitWalletCount("correction",{...base,countId:correction.countId,purpose:draft.purpose,counterpartId:draft.counterpartId}):
            await submitWalletCount("count",{...base,review,actual:draft.actual,...draft.varianceAction?{varianceAction:draft.varianceAction}:{}});
          setResult(status);
          if(status==="saved")router.refresh();
        }catch{setResult("error")}
      });
    }}>
    <h2>{t(correction?"correct":"title")}</h2>
    {result==="saved"?<p role="status">{correction?f("saved"):t("countSaved")}</p>:result?
      <p role="alert">{result==="validation"||result==="conflict"?t(result):f(result)}</p>:null}
    <fieldset className="resource-form" disabled={!ready||pending||Boolean(draft)} hidden={Boolean(draft)}>
      {correction?<div className="form-grid two">
        <label className="field"><span>{f(advance?"from":"to")}</span>
          <select required name="counterpartId" defaultValue="">
            <option value="" disabled>{f("selectAccount")}</option>
            {correction.accounts.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}
          </select>
        </label>
        <label className="field"><span>{f("purpose")}</span><input name="purpose" required minLength={3} maxLength={500}/></label>
      </div>:<div className="form-grid two">
        <label className="field"><span>{t("actual")} ({currency})</span><input name="actual" inputMode="decimal" required maxLength={19}/></label>
        <label className="field"><span>{t("followUp")}</span><input name="varianceAction" minLength={6} maxLength={500}/></label>
      </div>}
      <label className="field"><span>{t(correction?"receipt":"reason")}</span><textarea name="reason" minLength={6} maxLength={500} required/></label>
    </fieldset>
    {draft?<dl className="detail-grid" data-testid="wallet-review">
      {correction?<><div><dt>{f("from")}</dt><dd>{advance?selected:name}</dd></div>
        <div><dt>{f("to")}</dt><dd>{advance?name:selected}</dd></div>
        <div><dt>{f("amount")}</dt><dd className="money-value">{format(draft.difference.replace(/^-/u,""))}</dd></div>
        <div><dt>{f("purpose")}</dt><dd>{draft.purpose}</dd></div></>:
        <><div><dt>{t("actual")}</dt><dd className="money-value">{format(draft.actual)}</dd></div>
          <div><dt>{t("variance")}</dt><dd className="money-value">{format(draft.difference)}</dd></div>
          {draft.varianceAction?<div><dt>{t("followUp")}</dt><dd>{draft.varianceAction}</dd></div>:null}</>}
      <div><dt>{t(correction?"receipt":"reason")}</dt><dd>{draft.reason}</dd></div>
    </dl>:null}
    <div className="form-actions">
      {draft?<button type="button" className="secondary-button" disabled={pending||result==="saved"} onClick={()=>{setDraft(null);setResult(null)}}>{t("edit")}</button>:null}
      <button className="primary-button" type="submit" disabled={!ready||pending||result==="saved"} data-testid={draft?"wallet-confirm":"wallet-review-button"}>
        {pending?f("saving"):draft?t(correction?"approve":"confirm"):t(correction?"reviewTransfer":"review")}
      </button>
    </div>
  </form>;
}
