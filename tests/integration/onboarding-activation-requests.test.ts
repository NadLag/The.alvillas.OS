import {randomBytes,randomUUID} from "node:crypto";
import {PrismaClient} from "@prisma/client";
import {afterAll,afterEach,beforeAll,describe,expect,it,vi} from "vitest";
import {withTenant,type TenantTransaction} from "@/platform/db/tenant";
import {authContextForAccount} from "@/platform/authz/account-context";
import {readOnboardingActivationWorkspace,reviewOnboardingConfiguration,admitOnboardingConfiguration,reviewOnboardingActivation,admitOnboardingActivation,recoverOnboardingActivation} from "@/modules/onboarding/application/onboarding-service";
import {OnboardingAccessError,OnboardingConflictError,OnboardingConfigurationError} from "@/modules/onboarding/domain/onboarding-wizard";
import {OnboardingActivationRepository} from "@/modules/onboarding/infrastructure/onboarding-activation-repository";
import * as payload from "@/modules/onboarding/domain/onboarding-activation-payload";
import * as audit from "@/platform/audit/audit-writer";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {nativeOnboardingActivationFixture} from "./support/onboarding-activation-fixture";
import {nativeLeadFinancialGuard} from "./support/lead-fixture";
import {provisionIntegrationRole} from "./support/database-role";

let admin:PrismaClient,db:PrismaClient,financial:Awaited<ReturnType<typeof nativeLeadFinancialGuard>>;
const organizations:string[]=[],env:NodeJS.ProcessEnv={NODE_ENV:"test",ENCRYPTION_KEYS:"native-activation:"+randomBytes(32).toString("base64")};
beforeAll(async()=>{const value=process.env.TEST_DATABASE_URL,url=value?new URL(value):null;if(!url||!["localhost","127.0.0.1"].includes(url.hostname)||!(url.pathname.startsWith("/alvillas_automation_onboarding235_")||process.env.GITHUB_ACTIONS==="true"&&url.pathname==="/alvillas_os"))throw Error("Owned migrated235 activation database required");admin=new PrismaClient({datasourceUrl:value});expect((await admin.$queryRaw<Array<{count:number}>>`SELECT count(*)::int AS count FROM _prisma_migrations WHERE migration_name='20261111180000_native_onboarding_activation_requests' AND finished_at IS NOT NULL AND rolled_back_at IS NULL`)[0].count).toBe(1);await provisionIntegrationRole(admin,"alvillas_ops_tests");url.username=url.password="alvillas_ops_tests";db=new PrismaClient({datasourceUrl:url.toString()});financial=await nativeLeadFinancialGuard(admin,db);});
afterEach(()=>vi.restoreAllMocks());afterAll(async()=>{try{if(financial)await financial.assertPreserved(organizations);}finally{await db?.$disconnect();await admin?.$disconnect();}});
async function fixture(enabled=true){const f=await nativeOnboardingActivationFixture(admin,db,env,enabled);organizations.push(f.organizationId);return f;}
type Fixture=Awaited<ReturnType<typeof fixture>>;
async function command(f:Fixture){const reviewed=await reviewOnboardingActivation(f.ctx,f.activationDraft,f.deps);return{...f.activationDraft,idempotencyKey:randomUUID(),reviewFingerprint:reviewed.reviewFingerprint,reason:"Actual approved durable background activation request"};}
const withdraw=(f:Fixture,key:string)=>withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants[key]},data:{archivedAt:new Date()}}));
const effects=(f:Fixture)=>withTenant(db,f.organizationId,async tx=>({native:await tx.propertyOnboardingRevision.count(),runs:await tx.propertyOnboardingActivationRequest.count(),events:await tx.propertyOnboardingActivationEvent.count(),tasks:await tx.operationTask.count(),outbox:await tx.outboxEvent.count(),audits:await tx.auditLog.count(),rules:await tx.configRule.count(),property:await tx.property.findUniqueOrThrow({where:{id:f.review.propertyId!},select:{status:true}})}));
describe("durable activation requests preserve native Review until actual completion",()=>{
 it("reports the native property blockers before activation without creating work or exposing sources",async()=>{
  const f=await fixture(),before=await effects(f);
  const request={...f.activationDraft,includeEffectOrder:true,includePreparation:true};
  const prepared=await reviewOnboardingActivation(f.ctx,request,f.deps);
  const check={...request,includeLifecycle:true};
  expect(await reviewOnboardingActivation(f.ctx,check,f.deps)).toEqual({...prepared,
   missingRequirements:["onboarding_profile","photos","management_agreement"]});
  expect(await effects(f)).toEqual({...before,audits:before.audits+2});
  await withdraw(f,"property:view");
  await expect(reviewOnboardingActivation(f.ctx,check,f.deps)).rejects.toBeInstanceOf(OnboardingAccessError);
 });
 it("warns before admission when a reviewable catalog cannot execute and package sources are missing",async()=>{
  const f=await fixture(),before=await effects(f);
  const review=await reviewOnboardingActivation(f.ctx,f.activationDraft,f.deps);
  const request={...f.activationDraft,includeEffectOrder:true,includePreparation:true};
  const result=await reviewOnboardingActivation(f.ctx,request,f.deps);
  expect(result).toEqual({...review,effectOrder:f.policy.activation!.effects,
   preparation:{workflowCatalogReady:false,ownerPackageRulesAvailable:false}});
  expect(await effects(f)).toEqual({...before,audits:before.audits+2});
  await withdraw(f,"onboarding:approve");
  await expect(reviewOnboardingActivation(f.ctx,request,f.deps)).rejects.toBeInstanceOf(OnboardingAccessError);
 });
 it("atomically accepts one encrypted intent, initial event, private audit and identifier-only outbox",async()=>{const f=await fixture(),input=await command(f),before=await effects(f),receipt=await admitOnboardingActivation(f.ctx,input,f.deps),after=await effects(f);expect(receipt).toMatchObject({recorded:true,sourceRevisionId:f.review.id,state:"PENDING",completed:[],activationRevisionId:null,activatedAt:null,replayed:false});expect(after).toEqual({...before,runs:before.runs+1,events:before.events+1,outbox:before.outbox+1,audits:before.audits+1});expect(after.native).toBe(10);expect(after.property.status).toBe("DRAFT");const stored=await withTenant(db,f.organizationId,async tx=>({request:await tx.propertyOnboardingActivationRequest.findUniqueOrThrow({where:{id:receipt.runId}}),outbox:await tx.outboxEvent.findFirstOrThrow({where:{idempotencyKey:"onboarding.activation:"+receipt.runId}})}));expect(Buffer.from(stored.request.encryptedPayload).toString("utf8")).not.toContain(input.reason);expect(stored.outbox.payload).toEqual({sessionId:f.review.sessionId,activationId:receipt.runId,reviewRevisionId:f.review.id,propertyId:f.review.propertyId});});
 it("recovers a lost acknowledgement and replays its nonce without repeating accepted effects",async()=>{const f=await fixture(),input=await command(f),receipt=await admitOnboardingActivation(f.ctx,input,f.deps),before=await effects(f);expect(await recoverOnboardingActivation(f.ctx,{sessionId:receipt.sessionId,idempotencyKey:input.idempotencyKey},f.deps)).toEqual({recorded:true,activation:{...receipt,replayed:true}});expect(await admitOnboardingActivation(f.ctx,input,f.deps)).toEqual({...receipt,replayed:true});const after=await effects(f);expect(after).toEqual({...before,audits:before.audits+2});});
 it("recovers accepted intent after approval and Property edit withdrawal",async()=>{const f=await fixture(),input=await command(f),receipt=await admitOnboardingActivation(f.ctx,input,f.deps);await withdraw(f,"onboarding:approve");await withdraw(f,"property:edit");f.ctx.authContext={...await authContextForAccount(f.organizationId,f.account.id,{db}),personId:f.person.id};expect(await recoverOnboardingActivation(f.ctx,{sessionId:receipt.sessionId,idempotencyKey:input.idempotencyKey},f.deps)).toEqual({recorded:true,activation:{...receipt,replayed:true}});});
 it("rejects changed data under an accepted nonce",async()=>{const f=await fixture(),input=await command(f);await admitOnboardingActivation(f.ctx,input,f.deps);const before=await effects(f);await expect(admitOnboardingActivation(f.ctx,{...input,reason:"Different submitted activation reason"},f.deps)).rejects.toBeInstanceOf(OnboardingConflictError);expect(await effects(f)).toEqual(before);});
 it("rejects a second nonce for the same reviewed property",async()=>{const f=await fixture(),input=await command(f);await admitOnboardingActivation(f.ctx,input,f.deps);const before=await effects(f);await expect(admitOnboardingActivation(f.ctx,{...input,idempotencyKey:randomUUID()},f.deps)).rejects.toBeInstanceOf(OnboardingConflictError);expect(await effects(f)).toEqual(before);});
 it("recovers a review made before background configuration without replaying the original or granting access",async()=>{
  const f=await fixture(false), sessionId=f.review.sessionId;
  const workspace=()=>readOnboardingActivationWorkspace(f.ctx,{sessionId},f.deps);
  expect(await workspace()).toMatchObject({canApprove:false,setup:"BACKGROUND_REQUIRED",run:null});
  const denied={...f.ctx,authContext:{...f.ctx.authContext,permissions:new Set([...f.ctx.authContext.permissions].filter(key=>key!=="onboarding:approve"))}};
  const held=await readOnboardingActivationWorkspace(denied,{sessionId},f.deps);
  expect(held.canApprove).toBe(false);
  expect(held.setup).toBeUndefined();
  const policy={...f.policy,activation:{modes:["BACKGROUND"],effects:["WORKFLOWS","TASKS","DOCUMENTS","EMAIL","NOTIFICATION"],retry:{max_attempts:4,backoff_seconds:60}}};
  await withTenant(db,f.organizationId,tx=>new ConfigRuleRepository(tx,f.organizationId).createVersion({
   key:"onboarding.wizard",scopeType:"organization",createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),
   value:policy,reason:"Isolated activation policy recovery"
  }));
  expect(await workspace()).toMatchObject({canApprove:false,setup:"REVIEW_REQUIRED"});
  await expect(reviewOnboardingActivation(f.ctx,f.activationDraft,f.deps)).rejects.toBeInstanceOf(OnboardingConflictError);
  const draft={...f.configurationDraft,previousRevisionId:f.review.id};
  const checked=await reviewOnboardingConfiguration(f.ctx,draft,f.deps);
  const next=await admitOnboardingConfiguration(f.ctx,{...draft,idempotencyKey:randomUUID(),reviewFingerprint:checked.reviewFingerprint,reason:"Validate under the explicitly configured background policy"},f.deps);
  expect(await workspace()).toMatchObject({canApprove:true,review:{revisionId:next.id},run:null});
  const activate={...f.activationDraft,previousRevisionId:next.id};
  const reviewed=await reviewOnboardingActivation(f.ctx,activate,f.deps);
  const input={...activate,idempotencyKey:randomUUID(),reviewFingerprint:reviewed.reviewFingerprint,reason:"Accept only the new review"};
  const first=await admitOnboardingActivation(f.ctx,input,f.deps);
  expect(await admitOnboardingActivation(f.ctx,input,f.deps)).toMatchObject({runId:first.runId,replayed:true});
  expect(await effects(f)).toMatchObject({runs:1,property:{status:"DRAFT"}});
 },120000);
 it("does not infer an activation policy from an accepted Review",async()=>{const f=await fixture(false),before=await effects(f);await expect(reviewOnboardingActivation(f.ctx,f.activationDraft,f.deps)).rejects.toBeInstanceOf(OnboardingConfigurationError);expect(await effects(f)).toEqual(before);});
 it.each(["onboarding:approve","onboarding:edit","property:edit","financial_transaction:export","team_member:view"])("rejects current independent %s withdrawal before accepting an intent",async key=>{const f=await fixture(),input=await command(f);await withdraw(f,key);const before=await effects(f);await expect(admitOnboardingActivation(f.ctx,input,f.deps)).rejects.toBeInstanceOf(OnboardingAccessError);expect(await effects(f)).toEqual(before);});
 it("requires held approval even after stored approval is restored",async()=>{const f=await fixture();await withdraw(f,"onboarding:approve");f.ctx.authContext={...await authContextForAccount(f.organizationId,f.account.id,{db}),personId:f.person.id};await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["onboarding:approve"]},data:{archivedAt:null}}));await expect(reviewOnboardingActivation(f.ctx,f.activationDraft,f.deps)).rejects.toBeInstanceOf(OnboardingAccessError);});
 it.each(["financial_transaction:export","team_member:view"])("denies private recovery after independent %s withdrawal before decrypting",async key=>{const f=await fixture(),input=await command(f),receipt=await admitOnboardingActivation(f.ctx,input,f.deps);await withdraw(f,key);const decrypt=vi.spyOn(payload,"decryptOnboardingActivationPayload");await expect(recoverOnboardingActivation(f.ctx,{sessionId:receipt.sessionId,idempotencyKey:input.idempotencyKey},f.deps)).rejects.toBeInstanceOf(OnboardingAccessError);expect(decrypt).not.toHaveBeenCalled();});
 it("rejects current source corrections after the retained Review",async()=>{const f=await fixture(),input=await command(f);await withTenant(db,f.organizationId,tx=>tx.owner.update({where:{id:f.review.ownerId},data:{displayName:"Actual corrected Owner after retained Review"}}));const before=await effects(f);await expect(admitOnboardingActivation(f.ctx,input,f.deps)).rejects.toBeInstanceOf(OnboardingConflictError);expect(await effects(f)).toEqual(before);});
 it("rejects changed current policy after the retained Review",async()=>{const f=await fixture(),input=await command(f);await withTenant(db,f.organizationId,tx=>new ConfigRuleRepository(tx,f.organizationId).createVersion({key:"onboarding.wizard",scopeType:"organization",createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value:{...f.policy,activation:{...f.policy.activation!,retry:{max_attempts:4,backoff_seconds:60}}},reason:"Actual explicit changed activation retry policy"}));const before=await effects(f);await expect(admitOnboardingActivation(f.ctx,input,f.deps)).rejects.toBeInstanceOf(OnboardingConflictError);expect(await effects(f)).toEqual(before);});
 it("rolls back an authority withdrawal after the private acceptance audit",async()=>{const f=await fixture(),input=await command(f),before=await effects(f),write=audit.writeAuditEvent;let changed=0;vi.spyOn(audit,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await write(tx,event);if(event.organizationId===f.organizationId&&event.action===payload.onboardingActivationRequested){changed++;await(tx as unknown as TenantTransaction).roleAssignment.update({where:{id:f.grants["onboarding:approve"]},data:{archivedAt:new Date()}});}return result;});await expect(admitOnboardingActivation(f.ctx,input,f.deps)).rejects.toBeInstanceOf(OnboardingAccessError);expect(changed).toBe(1);expect(await effects(f)).toEqual(before);});
 it("rolls back an intent if its deferred atomic outbox evidence is missing",async()=>{const f=await fixture(),input=await command(f),before=await effects(f),write=audit.writeAuditEvent;vi.spyOn(audit,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await write(tx,event);if(event.organizationId===f.organizationId&&event.action===payload.onboardingActivationRequested)await(tx as unknown as TenantTransaction).outboxEvent.updateMany({where:{organizationId:f.organizationId,type:payload.onboardingActivationRequested},data:{type:"test.invalid-activation-outbox"}});return result;});await expect(admitOnboardingActivation(f.ctx,input,f.deps)).rejects.toThrow();expect(await effects(f)).toEqual(before);});
 it("denies cross-tenant run reads through forced RLS",async()=>{const first=await fixture(),input=await command(first),receipt=await admitOnboardingActivation(first.ctx,input,first.deps),foreign=await fixture();expect(await withTenant(db,foreign.organizationId,tx=>new OnboardingActivationRepository(tx,foreign.organizationId).byId(receipt.runId))).toBeNull();expect(await recoverOnboardingActivation(foreign.ctx,{idempotencyKey:input.idempotencyKey},foreign.deps)).toEqual({recorded:false,activation:null});});
 it("rejects direct request and event mutation",async()=>{const f=await fixture(),input=await command(f),receipt=await admitOnboardingActivation(f.ctx,input,f.deps);await expect(withTenant(db,f.organizationId,tx=>tx.propertyOnboardingActivationRequest.update({where:{id:receipt.runId},data:{requestId:"rewritten"}}))).rejects.toThrow(/immutable/);await expect(withTenant(db,f.organizationId,tx=>tx.propertyOnboardingActivationEvent.deleteMany({where:{activationId:receipt.runId}}))).rejects.toThrow(/immutable/);});
 it("serializes simultaneous submissions of the same creator nonce",async()=>{const f=await fixture(),input=await command(f),before=await effects(f),receipts=await Promise.all([admitOnboardingActivation(f.ctx,input,f.deps),admitOnboardingActivation(f.ctx,input,f.deps)]),after=await effects(f);expect(receipts[0].runId).toBe(receipts[1].runId);expect(receipts.map(row=>row.replayed).sort()).toEqual([false,true]);expect(after.runs-before.runs).toBe(1);expect(after.events-before.events).toBe(1);expect(after.outbox-before.outbox).toBe(1);expect(after.native).toBe(before.native);});
 it.each([
  {type:"STARTED",effectKind:"EMAIL",attempt:1,sequence:2,message:/successful dependencies/},
  {type:"STARTED",effectKind:"WORKFLOWS",attempt:4,sequence:2,message:/approved retry policy/},
  {type:"STARTED",effectKind:"WORKFLOWS",attempt:2,sequence:2,message:/eligible next attempt/},
  {type:"STARTED",effectKind:"WORKFLOWS",attempt:1,sequence:3,message:/consecutive immutable run head/}
 ])("rejects premature or out-of-policy $effectKind $type attempt $attempt sequence $sequence",async scenario=>{const f=await fixture(),input=await command(f),receipt=await admitOnboardingActivation(f.ctx,input,f.deps);await expect(withTenant(db,f.organizationId,async tx=>{const repository=new OnboardingActivationRepository(tx,f.organizationId),head=await repository.head(receipt.runId);return repository.append({activationId:receipt.runId,previousId:head!.id,sequence:scenario.sequence,type:scenario.type,effectKind:scenario.effectKind,attempt:scenario.attempt,actorId:f.account.id,requestId:randomUUID()});})).rejects.toThrow(scenario.message);});
 it("rejects an operational completion without all five actual dependency receipts",async()=>{const f=await fixture(),input=await command(f),receipt=await admitOnboardingActivation(f.ctx,input,f.deps);await expect(withTenant(db,f.organizationId,async tx=>{const repository=new OnboardingActivationRepository(tx,f.organizationId),head=await repository.head(receipt.runId);return repository.append({activationId:receipt.runId,previousId:head!.id,sequence:2,type:"ACTIVATED",result:{revisionId:randomUUID(),activatedAt:new Date().toISOString()},resultFingerprint:"0".repeat(64),actorId:f.account.id,requestId:randomUUID()});})).rejects.toThrow(/every real effect receipt/);expect((await effects(f)).property.status).toBe("DRAFT");});
 it("rejects success without a genuinely started dependency-safe attempt",async()=>{const f=await fixture(),input=await command(f),receipt=await admitOnboardingActivation(f.ctx,input,f.deps);await expect(withTenant(db,f.organizationId,async tx=>{const repository=new OnboardingActivationRepository(tx,f.organizationId),head=await repository.head(receipt.runId);return repository.append({activationId:receipt.runId,previousId:head!.id,sequence:2,type:"SUCCEEDED",effectKind:"EMAIL",attempt:1,result:{fake:true},resultFingerprint:"0".repeat(64),actorId:f.account.id,requestId:randomUUID()});})).rejects.toThrow(/started attempt/);});
});
