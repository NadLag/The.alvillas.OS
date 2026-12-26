import {randomUUID} from "node:crypto";
import {PrismaClient} from "@prisma/client";
import {test,expect} from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import {withTenant} from "@/platform/db/tenant";
import {bootstrapOrganizationId} from "@/platform/identity/bootstrap";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {parseConfigRuleValue} from "@/platform/config/rule-registry";
import {onboardingActivationCommandSchema,onboardingActivationOrderedReviewSchema,onboardingActivationReviewSchema} from "@/modules/onboarding/domain/onboarding-activation";
import {onboardingPolicyKey,onboardingPolicySchema} from "@/modules/onboarding/domain/onboarding-policy";
import type {OnboardingActivationPolicy} from "@/modules/onboarding/domain/onboarding-activation-policy";
import {e2eEmail,ensureE2EAccount,waitForE2EAdminLoginWindow,completeE2EAdminMfa} from "./support/auth";
import {advanceNativeActivationToDeliveryBrowserFixture,prepareNativeActivationApprovalBrowserFixture,prepareNativeActivationBrowserFixture,completeNativeActivationBrowserFixture,publishNativeActivationDocumentsBrowserFixture} from "./support/onboarding-activation-fixture";
import {nativeLeadBrowserFinancial,privateNativeLeadBrowserStorage} from "./support/crm-document-fixtures";
import {acknowledgementBarrier} from "./support/acknowledgement-barrier";
import {forwardBrowserPostOnce,postBrowserJsonOnce} from "./support/forward-browser-post";
import en from "../../messages/en.json" with {type:"json"};
import fr from "../../messages/fr.json" with {type:"json"};
import ar from "../../messages/ar.json" with {type:"json"};

const messages={en,fr,ar};

test("Activation setup requires a fresh review after enabling background processing",async({page},info)=>{
 test.setTimeout(180000);
 const db=new PrismaClient(),organizationId=bootstrapOrganizationId,email=e2eEmail("activation-setup-"+randomUUID(),info.project.name);
 const password=process.env.ADMIN_PASSWORD??"correct horse battery staple";
 try{
  await ensureE2EAccount(email,password,{permissionKeys:["onboarding:view"],page});
  const account=await withTenant(db,organizationId,tx=>tx.userAccount.findUniqueOrThrow({where:{organizationId_email:{organizationId,email}},select:{id:true}}));
  await page.goto("/en/login");
  await waitForE2EAdminLoginWindow(page,email);
  await page.getByTestId("login-email").fill(email);
  await page.getByTestId("login-password").fill(password);
  await page.getByTestId("login-submit").click();
  await completeE2EAdminMfa(page,email);
  await expect(page).toHaveURL(/\/en\/app/u);
  const {sessionId}=await prepareNativeActivationApprovalBrowserFixture({
   organizationId,accountId:account.id,origin:new URL(page.url()).origin,
   effectOrder:["WORKFLOWS","TASKS","DOCUMENTS","EMAIL","NOTIFICATION"],output:info.outputPath("activation-setup.private.json")
  });
  const key=onboardingPolicyKey,scopeType="organization";
  const rule=await withTenant(db,organizationId,tx=>new ConfigRuleRepository(tx,organizationId).resolve({key,scopes:[{scopeType,scopeId:null}]}));
  if(!rule)throw new Error("Expected native wizard policy");
  const {activation,...withoutBackground}=onboardingPolicySchema.parse(rule.parsedValue);
  expect(activation).toBeDefined();
  const publish=(value:unknown)=>withTenant(db,organizationId,tx=>new ConfigRuleRepository(tx,organizationId).createVersion({
   key,scopeType,createdBy:account.id,effectiveFrom:rule.effectiveFrom,value:parseConfigRuleValue(key,value),reason:"Isolated background setup regression"
  }));
  await publish(withoutBackground);
  const setup=page.getByTestId("activation-setup"),form=page.getByTestId("onboarding-activation-form");
  for(const locale of ["en","fr","ar"]as const){
   await page.goto(`/${locale}/app/onboarding?session=${sessionId}&step=ACTIVATE`);
   await expect(setup).toContainText(messages[locale].OnboardingWizard.activation.backgroundRequired);
   await expect(form).toHaveCount(0);
  }
  await publish({...withoutBackground,activation});
  await page.getByTestId("onboarding-activation-refresh").click();
  await expect(setup).toContainText(ar.OnboardingWizard.activation.reviewRequired);
  await expect(form).toHaveCount(0);
  await setup.getByRole("link").click();
  await expect(page.getByTestId("onboarding-configuration-form")).toBeVisible();
 }finally{await db.$disconnect();}
});

test("Actual activation approval shows the approved nondefault effect order",async({page},info)=>{
 test.setTimeout(180000);
 const db=new PrismaClient(),email=e2eEmail("activation-effect-order-"+randomUUID(),info.project.name);
 const password=process.env.ADMIN_PASSWORD??"correct horse battery staple",t=en.OnboardingWizard;
 const effectOrder:OnboardingActivationPolicy["effects"]=["WORKFLOWS","TASKS","DOCUMENTS","EMAIL","NOTIFICATION"];
 try{
  await ensureE2EAccount(email,password,{permissionKeys:["onboarding:view"],page});
  const account=await withTenant(db,bootstrapOrganizationId,tx=>tx.userAccount.findUniqueOrThrow({where:{organizationId_email:{organizationId:bootstrapOrganizationId,email}},select:{id:true}}));
  await page.goto("/en/login");
  await waitForE2EAdminLoginWindow(page,email);
  await page.getByTestId("login-email").fill(email);
  await page.getByTestId("login-password").fill(password);
  await page.getByTestId("login-submit").click();
  await completeE2EAdminMfa(page,email);
  await expect(page).toHaveURL(/\/en\/app/u);
  const origin=new URL(page.url()).origin,fixture=await prepareNativeActivationApprovalBrowserFixture({
   organizationId:bootstrapOrganizationId,accountId:account.id,origin,effectOrder,output:info.outputPath("native-activation-approval.private.json"),
  }),{sessionId,propertyId,reviewRevisionId}=fixture;
  const draft={sessionId,previousRevisionId:reviewRevisionId,step:"ACTIVATE",target:{mode:"BACKGROUND",propertyId}};
  await expect(page).toHaveURL(/\/en\/app/u);
  await page.goto(`/en/app/onboarding?session=${sessionId}&step=ACTIVATE`);
  const form=page.getByTestId("onboarding-activation-form");
  await expect(form).toBeVisible();
  const headers={origin,"x-alvillas-onboarding-scope":bootstrapOrganizationId+"."+account.id};
  const legacy=await postBrowserJsonOnce(page,"/api/onboarding/activation/review",{headers,data:draft});
  expect(legacy.status()).toBe(200);
  const reviewed=onboardingActivationReviewSchema.parse(await legacy.json());
  expect(reviewed.draft).toEqual(draft);
  const ordered=await postBrowserJsonOnce(page,"/api/onboarding/activation/review",{headers,data:{...draft,includeEffectOrder:true}});
  expect(ordered.status()).toBe(200);
  expect(onboardingActivationOrderedReviewSchema.parse(await ordered.json())).toEqual({...reviewed,effectOrder});
  await form.getByRole("textbox").fill("Approve the configured effect order");
  await page.getByTestId("onboarding-activation-review").click();
  const approval=page.getByTestId("onboarding-activation-review-record");
  await expect(approval.getByTestId("activation-lifecycle-blockers")).toHaveCount(0);
  await expect(page.getByTestId("onboarding-activation-confirm")).toBeEnabled();
  const warning=approval.getByTestId("activation-preparation");
  await expect(warning).toContainText(t.activation.workflowSetup);
  await expect(warning).toContainText(t.activation.ownerPackageSetup);
  await expect(approval.getByRole("listitem")).toHaveText(effectOrder.map(effect=>t.activation.effects[effect]));
  const activationResponse=(operation:"admit"|"status")=>page.waitForResponse(response=>
   new URL(response.url()).pathname==="/api/onboarding/activation/"+operation&&response.request().method()==="POST",
  {timeout:30000});
  const accepted=activationResponse("admit"),status=activationResponse("status");
  await page.getByTestId("onboarding-activation-confirm").click();
  expect((await accepted).status()).toBe(200);
  expect((await status).status()).toBe(200);
  const tracking=page.getByTestId("onboarding-activation-tracking");
  await expect(tracking).toContainText(t.activation.states.PENDING);
  await expect(tracking.locator("ol")).toHaveCount(0);
  await expect(tracking.getByRole("listitem")).toHaveCount(effectOrder.length);
  await withTenant(db,bootstrapOrganizationId,async tx=>{
   const runs=await tx.propertyOnboardingActivationRequest.findMany({where:{sessionId}});
   expect(runs).toMatchObject([{reviewRevisionId,policySnapshot:{value:{activation:{effects:effectOrder}}}}]);
   expect(await tx.propertyOnboardingRevision.count({where:{sessionId,step:"ACTIVATE"}})).toBe(0);
   expect(await tx.property.findUniqueOrThrow({where:{id:propertyId},select:{status:true}})).toEqual({status:"DRAFT"});
  });
 }finally{await db.$disconnect();}
});

type ActivationFixture={db:PrismaClient;origin:string;errors:string[];
 financial:Awaited<ReturnType<typeof nativeLeadBrowserFinancial>>;
 fixture:Awaited<ReturnType<typeof prepareNativeActivationBrowserFixture>>};
const activationTest=test.extend<{preparedActivation:ActivationFixture}>({
 preparedActivation:[async({page},provideFixture,info)=>{
  const target=process.env.DATABASE_URL?new URL(process.env.DATABASE_URL):null;
  if(!target||!["127.0.0.1","localhost"].includes(target.hostname)||!(target.pathname.startsWith("/alvillas_automation_")||process.env.GITHUB_ACTIONS==="true"&&target.pathname==="/alvillas_os"))throw Error("Owned migrated243 activation browser database required");
  const db=new PrismaClient(),email=e2eEmail("native-activation-"+randomUUID(),info.project.name),password=process.env.ADMIN_PASSWORD??"correct horse battery staple",errors:string[]=[];
  page.on("pageerror",error=>errors.push(error.name));
  try{
  await ensureE2EAccount(email,password,{permissionKeys:["onboarding:view"],page});const account=await withTenant(db,bootstrapOrganizationId,tx=>tx.userAccount.findUniqueOrThrow({where:{organizationId_email:{organizationId:bootstrapOrganizationId,email}}}));
  await page.goto("/en/login");await waitForE2EAdminLoginWindow(page,email);await page.getByTestId("login-email").fill(email);await page.getByTestId("login-password").fill(password);await page.getByTestId("login-submit").click();await Promise.all([page.waitForURL(/\/en\/app/u),completeE2EAdminMfa(page,email)]);await expect(page).toHaveURL(/\/en\/app/u);
  const origin=new URL(page.url()).origin,financial=await nativeLeadBrowserFinancial(db),fixture=await prepareNativeActivationBrowserFixture({organizationId:bootstrapOrganizationId,accountId:account.id,origin,output:info.outputPath("native-activation-prepared.private.json")});
  await provideFixture({db,origin,errors,financial,fixture});
  }finally{await db.$disconnect();}
 },{timeout:180000}]
});

for(const locale of["en","fr","ar"]as const)activationTest("Actual native activation recovers once and shows genuine delivery readiness in "+locale,async({page,context,preparedActivation},info)=>{
 activationTest.setTimeout(900000);
 const {db,origin,errors,financial,fixture}=preparedActivation,t=messages[locale].OnboardingWizard;
 const statusResponse=()=>page.waitForResponse(response=>new URL(response.url()).pathname==="/api/onboarding/activation/status"&&response.request().method()==="POST",{timeout:30000});
 const scope=fixture.organizationId+"."+fixture.accountId,nonceKey="alvillas.onboarding.activation.v1."+scope+"."+fixture.sessionId,reason="Actual independently approved native activation "+locale+" "+randomUUID();
  if(info.project.name==="field-mobile")await page.setViewportSize({width:360,height:800});await page.goto(`/${locale}/app/onboarding?session=${fixture.sessionId}&step=ACTIVATE`);const panel=page.getByTestId("onboarding-activation-workspace"),form=page.getByTestId("onboarding-activation-form");await expect(form).toBeVisible();await expect(panel).toContainText(fixture.propertyName);expect(await page.evaluate(()=>document.documentElement.dir)).toBe(locale==="ar"?"rtl":"ltr");
  await form.getByRole("textbox").fill(reason);const reviewed=page.waitForResponse(response=>new URL(response.url()).pathname==="/api/onboarding/activation/review"&&response.request().method()==="POST");await page.getByTestId("onboarding-activation-review").click();expect((await reviewed).status()).toBe(200);await expect(page.getByTestId("onboarding-activation-review-record")).toContainText(reason);await expect(page.getByTestId("onboarding-activation-readiness")).toHaveCount(0);
  await expect(page.getByTestId("activation-preparation")).toHaveCount(0);
  const accepted=acknowledgementBarrier();let sends=0,nonce:string|null=null;await page.route("**/api/onboarding/activation/admit",async route=>{try{sends++;const command=onboardingActivationCommandSchema.parse(route.request().postDataJSON());expect(command.previousRevisionId).toBe(fixture.reviewRevisionId);expect(command.target.propertyId).toBe(fixture.propertyId);expect(command.reason).toBe(reason);nonce=command.idempotencyKey;expect(await forwardBrowserPostOnce(route.request())).toBe(200);await route.abort();accepted.resolve();}catch(error){accepted.reject(error);throw error;}});
  await page.getByTestId("onboarding-activation-confirm").click();await accepted.promise;await page.unroute("**/api/onboarding/activation/admit");await expect(page.getByTestId("onboarding-activation-recover")).toBeVisible();expect(nonce).not.toBeNull();expect(sends).toBe(1);expect(await page.evaluate(key=>sessionStorage.getItem(key),nonceKey)).toBe(nonce);for(const value of[fixture.propertyName,reason])expect(await privateNativeLeadBrowserStorage(page)).not.toContain(value);
  const resumedStatus=statusResponse();await page.reload();expect((await resumedStatus).status()).toBe(200);const tracking=page.getByTestId("onboarding-activation-tracking");await expect(tracking).toContainText(t.activation.states.PENDING);await expect(page.getByTestId("onboarding-activation-form")).toHaveCount(0);expect(await page.evaluate(key=>sessionStorage.getItem(key),nonceKey)).toBeNull();expect(sends).toBe(1);if(!nonce)throw Error("Actual original native admission nonce required");
  const original=await withTenant(db,fixture.organizationId,async tx=>{const runs=await tx.propertyOnboardingActivationRequest.findMany({where:{sessionId:fixture.sessionId}});expect(runs).toHaveLength(1);expect(runs[0].commandKey).toBe(nonce);expect((await tx.property.findUniqueOrThrow({where:{id:fixture.propertyId}})).status).toBe("DRAFT");expect(await tx.propertyOnboardingRevision.count({where:{sessionId:fixture.sessionId,step:"ACTIVATE"}})).toBe(0);return runs[0];});
  const fixtureInput={organizationId:fixture.organizationId,accountId:fixture.accountId,origin,sessionId:fixture.sessionId,idempotencyKey:nonce};
  const refreshStatus=async()=>{
   const refreshed=statusResponse();await page.getByTestId("onboarding-activation-refresh").click();
   expect((await refreshed).status()).toBe(200);
  };
  const readOwnerEmail=()=>withTenant(db,fixture.organizationId,async tx=>{
   const originals=await tx.ownerOnboardingDelivery.findMany({where:{propertyId:fixture.propertyId}});
   expect(originals).toHaveLength(1);
   const original=originals[0],delivery=await tx.notificationDelivery.findFirstOrThrow({where:{eventId:original.outboxEventId}});
   return {id:original.id,locale:original.locale,requestedAt:original.createdAt.toISOString(),
    state:delivery.status,acceptedAt:delivery.acceptedAt?.toISOString()??null,deliveredAt:delivery.deliveredAt?.toISOString()??null};
  });
  const documents=await publishNativeActivationDocumentsBrowserFixture({...fixtureInput,output:info.outputPath("native-activation-documents.private.json")});
  const waiting=await advanceNativeActivationToDeliveryBrowserFixture({...fixtureInput,...documents,output:info.outputPath("native-activation-waiting.private.json")});
  await refreshStatus();
  const acceptedEmail=await readOwnerEmail();
  expect(acceptedEmail).toMatchObject({state:"ACCEPTED",locale:"fr",deliveredAt:null});
  if(!acceptedEmail.acceptedAt)throw Error("Actual provider acceptance is required before signed delivery");
  expect((await withTenant(db,fixture.organizationId,tx=>tx.property.findUniqueOrThrow({where:{id:fixture.propertyId},select:{status:true}}))).status).toBe("DRAFT");
  const readiness=page.getByTestId("onboarding-activation-readiness"),deliveryTracking=page.getByTestId("onboarding-activation-delivery");
  await expect(readiness).toContainText(t.activation.notReady);
  await expect(deliveryTracking).toContainText(messages[locale].Notifications.delivery.statuses.ACCEPTED);
  await expect(deliveryTracking).toContainText(t.languages.fr);
  await expect(deliveryTracking.locator("time")).toHaveCount(2);
  await expect(deliveryTracking.locator("time").nth(0)).toHaveAttribute("datetime",acceptedEmail.requestedAt);
  await expect(deliveryTracking.locator("time").nth(1)).toHaveAttribute("datetime",acceptedEmail.acceptedAt);
  await completeNativeActivationBrowserFixture({...fixtureInput,...waiting,output:info.outputPath("native-activation-completed.private.json")});
  await refreshStatus();
  const deliveredEmail=await readOwnerEmail();
  expect(deliveredEmail).toMatchObject({id:acceptedEmail.id,state:"DELIVERED",locale:acceptedEmail.locale,
   requestedAt:acceptedEmail.requestedAt,acceptedAt:acceptedEmail.acceptedAt});
  if(!deliveredEmail.deliveredAt)throw Error("The same owner email requires a verified signed delivery date");
  await expect(deliveryTracking).toContainText(messages[locale].Notifications.delivery.statuses.DELIVERED);
  await expect(deliveryTracking.locator("time")).toHaveCount(3);
  await expect(deliveryTracking.locator("time").nth(2)).toHaveAttribute("datetime",deliveredEmail.deliveredAt);
  await expect(tracking).toContainText(t.activation.states.COMPLETE);await expect(readiness).toContainText(t.activation.ready);expect(await withTenant(db,fixture.organizationId,tx=>tx.propertyOnboardingActivationRequest.findUniqueOrThrow({where:{id:original.id}}))).toEqual(original);expect(sends).toBe(1);
  expect((await new AxeBuilder({page}).analyze()).violations).toEqual([]);expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);for(const value of[fixture.propertyName,reason])expect(await privateNativeLeadBrowserStorage(page)).not.toContain(value);
  await context.setOffline(true);await expect(page.getByTestId("onboarding-activation-status")).toContainText(t.states.offline);await expect(tracking).toHaveCount(0);await expect(page.getByRole("main")).not.toContainText(fixture.propertyName);const onlineStatus=statusResponse();await context.setOffline(false);expect((await onlineStatus).status()).toBe(200);await expect(page.getByTestId("onboarding-activation-readiness")).toContainText(t.activation.ready);
  if(locale==="fr"){await withTenant(db,fixture.organizationId,tx=>new ConfigRuleRepository(tx,fixture.organizationId).createVersion({key:"services.pricing",scopeType:"property",scopeId:fixture.propertyId,createdBy:fixture.accountId,effectiveFrom:new Date(),value:parseConfigRuleValue("services.pricing",{services:[{key:"airport_transfer",name:{en:"Later corrected transfer",fr:"Transfert corrigé",ar:"نقل مصحح"},available:false,pricing_model:"FIXED",amount:"120.00",currency:"MAD"}]}),reason:"Actual later source correction preserves the completed native activation"}));const changedStatus=statusResponse();await page.reload();expect((await changedStatus).status()).toBe(200);await expect(tracking).toContainText(t.activation.states.COMPLETE);await expect(page.getByTestId("onboarding-activation-readiness")).toContainText(t.activation.notReady);await expect(page.getByTestId("onboarding-activation-readiness")).toContainText(t.activation.configurationChanged);}
  const grants=await withTenant(db,fixture.organizationId,tx=>tx.roleAssignment.findMany({where:{userAccountId:fixture.accountId,archivedAt:null,role:{rolePermissions:{some:{permission:{key:"company_ledger:export"}}}}},select:{id:true}}));expect(grants.length).toBeGreaterThan(0);await withTenant(db,fixture.organizationId,tx=>tx.roleAssignment.updateMany({where:{id:{in:grants.map(row=>row.id)}},data:{archivedAt:new Date()}}));const withdrawn=page.waitForResponse(response=>new URL(response.url()).pathname.startsWith("/api/onboarding/activation/")&&response.request().method()==="POST"&&response.status()===403,{timeout:30000});await page.reload();expect((await withdrawn).status()).toBe(403);await expect(page.getByTestId("onboarding-activation-status")).toContainText(t.states.forbidden);await expect(tracking).toHaveCount(0);await expect(page.getByRole("main")).not.toContainText(fixture.propertyName);for(const value of[fixture.propertyName,reason])expect(await privateNativeLeadBrowserStorage(page)).not.toContain(value);
  expect(await nativeLeadBrowserFinancial(db)).toEqual(financial);expect((await withTenant(db,fixture.organizationId,tx=>tx.property.findUniqueOrThrow({where:{id:fixture.propertyId}}))).status).toBe("ACTIVE");expect(await withTenant(db,fixture.organizationId,tx=>tx.propertyOnboardingRevision.count({where:{sessionId:fixture.sessionId,step:"ACTIVATE"}}))).toBe(1);expect(errors).toEqual([]);
});
