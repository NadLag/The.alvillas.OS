"use client";
import {useCallback,useEffect,useRef,useState} from "react";
import {useTranslations} from "next-intl";
import type {z} from "zod";
import type {AppLocale} from "@/i18n/routing";
import {localizedText} from "@/i18n/content";
import {chefTaskResponseSchema} from "../domain/chef-menu-view";
import {privateServiceRequest,ServicePrivateBrowserError,type ServicePrivateBrowserState} from "./service-catalog-browser";
import {ChefMenuRecipe,ChefOrderRequirements} from "./chef-menu-details";
type ViewModel=z.infer<typeof chefTaskResponseSchema>&{authorizationScope:string};
type RecipeProps = { locale: AppLocale; taskId: string; scope: string };

export function ChefTaskRecipe(props: RecipeProps) {
 return <ScopedRecipe key={JSON.stringify([props.scope, props.taskId])} {...props} />;
}

function ScopedRecipe({locale,taskId,scope}: RecipeProps){
 const t = useTranslations("ChefMenu");
 const states = useTranslations("ServiceOrders");
 const [value, setValue] = useState<ViewModel | null>(null);
 const [state, setState] = useState<ServicePrivateBrowserState | "initializing">("initializing");
 const controller = useRef<AbortController | null>(null);
 const epoch = useRef(0);
 const cancel = useCallback(() => {
  controller.current?.abort();
  epoch.current++;
 }, []);
 const clear = useCallback(() => {
  cancel();
  setValue(null);
 }, [cancel]);

 useEffect(() => {
  const invalidate = () => {
   clear();
   setState(navigator.onLine ? "ready" : "offline");
  };
  const hide = () => { if (document.hidden) invalidate(); };
  const offline = () => { clear(); setState("offline"); };
  const show = (event: PageTransitionEvent) => { if (event.persisted) invalidate(); };
  let live = true;
  document.addEventListener("visibilitychange", hide);
  window.addEventListener("offline", offline);
  window.addEventListener("online", invalidate);
  window.addEventListener("pagehide", invalidate);
  window.addEventListener("pageshow", show);
  // A click can arrive before passive effects run. Install privacy listeners
  // before enabling reads and never cancel a user request during initialization.
  queueMicrotask(() => {
   if (!live) return;
   const initial = navigator.onLine ? "ready" : "offline";
   setState(current => current === "initializing" ? initial : current);
  });
  return () => {
   live = false;
   document.removeEventListener("visibilitychange", hide);
   window.removeEventListener("offline", offline);
   window.removeEventListener("online", invalidate);
   window.removeEventListener("pagehide", invalidate);
   window.removeEventListener("pageshow", show);
   cancel();
  };
 }, [clear, cancel]);

 const disabled = state === "initializing" || state === "loading" || state === "offline";
 async function load() {
  if (disabled) return;
  clear();
  const own = epoch.current, abort = new AbortController();
  controller.current = abort;
  setState("loading");
  try {
   const result = chefTaskResponseSchema.parse(
    await privateServiceRequest("orders", "chefTask", { taskId }, abort.signal, scope)
   );
   if (abort.signal.aborted || own !== epoch.current || document.hidden) return;
   if (result.taskId !== taskId) throw new ServicePrivateBrowserError("uncertain");
   setValue({ ...result, authorizationScope: scope });
   setState("ready");
  } catch (error) {
   if (abort.signal.aborted || own !== epoch.current) return;
   setValue(null);
   setState(error instanceof ServicePrivateBrowserError ? error.state : "unavailable");
  }
 }

 const visible = value?.taskId === taskId && value.authorizationScope === scope ? value : null;
 return (
  <section className="panel" data-testid="chef-task-recipe">
   <h2>{t("taskRecipe")}</h2>
   <button type="button" className="secondary-button" disabled={disabled} onClick={() => void load()}>
    {t(visible ? "refreshRecipe" : "readRecipe")}
   </button>
   {state !== "initializing" && state !== "ready" ? (
    <p role={state === "loading" || state === "offline" ? "status" : "alert"}>{states("states." + state)}</p>
   ) : null}
   {visible ? (
    <article>
     <h3 dir="auto">{localizedText(visible.name, locale)}</h3>
     <p dir="auto">{localizedText(visible.description, locale)}</p>
     <ChefMenuRecipe locale={locale} menu={visible.menu} headingLevel={4} />
     <ChefOrderRequirements locale={locale} requirements={visible.requirements} headingLevel={4} />
    </article>
   ) : null}
  </section>
 );
}
