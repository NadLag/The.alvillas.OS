"use client";
import {useState,type ComponentProps,type ReactNode} from "react";
import dynamic from "next/dynamic";
import Image from "next/image";
import {NextIntlClientProvider,useLocale,useMessages,useTimeZone,useTranslations} from "next-intl";
import type {z} from "zod";
import {SkeletonBlock} from "@/design-system/shells";
import type {AppLocale} from "@/i18n/routing";
import type {guestHubPublicViewSchema} from "../domain/guest-hub-public-view";

function GuestSectionLoading() {
 const t=useTranslations("GuestAccess");
 return <div aria-busy="true"><span className="sr-only" role="status">{t("loading")}</span><SkeletonBlock rows={2}/></div>;
}

type OptionsProps = { children: ReactNode };
function withOptions(messages: ComponentProps<typeof NextIntlClientProvider>["messages"]) {
 return function GuestOptions({children}: OptionsProps) {
  const core = useMessages(), locale = useLocale(), timeZone = useTimeZone();
  return <NextIntlClientProvider locale={locale} timeZone={timeZone} messages={{...core,...messages}}>
   {children}
  </NextIntlClientProvider>;
 };
}
const optionCatalogs = {
 en: dynamic<OptionsProps>(()=>import("./guest-options.en.generated.json").then(m=>withOptions(m.default)),{loading:GuestSectionLoading}),
 fr: dynamic<OptionsProps>(()=>import("./guest-options.fr.generated.json").then(m=>withOptions(m.default)),{loading:GuestSectionLoading}),
 ar: dynamic<OptionsProps>(()=>import("./guest-options.ar.generated.json").then(m=>withOptions(m.default)),{loading:GuestSectionLoading})
} satisfies Record<AppLocale, React.ComponentType<OptionsProps>>;

const GuestHubProfileEntry=dynamic(()=>import("./guest-hub-profile-entry").then(module=>module.GuestHubProfileEntry),{loading:GuestSectionLoading});
const GuestHubStayDetailsEntry=dynamic(()=>import("./guest-hub-stay-details-entry").then(module=>module.GuestHubStayDetailsEntry),{loading:GuestSectionLoading});
const GuestHubIdentityDocumentsEntry=dynamic(()=>import("./guest-hub-identity-documents-entry").then(module=>module.GuestHubIdentityDocumentsEntry),{loading:GuestSectionLoading});
const GuestHubHouseRulesEntry=dynamic(()=>import("./guest-hub-house-rules-entry").then(module=>module.GuestHubHouseRulesEntry),{loading:GuestSectionLoading});
const GuestHubAgreementEntry=dynamic(()=>import("./guest-hub-agreement-entry").then(module=>module.GuestHubAgreementEntry),{loading:GuestSectionLoading});
const GuestHubServiceOrderEntry=dynamic(()=>import("./guest-hub-service-order-entry").then(module=>module.GuestHubServiceOrderEntry),{loading:GuestSectionLoading});

type View=z.infer<typeof guestHubPublicViewSchema>;
function StayPhoto({src,property}:{src:string|null;property:string}){
 const t=useTranslations("GuestStay"),[failed,setFailed]=useState(false);
 return <div className="guest-stay-photo" data-testid="guest-stay-photo">{src&&!failed?<Image src={src} alt={t("photo",{property})} fill sizes="(max-width: 720px) 100vw, 640px" unoptimized loading="eager" fetchPriority="high" referrerPolicy="no-referrer" onError={()=>setFailed(true)}/>:<div className="guest-stay-photo-placeholder" role="img" aria-label={t("photoUnavailable",{property})}><span>{t("photoUnavailable",{property})}</span></div>}</div>;
}

/** Every visible fact belongs to the already verified original reservation. */
export function GuestHubStay({view,locale,onRefresh}:{view:View;locale:AppLocale;onRefresh:()=>void}){
 const t=useTranslations("GuestStay"),access=useTranslations("GuestAccess"),day=(value:string)=>new Intl.DateTimeFormat(locale,{dateStyle:"long",timeZone:"UTC"}).format(new Date(value+"T00:00:00Z")),home=view.home;
 const Options = optionCatalogs[locale];
 const hasOptions = home.profileAvailable || home.stayDetailsAvailable || home.identityDocumentsAvailable ||
  home.houseRulesAvailable || home.agreementAvailable || home.serviceOrdersAvailable;
 const current=home.calendarStage==="UPCOMING"||home.calendarStage==="ARRIVAL_DAY"?"arrival":home.calendarStage==="STAY_DAYS"||home.calendarStage==="DEPARTURE_DAY"?"departure":null;
 return <>
  <header><p className="guest-stay-stage" data-testid="guest-stay-stage">{t("calendarStage."+home.calendarStage)}</p><p data-testid="guest-stay-guests">{t("adults",{count:home.adultCount})}{home.childCount>0?" · "+t("children",{count:home.childCount}):""}</p></header>
  <StayPhoto key={home.photoUrl??"unavailable"} src={home.photoUrl} property={home.propertyName}/>
  <section aria-labelledby="guest-stay-dates-title"><h3 id="guest-stay-dates-title">{t("dates")}</h3><ol className="guest-stay-itinerary" data-testid="guest-stay-itinerary">{(["arrival","departure"]as const).map(kind=><li key={kind} aria-current={current===kind?"step":undefined}><p>{access(kind)}</p><time dateTime={kind==="arrival"?view.checkIn:view.checkOut}>{day(kind==="arrival"?view.checkIn:view.checkOut)}</time></li>)}</ol><p className="guest-stay-timezone">{t("timezone",{timezone:view.timezone})}</p></section>
  <p>{access("accessUntil",{date:new Intl.DateTimeFormat(locale,{dateStyle:"medium",timeStyle:"short",timeZone:view.timezone}).format(new Date(view.expiresAt))})}</p>
  <p className="guest-stay-checked" data-testid="guest-stay-checked">{t("checkedAt",{date:new Intl.DateTimeFormat(locale,{timeStyle:"short",timeZone:view.timezone}).format(new Date(home.checkedAt))})}</p>
  {home.checkInReadiness && <section aria-labelledby="guest-check-in-title" data-testid="guest-check-in-readiness">
    <h3 id="guest-check-in-title">{t("checkIn.title")}</h3>
    <p role="status">{t(home.checkInReadiness.ready ? "checkIn.ready" : "checkIn.pending")}</p>
    <dl className="detail-grid">{home.checkInReadiness.requirements.map(requirement => <div key={requirement.form}>
      <dt>{t(`checkIn.forms.${requirement.form}`)}</dt>
      <dd>{t(requirement.complete ? "checkIn.complete" : "checkIn.required")}</dd>
    </div>)}</dl>
  </section>}
  {hasOptions&&<Options>
   {home.profileAvailable&&<GuestHubProfileEntry key={view.id} locale={locale} linkId={view.id}/>}
   {home.stayDetailsAvailable&&<GuestHubStayDetailsEntry key={view.id} locale={locale} linkId={view.id}/>}
   {home.identityDocumentsAvailable&&<GuestHubIdentityDocumentsEntry key={view.id} locale={locale} linkId={view.id}/>}
   {home.houseRulesAvailable&&<GuestHubHouseRulesEntry key={view.id} locale={locale} linkId={view.id}/>}
   {home.agreementAvailable&&<GuestHubAgreementEntry key={view.id} locale={locale} linkId={view.id}/>}
   {home.serviceOrdersAvailable&&<GuestHubServiceOrderEntry key={view.id} linkId={view.id} locale={locale} checkIn={view.checkIn} checkOut={view.checkOut} timezone={view.timezone}/>}
  </Options>}
  {home.propertyInformation && <section aria-labelledby="guest-property-information-title" data-testid="guest-property-information">
    <h3 id="guest-property-information-title">{t("propertyInformation.title")}</h3>
    {home.propertyInformation.instructions && <p className="guest-property-instructions" dir="auto">{home.propertyInformation.instructions[locale]}</p>}
    <dl className="guest-property-information">
      {home.propertyInformation.wifi && <div>
        <dt>{t("propertyInformation.wifi")}</dt>
        <dd><bdi>{home.propertyInformation.wifi.network}</bdi></dd>
      </div>}
      {home.propertyInformation.wifi?.password && <div>
        <dt>{t("propertyInformation.wifiPassword")}</dt>
        <dd><bdi>{home.propertyInformation.wifi.password}</bdi></dd>
      </div>}
      {(["supportPhone", "emergencyPhone"] as const).map(kind => {
        const phone = home.propertyInformation?.[kind];
        return phone && <div key={kind}>
          <dt>{t("propertyInformation." + kind)}</dt>
          <dd><a href={`tel:${phone}`} dir="ltr">{phone}</a></dd>
        </div>;
      })}
    </dl>
  </section>}
  <div className="guest-stay-tools"><nav aria-label={access("language")}>{(["en","fr","ar"]as const).map(language=><a key={language} className="secondary-button" href={"/"+language+"/guest/"+view.id} hrefLang={language} lang={language} aria-current={locale===language?"page":undefined}>{access("languages."+language)}</a>)}</nav><button type="button" className="primary-button" onClick={onRefresh} data-testid="guest-access-refresh">{access("refresh")}</button></div>
 </>;
}
