"use client";
import {useCallback,useContext,useEffect,useRef,useState,type FormEvent} from "react";
import {useTranslations} from "next-intl";
import type {z} from "zod";
import type {AppLocale} from "@/i18n/routing";
import {localizedText} from "@/i18n/content";
import {SkeletonBlock} from "@/design-system/shells";
import {readCommandNonce,writeCommandNonce,clearCommandNonce} from "@/platform/http/command-nonce";
import {guestHubStayDetailsViewSchema,guestHubStayDetailsReviewSchema,guestHubStayDetailsReceiptSchema,guestHubStayDetailsRecoveryResultSchema,guestHubStayDetailsValidationResponseSchema} from "../domain/guest-hub-stay-details-contract";
import {guestHubStayDetailsValuesSchema,guestHubStayTravelMethodSchema,type GuestHubStayDetailsValues,type GuestHubStayDetailsField} from "../domain/guest-hub-stay-details-policy";
import {guestHubRequest,GuestHubBrowserError,GuestHubBrowserValidationError,type GuestHubBrowserState} from "./guest-hub-browser";
import {GuestHubCheckInRefresh} from "./guest-hub-check-in-refresh";

type View=z.infer<typeof guestHubStayDetailsViewSchema>;
type Review=z.infer<typeof guestHubStayDetailsReviewSchema>;
type Issues=z.infer<typeof guestHubStayDetailsValidationResponseSchema>["fields"];
class StayDetailsNonceStorageError extends Error{}
const validationFields=(value:unknown)=>{const parsed=guestHubStayDetailsValidationResponseSchema.safeParse(value);return parsed.success?parsed.data.fields:null;};
export function GuestHubStayDetailsForm({locale,linkId,onClose}:{locale:AppLocale;linkId:string;onClose:()=>void}){
 const refreshCheckIn = useContext(GuestHubCheckInRefresh);
 const t=useTranslations("GuestStayDetails"),[view,setView]=useState<View|null>(null),[values,setValues]=useState<GuestHubStayDetailsValues>({}),[acknowledged,setAcknowledged]=useState(false),[review,setReview]=useState<Review|null>(null),[issues,setIssues]=useState<Issues>({}),[state,setState]=useState<GuestHubBrowserState|"storage_unavailable">("loading"),[busy,setBusy]=useState(true),[pending,setPending]=useState(false),[unrecorded,setUnrecorded]=useState(false),[notice,setNotice]=useState<"saved"|"recovered"|null>(null);
 const controller=useRef<AbortController|null>(null),epoch=useRef(0),busyRef=useRef(false),nonce=useRef<string|null>(null),key="alvillas:guest-stay-details:"+linkId,path="links/"+linkId+"/stay-details/";
 const active=useCallback((own:number)=>own===epoch.current&&!controller.current?.signal.aborted,[]),invalidate=useCallback(()=>{controller.current?.abort();epoch.current++;busyRef.current=false;},[]);
 const clearPrivate=useCallback(()=>{setView(null);setValues({});setReview(null);setIssues({});setAcknowledged(false);},[]);
 const load=useCallback(async(signal:AbortSignal,own:number)=>{
  const original = nonce.current ?? readCommandNonce(key);
  let recorded = false;
  if (original) {
   nonce.current = original;
   const recovered = guestHubStayDetailsRecoveryResultSchema.parse(await guestHubRequest(path+"recover", {idempotencyKey:original}, signal));
   if (recovered.linkId !== linkId || recovered.idempotencyKey !== original) throw new GuestHubBrowserError("uncertain");
   if (!active(own)) return;
   setPending(true);
   recorded = recovered.recorded;
   if (recorded) {
    clearCommandNonce(key, original);
    nonce.current = null;
    setPending(false);
    setUnrecorded(false);
    setNotice("recovered");
   } else setUnrecorded(true);
  }
  const data = guestHubStayDetailsViewSchema.parse(await guestHubRequest(path+"view", {}, signal));
  if (data.linkId !== linkId) throw new GuestHubBrowserError("link_unavailable");
  if (!active(own)) return;
  setView(data);
  setValues(data.values);
  setAcknowledged(false);
  setIssues({});
  setState("ready");
  if (recorded) refreshCheckIn("ARRIVAL_DETAILS", "DEPARTURE_DETAILS");
 }, [key,path,linkId,active,refreshCheckIn]);
 const perform=useCallback(async(work:(signal:AbortSignal,own:number)=>Promise<void>)=>{if(busyRef.current)return;busyRef.current=true;setBusy(true);setState("loading");controller.current?.abort();const selected=new AbortController();controller.current=selected;const own=++epoch.current;try{await work(selected.signal,own);}catch(error){if(active(own)){if(error instanceof GuestHubBrowserValidationError){const parsed=guestHubStayDetailsValidationResponseSchema.safeParse({error:"validation",fields:error.fields});if(parsed.success){setIssues(parsed.data.fields);setState("validation");return;}}clearPrivate();setState(error instanceof StayDetailsNonceStorageError?"storage_unavailable":error instanceof GuestHubBrowserError?error.state:"unavailable");}}finally{if(active(own)){busyRef.current=false;setBusy(false);}}},[active,clearPrivate]);
 const refresh=useCallback(()=>{clearPrivate();void perform(load);},[clearPrivate,perform,load]);
 useEffect(()=>{const selected=new AbortController();controller.current=selected;const own=++epoch.current;busyRef.current=true;void load(selected.signal,own).catch(error=>{if(active(own)){clearPrivate();setState(error instanceof GuestHubBrowserError?error.state:"unavailable");}}).finally(()=>{if(active(own)){busyRef.current=false;setBusy(false);}});return invalidate;},[load,invalidate,active,clearPrivate]);
 const change=(field:GuestHubStayDetailsField,value:GuestHubStayDetailsValues[GuestHubStayDetailsField])=>{setValues(current=>({...current,[field]:value}));setIssues(current=>{const next={...current};delete next[field];return next;});};
 const requestReview=(event:FormEvent<HTMLFormElement>)=>{event.preventDefault();if(!view||busyRef.current||pending&&!unrecorded)return;const parsed=guestHubStayDetailsValuesSchema.safeParse(values);if(!parsed.success){setState("validation");return;}const idempotencyKey=nonce.current??crypto.randomUUID(),input={idempotencyKey,values:parsed.data,acknowledged};setNotice(null);setIssues({});void perform(async(signal,own)=>{const checked=guestHubStayDetailsReviewSchema.parse(await guestHubRequest(path+"review",input,signal,undefined,{validationFields}));if(checked.idempotencyKey!==idempotencyKey||checked.grantId!==view.grantId)throw new GuestHubBrowserError("uncertain");if(active(own)){setReview(checked);setValues(checked.values);setState("ready");}});};
 const confirm=()=>{if(!review||busyRef.current)return;const checked=review;void perform(async(signal,own)=>{
  if(nonce.current&&nonce.current!==checked.idempotencyKey)throw new GuestHubBrowserError("uncertain");writeCommandNonce(key,checked.idempotencyKey);if(readCommandNonce(key)!==checked.idempotencyKey)throw new StayDetailsNonceStorageError();nonce.current=checked.idempotencyKey;setPending(true);setUnrecorded(false);clearPrivate();
  const receipt=guestHubStayDetailsReceiptSchema.parse(await guestHubRequest(path+"admit",{idempotencyKey:checked.idempotencyKey,values:checked.values,acknowledged:checked.acknowledged,reviewFingerprint:checked.reviewFingerprint},signal,undefined,{validationFields}));
  if(receipt.linkId!==linkId||receipt.idempotencyKey!==checked.idempotencyKey)throw new GuestHubBrowserError("uncertain");if(!active(own))return;clearCommandNonce(key,checked.idempotencyKey);nonce.current=null;setPending(false);setUnrecorded(false);setNotice("saved");await load(signal,own);
  if (active(own)) refreshCheckIn("ARRIVAL_DETAILS", "DEPARTURE_DETAILS");
 });};
 const locked=busy||Boolean(pending&&!unrecorded),day=(value:string)=>new Intl.DateTimeFormat(locale,{dateStyle:"medium",timeZone:"UTC"}).format(new Date(value+"T00:00:00Z")),errorId=(field:string)=>"guest-stay-details-"+linkId+"-"+field+"-issue";
 const fieldInput=(field:GuestHubStayDetailsField)=>{if(!view)return null;const required=view.requiredFields.includes(field),issue=issues[field],common={required,disabled:locked,"data-testid":"guest-stay-details-"+field,"aria-invalid":!!issue,"aria-describedby":issue?errorId(field):undefined};if(field==="arrival"||field==="departure"){const value=values[field],window=view.dateWindows[field],hint="guest-stay-details-"+linkId+"-"+field+"-window";return <div className="resource-form"><label className="field"><span>{t("fields."+field)}{required?" *":""}</span><input {...common} type="datetime-local" step={1} value={value?.local??""} onChange={event=>change(field,event.target.value?{local:event.target.value,occurrence:value?.occurrence??"reject"}:null)} min={window.earliest+"T00:00:00"} max={window.latest+"T23:59:59"} autoComplete="off" dir="ltr" aria-describedby={[hint,issue?errorId(field):null].filter(Boolean).join(" ")}/></label><p id={hint}>{t("dateWindow",{earliest:day(window.earliest),latest:day(window.latest)})}</p><label className="field"><span>{t("occurrence")}</span><select value={value?.occurrence??"reject"} onChange={event=>{if(value)change(field,{...value,occurrence:event.target.value as "reject"|"earlier"|"later"});}} disabled={locked||!value} data-testid={"guest-stay-details-"+field+"-occurrence"}>{(["reject","earlier","later"]as const).map(occurrence=><option key={occurrence} value={occurrence}>{t("occurrences."+occurrence)}</option>)}</select></label></div>;}if(field==="arrivalMethod"||field==="departureMethod")return <label className="field"><span>{t("fields."+field)}{required?" *":""}</span><select {...common} value={values[field]??""} onChange={event=>change(field,event.target.value?guestHubStayTravelMethodSchema.parse(event.target.value):null)}><option value="">{t("empty")}</option>{view.methods.map(method=><option key={method} value={method}>{t("methods."+method)}</option>)}</select></label>;return <label className="field"><span>{t("fields."+field)}{required?" *":""}</span><input {...common} type="text" value={values[field]??""} onChange={event=>change(field,event.target.value||null)} maxLength={240} autoComplete="off" dir="auto"/></label>;};
 const reviewValue=(field:GuestHubStayDetailsField)=>{const value=review?.values[field];if(value==null)return t("empty");if(typeof value==="object")return <><span dir="ltr">{value.local.replace("T"," ")}</span>{value.occurrence!=="reject"&&<> · {t("occurrences."+value.occurrence)}</>}</>;return field==="arrivalMethod"||field==="departureMethod"?t("methods."+value):value;};
 return <section className="resource-form guest-profile-form" data-testid="guest-stay-details-form" aria-busy={busy}><h3>{t("title")}</h3><div aria-live="polite" data-testid="guest-stay-details-status"><p role={state==="ready"||state==="loading"?"status":"alert"}>{state==="ready"?t("loaded"):state==="loading"?t("loading"):state==="storage_unavailable"?t("storageUnavailable"):t("states."+state)}</p>{notice&&<p role="status">{t(notice)}</p>}</div>{busy&&<SkeletonBlock rows={2}/>}
  {pending&&<section className="resource-form" data-testid="guest-stay-details-pending"><p>{t(unrecorded?"unrecorded":"uncertain")}</p><button type="button" className="secondary-button" onClick={refresh} disabled={busy} data-testid="guest-stay-details-recover">{t("recover")}</button></section>}
  {view&&!review&&<form className="resource-form" onSubmit={requestReview} autoComplete="off" data-testid="guest-stay-details-inputs"><section className="resource-form"><h4 dir="auto">{localizedText(view.notice.title,locale)}</h4>{view.notice.paragraphs.map((paragraph,index)=><p key={index} dir="auto">{localizedText(paragraph,locale)}</p>)}</section><p data-testid="guest-stay-details-timezone">{t("timezone",{timezone:view.timezone})}</p>{view.allowedFields.map(field=><div className="resource-form" key={field}>{fieldInput(field)}{issues[field]&&<p id={errorId(field)} role="alert" data-testid={"guest-stay-details-"+field+"-issue"}>{t("issues."+issues[field])}</p>}</div>)}{view.requireAcknowledgement&&<label className="field"><span><input type="checkbox" checked={acknowledged} onChange={event=>{setAcknowledged(event.target.checked);setIssues(current=>({...current,acknowledged:undefined}));}} required disabled={locked} aria-invalid={!!issues.acknowledged} aria-describedby={issues.acknowledged?errorId("acknowledged"):undefined} data-testid="guest-stay-details-acknowledge"/> {t("acknowledge")}</span></label>}{issues.acknowledged&&<p id={errorId("acknowledged")} role="alert">{t("issues."+issues.acknowledged)}</p>}<button type="submit" className="primary-button" disabled={locked} data-testid="guest-stay-details-review">{t("review")}</button></form>}
  {review&&<section className="resource-form" data-testid="guest-stay-details-review-record"><h4>{t("reviewTitle")}</h4><p>{t("reviewGuidance")}</p><p>{t("timezone",{timezone:review.timezone})}</p><dl>{Object.keys(review.values).map(raw=>{const field=raw as GuestHubStayDetailsField;return <div key={field}><dt>{t("fields."+field)}</dt><dd dir="auto" className="guest-link-private-text">{reviewValue(field)}</dd></div>;})}</dl><div className="form-actions"><button type="button" className="primary-button" onClick={confirm} disabled={locked} data-testid="guest-stay-details-confirm">{t("confirm")}</button><button type="button" className="secondary-button" onClick={()=>setReview(null)} disabled={busy}>{t("edit")}</button></div></section>}
  <div className="form-actions">{!review&&<button type="button" className="secondary-button" onClick={refresh} disabled={busy} data-testid="guest-stay-details-refresh">{t("refresh")}</button>}<button type="button" className="secondary-button" onClick={onClose} disabled={busy}>{t("close")}</button></div></section>;
}
