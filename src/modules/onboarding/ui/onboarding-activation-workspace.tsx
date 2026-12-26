"use client";
import {useCallback,useEffect,useRef,useState,type FormEvent} from "react";
import {useTranslations} from "next-intl";
import type {z} from "zod";
import type {AppLocale} from "@/i18n/routing";
import {SkeletonBlock} from "@/design-system/shells";
import {onboardingActivationWorkspaceSchema} from "../domain/onboarding-activation-workspace";
import {onboardingActivationDraftSchema,onboardingActivationCommandSchema,onboardingActivationLifecycleReviewSchema,onboardingActivationReceiptSchema,onboardingActivationRecoverySchema} from "../domain/onboarding-activation";
import {onboardingActivationStatusSchema} from "../domain/onboarding-activation-status";
import {onboardingActivationEffects} from "../domain/onboarding-activation-policy";
import {onboardingRequest,OnboardingBrowserError,readCommandNonce,writeCommandNonce,clearCommandNonce,type OnboardingBrowserState} from "./onboarding-browser";

type Metadata=z.infer<typeof onboardingActivationWorkspaceSchema>;
type Status=z.infer<typeof onboardingActivationStatusSchema>;
type Review=z.infer<typeof onboardingActivationLifecycleReviewSchema>&{reason:string};
type OwnerEmailDelivery=NonNullable<NonNullable<Status["readiness"]>["delivery"]>;
const checks=["configuration","documents","email","workflows","tasks","notification","activation"]as const;

function OwnerEmailTracking({delivery,locale}:{delivery:OwnerEmailDelivery;locale:AppLocale}){
 const t=useTranslations("OnboardingWizard"),notification=useTranslations("Notifications.delivery");
 const dateTime=new Intl.DateTimeFormat(locale,{dateStyle:"medium",timeStyle:"short"});
 const timestamps=[
  {label:"requestedAt",date:delivery.requestedAt},
  {label:"acceptedAt",date:delivery.acceptedAt},
  {label:"deliveredAt",date:delivery.deliveredAt},
 ] as const;
 return <section className="resource-form" data-testid="onboarding-activation-delivery">
  <h4>{t("activation.delivery.title")}</h4>
  <dl className="onboarding-values">
   <div><dt>{notification("status")}</dt><dd>{notification("statuses."+delivery.state)}</dd></div>
   <div><dt>{t("activation.delivery.language")}</dt><dd>{t("languages."+delivery.locale)}</dd></div>
   {timestamps.map(({label,date})=>date?<div key={label}><dt>{t("activation.delivery."+label)}</dt><dd><time dateTime={date}>{dateTime.format(new Date(date))}</time></dd></div>:null)}
  </dl>
 </section>;
}

export function OnboardingActivationWorkspace({locale,scope,sessionId}:{locale:AppLocale;scope:string;sessionId:string}){
 const requirement=useTranslations("Core.properties.lifecycle.requirementLabels");
 const t=useTranslations("OnboardingWizard"),[metadata,setMetadata]=useState<Metadata|null>(null),[status,setStatus]=useState<Status|null>(null),[review,setReview]=useState<Review|null>(null),[reason,setReason]=useState(""),[state,setState]=useState<OnboardingBrowserState>("loading"),[busy,setBusy]=useState(false),[pending,setPending]=useState<string|null>(null),[unrecorded,setUnrecorded]=useState(false);
 const alive=useRef(false),generation=useRef(0),busyRef=useRef(false),requests=useRef(new Set<AbortController>()),pendingRef=useRef<string|null>(null),nonceKey="alvillas.onboarding.activation.v1."+scope+"."+sessionId;
 const active=useCallback((own:number)=>alive.current&&generation.current===own,[]);
 const invalidate=useCallback(()=>{generation.current++;for(const request of requests.current)request.abort();requests.current.clear();busyRef.current=false;},[]);
 const wipe=useCallback((next:OnboardingBrowserState)=>{invalidate();setMetadata(null);setStatus(null);setReview(null);setReason("");setBusy(false);setUnrecorded(false);setState(next);},[invalidate]);
 const perform=useCallback(async(work:(signal:AbortSignal,own:number)=>Promise<void>)=>{if(busyRef.current||!alive.current)return;const own=generation.current,controller=new AbortController();requests.current.add(controller);busyRef.current=true;setBusy(true);try{await work(controller.signal,own);}catch(error){if(active(own))wipe(error instanceof OnboardingBrowserError?error.state:"unavailable");}finally{requests.current.delete(controller);if(active(own)){busyRef.current=false;setBusy(false);}}},[active,wipe]);
 const readStatus=useCallback(async(nonce:string,signal:AbortSignal)=>{const result=onboardingActivationStatusSchema.parse(await onboardingRequest(scope,"activation/status",{sessionId,idempotencyKey:nonce},signal));if(result.recorded&&(result.activation.sessionId!==sessionId||result.activation.idempotencyKey!==nonce))throw new OnboardingBrowserError("conflict");return result;},[scope,sessionId]);
 const load=useCallback(async(signal:AbortSignal,own:number)=>{
  const value=onboardingActivationWorkspaceSchema.parse(await onboardingRequest(scope,"activation/workspace",{sessionId},signal));if(value.sessionId!==sessionId)throw new OnboardingBrowserError("conflict");let nonce=pendingRef.current,result:Status|null=null,notRecorded=false;
  if(nonce){const recovered=onboardingActivationRecoverySchema.parse(await onboardingRequest(scope,"activation/recover",{sessionId,idempotencyKey:nonce},signal));if(recovered.activation&&(recovered.activation.sessionId!==sessionId||recovered.activation.idempotencyKey!==nonce))throw new OnboardingBrowserError("conflict");if(!active(own))return;clearCommandNonce(nonceKey,nonce);pendingRef.current=null;setPending(null);if(recovered.recorded){result=await readStatus(nonce,signal);if(!result.recorded)throw new OnboardingBrowserError("conflict");}else{notRecorded=true;nonce=null;}}
  if(!nonce&&value.run)result=await readStatus(value.run.idempotencyKey,signal);if(!active(own))return;setMetadata(value);setStatus(result);setReview(null);setUnrecorded(notRecorded);setState("ready");
 },[active,nonceKey,readStatus,scope,sessionId]);
 const refresh=useCallback(()=>{if(busyRef.current||!navigator.onLine||document.visibilityState==="hidden")return;wipe("loading");void perform(load);},[load,perform,wipe]);
 useEffect(()=>{alive.current=true;let disposed=false;queueMicrotask(()=>{if(disposed)return;pendingRef.current=readCommandNonce(nonceKey);setPending(pendingRef.current);if(!navigator.onLine)wipe("offline");else refresh();});const offline=()=>wipe("offline"),hidden=()=>{if(document.visibilityState==="hidden")wipe(navigator.onLine?"ready":"offline");else refresh();},pagehide=()=>wipe("ready");window.addEventListener("offline",offline);window.addEventListener("online",refresh);window.addEventListener("focus",refresh);window.addEventListener("pagehide",pagehide);document.addEventListener("visibilitychange",hidden);return()=>{disposed=true;alive.current=false;invalidate();window.removeEventListener("offline",offline);window.removeEventListener("online",refresh);window.removeEventListener("focus",refresh);window.removeEventListener("pagehide",pagehide);document.removeEventListener("visibilitychange",hidden);};},[invalidate,nonceKey,refresh,wipe]);
 const requestReview=(event:FormEvent<HTMLFormElement>)=>{event.preventDefault();if(!metadata?.canApprove||!metadata.review||pendingRef.current)return;const rationale=reason.trim();if(!rationale||rationale.length>1000){setState("validation");return;}const selected=metadata.review,draft=onboardingActivationDraftSchema.parse({sessionId,previousRevisionId:selected.revisionId,step:"ACTIVATE",target:{mode:"BACKGROUND",propertyId:selected.propertyId}});void perform(async(signal,own)=>{const result=onboardingActivationLifecycleReviewSchema.parse(await onboardingRequest(scope,"activation/review",{...draft,includeEffectOrder:true,includePreparation:true,includeLifecycle:true},signal));if(JSON.stringify(result.draft)!==JSON.stringify(draft))throw new OnboardingBrowserError("conflict");if(active(own)){setReview({...result,reason:rationale});setState("ready");}});};
 const confirm=()=>{if(!review||review.missingRequirements.length||pendingRef.current)return;const checked=review;void perform(async(signal,own)=>{
  const nonce=crypto.randomUUID(),command=onboardingActivationCommandSchema.parse({...checked.draft,idempotencyKey:nonce,reviewFingerprint:checked.reviewFingerprint,reason:checked.reason});pendingRef.current=nonce;writeCommandNonce(nonceKey,nonce);setPending(nonce);
  const parsed=onboardingActivationReceiptSchema.safeParse(await onboardingRequest(scope,"activation/admit",command,signal));if(!parsed.success||parsed.data.sessionId!==sessionId||parsed.data.idempotencyKey!==nonce||parsed.data.sourceRevisionId!==checked.draft.previousRevisionId||parsed.data.propertyId!==checked.draft.target.propertyId)throw new OnboardingBrowserError("uncertain");if(!active(own))return;
  clearCommandNonce(nonceKey,nonce);pendingRef.current=null;setPending(null);setReview(null);setReason("");await load(signal,own);
 });};
 const locked=busy||Boolean(pending)||state==="offline",activation=status?.recorded?status.activation:null,readiness=status?.recorded&&status.current?status.readiness:null,property=metadata?.property&&(!activation||metadata.property.id===activation.propertyId)?metadata.property:null;
 return <section className="resource-form" data-testid="onboarding-activation-workspace"><h2>{t("activation.title")}</h2><p>{t("activation.guidance")}</p><section aria-live="polite" data-testid="onboarding-activation-status"><p>{t(busy?"working":state==="ready"?"activation.loaded":"states."+state)}</p></section>{busy&&<SkeletonBlock/>}{property&&<h3 dir="auto">{property.name}</h3>}{unrecorded&&<p role="status">{t("activation.notRecorded")}</p>}
  {pending&&<section className="resource-form"><p role="status">{t("activation.uncertain")}</p><button type="button" className="primary-button" disabled={busy||state==="offline"} onClick={refresh} data-testid="onboarding-activation-recover">{t("activation.recover")}</button></section>}
  {metadata?.canApprove&&!pending&&!review&&<form className="resource-form" onSubmit={requestReview} data-testid="onboarding-activation-form"><label className="field"><span>{t("reason")}</span><textarea name="reason" value={reason} onChange={event=>setReason(event.target.value)} required maxLength={1000} autoComplete="off" dir="auto" disabled={locked}/></label><button className="primary-button" type="submit" disabled={locked} data-testid="onboarding-activation-review">{t("activation.review")}</button></form>}
  {review&&!pending&&<section className="resource-form" data-testid="onboarding-activation-review-record"><h3>{t("activation.confirmTitle")}</h3>
   {(!review.preparation.workflowCatalogReady||!review.preparation.ownerPackageRulesAvailable)&&
    <div role="status" data-testid="activation-preparation">
     <strong>{t("activation.preparation")}</strong>
     {!review.preparation.workflowCatalogReady&&<p>{t("activation.workflowSetup")}</p>}
     {!review.preparation.ownerPackageRulesAvailable&&<p>{t("activation.ownerPackageSetup")}</p>}
    </div>}
   {review.missingRequirements.length>0?<div role="alert" data-testid="activation-lifecycle-blockers">
    <strong>{t("activation.propertySetup")}</strong>
    <ul className="onboarding-list">{review.missingRequirements.map(key=><li key={key}>{requirement(key)}</li>)}</ul>
   </div>:<p>{t("activation.confirmGuidance")}</p>}<p className="onboarding-private-text" dir="auto">{review.reason}</p><ol className="onboarding-list">{review.effectOrder.map(effect=><li key={effect}>{t("activation.effects."+effect)}</li>)}</ol><div className="form-actions"><button type="button" className="primary-button" disabled={locked||review.missingRequirements.length>0} onClick={confirm} data-testid="onboarding-activation-confirm">{t("activation.confirm")}</button><button type="button" className="secondary-button" disabled={locked} onClick={()=>setReview(null)}>{t("cancel")}</button></div></section>}
  {activation&&<section className="resource-form" data-testid="onboarding-activation-tracking"><h3>{t("activation.states."+activation.state)}</h3><time dateTime={activation.requestedAt}>{new Intl.DateTimeFormat(locale,{dateStyle:"medium",timeStyle:"short"}).format(new Date(activation.requestedAt))}</time>{status?.recorded&&!status.current&&<p role="status">{t("activation.historical")}</p>}<ul className="onboarding-list">{onboardingActivationEffects.map(effect=><li key={effect}><span>{t("activation.effects."+effect)}</span><span>{t(activation.completed.includes(effect)?"complete":"remaining")}</span></li>)}</ul>
   {readiness&&<section data-testid="onboarding-activation-readiness">
    <h3>{t(readiness.ready?"activation.ready":"activation.notReady")}</h3>
    {readiness.configuration==="SOURCE_CHANGED"&&<p>{t("activation.configurationChanged")}</p>}
    <ul className="onboarding-list">{checks.map(check=><li key={check}><span>{t("activation.checks."+check)}</span><span>{t(readiness.checks[check]?"complete":"remaining")}</span></li>)}</ul>
    {readiness.delivery?<OwnerEmailTracking delivery={readiness.delivery} locale={locale}/>:null}
   </section>}
  </section>}
  {metadata?.setup&&!pending&&<section data-testid="activation-setup" role="status">
   {metadata.setup==="BACKGROUND_REQUIRED"?<p>{t("activation.backgroundRequired")}</p>:<>
    <p>{t("activation.reviewRequired")}</p>
    <a className="secondary-button" href={`/${locale}/app/onboarding?session=${sessionId}&step=REVIEW`}>{t("configuration.open")}</a>
   </>}
  </section>}
  {metadata&&!metadata.setup&&!metadata.canApprove&&!activation&&!pending&&<p>{t("activation.unavailableReview")}</p>}<div className="form-actions">{!pending&&!review&&<button type="button" className={metadata?.canApprove?"secondary-button":"primary-button"} disabled={busy||state==="offline"} onClick={refresh} data-testid="onboarding-activation-refresh">{t("activation.refresh")}</button>}<a className="secondary-button" href={"/"+locale+"/app/onboarding"}>{t("back")}</a></div>
 </section>;
}
