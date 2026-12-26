import {z} from "zod";
import {leadStageEvidenceChoicesSchema} from "@/modules/crm/domain/lead-stage-evidence-choices";
import {randomUUID} from "node:crypto";
import {PrismaClient} from "@prisma/client";
import {test,expect} from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import {getDocument} from "pdfjs-dist/legacy/build/pdf.mjs";
import {withTenant} from "@/platform/db/tenant";
import {bootstrapOrganizationId} from "@/platform/identity/bootstrap";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {parseConfigRuleValue} from "@/platform/config/rule-registry";
import {financialRuleSourceChecks} from "@/platform/config/financial-rule-authority";
import {managementAgreementRuleKeys} from "@/modules/core/domain/owner-property";
import {setPropertyCity} from "./support/property-form";
import {applyTemplateVersion,saveAndOpenTemplate} from "./support/template-forms";
import {utcDateTimeLocalValue} from "./support/date-time-local";
import {openOnboardingAgreement,saveCoreAgreement} from "./support/onboarding-agreement-form";
import {onboardingActivationCommandSchema} from "@/modules/onboarding/domain/onboarding-activation";
import {onboardingActivationStatusSchema} from "@/modules/onboarding/domain/onboarding-activation-status";
import {onboardingActivationRequested} from "@/modules/onboarding/domain/onboarding-activation-payload";
import {onboardingActivationEffects} from "@/modules/onboarding/domain/onboarding-activation-policy";
import {advanceNativeActivationToDeliveryBrowserFixture,completeNativeActivationBrowserFixture,executeNativeActivationWorkflowBrowserFixture,prepareExistingActivationReviewBrowserFixture} from "./support/onboarding-activation-fixture";
import operationDefaults from "@/platform/config/defaults/operations.json" with {type:"json"};
import {onboardingPolicyKey,type OnboardingPolicy} from "@/modules/onboarding/domain/onboarding-policy";
import {onboardingOperatingReadSchema} from "@/modules/onboarding/domain/onboarding-operating-profile";
import {onboardingManagementAgreementReadSchema} from "@/modules/onboarding/domain/onboarding-management-agreement";
import {onboardingBookingChannelsReadSchema} from "@/modules/onboarding/domain/onboarding-booking-channels";
import {onboardingConfigurationReviewSchema} from "@/modules/onboarding/domain/onboarding-configuration-review";
import {onboardingConfigurationReadSchema} from "@/modules/onboarding/domain/onboarding-configuration-state";
import {onboardingInventoryReadSchema} from "@/modules/onboarding/domain/onboarding-inventory";
import {onboardingPropertyReadSchema} from "@/modules/onboarding/domain/onboarding-property";
import {onboardingServicesReadSchema} from "@/modules/onboarding/domain/onboarding-services";
import {onboardingTeamReadSchema} from "@/modules/onboarding/domain/onboarding-team";
import {onboardingWorkflowsReadSchema} from "@/modules/onboarding/domain/onboarding-workflows-state";
import {onboardingManagementAgreementInputSchema} from "@/platform/onboarding/contracts";
import {nativeOnboardingPolicy} from "../integration/support/onboarding-fixture";
import {nativeOnboardingManagementAgreementTerms} from "../integration/support/onboarding-management-agreement-terms";
import {nativeOnboardingPropertyProfile,nativeOnboardingPropertyRule} from "../integration/support/onboarding-property-fixture";
import {nativeLeadConversionBrowserFlow} from "./support/crm-conversion-browser-flow";
import {acquiredBookingFixtureTimeout,verifyAcquiredBookingBrowserFixture} from "./support/acquired-booking-browser-fixture";
import {verifyAcquiredBookingStatement} from "./support/acquired-booking-statement";
import {nativeLeadBrowserFinancial,privateNativeLeadBrowserStorage} from "./support/crm-document-fixtures";
import {acknowledgementBarrier} from "./support/acknowledgement-barrier";
import {forwardBrowserPostOnce,postBrowserJsonOnce} from "./support/forward-browser-post";
import en from "../../messages/en.json" with {type:"json"};
import fr from "../../messages/fr.json" with {type:"json"};
import ar from "../../messages/ar.json" with {type:"json"};

const messages={en,fr,ar},permissions=["onboarding:view","onboarding:create","onboarding:edit","onboarding:export","property:view","property:create","property:edit"];
const agreementPermissions=[...new Set(managementAgreementRuleKeys.flatMap(key=>financialRuleSourceChecks(bootstrapOrganizationId,key,"export")).map(({resource,action})=>`${resource.type}:${action}`))];
// Preserve every manual CREATE/LINK regression and run acquisition on its own original lead.
const propertyCases = (["CREATE", "LINK"] as const).flatMap(mode =>
  (["en", "fr", "ar"] as const).map(locale => ({ mode, locale, goldenProperty: false })));
propertyCases.push({ mode: "CREATE", locale: "fr", goldenProperty: true });
for(const {mode,locale,goldenProperty} of propertyCases){
let acquired: { ownerId: string; propertyId: string } | undefined;
const definePropertyScenario = () => {
test(goldenProperty?"Golden Path applies a property template and retains an override on the original website acquisition":`Actual ${mode} Property wizard preserves original native Owner and physical history in ${locale}`,async({page,context},info)=>{
 const granted=goldenProperty?[...permissions,"config_rule:view","config_rule:create","config_rule:configure","config_rule:export",...agreementPermissions,"team_member:view","staff_compensation:view","staff_compensation:create","role:view","role:assign","identity:view","task:view","task:create","onboarding:approve","owner:export"]:permissions;
 await nativeLeadConversionBrowserFlow(page,context,locale,info,"CREATE",{permissions:granted,websiteAssessment:goldenProperty,afterConversion:async({db,f,conversion,provider,references})=>{
  const stagePost=async(operation:"evidence"|"review"|"admit",data:unknown,expected=200)=>{
   const result=await postBrowserJsonOnce(page,"/api/crm/leads/stages/"+operation,{
    headers:{origin:new URL(page.url()).origin,"x-alvillas-crm-scope":f.scope},data
   });
   expect(result.status()).toBe(expected);
   return result.json();
  };
  const advance=async(draft:object)=>{
   const {reviewFingerprint}=z.object({reviewFingerprint:z.string()}).parse(await stagePost("review",draft));
   return z.object({id:z.uuid(),toStage:z.string(),replayed:z.literal(false)}).parse(await stagePost("admit",{
    ...draft,reviewFingerprint,idempotencyKey:randomUUID(),reason:"Advance the original reviewed acquisition with its native evidence"
   }));
  };
  const acquisition={leadId:f.lead.id,evidenceReferences:[...references,{kind:"OWNER_CONVERSION",sourceId:conversion.id}]};
  const admitted=goldenProperty?await advance({...acquisition,previousRevisionId:conversion.signedStageId,toStage:"ALVILLAS_ONBOARDING"}):null;
  const release={...acquisition,previousRevisionId:admitted?.id,toStage:"GO_LIVE"};
  const t=messages[locale].OnboardingWizard,financial=await nativeLeadBrowserFinancial(db),posts=provider.calls.filter(call=>call.method==="POST").length,ownerCount=await withTenant(db,bootstrapOrganizationId,tx=>tx.owner.count()),originalOwner=await withTenant(db,bootstrapOrganizationId,tx=>tx.$queryRaw`SELECT to_jsonb(o) AS body,xmin::text,ctid::text FROM owner o WHERE id=${conversion.ownerId}::uuid`),profile=nativeOnboardingPropertyProfile();
  const continuedPolicy:Partial<OnboardingPolicy>=goldenProperty?{
   operating_profile_modes:["LINK"],management_agreement_modes:["LINK"],
   team:{modes:["ASSIGN"],minimum_assignments:2},booking_channels:{modes:["CONFIGURE"],minimum_channels:1},
   inventory:{modes:["CUSTOM"],minimum_items:1},services:{modes:["CUSTOM"],minimum_services:1},
   workflows:{modes:["TEMPLATE"],minimum_workflows:1,minimum_tasks:1},
   review:{modes:["VALIDATE"],required_owner_fields:["displayName","email"],required_property_fields:["name","addressLine1"]},
   activation:{modes:["BACKGROUND"],effects:[...onboardingActivationEffects],retry:{max_attempts:3,backoff_seconds:1}},
  }:{};
  await withTenant(db,bootstrapOrganizationId,async tx=>{const config=new ConfigRuleRepository(tx,bootstrapOrganizationId);await config.createVersion({key:onboardingPolicyKey,scopeType:"organization",createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value:nativeOnboardingPolicy({property_modes:["CREATE","LINK"],property_creation_rule:nativeOnboardingPropertyRule,...continuedPolicy}),reason:"Actual native Property browser admission policy"});await config.createVersion({key:nativeOnboardingPropertyRule.key,scopeType:"organization",createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value:{rules:{[nativeOnboardingPropertyRule.entry]:profile}},reason:"Explicit actual initial physical Property operating choices"});});
  const name="Private native Property "+randomUUID(),address="Private physical address "+randomUUID(),reason="Private physical onboarding reason "+randomUUID(),photo="https://owned-physical-photo.test/"+"retained-photo-".repeat(20)+randomUUID()+".jpg";
  const headline="A private villa acquisition "+randomUUID();
  let existing:{id:string}|null=null;
  if(mode==="LINK"){
   await page.goto(`/${locale}/app/properties`);const core=page.getByTestId("property-create-form");await expect(core).toBeVisible();await page.getByTestId("property-owner").selectOption(conversion.ownerId);await page.getByTestId("property-name").fill(name);await page.getByTestId("property-type").fill("VILLA");await page.getByTestId("property-address").fill(address);await setPropertyCity(page,"Marrakech");await page.getByTestId("property-bedrooms").fill("3");await page.getByTestId("property-bathrooms").fill("2");await page.getByTestId("property-max-guests").fill("6");await page.getByTestId("property-has-pool").check();await core.locator('[name="hasGarden"]').check();await page.getByTestId("property-amenities").fill("Private native terrace, Private native kitchen");await page.getByTestId("property-photo-urls").fill(photo);
   for(const[key,value]of Object.entries(profile)){const field=core.locator('[name="'+key+'"]');if(typeof value==="boolean")await field.setChecked(value);else if(Array.isArray(value))await field.fill(value.join("\n"));else await field.selectOption(value);}
   await expect.poll(()=>page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}))).toEqual({width:360,scroll:360});const submit=page.getByTestId("property-submit");await submit.scrollIntoViewIfNeeded();await expect.poll(()=>submit.evaluate(button=>{const box=button.getBoundingClientRect(),hit=document.elementFromPoint(box.left+box.width/2,box.top+box.height/2);return hit===button||!!hit&&button.contains(hit);})).toBe(true);
   await submit.click();await expect(page).toHaveURL(new RegExp("/"+locale+"/app/properties/[a-f0-9-]+$"));await expect(page.getByTestId("property-detail-page")).toBeVisible();existing=await withTenant(db,bootstrapOrganizationId,tx=>tx.property.findFirstOrThrow({where:{createdBy:f.account.id,name},select:{id:true}}));await page.goto(`/${locale}/app/crm?lead=${f.lead.id}`);await expect(page.getByTestId("lead-current-details")).toBeVisible();await page.getByTestId("lead-open-conversion").click();await expect(page.getByTestId("lead-conversion-owner")).toBeVisible();
  }
  const propertyCount=await withTenant(db,bootstrapOrganizationId,tx=>tx.property.count()),originalLinked=existing?await withTenant(db,bootstrapOrganizationId,tx=>tx.$queryRaw`SELECT to_jsonb(p) AS body,p.xmin::text,p.ctid::text,to_jsonb(op) AS profile,op.xmin::text AS profile_xmin,op.ctid::text AS profile_tuple FROM property p JOIN property_operating_profile op ON op.property_id=p.id AND op.organization_id=p.organization_id WHERE p.id=${existing.id}::uuid`):null;
  await page.getByTestId("lead-conversion-onboarding").click();const ownerForm=page.getByTestId("onboarding-owner-form");await expect(page.getByTestId("onboarding-selected-owner")).toContainText(f.owner);await ownerForm.locator('[name="reason"]').fill("Actual canonical Owner before physical Property");await ownerForm.getByRole("button",{name:t.review,exact:true}).click();await page.getByTestId("onboarding-confirm").click();await expect(page.getByTestId("onboarding-session")).toContainText(f.owner);
  const ownerRevision=await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOnboardingRevision.findFirstOrThrow({where:{createdBy:f.account.id,step:"OWNER"}}));expect(ownerRevision.ownerId).toBe(conversion.ownerId);expect(ownerRevision.propertyId).toBeNull();await expect(page).toHaveURL(new RegExp("session="+ownerRevision.sessionId));await page.getByTestId("onboarding-setup-property").click();const form=page.getByTestId("onboarding-property-form");await expect(form).toBeVisible();await form.locator('[name="mode"]').selectOption(mode);
  if(existing){await form.locator('[name="propertyQuery"]').fill(name);await form.getByRole("button",{name:t.property.search,exact:true}).click();await expect(page.getByTestId("onboarding-property-choice")).toHaveCount(1);await page.getByTestId("onboarding-property-choice").click();await expect(page.getByTestId("onboarding-selected-property")).toContainText(address);}else{
   for(const[key,value]of Object.entries({name,addressLine1:address,addressLine2:"Private native address continuation",city:"Marrakech",region:"Marrakech-Safi",propertyType:"VILLA",bedrooms:"3",bathrooms:"2",livingSpaces:"2",parkingSpaces:"1",maxGuests:"6"}))await form.locator('[name="'+key+'"]').fill(value);
   await form.locator('[name="headline"]').fill(headline);
   await expect(form.locator('[name="countryCode"]')).toHaveValue("MA");await expect(form.locator('[name="timezone"]')).toHaveValue("Africa/Casablanca");await form.locator('[name="hasPool"]').check();await form.locator('[name="hasGarden"]').check();await form.locator('[name="amenities"]').fill("Private native terrace\nPrivate native kitchen");await form.locator('[name="photoUrls"]').fill(photo);
  }
  if(existing)expect((await new AxeBuilder({page}).include("main").analyze()).violations).toEqual([]);
  await form.locator('[name="reason"]').fill(reason);await form.getByRole("button",{name:t.property.review,exact:true}).click();await expect(page.getByTestId("onboarding-review")).toContainText(name);await expect(page.getByTestId("onboarding-review")).toContainText(address);await expect(page.getByTestId("onboarding-review")).toContainText(photo);await expect(page.getByTestId("onboarding-review").locator("img")).toHaveCount(0);
  if(!existing)await expect(page.getByTestId("onboarding-review")).toContainText(headline);
  await page.getByTestId("onboarding-edit-review").click();await expect(form.locator('[name="reason"]')).toHaveValue(reason);if(!existing){await expect(form.locator('[name="name"]')).toHaveValue(name);await expect(form.locator('[name="headline"]')).toHaveValue(headline);await expect(form.locator('[name="photoUrls"]')).toHaveValue(photo);}else await expect(page.getByTestId("onboarding-selected-property")).toContainText(name);await form.getByRole("button",{name:t.property.review,exact:true}).click();await expect(page.getByTestId("onboarding-review")).toBeVisible();
  await page.setViewportSize({width:360,height:800});await expect.poll(()=>page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}))).toEqual({width:360,scroll:360});expect((await new AxeBuilder({page}).include("main").analyze()).violations).toEqual([]);
  const ack=acknowledgementBarrier();let writes=0;await page.route("**/api/onboarding/admit",async route=>{try{writes++;expect(await forwardBrowserPostOnce(route.request())).toBe(200);await route.abort();ack.resolve();}catch(error){ack.reject(error);throw error;}});await page.getByTestId("onboarding-confirm").click();await ack.promise;await expect(page.getByTestId("onboarding-recover")).toBeEnabled();await page.unroute("**/api/onboarding/admit");
  const propertyRevision=await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOnboardingRevision.findFirstOrThrow({where:{sessionId:ownerRevision.sessionId,step:"PROPERTY"}})),nonceKey="alvillas.onboarding.command."+f.scope;expect(writes).toBe(1);expect(propertyRevision.previousId).toBe(ownerRevision.id);expect(propertyRevision.ownerId).toBe(conversion.ownerId);expect(propertyRevision.propertyId).not.toBeNull();if(existing)expect(propertyRevision.propertyId).toBe(existing.id);expect(await page.evaluate(key=>sessionStorage.getItem(key),nonceKey)).toBe(propertyRevision.commandKey);for(const value of[name,address,reason,photo,f.owner])expect(await privateNativeLeadBrowserStorage(page)).not.toContain(value);
  if(!existing){
   const created=await withTenant(db,bootstrapOrganizationId,tx=>tx.property.findUniqueOrThrow({where:{id:propertyRevision.propertyId!},select:{onboardingProfile:{select:{headline:true}}}}));
   expect(created.onboardingProfile?.headline).toBe(headline);
   expect(await privateNativeLeadBrowserStorage(page)).not.toContain(headline);
  }
  await page.reload();await page.getByTestId("onboarding-recover").click();await expect(page.getByTestId("onboarding-status")).toContainText(t.property.states.saved);await expect(page.getByTestId("onboarding-session")).toContainText(name);await expect(page.getByTestId("onboarding-session")).toContainText(address);await expect(page.getByTestId("onboarding-session")).toContainText(reason);expect(await page.evaluate(key=>sessionStorage.getItem(key),nonceKey)).toBeNull();expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOnboardingRevision.count({where:{sessionId:ownerRevision.sessionId}}))).toBe(2);expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.property.count())).toBe(propertyCount+(mode==="CREATE"?1:0));expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.owner.count())).toBe(ownerCount);expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.$queryRaw`SELECT to_jsonb(o) AS body,xmin::text,ctid::text FROM owner o WHERE id=${conversion.ownerId}::uuid`)).toEqual(originalOwner);
  if(existing)expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.$queryRaw`SELECT to_jsonb(p) AS body,p.xmin::text,p.ctid::text,to_jsonb(op) AS profile,op.xmin::text AS profile_xmin,op.ctid::text AS profile_tuple FROM property p JOIN property_operating_profile op ON op.property_id=p.id AND op.organization_id=p.organization_id WHERE p.id=${existing.id}::uuid`)).toEqual(originalLinked);
  else await expect(page.getByTestId("onboarding-property-values")).toContainText(headline);
  const headers={origin:new URL(page.url()).origin,"x-alvillas-onboarding-scope":f.scope},response=await postBrowserJsonOnce(page,"/api/onboarding/read",{headers,data:{sessionId:ownerRevision.sessionId}});expect(response.status()).toBe(200);const captured=onboardingPropertyReadSchema.parse(await response.json());expect(captured.property).toMatchObject({id:propertyRevision.propertyId,name,addressLine1:address,bedrooms:3,bathrooms:2,maxGuests:6,hasPool:true,hasGarden:true,photoUrls:[photo],status:"DRAFT"});if(mode==="CREATE")expect(captured.initialOperatingProfile).toMatchObject(profile);else expect(captured.initialOperatingProfile).toBeNull();expect(captured.completed).toEqual(["OWNER","PROPERTY"]);expect(captured.nextStep).toBe("OPERATING_PROFILE");
  await page.getByTestId("onboarding-history").getByRole("button",{name:new RegExp(t.historyEntry.replace("{number}","1"))}).click();await expect(page.getByTestId("onboarding-session")).toContainText(t.recordedVersion.replace("{number}","1"));await expect(page.getByTestId("onboarding-session")).toContainText(f.owner);await expect(page.getByTestId("onboarding-property-values")).toHaveCount(0);await page.getByTestId("onboarding-history").getByRole("button",{name:new RegExp(t.historyEntry.replace("{number}","2"))}).click();await expect(page.getByTestId("onboarding-property-values")).toContainText(name);
  await withTenant(db,bootstrapOrganizationId,tx=>tx.property.update({where:{id:propertyRevision.propertyId!},data:{name:"Changed current physical source "+randomUUID(),addressLine1:"Changed current physical address"}}));await page.reload();await expect(page.getByTestId("onboarding-property-values")).toContainText(name);await expect(page.getByTestId("onboarding-property-values")).toContainText(address);await expect(page.getByTestId("onboarding-property-values")).not.toContainText("Changed current physical");await expect.poll(()=>page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}))).toEqual({width:360,scroll:360});expect((await new AxeBuilder({page}).include("main").analyze()).violations).toEqual([]);await page.screenshot({path:info.outputPath("actual-native-property-"+mode+"-"+locale+"-360.png"),fullPage:true});
  await context.setOffline(true);await expect(page.getByRole("main")).not.toContainText(name);await expect(page.getByTestId("onboarding-status")).toContainText(t.states.offline);await context.setOffline(false);await page.goto(`/${locale}/app/onboarding?session=${ownerRevision.sessionId}`);await expect(page.getByTestId("onboarding-property-values")).toContainText(name);await page.evaluate(()=>{Object.defineProperty(document,"visibilityState",{configurable:true,get:()=>"hidden"});document.dispatchEvent(new Event("visibilitychange"));});await expect(page.getByRole("main")).not.toContainText(name);await page.reload();await expect(page.getByTestId("onboarding-property-values")).toContainText(name);
  if(goldenProperty){
   const propertyId=captured.property?.id;
   if(!propertyId)throw Error("Expected the original property from this acquisition");
   await page.goto(`/en/app/templates?property=${propertyId}`);
   const editor=page.getByTestId("template-editor");
   await editor.getByRole("checkbox",{name:"Bedrooms",exact:true}).check();
   await editor.getByRole("spinbutton",{name:"Bedrooms",exact:true}).fill("5");
   await editor.getByRole("checkbox",{name:"Bathrooms",exact:true}).check();
   await editor.getByRole("spinbutton",{name:"Bathrooms",exact:true}).fill("4");
   await saveAndOpenTemplate(page,`acquisition-${f.lead.id}`,`Original acquisition ${f.lead.id}`);
   await applyTemplateVersion(page);
   const bedrooms=page.locator('[data-path="/property/bedrooms"]');
   await expect(bedrooms.getByRole("spinbutton")).toHaveValue("5");
   await bedrooms.getByRole("spinbutton").fill("6");
   await page.getByTestId("template-change-reason").fill("Reviewed physical override for the original acquired property");
   await page.getByTestId("template-override").click();
   await expect(page.getByTestId("template-pinned")).toContainText("property revision 2");
   await expect(bedrooms).toContainText("Overridden");
   await page.reload();
   await expect(bedrooms.getByRole("spinbutton")).toHaveValue("6");
   await expect(page.locator('[data-path="/property/bathrooms"]').getByRole("spinbutton")).toHaveValue("4");
   const revisions=await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyTemplateRevision.findMany({where:{propertyId,kind:"PROPERTY"},orderBy:{revision:"asc"}}));
   expect(revisions.map(row=>[row.revision,row.action,row.createdBy])).toEqual([[1,"APPLY",f.account.id],[2,"OVERRIDE",f.account.id]]);
   expect(revisions[1].templateVersionId).toBe(revisions[0].templateVersionId);
   expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOnboardingRevision.findUniqueOrThrow({where:{id:propertyRevision.id}}))).toEqual(propertyRevision);
   const prematureReview=await postBrowserJsonOnce(page,"/api/onboarding/review",{headers,data:{
    sessionId:ownerRevision.sessionId,previousRevisionId:propertyRevision.id,
    step:"REVIEW",target:{mode:"VALIDATE",propertyId},
   }});
   expect(prematureReview.status()).toBe(409);
   expect(await prematureReview.json()).toEqual({error:"conflict"});
   expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOnboardingRevision.count({
    where:{sessionId:ownerRevision.sessionId},
   }))).toBe(2);
   await page.goto(`/${locale}/app/onboarding?session=${ownerRevision.sessionId}`);
   await expect(page.getByTestId("onboarding-property-values")).toContainText(name);
   await expect(page.getByTestId("onboarding-setup-configuration")).toHaveCount(0);
   const operatingSource=await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOperatingProfile.findUniqueOrThrow({where:{propertyId}}));
   await page.getByTestId("onboarding-setup-operating").click();
   const operatingForm=page.getByTestId("onboarding-operating-form");
   await operatingForm.locator('[name="mode"]').selectOption("LINK");
   await operatingForm.locator('[name="reason"]').fill("Confirm the operating choices recorded for the original acquired property");
   await operatingForm.getByTestId("onboarding-operating-review").click();
   await expect(page.getByTestId("onboarding-operating-before")).toContainText(profile.otherServices[0]);
   await expect(page.getByTestId("onboarding-operating-after")).toContainText(profile.otherServices[0]);
   await page.getByTestId("onboarding-confirm").click();
   await expect(page.getByTestId("onboarding-status")).toContainText(t.operating.saved);
   const operatingRead=await postBrowserJsonOnce(page,"/api/onboarding/read",{headers,data:{sessionId:ownerRevision.sessionId}});
   expect(operatingRead.status()).toBe(200);
   const operating=onboardingOperatingReadSchema.parse(await operatingRead.json());
   expect(operating.completed).toEqual(["OWNER","PROPERTY","OPERATING_PROFILE"]);
   expect(operating.nextStep).toBe("MANAGEMENT_AGREEMENT");
   expect(operating.operatingProfile).toEqual(operating.previousOperatingProfile);
   expect(operating.operatingProfile).toMatchObject(profile);
   expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOperatingProfile.findUniqueOrThrow({where:{propertyId}}))).toEqual(operatingSource);
   const operatingRevision=await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOnboardingRevision.findUniqueOrThrow({where:{id:operating.selected.id}}));
   expect(operatingRevision).toMatchObject({previousId:propertyRevision.id,ownerId:conversion.ownerId,propertyId});
   expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOnboardingRevision.count({where:{sessionId:ownerRevision.sessionId}}))).toBe(3);
   expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyTemplateRevision.findMany({where:{propertyId,kind:"PROPERTY"},orderBy:{revision:"asc"}}))).toEqual(revisions);
   const terms=onboardingManagementAgreementInputSchema.parse(nativeOnboardingManagementAgreementTerms());
   await page.goto(`/${locale}/app/properties/${propertyId}`);
   await saveCoreAgreement(page,terms,"ACTIVE","Record the reviewed synthetic terms for the original acquired property");
   await page.goto(`/${locale}/app/onboarding?session=${ownerRevision.sessionId}`);
   const agreementForm=await openOnboardingAgreement(page,ownerRevision.sessionId);
   await agreementForm.locator('[name="mode"]').selectOption("LINK");
   await agreementForm.locator('[name="agreementQuery"]').fill(terms.reference);
   await agreementForm.getByRole("button",{name:t.agreement.search,exact:true}).click();
   const agreementChoice=page.getByTestId("onboarding-agreement-choice");
   await expect(agreementChoice).toHaveCount(1);
   await agreementChoice.click();
   await agreementForm.locator('[name="reason"]').fill("Link the canonical agreement for the original acquired property");
   await agreementForm.getByTestId("onboarding-agreement-review").click();
   await expect(page.getByTestId("onboarding-review")).toContainText(terms.reference);
   await page.getByTestId("onboarding-confirm").click();
   await expect(page.getByTestId("onboarding-status")).toContainText(t.agreement.saved);
   await expect(page.getByTestId("onboarding-agreement-after")).toContainText(terms.reference);
   const agreementRead=await postBrowserJsonOnce(page,"/api/onboarding/read",{headers,data:{sessionId:ownerRevision.sessionId}});
   expect(agreementRead.status()).toBe(200);
   expect(agreementRead.headers()["cache-control"]).toBe("private, no-store");
   const agreed=onboardingManagementAgreementReadSchema.parse(await agreementRead.json());
   expect(agreed.completed).toEqual(["OWNER","PROPERTY","OPERATING_PROFILE","MANAGEMENT_AGREEMENT"]);
   expect(agreed.nextStep).toBe("TEAM");
   expect(agreed.agreement).toMatchObject({propertyId,status:"ACTIVE",reference:terms.reference,effectiveFrom:terms.effectiveFrom});
   expect(agreed.agreement.rules.map(rule=>rule.key).sort()).toEqual([...managementAgreementRuleKeys].sort());
   expect(agreed.agreement.rules.find(rule=>rule.key==="finance.approval_thresholds")?.value).toMatchObject({thresholds:[{amount:terms.approvalThresholdAmount,currency:terms.approvalThresholdCurrency}]});
   const agreementRevision=await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOnboardingRevision.findUniqueOrThrow({where:{id:agreed.selected.id}}));
   expect(agreementRevision).toMatchObject({previousId:operatingRevision.id,ownerId:conversion.ownerId,propertyId});
   expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.managementAgreement.count({where:{propertyId}}))).toBe(1);
   expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOnboardingRevision.count({where:{sessionId:ownerRevision.sessionId}}))).toBe(4);
   const team=await withTenant(db,bootstrapOrganizationId,async tx=>{
    const organizationId=bootstrapOrganizationId,permission=await tx.permission.findUniqueOrThrow({where:{organizationId_key:{organizationId,key:"task:view"}}});
    const role=await tx.role.create({data:{organizationId,key:`acquisition_operations_${randomUUID()}`,name:`Acquisition operations ${randomUUID()}`,rolePermissions:{create:{organizationId,permissionId:permission.id}}}});
    const staff=await tx.person.createManyAndReturn({data:["Villa lead","Field technician"].map(title=>({organizationId,displayName:`${title} ${randomUUID()}`}))});
    return {role,staff};
   });
   await page.getByTestId("onboarding-setup-team").click();
   const teamForm=page.getByTestId("onboarding-team-form");
   await expect(teamForm).toBeVisible();
   await teamForm.getByRole("button",{name:t.team.add,exact:true}).click();
   const assignments=teamForm.getByTestId("onboarding-team-assignment");
   await expect(assignments).toHaveCount(2);
   const validFrom="2026-11-01T00:00:00.001Z";
   for(const [index,staff] of team.staff.entries()){
    const assignment=assignments.nth(index),picker=teamForm.getByTestId("onboarding-team-picker");
    await assignment.getByTestId("onboarding-team-person-search").click();
    await picker.locator("input").fill(staff.displayName);
    await picker.getByRole("button",{name:t.team.search,exact:true}).click();
    await picker.getByTestId("onboarding-team-person-choice").filter({hasText:staff.displayName}).click();
    await assignment.getByTestId("onboarding-team-role-search").click();
    await picker.locator("input").fill(team.role.name);
    await picker.getByRole("button",{name:t.team.search,exact:true}).click();
    await picker.getByTestId("onboarding-team-role-choice").filter({hasText:team.role.name}).click();
    await assignment.locator("select").selectOption("NONE");
    await assignment.locator('input[type="datetime-local"]').first().fill(utcDateTimeLocalValue(new Date(validFrom)));
   }
   await teamForm.locator('[name="reason"]').fill("Assign two scoped staff to the original acquired property");
   await teamForm.getByTestId("onboarding-team-review").click();
   for(const staff of team.staff)await expect(page.getByTestId("onboarding-review")).toContainText(staff.displayName);
   await page.getByTestId("onboarding-confirm").click();
   await expect(page.getByTestId("onboarding-status")).toContainText(t.team.saved);
   const teamRead=await postBrowserJsonOnce(page,"/api/onboarding/read",{headers,data:{sessionId:ownerRevision.sessionId}});
   expect(teamRead.status()).toBe(200);
   const assigned=onboardingTeamReadSchema.parse(await teamRead.json());
   expect(assigned.completed).toEqual(["OWNER","PROPERTY","OPERATING_PROFILE","MANAGEMENT_AGREEMENT","TEAM"]);
   expect(assigned.nextStep).toBe("BOOKING_CHANNELS");
   expect(assigned.team.assignments).toHaveLength(2);
   for(const staff of team.staff)expect(assigned.team.assignments.find(row=>row.personId===staff.id)).toMatchObject({roleId:team.role.id,scopeType:"property",scopeId:propertyId,validFrom,userAccountId:null});
   const teamRevision=await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOnboardingRevision.findUniqueOrThrow({where:{id:assigned.selected.id}}));
   expect(teamRevision).toMatchObject({previousId:agreementRevision.id,ownerId:conversion.ownerId,propertyId});
   expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.roleAssignment.count({where:{scopeType:"property",scopeId:propertyId,roleId:team.role.id}}))).toBe(2);
   const compensated=assigned.team.assignments.find(row=>row.personId===team.staff[0].id);
   if(!compensated)throw Error("The original property assignment is required for compensation");
   const teamLabels=messages[locale].Team;
   await page.goto(`/${locale}/app/team/${compensated.personId}`);
   const teamAssignment=page.getByTestId("team-assignment").filter({has:page.getByRole("heading",{name:team.role.name,exact:true})});
   await teamAssignment.getByText(teamLabels.changeCompensation,{exact:true}).click();
   const compensation=teamAssignment.getByTestId("team-compensation-form");
   const compensationReason="Reviewed per-job rate for the original acquisition";
   await compensation.getByLabel(teamLabels.fields.mode,{exact:true}).selectOption("PER_JOB");
   await compensation.getByLabel(teamLabels.fields.amount,{exact:true}).fill("500.25");
   await compensation.getByLabel(teamLabels.fields.currency,{exact:true}).fill("MAD");
   await compensation.getByLabel(teamLabels.fields.effectiveFrom,{exact:true}).fill("2026-11-02");
   await compensation.getByLabel(teamLabels.fields.reason,{exact:true}).fill(compensationReason);
   await compensation.getByRole("button",{name:teamLabels.save,exact:true}).click();
   await expect(teamAssignment).toContainText(compensationReason);
   await withTenant(db,bootstrapOrganizationId,async tx=>{
    const recorded=await tx.teamCompensation.findMany({where:{assignmentId:compensated.id},include:{configRule:true}});
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({version:1,mode:"PER_JOB",currency:"MAD",createdBy:f.account.id,configRule:{key:"staff.compensation",scopeType:"role_assignment",scopeId:compensated.id}});
    expect(recorded[0].amount.toFixed(2)).toBe("500.25");
    expect(await tx.auditLog.count({where:{action:"team.compensation.create",resourceId:recorded[0].id,propertyScopeId:propertyId}})).toBe(1);
   });
   await page.goto(`/${locale}/app/onboarding?session=${ownerRevision.sessionId}`);
   const channelName=`Acquisition channel ${f.lead.id}`,privateFeed=`https://calendar.example.test/acquisition.ics?token=${randomUUID()}`;
   await page.getByTestId("onboarding-setup-channels").click();
   const channelForm=page.getByTestId("onboarding-channels-form");
   await channelForm.getByRole("combobox",{name:t.channels.mode,exact:true}).selectOption("CONFIGURE");
   const channel=channelForm.getByTestId("onboarding-channel-configuration");
   await channel.getByLabel(t.channels.fields.sourceKey,{exact:true}).fill("AIRBNB");
   await channel.getByLabel(t.channels.fields.displayName,{exact:true}).fill(channelName);
   for(const [field,value] of [["syncMode","ICAL"],["importEnabled","no"],["exportEnabled","no"],["status","PAUSED"]] as const){
    await channel.getByRole("combobox",{name:t.channels.fields[field],exact:true}).selectOption(value);
   }
   await channel.locator('input[type="password"]').fill(privateFeed);
   await channelForm.locator('[name="reason"]').fill("Review the original acquired property's synthetic booking channel");
   await channelForm.getByTestId("onboarding-channels-review").click();
   await expect(page.getByTestId("onboarding-review")).toContainText(channelName);
   await expect(page.getByTestId("onboarding-review")).not.toContainText(privateFeed);
   await page.getByTestId("onboarding-confirm").click();
   await expect(page.getByTestId("onboarding-status")).toContainText(t.channels.saved);
   const channelRead=await postBrowserJsonOnce(page,"/api/onboarding/read",{headers,data:{sessionId:ownerRevision.sessionId}});
   expect(channelRead.status()).toBe(200);
   const channelBody=await channelRead.text();
   expect(channelBody).not.toContain(privateFeed);
   expect(await privateNativeLeadBrowserStorage(page)).not.toContain(privateFeed);
   const recordedChannels=onboardingBookingChannelsReadSchema.parse(JSON.parse(channelBody));
   expect(recordedChannels.nextStep).toBe("INVENTORY");
   expect(recordedChannels.channels.channels).toMatchObject([{displayName:channelName,propertyId,syncMode:"ICAL",importEnabled:false,exportEnabled:false,maskedSyncEndpoint:"https://calendar.example.test/***",status:"PAUSED"}]);
   const channelRevision=await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOnboardingRevision.findUniqueOrThrow({where:{id:recordedChannels.selected.id}}));
   expect(channelRevision).toMatchObject({previousId:teamRevision.id,ownerId:conversion.ownerId,propertyId});
   expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.bookingChannel.count({where:{propertyId}}))).toBe(1);
   const readMovements=()=>withTenant(db,bootstrapOrganizationId,tx=>tx.inventoryMovement.findMany({orderBy:{id:"asc"}}));
   const originalMovements=await readMovements();
   const linen={en:"Bath towel",fr:"Serviette de bain",ar:"منشفة حمام"};
   const labelFields={en:"nameEN",fr:"nameFR",ar:"nameAR"} as const;
   await page.getByTestId("onboarding-setup-inventory").click();
   const inventoryForm=page.getByTestId("onboarding-inventory-form");
   await inventoryForm.getByRole("combobox",{name:t.inventory.mode,exact:true}).selectOption("CUSTOM");
   const stock=inventoryForm.getByTestId("onboarding-inventory-item");
   await stock.getByLabel(t.inventory.fields.item,{exact:true}).fill("bath_towel");
   for(const language of ["en","fr","ar"] as const)await stock.getByLabel(t.inventory.fields[labelFields[language]],{exact:true}).fill(linen[language]);
   await stock.getByLabel(t.inventory.fields.unit,{exact:true}).fill("piece");
   await stock.getByLabel(t.inventory.fields.quantity,{exact:true}).fill("12");
   await stock.getByRole("combobox",{name:t.inventory.fields.category,exact:true}).selectOption("LINEN");
   await stock.getByRole("combobox",{name:t.inventory.fields.perStay,exact:true}).selectOption("EXPLICIT");
   await stock.getByLabel(t.inventory.fields.perStayQuantity,{exact:true}).fill("2");
   await inventoryForm.locator('[name="reason"]').fill("Record the reviewed linen requirement for the original acquired property");
   await inventoryForm.getByTestId("onboarding-inventory-review").click();
   await expect(page.getByTestId("onboarding-review")).toContainText(linen[locale]);
   await page.getByTestId("onboarding-confirm").click();
   await expect(page.getByTestId("onboarding-status")).toContainText(t.inventory.saved);
   const inventoryRead=await postBrowserJsonOnce(page,"/api/onboarding/read",{headers,data:{sessionId:ownerRevision.sessionId}});
   expect(inventoryRead.status()).toBe(200);
   const recordedInventory=onboardingInventoryReadSchema.parse(await inventoryRead.json());
   expect(recordedInventory.nextStep).toBe("SERVICES");
   expect(recordedInventory.inventory.settings?.minimums).toEqual([{item:"bath_towel",quantity:12,name:linen,unit:"piece",category:"LINEN",expected_per_stay:2}]);
   const inventoryRevision=await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOnboardingRevision.findUniqueOrThrow({where:{id:recordedInventory.selected.id}}));
   expect(inventoryRevision).toMatchObject({previousId:channelRevision.id,ownerId:conversion.ownerId,propertyId});
   const transfer={en:"Airport transfer",fr:"Transfert aéroport",ar:"نقل المطار"};
   await page.getByTestId("onboarding-setup-services").click();
   const servicesForm=page.getByTestId("onboarding-services-form");
   await servicesForm.getByRole("combobox",{name:t.services.mode,exact:true}).selectOption("CUSTOM");
   const service=servicesForm.getByTestId("onboarding-services-item");
   await service.getByLabel(t.services.fields.key,{exact:true}).fill("airport_transfer");
   for(const language of ["en","fr","ar"] as const)await service.getByLabel(t.services.fields[labelFields[language]],{exact:true}).fill(transfer[language]);
   for(const [field,value] of [["description","UNSPECIFIED"],["available","YES"],["pricingModel","FIXED"]] as const){
    await service.getByRole("combobox",{name:t.services.fields[field],exact:true}).selectOption(value);
   }
   await service.getByLabel(t.services.fields.amount,{exact:true}).fill("375.07");
   await service.getByLabel(t.services.fields.currency,{exact:true}).fill("MAD");
   await servicesForm.locator('[name="reason"]').fill("Record the reviewed transfer price for the original acquired property");
   await servicesForm.getByTestId("onboarding-services-review").click();
   await expect(page.getByTestId("onboarding-review")).toContainText(transfer[locale]);
   await page.getByTestId("onboarding-confirm").click();
   await expect(page.getByTestId("onboarding-status")).toContainText(t.services.saved);
   const servicesRead=await postBrowserJsonOnce(page,"/api/onboarding/read",{headers,data:{sessionId:ownerRevision.sessionId}});
   expect(servicesRead.status()).toBe(200);
   const recordedServices=onboardingServicesReadSchema.parse(await servicesRead.json());
   expect(recordedServices.nextStep).toBe("WORKFLOWS");
   expect(recordedServices.services.settings?.services).toMatchObject([{key:"airport_transfer",name:transfer,available:true,amount:"375.07",currency:"MAD"}]);
   const serviceRevision=await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOnboardingRevision.findUniqueOrThrow({where:{id:recordedServices.selected.id}}));
   expect(serviceRevision).toMatchObject({previousId:inventoryRevision.id,ownerId:conversion.ownerId,propertyId});
   expect(await readMovements()).toEqual(originalMovements);
   const referenceKey="ops.mid_stay_threshold",workflowKey=`acquisition-workflow-${f.lead.id}`;
   const inspection={en:"Arrival inspection",fr:"Inspection à l’arrivée",ar:"فحص الوصول"};
   const checklistTemplateKey="activation_readiness";
   await withTenant(db,bootstrapOrganizationId,async tx=>{
    const config=new ConfigRuleRepository(tx,bootstrapOrganizationId);
    const defaults={scopeType:"property","scopeId":propertyId,createdBy:f.account.id,effectiveFrom:new Date("2020-01-01")};
    await config.createVersion({key:"ops.task_policy",...defaults,value:structuredClone(operationDefaults),reason:"Use the approved operating policy for the activation tasks"});
    await config.createVersion({key:"ops.checklists",...defaults,value:{checklists:[{key:checklistTemplateKey,name:inspection,items:[{key:"ready",label:{en:"Confirm readiness",fr:"Confirmer la préparation"}}]}]},reason:"Retain the reviewed activation checklist"});
   });
   await page.goto("/en/app/templates?kind=WORKFLOW");
   const workflowEditor=page.getByTestId("template-editor");
   await workflowEditor.getByTestId("template-add-entry").click();
   const entry=workflowEditor.getByTestId("template-entry");
   await entry.getByRole("textbox",{name:en.Templates.reference,exact:true}).first().fill("arrival");
   for(const language of ["en","fr","ar"] as const)await entry.locator(`input[lang="${language}"]`).first().fill(inspection[language]);
   await entry.getByRole("combobox",{name:en.Templates.taskType,exact:true}).selectOption("INSPECTION");
   await entry.getByRole("combobox",{name:en.Templates.due,exact:true}).selectOption("CHECK_IN");
   await entry.getByRole("combobox",{name:en.Templates.priority,exact:true}).selectOption("NORMAL");
   await workflowEditor.getByText(en.Templates.automationRules,{exact:true}).click();
   await workflowEditor.getByTestId("template-automation").fill(JSON.stringify({workflows:[{
    key:"arrival",name:inspection,enabled:true,trigger:"ReservationConfirmed",conditions:{path:"reservation.nights",op:">=",value:{config:referenceKey}},
    actions:[{key:"arrival_snapshot",type:"snapshot"}],retry:{max_attempts:2,delay_seconds:1},
   }],onboarding_tasks:{minimum:2,items:[
    {key:"inspection",type:"INSPECTION",title:inspection,priority:"HIGH",checklistTemplateKey,due:{anchor:"ACTIVATION_REQUEST",timezone:"Africa/Casablanca",offset_days:0}},
    {key:"handover",type:"INSPECTION",title:{en:"Owner handover",fr:"Remise au propriétaire"},priority:"NORMAL",checklistTemplateKey,due:{anchor:"ACTIVATION_REQUEST",timezone:"Africa/Casablanca",offset_days:1}},
   ]}}));
   await saveAndOpenTemplate(page,workflowKey,`Acquisition workflow ${f.lead.id}`);
   const workflow=await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyTemplateVersion.findFirstOrThrow({where:{key:workflowKey,kind:"WORKFLOW",status:"ACTIVE"}}));
   await page.goto(`/${locale}/app/onboarding?session=${ownerRevision.sessionId}&step=WORKFLOWS`);
   const workflowForm=page.getByTestId("onboarding-workflows-form");
   await workflowForm.getByLabel(t.workflows.searchLabel,{exact:true}).fill(workflowKey);
   await workflowForm.getByRole("button",{name:t.workflows.search,exact:true}).click();
   await expect(workflowForm.getByRole("radio")).toHaveCount(1);
   await workflowForm.getByRole("radio").check();
   await workflowForm.locator('[name="reason"]').fill("Apply the reviewed workflow to the original acquired property");
   await workflowForm.getByTestId("onboarding-workflows-review").click();
   await expect(page.getByTestId("onboarding-review")).toContainText(inspection[locale]);
   await page.getByTestId("onboarding-confirm").click();
   await expect(page.getByTestId("onboarding-status")).toContainText(t.workflows.saved);
   const workflowRead=await postBrowserJsonOnce(page,"/api/onboarding/read",{headers,data:{sessionId:ownerRevision.sessionId}});
   expect(workflowRead.status()).toBe(200);
   const recordedWorkflow=onboardingWorkflowsReadSchema.parse(await workflowRead.json());
   expect(recordedWorkflow.nextStep).toBe("REVIEW");
   expect(recordedWorkflow.workflows.template?.id).toBe(workflow.id);
   expect(recordedWorkflow.selected.previousRevisionId).toBe(serviceRevision.id);
   const writeReference=(taskTemplateKey:string,reason:string)=>withTenant(db,bootstrapOrganizationId,tx=>new ConfigRuleRepository(tx,bootstrapOrganizationId).createVersion({
    key:referenceKey,scopeType:"property",scopeId:propertyId,createdBy:f.account.id,effectiveFrom:new Date(),
    value:parseConfigRuleValue(referenceKey,{nights:4,task_template_key:taskTemplateKey}),reason,
   }));
   const missingTask="absent_acquisition_task";
   const invalidReference=await writeReference(missingTask,"Reproduce a property workflow that refers to an unavailable task");
   await page.getByTestId("onboarding-setup-configuration").click();
   const configurationForm=page.getByTestId("onboarding-configuration-form"),reviewReason="Validate the original acquired property's complete configuration";
   await configurationForm.locator('[name="reason"]').fill(reviewReason);
   await configurationForm.getByTestId("onboarding-configuration-review").click();
   await expect(page.getByTestId("onboarding-configuration-issues")).toContainText(t.configuration.issues.WORKFLOW_TASK_REFERENCE_MISSING);
   await expect(page.getByTestId("onboarding-confirm")).toBeDisabled();
   const configurationDraft={sessionId:ownerRevision.sessionId,previousRevisionId:recordedWorkflow.selected.id,step:"REVIEW",target:{mode:"VALIDATE",propertyId}};
   const reviewResponse=await postBrowserJsonOnce(page,"/api/onboarding/review",{headers,data:configurationDraft});
   expect(reviewResponse.status()).toBe(200);
   const blockedReview=onboardingConfigurationReviewSchema.parse(await reviewResponse.json());
   expect(blockedReview.validation.ready).toBe(false);
   expect(blockedReview.validation.issues).toContainEqual({code:"WORKFLOW_TASK_REFERENCE_MISSING",family:"workflows",path:`workflows/references/${referenceKey}/taskTemplateKey`});
   expect(blockedReview.validation.facts.workflowReferences).toContainEqual(expect.objectContaining({key:referenceKey,id:invalidReference.id,taskTemplateKey:missingTask}));
   const blockedAdmission=await postBrowserJsonOnce(page,"/api/onboarding/admit",{headers,data:{...configurationDraft,idempotencyKey:randomUUID(),reviewFingerprint:blockedReview.reviewFingerprint,reason:reviewReason}});
   expect(blockedAdmission.status()).toBe(409);
   expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOnboardingRevision.count({where:{sessionId:ownerRevision.sessionId}}))).toBe(9);
   const correctedReference=await writeReference("arrival","Append the corrected target while retaining the invalid workflow reference");
   expect(correctedReference.version).toBe(invalidReference.version+1);
   await page.getByTestId("onboarding-edit-review").click();
   await expect(configurationForm.locator('[name="reason"]')).toHaveValue(reviewReason);
   await configurationForm.getByTestId("onboarding-configuration-review").click();
   await expect(page.getByTestId("onboarding-confirm")).toBeEnabled();
   const reviewAck = acknowledgementBarrier();
   let reviewWrites = 0;
   await page.route("**/api/onboarding/admit", async route => {
    try {
     reviewWrites++;
     expect(await forwardBrowserPostOnce(route.request())).toBe(200);
     await route.abort();
     reviewAck.resolve();
    } catch (error) {
     reviewAck.reject(error);
     throw error;
    }
   });
   await page.getByTestId("onboarding-confirm").click();
   await reviewAck.promise;
   const recoverReview = page.getByTestId("onboarding-recover");
   await expect(recoverReview).toBeEnabled();
   await page.unroute("**/api/onboarding/admit");
   const originalReview = await withTenant(db, bootstrapOrganizationId, tx => tx.propertyOnboardingRevision.findMany({
    where: { sessionId: ownerRevision.sessionId, step: "REVIEW" }, select: { id: true, commandKey: true }
   }));
   expect(reviewWrites).toBe(1);
   expect(originalReview).toHaveLength(1);
   expect(await page.evaluate(key => sessionStorage.getItem(key), nonceKey)).toBe(originalReview[0].commandKey);
   const recoveredReply = page.waitForResponse(response => new URL(response.url()).pathname === "/api/onboarding/recover" && response.request().method() === "POST");
   await recoverReview.click();
   expect((await recoveredReply).status()).toBe(200);
   await expect(page.getByTestId("onboarding-status")).toContainText(t.configuration.saved);
   expect(await page.evaluate(key => sessionStorage.getItem(key), nonceKey)).toBeNull();
   const approvedReviewResponse=await postBrowserJsonOnce(page,"/api/onboarding/read",{headers,data:{sessionId:ownerRevision.sessionId}});
   expect(approvedReviewResponse.status()).toBe(200);
   const approvedReview=onboardingConfigurationReadSchema.parse(await approvedReviewResponse.json());
   expect(approvedReview.selected.id).toBe(originalReview[0].id);
   expect(approvedReview).toMatchObject({nextStep:"ACTIVATE",validation:{ready:true,issues:[]}});
   expect(approvedReview.completed).toHaveLength(10);
   expect(approvedReview.selected.previousRevisionId).toBe(recordedWorkflow.selected.id);
   expect(approvedReview.validation.facts.services?.settings?.services[0].amount).toBe("375.07");
   expect(approvedReview.validation.facts.workflowReferences).toContainEqual(expect.objectContaining({key:referenceKey,id:correctedReference.id,valid:true,taskTemplateKey:"arrival"}));
   expect(await readMovements()).toEqual(originalMovements);
   expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.ownerPortalAccess.count({where:{ownerId:conversion.ownerId}}))).toBe(0);
   const fixture={organizationId:bootstrapOrganizationId,accountId:f.account.id,origin:headers.origin,sessionId:ownerRevision.sessionId};
   expect(await prepareExistingActivationReviewBrowserFixture({...fixture,reviewRevisionId:approvedReview.selected.id,output:info.outputPath("golden-owner-package-prepared.private.json")})).toMatchObject({propertyId,reviewRevisionId:approvedReview.selected.id});
   await page.goto(`/${locale}/app/onboarding?session=${ownerRevision.sessionId}&step=ACTIVATE`);
   const activationForm=page.getByTestId("onboarding-activation-form");
   await activationForm.getByRole("textbox").fill("Approve the reviewed configuration for background activation");
   await page.getByTestId("onboarding-activation-review").click();
   await expect(page.getByTestId("onboarding-activation-review-record").getByRole("listitem")).toHaveText(onboardingActivationEffects.map(effect=>t.activation.effects[effect]));
   const activate=page.waitForResponse(response=>new URL(response.url()).pathname==="/api/onboarding/activation/admit"&&response.request().method()==="POST");
   await page.getByTestId("onboarding-activation-confirm").click();
   const activationResponse=await activate;
   expect(activationResponse.status()).toBe(200);
   const submitted=onboardingActivationCommandSchema.parse(activationResponse.request().postDataJSON());
   expect(submitted).toMatchObject({sessionId:ownerRevision.sessionId,previousRevisionId:approvedReview.selected.id,target:{propertyId}});
   const status=await postBrowserJsonOnce(page,"/api/onboarding/activation/status",{headers,data:{sessionId:submitted.sessionId,idempotencyKey:submitted.idempotencyKey}});
   expect(status.status()).toBe(200);
   const tracked=onboardingActivationStatusSchema.parse(await status.json());
   if(!tracked.recorded)throw Error("The original activation command must have a durable receipt");
   const activation=tracked.activation;
   expect(activation).toMatchObject({sessionId:ownerRevision.sessionId,propertyId,sourceRevisionId:approvedReview.selected.id,state:"PENDING",completed:[]});
   await expect(page.getByTestId("onboarding-activation-tracking")).toContainText(t.activation.states.PENDING);
   const pendingState=await withTenant(db,bootstrapOrganizationId,async tx=>({
    requests:await tx.propertyOnboardingActivationRequest.findMany({where:{sessionId:ownerRevision.sessionId}}),
    outbox:await tx.outboxEvent.findMany({where:{type:onboardingActivationRequested,idempotencyKey:`onboarding.activation:${activation.runId}`}}),
    property:await tx.property.findUniqueOrThrow({where:{id:propertyId},select:{status:true}}),
    revisions:await tx.propertyOnboardingRevision.count({where:{sessionId:ownerRevision.sessionId}}),
   }));
   expect(pendingState.requests).toMatchObject([{id:activation.runId,ownerId:conversion.ownerId,propertyId,reviewRevisionId:approvedReview.selected.id}]);
   expect(pendingState.outbox).toMatchObject([{payload:{propertyId,activationId:activation.runId,sessionId:ownerRevision.sessionId,reviewRevisionId:approvedReview.selected.id}}]);
   expect(pendingState.property.status).toBe("DRAFT");
   expect(pendingState.revisions).toBe(10);
   // Acquisition has met the existing CRM fixture deadline. The continuation
   // uses the same execution window as the standalone native activation suite.
   test.setTimeout(info.timeout + 900_000);
   const continuation=await executeNativeActivationWorkflowBrowserFixture({
    organizationId:bootstrapOrganizationId,accountId:f.account.id,origin:headers.origin,sessionId:ownerRevision.sessionId,
    idempotencyKey:activation.idempotencyKey,output:info.outputPath("golden-activation-workflow.private.json"),
   });
   expect(continuation.activationId).toBe(activation.runId);
   const workflowEffects=await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOnboardingActivationEvent.findMany({
    where:{activationId:activation.runId,effectKind:"WORKFLOWS",type:"SUCCEEDED"},
   }));
   expect(workflowEffects).toHaveLength(1);
   expect(workflowEffects[0].result).toMatchObject({activationId:activation.runId,effectKind:"WORKFLOWS",workflows:[{workflowKey:"arrival"}]});
   expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.property.findUniqueOrThrow({where:{id:propertyId},select:{status:true}}))).toEqual({status:"DRAFT"});
   const refreshActivation=async()=>{
    const response=page.waitForResponse(result=>new URL(result.url()).pathname==="/api/onboarding/activation/status"&&result.request().method()==="POST");
    await page.getByTestId("onboarding-activation-refresh").click();
    expect((await response).status()).toBe(200);
   };
   const fixtureRun={...fixture,idempotencyKey:activation.idempotencyKey};
   const waiting=await advanceNativeActivationToDeliveryBrowserFixture({...fixtureRun,outboxEventId:continuation.outboxEventId,output:info.outputPath("golden-activation-accepted.private.json")});
   await refreshActivation();
   const tracking=page.getByTestId("onboarding-activation-readiness"),delivery=page.getByTestId("onboarding-activation-delivery");
   await expect(tracking).toContainText(t.activation.notReady);
   await expect(delivery).toContainText(messages[locale].Notifications.delivery.statuses.ACCEPTED);
   await expect(delivery).toContainText(t.languages.fr);
   expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.property.findUniqueOrThrow({where:{id:propertyId},select:{status:true}}))).toEqual({status:"DRAFT"});
   expect(admitted?.toStage).toBe("ALVILLAS_ONBOARDING");
   expect(await stagePost("evidence",release)).toMatchObject({items:[],nextKind:"ONBOARDING_RELEASE",dependency:"F-ONB-07"});
   await completeNativeActivationBrowserFixture({...fixtureRun,...waiting,output:info.outputPath("golden-activation-completed.private.json")});
   await refreshActivation();
   await expect(page.getByTestId("onboarding-activation-tracking")).toContainText(t.activation.states.COMPLETE);
   await expect(tracking).toContainText(t.activation.ready);
   await expect(delivery).toContainText(messages[locale].Notifications.delivery.statuses.DELIVERED);
   expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.property.findUniqueOrThrow({where:{id:propertyId},select:{status:true}}))).toEqual({status:"ACTIVE"});
   const ownerPackageFiles=await withTenant(db,bootstrapOrganizationId,async tx=>{
    const ownerPackage=await tx.ownerOnboardingPackage.findFirstOrThrow({where:{reviewRevisionId:approvedReview.selected.id,propertyId,ownerId:conversion.ownerId},select:{items:{select:{locale:true,instance:{select:{document:{select:{versions:{select:{id:true}}}}}}}},deliveries:{select:{locale:true}}}});
    expect(ownerPackage.deliveries).toEqual([{locale:"fr"}]);
    return ownerPackage.items;
   });
   expect(ownerPackageFiles.map(file=>file.locale).sort()).toEqual(["en","fr"]);
   for(const language of ["en","fr"] as const){
    const versions=ownerPackageFiles.find(file=>file.locale===language)?.instance.document.versions;
    expect(versions).toHaveLength(1);
    const downloaded=await postBrowserJsonOnce(page,"/api/documents/download",{headers:{origin:headers.origin,"x-alvillas-document-scope":f.scope},data:{versionId:versions?.[0].id}});
    expect(downloaded.status()).toBe(200);
    expect(downloaded.headers()["cache-control"]).toBe("private, no-store");
    expect(downloaded.headers()["content-type"]).toBe("application/pdf");
    const pdfTask=getDocument({data:new Uint8Array(await downloaded.body()),useSystemFonts:false,useWorkerFetch:false,useWasm:false,disableFontFace:true,verbosity:0});
    try{
     const report=await pdfTask.promise,lines:string[]=[];
     for(let index=1;index<=report.numPages;index++){
      const content=await (await report.getPage(index)).getTextContent();
      lines.push(content.items.flatMap(item=>"str" in item?[item.str]:[]).join(" "));
     }
     const text=lines.join(" ").replace(/\s+/gu," ");
     const labels=messages[language].OwnerOnboardingPackage;
     const start=text.indexOf(labels.PROVIDED_SERVICES),end=text.indexOf(labels.FINANCIAL_AGREEMENT,start);
     expect(start).toBeGreaterThanOrEqual(0);
     expect(end).toBeGreaterThan(start);
     const services=text.slice(start,end);
     expect(services).toContain(transfer[language]);
     expect(services).not.toContain(messages[language].Core.properties.operating.wellness);
     expect(text).toContain(terms.reference);
     expect(text).toContain(approvedReview.validation.facts.property?.name);
     expect(text).not.toContain(privateFeed);
     expect(text).not.toContain(compensationReason);
    }finally{await pdfTask.destroy();}
   }
   const activated=await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOnboardingRevision.findMany({where:{sessionId:ownerRevision.sessionId,step:"ACTIVATE"}}));
   expect(activated).toMatchObject([{propertyId,ownerId:conversion.ownerId,previousId:approvedReview.selected.id}]);
   const catalog=leadStageEvidenceChoicesSchema.parse(await stagePost("evidence",release));
   expect(catalog.dependency).toBeNull();
   expect(catalog.items).toEqual([{kind:"EVIDENCE",evidenceKind:"ONBOARDING_RELEASE",id:activated[0].id,occurredAt:activated[0].createdAt.toISOString()}]);
   const goLive=(sourceId:string)=>({...release,evidenceReferences:[...acquisition.evidenceReferences,{kind:"ONBOARDING_RELEASE",sourceId}]});
   expect(await stagePost("review",goLive(approvedReview.selected.id),409)).toEqual({error:"native_evidence_required"});
   const released=await advance(goLive(catalog.items[0].id));
   expect(released.toStage).toBe("GO_LIVE");
   await withTenant(db,bootstrapOrganizationId,async tx=>{
    const revision=await tx.leadStageRevision.findFirstOrThrow({where:{id:released.id,leadId:f.lead.id}});
    expect(revision).toMatchObject({previousId:admitted?.id,fromStage:"ALVILLAS_ONBOARDING",toStage:"GO_LIVE"});
    expect(revision.evidence).toContainEqual({kind:"ONBOARDING_RELEASE",organizationId:bootstrapOrganizationId,leadId:f.lead.id,
     sourceId:activated[0].id,sourceFingerprint:activated[0].sourceFingerprint,occurredAt:activated[0].createdAt.toISOString()});
    expect(await tx.outboxEvent.findMany({where:{idempotencyKey:"crm.lead.stage:"+released.id}})).toMatchObject([{
     type:"crm.lead_stage_recorded",payload:{leadId:f.lead.id,revisionId:released.id,fromStage:"ALVILLAS_ONBOARDING",toStage:"GO_LIVE"}
    }]);
   });
   expect(await readMovements()).toEqual(originalMovements);
   await page.goto(`/${locale}/app/onboarding?session=${ownerRevision.sessionId}`);
   await expect(page.getByTestId("onboarding-open-activation")).toHaveAttribute("href",`/${locale}/app/onboarding?session=${ownerRevision.sessionId}&step=ACTIVATE`);
   const resumed=await postBrowserJsonOnce(page,"/api/onboarding/read",{headers,data:{sessionId:ownerRevision.sessionId}});
   expect(resumed.status()).toBe(200);
   expect(onboardingConfigurationReadSchema.parse(await resumed.json())).toMatchObject({
    current:{id:activated[0].id,step:"ACTIVATE"},selected:{id:approvedReview.selected.id,step:"REVIEW"},validation:approvedReview.validation,
   });
   const retainedReview=await postBrowserJsonOnce(page,"/api/onboarding/read",{headers,data:{sessionId:ownerRevision.sessionId,revisionId:approvedReview.selected.id}});
   expect(retainedReview.status()).toBe(200);
   expect(onboardingConfigurationReadSchema.parse(await retainedReview.json()).validation).toEqual(approvedReview.validation);
  }
  await withTenant(db,bootstrapOrganizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["property:view"]},data:{validTo:new Date("2020-01-02")}}));const denied=await postBrowserJsonOnce(page,"/api/onboarding/read",{headers,data:{sessionId:ownerRevision.sessionId}});expect(denied.status()).toBe(403);await page.reload();await expect(page.getByRole("main")).not.toContainText(name);await expect(page.getByTestId("onboarding-status")).toContainText(t.states.forbidden);expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.ownerPayoutMethod.count({where:{ownerId:conversion.ownerId}}))).toBe(0);expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.ownerPortalAccess.count({where:{ownerId:conversion.ownerId}}))).toBe(goldenProperty?1:0);expect(await nativeLeadBrowserFinancial(db)).toEqual(financial);expect(provider.calls.filter(call=>call.method==="POST")).toHaveLength(posts);
  await page.goto(`/${locale}/app/crm?lead=${f.lead.id}`);await expect(page.getByTestId("lead-current-details")).toBeVisible();await page.getByTestId("lead-open-conversion").click();await expect(page.getByTestId("lead-conversion-owner")).toBeVisible();
  if(goldenProperty){
   if(!propertyRevision.propertyId)throw Error("The verified acquisition must have a property");
   acquired={ownerId:conversion.ownerId,propertyId:propertyRevision.propertyId};
  }
 }});
});
};
if (goldenProperty) {
  test.describe("Golden Path on the acquired villa", () => {
    test.describe.configure({ mode: "serial" });
    definePropertyScenario();
    test("settles the original booking and verifies the owner statement", async ({ page }, info) => {
      // The isolated worker completes the native stay and settlement before statement navigation.
      test.setTimeout(acquiredBookingFixtureTimeout + 120_000);
      if (!acquired) throw new Error("The successful original website acquisition must precede booking settlement");
      const db = new PrismaClient();
      try {
        const booking = await verifyAcquiredBookingBrowserFixture({ ...acquired, output: info.outputPath("golden-acquired-booking.private.json") });
        await page.goto("/en/login");
        await verifyAcquiredBookingStatement(db, page, { ownerId: acquired.ownerId, propertyId: booking.propertyId, payoutId: booking.payoutId });
      } finally {
        await db.$disconnect();
      }
    });
  });
} else {
  definePropertyScenario();
}
}
