import {LeadWorkRepository} from "../infrastructure/lead-work-repository";
import {leadResource} from "./lead-resource";
import type {AssignmentSource} from "./lead-resource";
import {createHash,createHmac,randomUUID,timingSafeEqual} from "node:crypto";
import {z,ZodError} from "zod";
import type {Lead} from "@prisma/client";
import {withTenant,assertOrganizationId,type TenantTransaction,type TenantTransactionRunner} from "@/platform/db/tenant";
import {activeMfaSessionDevice,type AccountActorContext,type SessionIdentity} from "@/platform/authz/session-context";
import {authContextForAccountInTransaction} from "@/platform/authz/account-context";
import {recheckAccountAuthorization} from "@/platform/authz/current-authority";
import {captureAuthorizationCap} from "@/platform/authz/authorization-cap";
import {present,catalogFieldPolicy} from "@/platform/authz/present";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {commandFingerprint,jsonbFingerprint} from "@/platform/http/command-fingerprint";
import {consumeRateLimit} from "@/platform/rate-limit/postgres-rate-limiter";
import {writeAuditEvent} from "@/platform/audit/audit-writer";
import {OutboxRepository} from "@/platform/events/outbox-repository";
import {LeadRepository} from "../infrastructure/lead-repository";
import {LeadProfileRepository} from "../infrastructure/lead-profile-repository";
import {retainedLeadProfile} from "./lead-profile-snapshot";
import {LeadStageRepository} from "../infrastructure/lead-stage-repository";
import {leadCaptureInputSchema,leadCapturePolicyKey,leadCapturePolicySchema,leadCaptureMaximumRequestBytes,parseConfiguredLeadCapture,
  LeadAccessError,LeadConfigurationError,LeadConflictError,LeadValidationError,LeadRateLimitError,websiteLeadSubmissionSchema,type WebsiteLeadFormProof} from "../domain/lead-capture";
import {localizedText} from "@/i18n/content";
import type {AppLocale} from "@/i18n/routing";
import {configuredWebsiteOrganization} from "@/platform/website/website-environment";
import {encryptLeadPayload,decryptLeadPayload,requireLeadPayloadKeys,type LeadPayloadBinding} from "../domain/lead-payload";

export type LeadDependencies={db:TenantTransactionRunner;requestId?:string;env?:NodeJS.ProcessEnv;previewOperator?:SessionIdentity|null};
const referenceSchema=z.object({leadId:z.uuid().transform(value=>value.toLowerCase())}).strict();
const receiptSchema=z.object({id:z.uuid(),initialStage:z.literal("NEW"),channel:leadCaptureInputSchema.shape.channel,
  sourceKey:leadCaptureInputSchema.shape.sourceKey,locale:leadCaptureInputSchema.shape.locale,createdAt:z.iso.datetime(),replayed:z.boolean()}).strict();
const resource=(organizationId:string,id:string|undefined,at:Date,status="NEW",assignment:AssignmentSource=null)=>leadResource({organizationId,id,createdAt:at},status,assignment);
export function leadCaptureBinding(row:Lead):LeadPayloadBinding{
  if(row.payloadSchemaVersion!==1)throw new LeadConfigurationError();
  return{organizationId:row.organizationId,leadId:row.id,createdBy:row.createdBy,policyId:row.policyId,policyVersion:row.policyVersion,
    channel:leadCaptureInputSchema.shape.channel.parse(row.channel),sourceKey:row.sourceKey,idempotencyKey:row.commandKey};
}
const receipt=(row:Lead,replayed:boolean)=>receiptSchema.parse({id:row.id,initialStage:row.initialStage,channel:row.channel,sourceKey:row.sourceKey,locale:row.locale,createdAt:row.createdAt.toISOString(),replayed});

async function settings(tx:TenantTransaction,organizationId:string,now:Date){
  try{
    const rule=await new ConfigRuleRepository(tx,organizationId).resolve({key:leadCapturePolicyKey,scopes:[{scopeType:"organization",scopeId:null}],asOf:now});
    if(!rule?.createdBy)throw new LeadConfigurationError();
    return{rule,policy:leadCapturePolicySchema.parse(rule.parsedValue),snapshot:{id:rule.id,version:rule.version,value:rule.value}};
  }catch(error){if(error instanceof ZodError)throw new LeadConfigurationError();throw error;}
}
type Settings=Awaited<ReturnType<typeof settings>>;
async function assessmentDevice(tx: TenantTransaction, organizationId: string, policyAuthor: string, now: Date, deps: LeadDependencies) {
  if ((deps.env ?? process.env).VERCEL_ENV !== "preview") return null;
  const operator = deps.previewOperator;
  if (!operator || operator.organizationId !== organizationId || operator.userAccountId !== policyAuthor ||
      configuredWebsiteLeadOrganization(deps.env) !== organizationId) throw new LeadAccessError();
  const deviceId = await activeMfaSessionDevice(tx, operator, now);
  if (!deviceId) throw new LeadAccessError();
  return deviceId;
}
async function captureAuthority(actor:AccountActorContext,tx:TenantTransaction,now:Date,target:ReturnType<typeof resource>,website:boolean){
  await recheckAccountAuthorization(actor,tx,now,[{action:"create",resource:target,...website?{organizationOnly:true}:{}},
    ...website?[{action:"configure" as const,resource:{type:"config_rule",organizationId:actor.organizationId},organizationOnly:true}]:[]],new LeadAccessError());
}
function parsedInput(raw:unknown){const input=leadCaptureInputSchema.parse(raw);if(new TextEncoder().encode(JSON.stringify(input)).byteLength>leadCaptureMaximumRequestBytes)throw new LeadValidationError();return input;}
async function finalCaptureFence(actor:AccountActorContext,tx:TenantTransaction,row:Lead,expected:Settings,website:boolean,deps:LeadDependencies,deviceId:string|null){
  const now=await new LeadRepository(tx,actor.organizationId).clock(),current=await settings(tx,actor.organizationId,now);
  if(commandFingerprint(current.snapshot)!==commandFingerprint(expected.snapshot)||(website&&current.rule.createdBy!==actor.actorId))throw new LeadConflictError();
  if(website && await assessmentDevice(tx,actor.organizationId,actor.actorId,now,deps)!==deviceId)throw new LeadAccessError();
  const position=await new LeadStageRepository(tx,actor.organizationId).position(row.id);
  await captureAuthority(actor,tx,now,resource(actor.organizationId,row.id,row.createdAt,position.stage,await new LeadWorkRepository(tx,actor.organizationId).currentAssignment(row.id)),website);
}

function websiteFormSignature(organizationId: string, nonce: string, issuedAt: number, configured: Settings, deps: LeadDependencies) {
  const env = deps.env ?? process.env;
  if (!env.AUTH_SECRET) throw new LeadConfigurationError();
  const binding = ["website-assessment", organizationId, nonce, issuedAt, configured.rule.id, configured.rule.version];
  if (env.VERCEL_ENV === "preview") {
    if (!deps.previewOperator?.sessionId) throw new LeadAccessError();
    binding.push("preview", deps.previewOperator.sessionId);
  }
  return createHmac("sha256", env.AUTH_SECRET)
    .update(JSON.stringify(binding))
    .digest("hex");
}

function websiteFormPolicy(configured: Settings) {
  const notice = configured.policy.website_notice;
  if (!notice?.form) return null;
  if (jsonbFingerprint(notice.form.notice_content) !== notice.notice_sha256) throw new LeadConfigurationError();
  return { ...notice.form, approvalReference: notice.approval_reference, noticeSha256: notice.notice_sha256 };
}

function validateWebsiteForm(organizationId: string, key: string, proof: WebsiteLeadFormProof, configured: Settings, now: Date, deps: LeadDependencies) {
  const form = websiteFormPolicy(configured);
  if (!form) throw new LeadConfigurationError();
  if (!proof) throw new LeadValidationError();
  const seconds = Math.floor(now.getTime() / 1000) - proof.issuedAt;
  if (seconds < form.minimum_seconds) throw new LeadValidationError();
  const expected = websiteFormSignature(organizationId, key, proof.issuedAt, configured, deps);
  if (!timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(proof.signature, "hex"))) throw new LeadValidationError();
  if (seconds > form.maximum_seconds) throw new LeadConflictError();
  return { formIssuedAt: new Date(proof.issuedAt * 1000).toISOString(), noticeSha256: form.noticeSha256 };
}

export async function getWebsiteAssessmentForm(locale: AppLocale, deps: LeadDependencies) {
  try {
    const organizationId = configuredWebsiteLeadOrganization(deps.env);
    requireLeadPayloadKeys(deps.env ?? process.env, true);
    return await withTenant(deps.db, organizationId, async tx => {
      const now = await new LeadRepository(tx, organizationId).clock();
      const configured = await settings(tx, organizationId, now);
      const policy = configured.policy;
      const form = websiteFormPolicy(configured);
      const sources = policy.sources.filter(source => source.channels.includes("WEBSITE"));
      if (!form || !policy.channels.includes("WEBSITE") || sources.length === 0) return null;
      const idempotencyKey = randomUUID();
      const issuedAt = Math.floor(now.getTime() / 1000);
      const actorId = configured.rule.createdBy!;
      await assessmentDevice(tx, organizationId, actorId, now, deps);
      const actor = {organizationId, actorId, authContext: await authContextForAccountInTransaction(tx, organizationId, actorId)};
      await captureAuthority(actor, tx, now, resource(organizationId, idempotencyKey, now), true);
      const choices = (values: typeof policy.property_types) =>
        values.map(value => ({ key: value.key, label: localizedText(value.label, locale) }));
      return {
        locale, idempotencyKey, issuedAt,
        signature: websiteFormSignature(organizationId, idempotencyKey, issuedAt, configured, deps),
        notice: form.notice_content[locale], approvalReference: form.approvalReference, noticeSha256: form.noticeSha256,
        requiredFields: policy.required_fields, contactRequirement: policy.contact_requirement,
        sources: choices(sources), propertyTypes: choices(policy.property_types),
        rentalStatuses: choices(policy.rental_statuses), otas: choices(policy.otas)
      };
    });
  } catch (error) {
    if (error instanceof LeadConfigurationError || error instanceof LeadAccessError) return null;
    throw error;
  }
}

async function capture(organizationInput:string,raw:unknown,actor:AccountActorContext|null,deps:LeadDependencies){
  assertOrganizationId(organizationInput);const organizationId=organizationInput.toLowerCase();
  const website = actor === null;
  const { websiteForm, ...submitted } = website ? websiteLeadSubmissionSchema.parse(raw) : { ...parsedInput(raw), websiteForm: undefined };
  const input = parsedInput(submitted);
  if(website?input.channel!=="WEBSITE":input.channel==="WEBSITE")throw new LeadValidationError();
  if(actor&&(actor.organizationId!==organizationId||actor.actorId!==actor.authContext.userAccountId||actor.authContext.organizationId!==organizationId))throw new LeadAccessError();
  const candidateId=randomUUID();
  // Commit the configured organization budget even when the resulting decision denies admission.
  const budget=await withTenant(deps.db,organizationId,async tx=>{
    const repository=new LeadRepository(tx,organizationId),now=await repository.clock(),configured=await settings(tx,organizationId,now),principalId=configured.rule.createdBy!;
    const deviceId=website?await assessmentDevice(tx,organizationId,principalId,now,deps):null;
    const caller=actor??{organizationId,actorId:principalId,authContext:await authContextForAccountInTransaction(tx,organizationId,principalId)};
    const original=await repository.byNonce(input.idempotencyKey);
    const position=original?await new LeadStageRepository(tx,organizationId).position(original.id):null;
    await captureAuthority(caller,tx,now,resource(organizationId,original?.id??candidateId,original?.createdAt??now,position?.stage,original?await new LeadWorkRepository(tx,organizationId).currentAssignment(original.id):null),website);
    if(original&&original.createdBy!==caller.actorId)throw new LeadConflictError();
    if (website && !original && !websiteFormPolicy(configured)) throw new LeadConfigurationError();
    const decision=await consumeRateLimit(tx,organizationId,{key:"crm.lead_capture:organization",limit:configured.policy.rate_limit.requests,windowSeconds:configured.policy.rate_limit.window_seconds,now});
    return{caller,configured,decision,deviceId};
  });
  if(!budget.decision.allowed)throw new LeadRateLimitError(budget.decision.resetAt);
  return withTenant(deps.db,organizationId,async tx=>{
    const rules=new ConfigRuleRepository(tx,organizationId),repository=new LeadRepository(tx,organizationId);
    await rules.lockVersion(leadCapturePolicyKey,"organization",null);await repository.lockCommand(input.idempotencyKey);
    const now=await repository.clock(),configured=await settings(tx,organizationId,now),caller=budget.caller;
    if(commandFingerprint(configured.snapshot)!==commandFingerprint(budget.configured.snapshot)||(website&&configured.rule.createdBy!==caller.actorId))throw new LeadConflictError();
    const original=await repository.byNonce(input.idempotencyKey);
    const position=original?await new LeadStageRepository(tx,organizationId).position(original.id):null;
    await captureAuthority(caller,tx,now,resource(organizationId,original?.id??candidateId,original?.createdAt??now,position?.stage,original?await new LeadWorkRepository(tx,organizationId).currentAssignment(original.id):null),website);
    const requestId=deps.requestId??randomUUID();
    if(original){
      if(original.createdBy!==caller.actorId)throw new LeadConflictError();
      const retained=decryptLeadPayload(original.encryptedPayload,leadCaptureBinding(original),deps.env);
      if(!timingSafeEqual(Buffer.from(commandFingerprint(retained),"hex"),Buffer.from(commandFingerprint(input),"hex")))throw new LeadConflictError();
      await writeAuditEvent(tx,{organizationId,actorId:website?null:caller.actorId,action:"crm.lead_recovered",resourceType:"lead",resourceId:original.id,
        after:{principalId:caller.actorId,leadId:original.id,channel:original.channel,commandHash:original.commandHash},requestId,occurredAt:now});
      await finalCaptureFence(caller,tx,original,configured,website,deps,budget.deviceId);return receipt(original,true);
    }
    const assessment = website ? validateWebsiteForm(organizationId, input.idempotencyKey, websiteForm, configured, now, deps) : null;
    const value=parseConfiguredLeadCapture(input,configured.policy),identity:LeadPayloadBinding={organizationId,leadId:candidateId,createdBy:caller.actorId,policyId:configured.rule.id,policyVersion:configured.rule.version,channel:value.channel,sourceKey:value.sourceKey,idempotencyKey:value.idempotencyKey};
    const encryptedPayload=encryptLeadPayload(value,identity,deps.env),payloadSha256=createHash("sha256").update(encryptedPayload).digest("hex"),authorizationCap=captureAuthorizationCap(caller.authContext);
    const commandHash=commandFingerprint({protocol:"ALVILLAS_LEAD_CAPTURE_V1",...identity,locale:value.locale,payloadSha256});
    const row=await repository.create({id:candidateId,createdBy:caller.actorId,createdAt:now,initialStage:"NEW",channel:value.channel,sourceKey:value.sourceKey,locale:value.locale,
      commandKey:value.idempotencyKey,commandHash,encryptedPayload,payloadSha256,policyId:configured.rule.id,policyVersion:configured.rule.version,policySnapshot:configured.snapshot,
      authorizationCap,requestId});
    await new OutboxRepository(tx,organizationId).append("crm.lead_captured",{leadId:row.id,channel:row.channel,sourceKey:row.sourceKey},"crm.lead.captured:"+row.id,now);
    await writeAuditEvent(tx,{organizationId,actorId:website?null:caller.actorId,action:"crm.lead_captured",resourceType:"lead",resourceId:row.id,
      ...(assessment && { deviceId: budget.deviceId, before: null, reason: "Property assessment requested through the verified website form" }),
      after:{principalId:caller.actorId,leadId:row.id,channel:row.channel,sourceKey:row.sourceKey,commandHash,payloadSha256,policyId:row.policyId,
        ...(assessment && { assessment: { ...assessment, locale: row.locale, initialStage: row.initialStage,
          policyVersion: row.policyVersion, authorization: "ORGANIZATION_LEAD_CREATE_AND_CONFIGURE",
          access: budget.deviceId ? "PREVIEW_POLICY_AUTHOR" : "PUBLIC" } })},requestId,occurredAt:now});
    await finalCaptureFence(caller,tx,row,configured,website,deps,budget.deviceId);return receipt(row,false);
  });
}

export function captureLead(actor:AccountActorContext,raw:unknown,deps:LeadDependencies){return capture(actor.organizationId,raw,actor,deps);}
export function captureWebsiteLead(organizationId:string,raw:unknown,deps:LeadDependencies){return capture(organizationId,raw,null,deps);}

/** Public routing selects this trusted server binding; intake payloads never select a tenant. */
export function configuredWebsiteLeadOrganization(env:NodeJS.ProcessEnv=process.env):string{
  const value = configuredWebsiteOrganization(env);
  if (!value) throw new LeadConfigurationError();
  return value;
}

export async function readLead(actor:AccountActorContext,raw:unknown,deps:LeadDependencies){
  const input=referenceSchema.parse(raw);
  return withTenant(deps.db,actor.organizationId,async tx=>{
    const repository=new LeadRepository(tx,actor.organizationId),row=await repository.byId(input.leadId);if(!row)throw new LeadAccessError();
    const stages=new LeadStageRepository(tx,actor.organizationId),position=await stages.position(row.id),assignment=await new LeadWorkRepository(tx,actor.organizationId).currentAssignment(row.id),target=leadResource(row,position.stage,assignment),now=await repository.clock();
    await recheckAccountAuthorization(actor,tx,now,[{action:"view",resource:target}],new LeadAccessError());
    const profiles=new LeadProfileRepository(tx,actor.organizationId),profile=await profiles.current(row.id),payload=profile?retainedLeadProfile(profile,deps.env):decryptLeadPayload(row.encryptedPayload,leadCaptureBinding(row),deps.env),data={...receipt(row,false),sourceKey:profile?.sourceKey??row.sourceKey,locale:profile?.locale??row.locale,stage:position.stage,stageRevisionId:position.revisionId,profileRevisionId:profile?.id??null,profileNumber:profile?.number??0,fields:payload.fields};
    await writeAuditEvent(tx,{organizationId:actor.organizationId,actorId:actor.actorId,action:"crm.lead_read", reason: "Provide the current lead profile and acquisition source for authorized CRM review.", resourceType:"lead",resourceId:row.id,
      after:{leadId:row.id,channel:row.channel,commandHash:row.commandHash},requestId:deps.requestId??randomUUID(),occurredAt:await repository.clock()});
    const finalPosition=await stages.position(row.id),finalProfile=await profiles.current(row.id);if((assignment?.id??null)!==((await new LeadWorkRepository(tx,actor.organizationId).currentAssignment(row.id))?.id??null)||commandFingerprint(position)!==commandFingerprint(finalPosition)||(profile?.id??null)!==(finalProfile?.id??null))throw new LeadConflictError();
    const finalNow=await repository.clock();await recheckAccountAuthorization(actor,tx,finalNow,[{action:"view",resource:target}],new LeadAccessError());
    return present({...actor.authContext,visibleDataClasses:new Set(["operational"] as const)},"view",{...target,data},catalogFieldPolicy<typeof data>("lead"),finalNow);
  });
}

/** Recover a creation acknowledgement after reload without retaining private form fields in browser storage. */
export async function recoverLeadCapture(actor:AccountActorContext,raw:unknown,deps:LeadDependencies){
  const input=z.object({idempotencyKey:z.uuid().transform(value=>value.toLowerCase())}).strict().parse(raw);
  return withTenant(deps.db,actor.organizationId,async tx=>{
    const repository=new LeadRepository(tx,actor.organizationId),row=await repository.byNonce(input.idempotencyKey),now=await repository.clock();
    if(!row){await captureAuthority(actor,tx,now,resource(actor.organizationId,undefined,now),false);return{recorded:false,receipt:null};}
    if(row.createdBy!==actor.actorId)throw new LeadAccessError();const stages=new LeadStageRepository(tx,actor.organizationId),position=await stages.position(row.id),assignment=await new LeadWorkRepository(tx,actor.organizationId).currentAssignment(row.id),target=leadResource(row,position.stage,assignment);await captureAuthority(actor,tx,now,target,false);
    await writeAuditEvent(tx,{organizationId:actor.organizationId,actorId:actor.actorId,action:"crm.lead_capture_recovered",resourceType:"lead",resourceId:row.id,after:{leadId:row.id,commandHash:row.commandHash},requestId:deps.requestId??randomUUID(),occurredAt:now});
    const final=await stages.position(row.id);if(commandFingerprint(final)!==commandFingerprint(position)||(assignment?.id??null)!==((await new LeadWorkRepository(tx,actor.organizationId).currentAssignment(row.id))?.id??null))throw new LeadConflictError();await captureAuthority(actor,tx,await repository.clock(),target,false);return{recorded:true,receipt:receipt(row,true)};
  });
}
