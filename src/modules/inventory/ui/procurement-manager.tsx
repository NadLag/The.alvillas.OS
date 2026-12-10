"use client";
import Link from "next/link";
import dynamic from "next/dynamic";
import {useCallback,useEffect,useId,useMemo,useRef,useState,type FormEvent} from "react";
import {useTranslations} from "next-intl";
import type {AppLocale} from "@/i18n/routing";
import {localizedText} from "@/i18n/content";
import {SkeletonBlock} from "@/design-system/shells";
import {inventoryProcurementListSchema,inventoryProcurementCsv,type InventoryProcurementList} from "../domain/procurement-list";
import {inventoryCatalogRequest,InventoryBrowserError,type InventoryBrowserState} from "./item-browser";
const Picker=dynamic(()=>import("./movement-source-picker").then(module=>module.InventoryMovementSourcePicker),{loading:()=> <SkeletonBlock/>});
export function InventoryProcurementManager({locale,authorizationScope:scope}:{locale:AppLocale;authorizationScope:string}){
 const t=useTranslations("InventoryProcurement"),id=useId(),number=useMemo(()=>new Intl.NumberFormat(locale),[locale]),[locationId,setLocationId]=useState<string|null>(null),[query,setQuery]=useState(""),[picker,setPicker]=useState(false),[page,setPage]=useState<InventoryProcurementList|null>(null),[state,setState]=useState<InventoryBrowserState | "rateLimited">("ready"),[visible,setVisible]=useState(true),controller=useRef<AbortController|null>(null),epoch=useRef(0);
 const invalidate=useCallback(()=>{controller.current?.abort();epoch.current++;},[]);
 const denied=useCallback(()=>{invalidate();setPage(null);setLocationId(null);setQuery("");setPicker(false);setState("forbidden");},[invalidate]);
 const load=useCallback(async(location:string,search="")=>{invalidate();const own=epoch.current,abort=new AbortController();controller.current=abort;setPage(null);setPicker(false);setState("loading");try{const value=inventoryProcurementListSchema.parse(await inventoryCatalogRequest("procurement","page",{locationId:location,query:search},abort.signal,scope));if(value.selection.locationId!==location||value.location.id!==location||value.selection.query!==search.trim())throw new InventoryBrowserError("forbidden");if(abort.signal.aborted||own!==epoch.current)return;setPage(value);setState("ready");}catch(error){if(abort.signal.aborted||own!==epoch.current)return;if(error instanceof InventoryBrowserError&&error.state==="forbidden")denied();else setState(error instanceof InventoryBrowserError?error.state:"unavailable");}},[invalidate,scope,denied]);
 useEffect(()=>{const hide=()=>{invalidate();setPage(null);setLocationId(null);setQuery("");setPicker(false);setVisible(false);},show=()=>{if(document.hidden)return;setVisible(true);setState(navigator.onLine?"ready":"offline");},visibility=()=>document.hidden?hide():show(),offline=()=>{hide();setState("offline");},pageShow=(event:PageTransitionEvent)=>{if(event.persisted)show();};let mounted=true;document.addEventListener("visibilitychange",visibility);window.addEventListener("pagehide",hide);window.addEventListener("pageshow",pageShow);window.addEventListener("offline",offline);window.addEventListener("online",show);queueMicrotask(()=>{if(mounted){if(document.hidden)hide();else show();}});return()=>{mounted=false;invalidate();document.removeEventListener("visibilitychange",visibility);window.removeEventListener("pagehide",hide);window.removeEventListener("pageshow",pageShow);window.removeEventListener("offline",offline);window.removeEventListener("online",show);};},[invalidate,scope]);
 function search(event:FormEvent){event.preventDefault();if(locationId)void load(locationId,query);}
 async function download() {
  if (!page || (state !== "ready" && state !== "rateLimited")) return;
  const original = page;
  invalidate();
  const own = epoch.current;
  const abort = new AbortController();
  controller.current = abort;
  setState("loading");

  try {
   const current = inventoryProcurementListSchema.parse(
    await inventoryCatalogRequest("procurement", "export", original.selection, abort.signal, scope)
   );
   if (current.location.id !== original.location.id || JSON.stringify(current.selection) !== JSON.stringify(original.selection)) {
    throw new InventoryBrowserError("forbidden");
   }
   if (abort.signal.aborted || own !== epoch.current) return;
   setPage(current);
   setState("ready");
   const rows = current.items.map(row => [
    current.location.label, localizedText(row.name, locale), row.key, row.unit ?? t("unspecifiedUnit"),
    row.condition === "READY" ? row.requirement?.suggestedQuantity ?? "" : t("reviewRequired"),
    t("conditions." + row.condition)
   ]);
   const csv = inventoryProcurementCsv([
    [t("location"), t("item"), t("key"), t("unit"), t("quantity"), t("condition")], ...rows
   ]);
   const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
   const link = document.createElement("a");
   link.href = url;
   link.download = t("filename");
   link.click();
   setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
   if (abort.signal.aborted || own !== epoch.current) return;
   if (error instanceof InventoryBrowserError && error.status === 429) {
    setState("rateLimited");
    return;
   }
   setPage(null);
   if (error instanceof InventoryBrowserError && error.state === "forbidden") denied();
   else setState(error instanceof InventoryBrowserError ? error.state : "unavailable");
  }
 }
 if(!visible)return <div className="resource-form" data-testid="inventory-procurement-manager"><p role="status">{t(state==="offline"?"states.offline":"privateHidden")}</p></div>;
 return <div className="resource-form" data-testid="inventory-procurement-manager"><div className="form-actions"><button type="button" className="secondary-button" disabled={state==="forbidden"||state==="offline"} onClick={()=>setPicker(true)}>{t("chooseLocation")}</button><button type="button" className="quiet-button" disabled={!locationId||state==="loading"} onClick={()=>{if(locationId)void load(locationId,query);}}>{t("refresh")}</button></div>{picker?<Picker scope={scope} locale={locale} kind="locations" activeReservation={false} onDenied={denied} onClose={()=>setPicker(false)} onSelect={value=>{setLocationId(value.id);setQuery("");void load(value.id);}}/>:null}
  {locationId?<form className="filter-bar" onSubmit={search}><div className="field"><label htmlFor={id}>{t("search")}</label><input id={id} type="search" maxLength={100} value={query} onChange={event=>{invalidate();setPage(null);setState("ready");setQuery(event.target.value);}}/></div><button type="submit" className="secondary-button" disabled={state==="loading"}>{t("apply")}</button></form>:null}
  {state==="loading"?<SkeletonBlock/>:state!=="ready"&&state!=="rateLimited"?<p role="alert">{t("states."+state)}</p>:page?<><section className="detail-panel"><h2 dir="auto">{page.location.label}</h2>{page.location.propertyName?<p dir="auto">{page.location.propertyName}</p>:null}<p>{t("help")}</p>{!page.policy?<p>{t("noPolicy")}</p>:null}<p>{t("receivingHelp")}</p></section>{page.items.length?<div className="data-table-scroll" tabIndex={0} role="group" aria-label={t("title")}><table><thead><tr>{["item","unit","current","minimum","target","quantity","condition"].map(field=><th scope="col" key={field}>{t(field)}</th>)}</tr></thead><tbody>{page.items.map(row=><tr key={row.key} data-testid="inventory-procurement-row"><th scope="row"><span dir="auto">{localizedText(row.name,locale)}</span><p dir="auto">{row.key}</p></th><td dir="auto">{row.unit??t("unspecifiedUnit")}</td>{(["current","minimum","target"]as const).map(field=><td key={field}><bdi>{row.requirement?number.format(BigInt(row.requirement[field])):t("reviewRequired")}</bdi></td>)}<td><bdi>{row.condition==="READY"&&row.requirement?number.format(BigInt(row.requirement.suggestedQuantity)):t("reviewRequired")}</bdi></td><td>{t("conditions."+row.condition)}{row.requirement?<p>{t("bases."+row.requirement.basis)}</p>:null}</td></tr>)}</tbody></table></div>:<p>{t("empty")}</p>}<div className="form-actions">{page.canExport?<button type="button" className="primary-button" disabled={!page.items.length} onClick={()=>void download()}>{t("download")}</button>:null}<Link className="secondary-button" prefetch={false} href={"/"+locale+"/app/inventory/purchases"}>{t("receiving")}</Link><Link className="secondary-button" prefetch={false} href={"/"+locale+"/app/inventory/items"}>{t("catalog")}</Link><Link className="secondary-button" prefetch={false} href={"/"+locale+"/app/configuration"}>{t("settings")}</Link></div></>:<p>{t(locationId?"applyHelp":"chooseHelp")}</p>}
  {state === "rateLimited" ? (
   <p role="alert" data-testid="inventory-procurement-export-feedback">{t("exportRateLimited")}</p>
  ) : null}
 </div>;
}
