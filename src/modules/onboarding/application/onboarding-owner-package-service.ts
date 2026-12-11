import {createHash,randomUUID} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
import type {z} from "zod";
import type {AccountActorContext} from "@/platform/authz/session-context";
import {captureAuthorizationCap,restoreAuthorizationCap} from "@/platform/authz/authorization-cap";
import {withTenant,type TenantTransaction,type TenantTransactionRunner} from "@/platform/db/tenant";
import {writeAuditEvent} from "@/platform/audit/audit-writer";
import {commandFingerprint,jsonbFingerprint} from "@/platform/http/command-fingerprint";
import {ownerPackageDocumentActor as documentActorContext,ownerPackageDocumentJson as documentJson,prepareOwnerPackageDocument as prepareDocumentGeneration,admitOwnerPackageDocument as admitDocumentGeneration,ownerPackageDocumentResult as documentGenerationResult,publishOwnerPackageDocument as publishDocumentGeneration,readOwnerPackageDocument,withOwnerPackageDocuments as boundary} from "@/platform/documents/owner-package-documents";
import type {ownerPackageDocumentDraftSchema as documentGenerationDraftSchema} from "@/platform/documents/owner-package-contract";
import {OnboardingRepository} from "../infrastructure/onboarding-repository";
import {OnboardingActivationRepository} from "../infrastructure/onboarding-activation-repository";
import {OnboardingOwnerPackageRepository} from "../infrastructure/onboarding-owner-package-repository";
import {nativeOnboardingOwnerPackageSource} from "./onboarding-owner-package-source";
import {nativeOnboardingOwnerPackageHistoryAuthority,spendNativeOnboardingRead} from "./onboarding-service";
import {onboardingOwnerPackageArchiveTitle} from "../domain/onboarding-owner-package-format";
import {onboardingOwnerPackagePolicyKey,onboardingOwnerPackageContentKey} from "../domain/onboarding-owner-package-policy";
import {OnboardingAccessError,OnboardingConflictError,OnboardingConfigurationError} from "../domain/onboarding-wizard";
import {onboardingOwnerPackageDraftSchema,onboardingOwnerPackageCommandSchema,onboardingOwnerPackageSourceSchema,onboardingOwnerPackagePlanSchema,onboardingOwnerPackageOriginalSchema,onboardingOwnerPackageReceiptSchema,onboardingOwnerPackageRecoverySchema,onboardingOwnerPackageReferenceSchema,onboardingOwnerPackageLocales,onboardingOwnerPackageProtocol,onboardingOwnerPackageRequested} from "../domain/onboarding-owner-package-run";
import {encryptOnboardingOwnerPackageOriginal,decryptOnboardingOwnerPackageOriginal,type OnboardingOwnerPackageBinding} from "../domain/onboarding-owner-package-run-payload";

type Dependencies={db:TenantTransactionRunner;env?:NodeJS.ProcessEnv;requestId?:string};
type Row=NonNullable<Awaited<ReturnType<OnboardingOwnerPackageRepository["packageById"]>>>;
type Draft=z.infer<typeof onboardingOwnerPackageDraftSchema>;
type PreparedPackageDocument={locale:typeof onboardingOwnerPackageLocales[number];draft:z.infer<typeof documentGenerationDraftSchema>;prepared:Awaited<ReturnType<typeof prepareDocumentGeneration>>};
const nonceFingerprint=(value:string)=>createHash("sha256").update(value,"utf8").digest("hex");
function binding(row:Row):OnboardingOwnerPackageBinding{return{organizationId:row.organizationId,packageId:row.id,sessionId:row.sessionId,reviewRevisionId:row.reviewRevisionId,ownerId:row.ownerId,propertyId:row.propertyId,createdBy:row.createdBy,commandKey:row.commandKey,policyId:row.policyId,policyVersion:row.policyVersion,contentId:row.contentId,contentVersion:row.contentVersion,sourceFingerprint:row.sourceFingerprint,authorizationFingerprint:jsonbFingerprint(row.authorizationCap),requestedAt:row.createdAt.toISOString()};}

async function preparePackage(actor:AccountActorContext,draft:Draft,deps:Dependencies){
 const ctx=documentActorContext(actor),input={sessionId:draft.sessionId,revisionId:draft.reviewRevisionId},native=await withTenant(deps.db,ctx.organizationId,tx=>nativeOnboardingOwnerPackageSource(ctx,tx,input,deps)),provenance=native.report.provenance,policy=native.policySources.find(row=>row.key===onboardingOwnerPackagePolicyKey),content=native.policySources.find(row=>row.key===onboardingOwnerPackageContentKey);if(!policy||!content)throw new OnboardingConfigurationError();
 const source=onboardingOwnerPackageSourceSchema.parse({source:onboardingOwnerPackageProtocol,organizationId:ctx.organizationId,sessionId:draft.sessionId,reviewRevisionId:draft.reviewRevisionId,ownerId:provenance.ownerId,propertyId:provenance.propertyId,agreementId:native.report.financialAgreement.id,reviewSourceFingerprint:provenance.sourceFingerprint,nativePackageFingerprint:native.fingerprint,contentId:content.id,contentVersion:content.version}),policySnapshot={id:policy.id,version:policy.version,value:native.policy},versionIds=Object.values(native.policy.templates),documents:PreparedPackageDocument[]=[];
 for(const locale of onboardingOwnerPackageLocales){const versionId=native.policy.templates[locale];if(!versionId)continue;const documentDraft={templateVersionId:versionId,variantVersionIds:versionIds,source:{kind:"ONBOARDING"as const,id:draft.reviewRevisionId},title:onboardingOwnerPackageArchiveTitle(locale),effectiveFrom:null},prepared=await prepareDocumentGeneration(ctx,documentDraft,deps);if(prepared.selected.locale!==locale||prepared.selected.typeKey!==native.policy.document_type||prepared.variants.some(variant=>native.policy.templates[variant.locale]!==variant.versionId))throw new OnboardingConfigurationError();documents.push({locale,draft:documentDraft,prepared});}
 if(documents.length!==versionIds.length||!documents.some(row=>row.locale==="en")||!documents.some(row=>row.locale==="fr")||documents.some(row=>!isDeepStrictEqual(row.prepared.policySnapshot,documents[0].prepared.policySnapshot)||!isDeepStrictEqual(row.prepared.variants,documents[0].prepared.variants)||row.prepared.contractFingerprint!==documents[0].prepared.contractFingerprint||row.prepared.nativeSourceFingerprint!==documents[0].prepared.nativeSourceFingerprint))throw new OnboardingConflictError();
 const final=await withTenant(deps.db,ctx.organizationId,tx=>nativeOnboardingOwnerPackageSource(ctx,tx,input,deps));if(final.fingerprint!==native.fingerprint)throw new OnboardingConflictError();
 const reviewFingerprint=commandFingerprint({protocol:onboardingOwnerPackageProtocol,actorId:ctx.actorId,draft,source,policySnapshot,authorizationCap:captureAuthorizationCap(ctx.authContext),documents:documents.map(row=>({locale:row.locale,draft:row.draft,reviewFingerprint:row.prepared.reviewFingerprint,sourceFingerprint:row.prepared.sourceFingerprint,contractFingerprint:row.prepared.contractFingerprint}))});return{source,policySnapshot,documents,reviewFingerprint};
}

/** Server review uses configured actual variants and exposes no report values or caller-supplied completion. */
export async function reviewOnboardingOwnerPackage(actor:AccountActorContext,raw:unknown,deps:Dependencies){return boundary(async()=>{const ctx=documentActorContext(actor),draft=onboardingOwnerPackageDraftSchema.parse(raw);await spendNativeOnboardingRead(ctx,deps,draft.sessionId);const prepared=await preparePackage(ctx,draft,deps);await withTenant(deps.db,ctx.organizationId,async tx=>writeAuditEvent(tx,{organizationId:ctx.organizationId,actorId:ctx.actorId,action:"onboarding.owner_package_reviewed",resourceType:"onboarding",resourceId:draft.sessionId,propertyScopeId:prepared.source.propertyId,after:{reviewRevisionId:draft.reviewRevisionId,reviewFingerprint:prepared.reviewFingerprint,locales:prepared.documents.map(row=>row.locale)},requestId:deps.requestId??randomUUID(),occurredAt:await new OnboardingRepository(tx,ctx.organizationId).clock()}));return{reviewFingerprint:prepared.reviewFingerprint,reviewRevisionId:draft.reviewRevisionId,locales:prepared.documents.map(row=>row.locale)};});}

async function originalContext(ctx:AccountActorContext,tx:TenantTransaction,row:Row,deps:Dependencies){
 if(row.createdBy!==ctx.actorId)throw new OnboardingAccessError();const held={...ctx,authContext:restoreAuthorizationCap(row.authorizationCap)},input={sessionId:row.sessionId,reviewRevisionId:row.reviewRevisionId};for(const actor of[ctx,held]){const source=await nativeOnboardingOwnerPackageHistoryAuthority(actor,tx,input);if(source.ownerId!==row.ownerId||source.propertyId!==row.propertyId)throw new OnboardingConflictError();}
 const plan=onboardingOwnerPackagePlanSchema.parse(row.documentPlan),items=await new OnboardingOwnerPackageRepository(tx,ctx.organizationId).packageItems(row.id);if(items.length!==plan.length||items.some(item=>!plan.some(entry=>entry.locale===item.locale&&entry.instanceId===item.instanceId)))throw new OnboardingConfigurationError();const documents=[];
 for(const item of plan){const instance=await readOwnerPackageDocument(tx,ctx.organizationId,item.instanceId);if(!instance||instance.documentId!==item.documentId||instance.createdBy!==row.createdBy||instance.document.sourceKind!=="ONBOARDING"||instance.document.sourceId!==row.reviewRevisionId||instance.document.locale!==item.locale||instance.templateVersionId!==item.templateVersionId||instance.sourceFingerprint!==item.sourceFingerprint||nonceFingerprint(instance.commandKey)!==item.commandKeyFingerprint)throw new OnboardingConfigurationError();const result=await documentGenerationResult(ctx,tx,instance,deps.env);documents.push({locale:item.locale,instanceId:instance.id,documentId:instance.documentId,versionId:result.versionId,state:result.state});}
 const original=decryptOnboardingOwnerPackageOriginal(row.encryptedPayload,binding(row),deps.env);if(!isDeepStrictEqual(original.plan,plan)||!isDeepStrictEqual(original.source,row.sourceSnapshot)||!isDeepStrictEqual(original.policySnapshot,row.policySnapshot)||!isDeepStrictEqual(original.authorizationCap,row.authorizationCap)||original.command.reviewFingerprint!==row.reviewFingerprint||row.payloadSha256!==createHash("sha256").update(row.encryptedPayload).digest("hex")||row.commandHash!==commandFingerprint({protocol:onboardingOwnerPackageProtocol,command:original.command,source:original.source,plan:original.plan,policySnapshot:original.policySnapshot,authorizationCap:original.authorizationCap,payloadSha256:row.payloadSha256}))throw new OnboardingConfigurationError();return{original,documents};
}
function receipt(row:Row,documents:Awaited<ReturnType<typeof originalContext>>["documents"],replayed:boolean){return onboardingOwnerPackageReceiptSchema.parse({recorded:true,packageId:row.id,sessionId:row.sessionId,reviewRevisionId:row.reviewRevisionId,propertyId:row.propertyId,idempotencyKey:row.commandKey,requestedAt:row.createdAt.toISOString(),state:documents.every(item=>item.state==="COMPLETE")?"COMPLETE":documents.some(item=>item.state==="SOURCE_CHANGED")?"SOURCE_CHANGED":"PENDING",documents,replayed});}

/** Internal composition reuses every original scope/decryption check; public entry points own their configured quota and audit. */
export async function nativeOnboardingOwnerPackageOriginal(actor:AccountActorContext,tx:TenantTransaction,id:string,deps:Dependencies){return boundary(async()=>{const ctx=documentActorContext(actor),row=await new OnboardingOwnerPackageRepository(tx,ctx.organizationId).packageById(id);if(!row)throw new OnboardingAccessError();const saved=await originalContext(ctx,tx,row,deps);return{row,...saved,receipt:receipt(row,saved.documents,true)};});}

async function replayPackageAdmission(ctx:AccountActorContext,tx:TenantTransaction,command:z.infer<typeof onboardingOwnerPackageCommandSchema>,deps:Dependencies){
 const existing=await new OnboardingOwnerPackageRepository(tx,ctx.organizationId).packageByNonce(command.idempotencyKey);
 if(!existing)return null;
 const saved=await originalContext(ctx,tx,existing,deps);
 if(!isDeepStrictEqual(saved.original.command,command))throw new OnboardingConflictError();
 return receipt(existing,saved.documents,true);
}

/** Both real canonical admissions, their worker outboxes and the package lineage commit together. No provider I/O is held inside this transaction. */
export async function admitOnboardingOwnerPackage(actor:AccountActorContext,raw:unknown,deps:Dependencies){return boundary(async()=>{
 const ctx=documentActorContext(actor),command=onboardingOwnerPackageCommandSchema.parse(raw),draft=onboardingOwnerPackageDraftSchema.parse({sessionId:command.sessionId,reviewRevisionId:command.reviewRevisionId});
 await spendNativeOnboardingRead(ctx,deps,draft.sessionId);
 const replay=await withTenant(deps.db,ctx.organizationId,tx=>replayPackageAdmission(ctx,tx,command,deps),{timeout:120000});
 if(replay)return replay;
 // Prepare the approved bilingual pair before locking admission. Canonical document
 // admission revalidates each template and source, then the package rechecks the pair.
 const prepared=await preparePackage(ctx,draft,deps);
 if(prepared.reviewFingerprint!==command.reviewFingerprint)throw new OnboardingConflictError();
 return withTenant(deps.db,ctx.organizationId,async tx=>{
 const native=new OnboardingRepository(tx,ctx.organizationId),packages=new OnboardingOwnerPackageRepository(tx,ctx.organizationId);
 await native.lockCommand(command.idempotencyKey);await native.lockSession(command.sessionId);
 const existing=await replayPackageAdmission(ctx,tx,command,deps);
 if(existing)return existing;
 if(await native.byNonce(command.idempotencyKey)||await new OnboardingActivationRepository(tx,ctx.organizationId).byNonce(command.idempotencyKey))throw new OnboardingConflictError();
 const database:TenantTransactionRunner={$transaction:work=>work(tx)},local={...deps,db:database,requestId:deps.requestId??randomUUID()},plan=[];
 for(const document of prepared.documents){const nonce=randomUUID(),admitted=await admitDocumentGeneration(ctx,{...document.draft,idempotencyKey:nonce,reviewFingerprint:document.prepared.reviewFingerprint,reason:command.reason},local),instance=await readOwnerPackageDocument(tx,ctx.organizationId,admitted.id);if(!instance||admitted.state!=="PENDING"||admitted.versionId)throw new OnboardingConflictError();const snapshot=instance.snapshot;if(snapshot.command.reviewFingerprint!==document.prepared.reviewFingerprint||snapshot.identity.sourceFingerprint!==document.prepared.sourceFingerprint||snapshot.nativeSourceFingerprint!==document.prepared.nativeSourceFingerprint||!isDeepStrictEqual(snapshot.policySnapshot,document.prepared.policySnapshot))throw new OnboardingConflictError();plan.push({locale:document.locale,instanceId:instance.id,documentId:instance.documentId,templateVersionId:instance.templateVersionId,templateSha256:snapshot.identity.templateSha256,commandKeyFingerprint:nonceFingerprint(instance.commandKey),sourceFingerprint:instance.sourceFingerprint,reviewFingerprint:snapshot.command.reviewFingerprint});}
 const documents=onboardingOwnerPackagePlanSchema.parse(plan),id=randomUUID(),createdAt=await native.clock(),authorizationCap=captureAuthorizationCap(ctx.authContext),original=onboardingOwnerPackageOriginalSchema.parse({protocol:onboardingOwnerPackageProtocol,command,source:prepared.source,plan:documents,policySnapshot:prepared.policySnapshot,authorizationCap}),sourceFingerprint=jsonbFingerprint(prepared.source),value={organizationId:ctx.organizationId,packageId:id,sessionId:command.sessionId,reviewRevisionId:command.reviewRevisionId,ownerId:prepared.source.ownerId,propertyId:prepared.source.propertyId,createdBy:ctx.actorId,commandKey:command.idempotencyKey,policyId:prepared.policySnapshot.id,policyVersion:prepared.policySnapshot.version,contentId:prepared.source.contentId,contentVersion:prepared.source.contentVersion,sourceFingerprint,authorizationFingerprint:jsonbFingerprint(authorizationCap),requestedAt:createdAt.toISOString()},encryptedPayload=encryptOnboardingOwnerPackageOriginal(original,value,deps.env),payloadSha256=createHash("sha256").update(encryptedPayload).digest("hex"),commandHash=commandFingerprint({protocol:onboardingOwnerPackageProtocol,command,source:prepared.source,plan:documents,policySnapshot:prepared.policySnapshot,authorizationCap,payloadSha256}),row=await packages.createPackage({id,sessionId:command.sessionId,reviewRevisionId:command.reviewRevisionId,ownerId:prepared.source.ownerId,propertyId:prepared.source.propertyId,commandKey:command.idempotencyKey,commandHash,reviewFingerprint:prepared.reviewFingerprint,sourceFingerprint,sourceSnapshot:documentJson(prepared.source),documentPlan:documentJson(documents),encryptedPayload:new Uint8Array(encryptedPayload),payloadSha256,policyId:prepared.policySnapshot.id,policyVersion:prepared.policySnapshot.version,contentId:prepared.source.contentId,contentVersion:prepared.source.contentVersion,policySnapshot:documentJson(prepared.policySnapshot),authorizationCap:documentJson(authorizationCap),createdBy:ctx.actorId,createdAt,requestId:local.requestId});
 for(const item of documents)await packages.createPackageItem({packageId:id,locale:item.locale,instanceId:item.instanceId,createdAt});await writeAuditEvent(tx,{organizationId:ctx.organizationId,actorId:ctx.actorId,action:onboardingOwnerPackageRequested,resourceType:"onboarding",resourceId:row.sessionId,propertyScopeId:row.propertyId,after:{packageId:id,reviewRevisionId:row.reviewRevisionId,commandHash,payloadSha256,sourceFingerprint,locales:documents.map(item=>item.locale),instanceIds:documents.map(item=>item.instanceId)},requestId:local.requestId,occurredAt:createdAt});
 const final=await nativeOnboardingOwnerPackageSource(ctx,tx,{sessionId:command.sessionId,revisionId:command.reviewRevisionId},local);if(final.fingerprint!==prepared.source.nativePackageFingerprint)throw new OnboardingConflictError();await packages.validatePackageBirth();const saved=await originalContext(ctx,tx,row,local);return receipt(row,saved.documents,false);
 },{timeout:120000});});}

export async function recoverOnboardingOwnerPackage(actor:AccountActorContext,raw:unknown,deps:Dependencies){return boundary(async()=>{const ctx=documentActorContext(actor),input=onboardingOwnerPackageRecoverySchema.parse(raw);await spendNativeOnboardingRead(ctx,deps,input.sessionId);return withTenant(deps.db,ctx.organizationId,async tx=>{const native=new OnboardingRepository(tx,ctx.organizationId);await native.lockCommand(input.idempotencyKey);await nativeOnboardingOwnerPackageHistoryAuthority(ctx,tx,{sessionId:input.sessionId});const row=await new OnboardingOwnerPackageRepository(tx,ctx.organizationId).packageByNonce(input.idempotencyKey);if(!row)return{recorded:false as const,package:null};if(row.sessionId!==input.sessionId)throw new OnboardingAccessError();const saved=await originalContext(ctx,tx,row,deps);await writeAuditEvent(tx,{organizationId:ctx.organizationId,actorId:ctx.actorId,action:"onboarding.owner_package_recovered",resourceType:"onboarding",resourceId:row.sessionId,propertyScopeId:row.propertyId,after:{packageId:row.id,commandHash:row.commandHash,reviewRevisionId:row.reviewRevisionId},requestId:deps.requestId??randomUUID(),occurredAt:await native.clock()});return{recorded:true as const,package:receipt(row,saved.documents,true)};});});}

/** Existing canonical document workers already consume both actual admissions. This resumes only unfinished originals. */
export async function completeOnboardingOwnerPackage(actor:AccountActorContext,raw:unknown,deps:Parameters<typeof publishDocumentGeneration>[2]){return boundary(async()=>{
 const ctx=documentActorContext(actor),input=onboardingOwnerPackageReferenceSchema.parse(raw);
 const capture=await withTenant(deps.db,ctx.organizationId,async tx=>{
  const row=await new OnboardingOwnerPackageRepository(tx,ctx.organizationId).packageById(input.packageId);
  if(!row)throw new OnboardingAccessError();
  await nativeOnboardingOwnerPackageHistoryAuthority(ctx,tx,{sessionId:row.sessionId,reviewRevisionId:row.reviewRevisionId});
  return row;
 });
 const reference={sessionId:capture.sessionId,idempotencyKey:capture.commandKey};
 const recovered=await recoverOnboardingOwnerPackage(ctx,reference,deps);
 if(!recovered.recorded||!recovered.package)throw new OnboardingConflictError();
 const current=recovered.package;
 if(current.state==="SOURCE_CHANGED")return current;
 // Publication rechecks the onboarding configuration and current team authority
 // in addition to the archive. Use the package's bounded transaction budget here.
 const publicationDatabase:TenantTransactionRunner={
  $transaction:(work,options)=>deps.db.$transaction(work,{...options,timeout:Math.max(options?.timeout??0,120000)})
 };
 const pending=current.documents.filter(item=>item.state==="PENDING");
 const published=await Promise.allSettled(pending.map(item=>publishDocumentGeneration(ctx,{instanceId:item.instanceId},{...deps,db:publicationDatabase})));
 const failed=published.find(result=>result.status==="rejected");
 if(failed)throw failed.reason;
 const result=await recoverOnboardingOwnerPackage(ctx,reference,deps);
 if(!result.recorded||!result.package)throw new OnboardingConflictError();
 return result.package;
});}
