import Link from "next/link";
import { notFound,redirect } from "next/navigation";
import { getTranslations,setRequestLocale } from "next-intl/server";
import { z } from "zod";
import { AdminShell,ShellHeader } from "@/design-system/shells";
import { safeLocale } from "@/i18n/routing";
import { formatCurrencyAmount,formatDateTime } from "@/i18n/format";
import { auth } from "@/platform/auth/session";
import { financeActorContextFromSession } from "@/modules/finance/application/finance-access";
import { WalletCountAccessError,WalletCountConflictError,walletCountWorkspace } from "@/modules/finance/application/wallet-count-service";
import { listPaymentAccounts,PaymentAccountAccessError } from "@/modules/finance/application/payment-account-service";
import { isExpenseFundingAccount } from "@/modules/finance/domain/expense";
import { WalletCountForm } from "@/modules/finance/ui/wallet-count-form";

export const dynamic="force-dynamic";
export default async function WalletReconciliation({params,searchParams}:{
  params:Promise<{locale:string;accountId:string}>;
  searchParams:Promise<{currency?:string;after?:string;q?:string;accountsAfter?:string}>;
}) {
  const {locale:language,accountId}=await params,locale=safeLocale(language);
  setRequestLocale(locale);
  const actor=await financeActorContextFromSession(await auth());
  if(!actor)redirect(`/${locale}/login`);
  const query=await searchParams;
  const t=await getTranslations("WalletCount"),f=await getTranslations("FinancialTransfers");
  let report:Awaited<ReturnType<typeof walletCountWorkspace>>;
  let options:Awaited<ReturnType<typeof listPaymentAccounts>>|undefined;
  try{
    report=await walletCountWorkspace(actor,{accountId,currency:query.currency,after:query.after});
    if(report.rows.some(row=>row.mayCorrect))options=await listPaymentAccounts(actor,{query:query.q,after:query.accountsAfter});
  }catch(error){
    if(error instanceof z.ZodError || error instanceof WalletCountAccessError || error instanceof WalletCountConflictError ||
        error instanceof PaymentAccountAccessError)notFound();
    throw error;
  }
  const {currency,balance,name,review}=report,form={accountId,currency,balance,name,review};
  const amounts=(value:string)=>formatCurrencyAmount(locale,value,currency);
  const path=`/${locale}/app/finance/accounts/${accountId}/reconciliation`;
  const accounts=(options?.accounts??[]).filter(a=>!a.teamWallet && a.accountType!=="STAFF_WALLET" && isExpenseFundingAccount(a))
    .map(a=>({id:a.id,name:a.name}));
  return <AdminShell className="resource-page financial-transfer-page" testId="wallet-reconciliation-page">
    <ShellHeader eyebrow={t("title")} title={name} subtitle={t("description")}
      actions={<Link className="secondary-button" href={`/${locale}/app/finance/accounts`}>{f("back")}</Link>}/>
    <form className="resource-form" action={path}>
      <label className="field"><span>{f("currency")}</span>
        <select name="currency" defaultValue={currency}>{report.currencies.map(code=><option key={code} value={code}>{code}</option>)}</select>
      </label>
      <button type="submit" className="secondary-button">{t("show")}</button>
    </form>
    <dl className="detail-grid"><div><dt>{t("expected")}</dt><dd className="money-value" data-testid="wallet-expected">{amounts(balance)}</dd></div></dl>
    <WalletCountForm key={review} {...form}/>
    <section aria-label={t("history")}><h2>{t("history")}</h2>
      {report.rows.length?<ul className="resource-list">{report.rows.map(row=>
        <li className="resource-card" key={row.id} data-testid="wallet-count-row">
          <h3 data-testid="wallet-count-state">{t(row.status)}</h3>
          <dl className="detail-grid">
            <div><dt>{f("recordedUtc")}</dt><dd><time dateTime={row.at}>{formatDateTime(locale,new Date(row.at),{timeZone:"UTC"})}</time></dd></div>
            {(["expected","actual","variance"] as const).map(field=><div key={field}><dt>{t(field)}</dt>
              <dd className="money-value" data-testid={"wallet-"+field+"-amount"}>{amounts(row[field])}</dd></div>)}
            <div><dt>{t("reason")}</dt><dd>{row.reason}</dd></div>
            {row.varianceAction?<div><dt>{t("followUp")}</dt><dd>{row.varianceAction}</dd></div>:null}
          </dl>
          {row.status==="open"?<p>{t("separate")}</p>:null}
          {row.mayCorrect?<><form className="resource-form" action={path}>
            <input type="hidden" name="currency" value={currency}/>
            <label className="field"><span>{f("searchAccounts")}</span><input name="q" defaultValue={query.q} maxLength={120}/></label>
            <button className="secondary-button" type="submit">{f("search")}</button>
            {options?.next?<Link className="secondary-button" href={path+"?"+new URLSearchParams({currency,q:query.q??"",accountsAfter:options.next}).toString()}>{f("nextAccounts")}</Link>:null}
          </form><WalletCountForm {...form} key={JSON.stringify([row.id,review,query.q,query.accountsAfter])}
            correction={{countId:row.id,variance:row.variance,accounts}}/></>:null}
        </li>)}</ul>:<p>{t("empty")}</p>}
      {report.next?<Link className="secondary-button" href={path+"?"+new URLSearchParams({currency,after:report.next}).toString()}>{f("nextHistory")}</Link>:null}
      {query.after?<Link className="secondary-button" href={path+"?"+new URLSearchParams({currency}).toString()}>{t("history")}</Link>:null}
    </section>
  </AdminShell>;
}
