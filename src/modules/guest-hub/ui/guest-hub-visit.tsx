"use client";
import {useCallback,useEffect,useRef,useState} from "react";
import {useTranslations} from "next-intl";
import type {z} from "zod";
import {GuestHubStay} from "./guest-hub-stay";
import {SkeletonBlock} from "@/design-system/shells";
import type {AppLocale} from "@/i18n/routing";
import type {GuestHubCheckInRequirement} from "@/platform/config/guest-hub-check-in-policy";
import {guestHubPublicViewSchema,guestHubTokenMaximumBytes,guestHubTokenPattern} from "../domain/guest-hub-public-view";
import {guestHubRequest,GuestHubBrowserError,type GuestHubBrowserState} from "./guest-hub-browser";
import {GuestHubCheckInRefresh} from "./guest-hub-check-in-refresh";

type View=z.infer<typeof guestHubPublicViewSchema>;
type VisitLoad = "initial" | "foreground" | "check-in";
type InitialGuestVisit = { controller: AbortController; response: Promise<Response|null> };
type SubmitGuestVisit = (signal: AbortSignal) => Promise<Response|null>;
type GuestEntry = { initial?: InitialGuestVisit; submit: SubmitGuestVisit };

function takeInitialGuestVisit() {
 const browser = window as Window & { alvillasClaimGuestEntry?: (marker: string) => GuestEntry | undefined };
 const state: unknown = window.history.state;
 if (!state || typeof state !== "object" || !("alvillasGuestEntry" in state) || typeof state.alvillasGuestEntry !== "string") return;
 return browser.alvillasClaimGuestEntry?.(state.alvillasGuestEntry);
}
export function GuestHubVisit({locale,initialLinkId}:{locale:AppLocale;initialLinkId?:string}){
 const t=useTranslations("GuestAccess"),[view,setView]=useState<View|null>(null),[state,setState]=useState<GuestHubBrowserState>("loading"),controller=useRef<AbortController|null>(null),epoch=useRef(0),token=useRef<string|null>(null),linkId=useRef(initialLinkId);
 const submitEntry=useRef<SubmitGuestVisit|null>(null);
 // Invalidate the live request generation, including requests started by focus/visibility handlers.
 const invalidate=useCallback(()=>{controller.current?.abort();epoch.current++;},[]);
 const load=useCallback(async(mode: VisitLoad = "initial", initialVisit?: InitialGuestVisit)=>{
  if (controller.current && !controller.current.signal.aborted) {
   if (mode !== "check-in") return;
   controller.current.abort();
  }
  const selected=initialVisit?.controller??new AbortController();controller.current=selected;const own=++epoch.current;
  if (mode === "initial") { setView(null); setState("loading"); }
  if (mode === "foreground") setState(current => current === "ready" ? current : "loading");
  try{
   const original=token.current,path=original||!linkId.current?"visit":"links/"+linkId.current+"/visit",input=original||!linkId.current?{token:original??""}:{};
   const response=initialVisit?.response??(!original&&!linkId.current?submitEntry.current?.(selected.signal):undefined);
   const result=guestHubPublicViewSchema.parse(await guestHubRequest(path,input,selected.signal,undefined,{initialVisit:response}));if(own!==epoch.current||selected.signal.aborted)return;
   if(!original&&linkId.current&&result.id!==linkId.current)throw new GuestHubBrowserError("link_unavailable");
   token.current=null;submitEntry.current=null;linkId.current=result.id;history.replaceState(history.state,"","/"+locale+"/guest/"+result.id);setView(result);setState("ready");
  }catch(error){if(own!==epoch.current||selected.signal.aborted)return;setView(null);setState(error instanceof GuestHubBrowserError?error.state:"unavailable");}finally{if(own===epoch.current)controller.current=null;}
 },[locale]);
 const requiredForms = view?.home.checkInReadiness?.requirements.map(item => item.form).join(",") ?? "";
 const refreshCheckIn = useCallback((...forms: GuestHubCheckInRequirement[]) => {
  const required = requiredForms.split(",");
  if (forms.some(form => required.includes(form))) void load("check-in");
 }, [load, requiredForms]);
 useEffect(()=>{
  const fragment=window.location.hash.slice(1);if(fragment){history.replaceState(history.state,"",window.location.pathname);token.current=fragment.length<=guestHubTokenMaximumBytes&&guestHubTokenPattern.test(fragment)?fragment:null;}
  let mounted = true;
  queueMicrotask(() => {
   if (!mounted) return;
   const entry = !fragment && !linkId.current ? takeInitialGuestVisit() : undefined;
   if (entry) submitEntry.current=entry.submit;
   if (entry && !entry.initial && (!navigator.onLine || document.visibilityState !== "visible")) {
    setState(navigator.onLine ? "loading" : "offline");
    return;
   }
   void load("initial",entry?.initial);
  });
  const focus = () => { if (document.visibilityState === "visible") void load("foreground"); };
  const offline = () => { invalidate(); setView(null); setState("offline"); };
  const visibility = () => {
   if (document.visibilityState !== "hidden") return focus();
   invalidate(); setView(null); setState("loading");
  };
  window.addEventListener("focus", focus);
  window.addEventListener("online", focus);
  window.addEventListener("offline", offline);
  document.addEventListener("visibilitychange", visibility);
  return () => {
   mounted = false;
   invalidate();
   window.removeEventListener("focus", focus);
   window.removeEventListener("online", focus);
   window.removeEventListener("offline", offline);
   document.removeEventListener("visibilitychange", visibility);
  };
 },[load,invalidate]);
 return <section className="resource-form guest-access-record" data-testid="guest-access-record" aria-busy={state==="loading"}>
  <div aria-live="polite" data-testid="guest-access-status">{state==="loading"?<><p role="status">{t("loading")}</p><SkeletonBlock rows={2}/></>:view?<p role="status">{t("loaded")}</p>:<p role="alert">{t("states."+state)}</p>}</div>
  {view&&<GuestHubCheckInRefresh value={refreshCheckIn}>
   <GuestHubStay view={view} locale={locale} onRefresh={()=>{void load();}}/>
  </GuestHubCheckInRefresh>}
  {!view&&state!=="loading"&&<button type="button" className="primary-button" onClick={()=>{void load();}} data-testid="guest-access-refresh">{t(view?"refresh":"retry")}</button>}
 </section>;
}
