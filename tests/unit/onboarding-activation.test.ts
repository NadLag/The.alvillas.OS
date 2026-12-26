import {randomUUID} from "node:crypto";
import {describe,expect,it} from "vitest";
import {onboardingActivationPolicySchema,onboardingActivationEffects} from "@/modules/onboarding/domain/onboarding-activation-policy";
import {onboardingActivationDraftSchema,onboardingActivationCommandSchema,onboardingActivationReceiptSchema,onboardingActivationReviewSchema,onboardingActivationReviewInputSchema,onboardingActivationPreparedReviewSchema,onboardingActivationLifecycleReviewSchema,onboardingActivationOrderedReviewSchema,onboardingActivationRecoverySchema} from "@/modules/onboarding/domain/onboarding-activation";
import {onboardingPolicySchema} from "@/modules/onboarding/domain/onboarding-policy";
import {canonicalOnboardingRecordDraft} from "@/modules/onboarding/domain/onboarding-record";
import {nativeOnboardingPolicy} from "../integration/support/onboarding-fixture";

const policy=()=>({modes:["BACKGROUND"],effects:[...onboardingActivationEffects],retry:{max_attempts:4,backoff_seconds:37}});
const draft=()=>({sessionId:randomUUID(),previousRevisionId:randomUUID(),step:"ACTIVATE",target:{mode:"BACKGROUND",propertyId:randomUUID()}});
const receipt=()=>({recorded:true,runId:randomUUID(),sessionId:randomUUID(),sourceRevisionId:randomUUID(),propertyId:randomUUID(),idempotencyKey:randomUUID(),requestedAt:"2026-11-11T12:00:00.000Z",state:"PENDING",completed:[],activationRevisionId:null,activatedAt:null,replayed:false});
describe("durable native activation contract",()=>{
 it("requires explicit approved background policy and preserves configured retry choices",()=>{expect(onboardingPolicySchema.parse(nativeOnboardingPolicy()).activation).toBeUndefined();expect(onboardingActivationPolicySchema.parse(policy())).toEqual(policy());expect(onboardingPolicySchema.parse({...nativeOnboardingPolicy(),activation:policy()}).activation).toEqual(policy());});
 it.each(onboardingActivationEffects)("rejects an omitted or duplicated %s effect",kind=>{const value=policy();expect(()=>onboardingActivationPolicySchema.parse({...value,effects:value.effects.filter(effect=>effect!==kind)})).toThrow();expect(()=>onboardingActivationPolicySchema.parse({...value,effects:value.effects.map(effect=>effect===kind?value.effects[(value.effects.indexOf(kind)+1)%value.effects.length]:effect)})).toThrow();});
 it.each(["modes","effects","retry"])("does not invent missing activation %s",key=>{const value:Record<string,unknown>=policy();delete value[key];expect(()=>onboardingActivationPolicySchema.parse(value)).toThrow();});
 it.each([{max_attempts:0,backoff_seconds:37},{max_attempts:4.1,backoff_seconds:37},{max_attempts:26,backoff_seconds:37},{max_attempts:4,backoff_seconds:0},{max_attempts:4,backoff_seconds:3601},{max_attempts:4},{backoff_seconds:37}])("rejects incomplete or invalid retry configuration %j",retry=>{expect(()=>onboardingActivationPolicySchema.parse({...policy(),retry})).toThrow();});
 it.each([{effects:["EMAIL","WORKFLOWS","DOCUMENTS","TASKS","NOTIFICATION"]},{effects:["WORKFLOWS","TASKS","NOTIFICATION","DOCUMENTS","EMAIL"]},{effects:["TASKS","WORKFLOWS","DOCUMENTS","EMAIL","NOTIFICATION"]}])("rejects effects ahead of their actual dependencies: %j",({effects})=>{const result=onboardingActivationPolicySchema.safeParse({...policy(),effects});expect(result.success).toBe(false);expect(result.error?.issues.some(issue=>issue.message==="activation_dependency_order_required")).toBe(true);});
 it("permits an approved alternative order that retains every dependency",()=>{expect(onboardingActivationPolicySchema.parse({...policy(),effects:["WORKFLOWS","TASKS","DOCUMENTS","EMAIL","NOTIFICATION"]}).effects).toHaveLength(5);});
 it("accepts only the actual reviewed draft and fingerprint without client authority or readiness",()=>{const value={draft:draft(),reviewFingerprint:"a".repeat(64)};expect(onboardingActivationReviewSchema.parse(value)).toEqual(value);for(const extra of[{ready:true},{actorId:randomUUID()},{completed:["WORKFLOWS"]}])expect(onboardingActivationReviewSchema.safeParse({...value,...extra}).success).toBe(false);});
 it("opts into reading the approved dependency order without accepting a caller-supplied plan",()=>{
  const value={draft:draft(),reviewFingerprint:"a".repeat(64)},effectOrder=["WORKFLOWS","TASKS","DOCUMENTS","EMAIL","NOTIFICATION"];
  expect(onboardingActivationReviewInputSchema.parse({...value.draft,includeEffectOrder:true})).toEqual({...value.draft,includeEffectOrder:true});
  expect(onboardingActivationReviewInputSchema.safeParse({...value.draft,includeEffectOrder:true,effectOrder}).success).toBe(false);
  expect(onboardingActivationOrderedReviewSchema.parse({...value,effectOrder})).toEqual({...value,effectOrder});
  const preparation={workflowCatalogReady:false,ownerPackageRulesAvailable:true};
  expect(onboardingActivationReviewInputSchema.safeParse({...value.draft,includePreparation:true}).success).toBe(false);
  const request={...value.draft,includeEffectOrder:true,includePreparation:true};
  expect(onboardingActivationReviewInputSchema.parse(request)).toEqual(request);
  expect(onboardingActivationReviewInputSchema.safeParse({...request,preparation}).success).toBe(false);
  const reviewed={...value,effectOrder,preparation};
  expect(onboardingActivationPreparedReviewSchema.parse(reviewed)).toEqual(reviewed);
  const lifecycle={...request,includeLifecycle:true},missingRequirements=["onboarding_profile","photos","management_agreement"];
  expect(onboardingActivationReviewInputSchema.parse(lifecycle)).toEqual(lifecycle);
  expect(onboardingActivationReviewInputSchema.safeParse({...value.draft,includeLifecycle:true}).success).toBe(false);
  expect(onboardingActivationReviewInputSchema.safeParse({...lifecycle,missingRequirements:[]}).success).toBe(false);
  expect(onboardingActivationLifecycleReviewSchema.parse({...reviewed,missingRequirements})).toEqual({...reviewed,missingRequirements});
  for(const invalid of [undefined,["ownership","ownership"],["private"],[{key:"photos",url:"private"}]]){
   expect(onboardingActivationLifecycleReviewSchema.safeParse({...reviewed,missingRequirements:invalid}).success).toBe(false);
  }
  expect(onboardingActivationPreparedReviewSchema.safeParse({...reviewed,preparation:{...preparation,ruleId:"private"}}).success).toBe(false);
  expect(onboardingActivationPreparedReviewSchema.safeParse({...value,effectOrder}).success).toBe(false);
  expect(onboardingActivationOrderedReviewSchema.safeParse({...value,effectOrder:["WORKFLOWS","EMAIL","DOCUMENTS","TASKS","NOTIFICATION"]}).success).toBe(false);
  expect(onboardingActivationOrderedReviewSchema.safeParse({...value,effectOrder:["WORKFLOWS","TASKS","DOCUMENTS","EMAIL","EMAIL"]}).success).toBe(false);
 });
 it("cannot substitute missing or unrecorded history for an actual recovered activation receipt",()=>{expect(onboardingActivationRecoverySchema.parse({recorded:false,activation:null})).toEqual({recorded:false,activation:null});expect(onboardingActivationRecoverySchema.parse({recorded:true,activation:receipt()}).recorded).toBe(true);for(const value of[{recorded:true,activation:null},{recorded:false,activation:receipt()}])expect(onboardingActivationRecoverySchema.safeParse(value).success).toBe(false);});
 it("binds intent to the actual native Review predecessor, session and Property",()=>{const value=draft();expect(onboardingActivationDraftSchema.parse(value)).toEqual(value);expect(onboardingActivationCommandSchema.parse({...value,idempotencyKey:randomUUID(),reviewFingerprint:"a".repeat(64),reason:"Explicit actual background activation intent"}).target.propertyId).toBe(value.target.propertyId);});
 it.each([{organizationId:randomUUID()},{actorId:randomUUID()},{activated:true},{balance:"123.45"},{providerConnected:true}])("rejects forged activation authority or outcomes: %j",extra=>{expect(()=>onboardingActivationDraftSchema.parse({...draft(),...extra})).toThrow();});
 it("keeps the incomplete activation producer unavailable through shared admission",()=>{expect(()=>canonicalOnboardingRecordDraft(draft())).toThrow();});
 it("cannot describe accepted background intent as an operational native step",()=>{const value=receipt();expect(onboardingActivationReceiptSchema.parse(value)).toEqual(value);for(const extra of[{activationRevisionId:randomUUID()},{activatedAt:"2026-11-11T12:01:00.000Z"}])expect(()=>onboardingActivationReceiptSchema.parse({...value,...extra})).toThrow();});
 it.each([{completed:["EMAIL"]},{completed:["TASKS"]},{completed:["WORKFLOWS","DOCUMENTS","NOTIFICATION"]}])("does not acknowledge effects with missing completed dependencies: %j",({completed})=>{const result=onboardingActivationReceiptSchema.safeParse({...receipt(),state:"RUNNING",completed});expect(result.success).toBe(false);expect(result.error?.issues.some(issue=>issue.message==="completed_activation_dependencies_required")).toBe(true);});
 it("requires all five effects and the actual native receipt before completion",()=>{const complete={...receipt(),state:"COMPLETE",completed:[...onboardingActivationEffects],activationRevisionId:randomUUID(),activatedAt:"2026-11-11T12:01:00.000Z"};expect(onboardingActivationReceiptSchema.parse(complete)).toEqual(complete);for(const extra of[{completed:onboardingActivationEffects.slice(0,4)},{activationRevisionId:null},{activatedAt:null},{completed:["WORKFLOWS","WORKFLOWS","DOCUMENTS","EMAIL","TASKS"]}])expect(()=>onboardingActivationReceiptSchema.parse({...complete,...extra})).toThrow();});
});
