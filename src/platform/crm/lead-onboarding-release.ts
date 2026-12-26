import type {AccountActorContext} from "@/platform/authz/session-context";
import type {TenantTransaction} from "@/platform/db/tenant";
import {LeadRateLimitError} from "@/modules/crm/domain/lead-capture";
import {LeadPipelineEvidenceError,nativeLeadStageProofSchema,type LeadStageDraft,type NativeLeadStageProof} from "@/modules/crm/domain/lead-pipeline";
import {LeadConversionRepository} from "@/modules/crm/infrastructure/lead-conversion-repository";
import {LeadStageRepository} from "@/modules/crm/infrastructure/lead-stage-repository";
import {OnboardingRepository} from "@/modules/onboarding/infrastructure/onboarding-repository";
import {OnboardingActivationRepository} from "@/modules/onboarding/infrastructure/onboarding-activation-repository";
import {OnboardingAccessError,OnboardingConfigurationError,OnboardingConflictError,OnboardingRateLimitError} from "@/modules/onboarding/domain/onboarding-wizard";
import {onboardingActivationReadinessReferences} from "@/modules/onboarding/domain/onboarding-activation-status";
import {readOnboardingReadiness} from "@/modules/onboarding/application/onboarding-readiness-service";

type Result={proof:NativeLeadStageProof|null;next?:string};

/** The caller authenticates the six native references first. Never infer release from an Owner or a delivery alone. */
export async function nativeLeadOnboardingRelease(
 actor:AccountActorContext,tx:TenantTransaction,draft:LeadStageDraft,
 selection:{id?:string;after?:string},deps:{env?:NodeJS.ProcessEnv;requestId?:string}
):Promise<Result>{
 const {organizationId,actorId}=actor,{leadId,previousRevisionId}=draft;
 if(draft.toStage!=="GO_LIVE"||!previousRevisionId)throw new LeadPipelineEvidenceError();
 const stages=new LeadStageRepository(tx,organizationId);
 const previous=await stages.byId(previousRevisionId);
 if(previous?.leadId!==leadId||previous.toStage!=="ALVILLAS_ONBOARDING")throw new LeadPipelineEvidenceError();
 const prefix=nativeLeadStageProofSchema.array().parse(previous.evidence);
 if(prefix.some(proof=>!draft.evidenceReferences?.some(ref=>ref.kind===proof.kind&&ref.sourceId===proof.sourceId)))throw new LeadPipelineEvidenceError();
 const conversion=await new LeadConversionRepository(tx,organizationId).byLead(leadId);
 if(!conversion||!prefix.some(proof=>proof.kind==="OWNER_CONVERSION"&&proof.sourceId===conversion.id))throw new LeadPipelineEvidenceError();

 const [row,more]=await new OnboardingRepository(tx,organizationId).releaseCandidates(conversion.ownerId,actorId,conversion.createdAt,selection);
 if(!row)return {proof:null};
 const next=more?row.id:undefined;
 if(await stages.releaseClaimedByAnotherLead(leadId,row.id))return {proof:null,next};
 const runs=new OnboardingActivationRepository(tx,organizationId),run=await runs.currentForSession(row.sessionId);
 if(!run||run.createdBy!==actorId||run.reviewRevisionId!==row.previousId||run.ownerId!==conversion.ownerId||run.propertyId!==row.propertyId)return {proof:null,next};
 try{
  const refs=onboardingActivationReadinessReferences(run.id,await runs.phaseHeads(run.id));
  if(!refs.packageId||!refs.ownerDeliveryId)return {proof:null,next};
  const current=await readOnboardingReadiness(actor,{
   sessionId:row.sessionId,reviewRevisionId:run.reviewRevisionId,packageId:refs.packageId,ownerDeliveryId:refs.ownerDeliveryId
  },{...deps,db:{$transaction:work=>work(tx)}});
  if(!current.ready||!current.operational||current.propertyId!==row.propertyId||
    current.activation?.runId!==run.id||current.activation.activationRevisionId!==row.id||
    current.delivery?.id!==refs.ownerDeliveryId||!current.delivery.deliveredAt)return {proof:null,next};
  // The immutable completion fingerprint already binds the review, property transition and five effect heads.
  return {proof:{kind:"ONBOARDING_RELEASE",organizationId,leadId,sourceId:row.id,
   sourceFingerprint:row.sourceFingerprint,occurredAt:row.createdAt.toISOString()},next};
 }catch(error){
  if(error instanceof OnboardingRateLimitError)throw new LeadRateLimitError(error.resetAt);
  if(error instanceof OnboardingAccessError||error instanceof OnboardingConfigurationError||error instanceof OnboardingConflictError)return {proof:null,next};
  throw error;
 }
}
