import type {AccountActorContext} from "@/platform/authz/session-context";
import {captureAuthorizationCap,restoreAuthorizationCap} from "@/platform/authz/authorization-cap";
import {recheckAccountAuthorization} from "@/platform/authz/current-authority";
import type {TenantTransaction} from "@/platform/db/tenant";
import {ownerPackageRuleMetadata} from "./onboarding-owner-package-rules";
import {ReservationConfigScopeRepository} from "@/platform/config/reservation-scope-repository";
import {jsonbFingerprint} from "@/platform/http/command-fingerprint";
import {onboardingMaximumConfigurationRecordBytes} from "@/platform/onboarding/limits";
import {ownerPortalConfiguredCapabilities} from "@/platform/owner-portal/capabilities";
import {OnboardingOwnerPackageRepository} from "../infrastructure/onboarding-owner-package-repository";
import {buildOnboardingOwnerPackage,onboardingOwnerAccessFactsSchema,onboardingOwnerAccessCapabilitiesSchema} from "../domain/onboarding-owner-package";
import {onboardingOwnerPackagePolicySchema,onboardingOwnerPackageContentSchema} from "../domain/onboarding-owner-package-policy";
import {OnboardingAccessError,OnboardingConflictError,OnboardingConfigurationError} from "../domain/onboarding-wizard";
import {nativeOnboardingOwnerPackageReviewSource,type OnboardingDependencies} from "./onboarding-service";

/** Internal source for the existing document protocol; source metadata precedes configuration values. */
export async function nativeOnboardingOwnerPackageSource(actor:AccountActorContext,tx:TenantTransaction,input:unknown,deps:Pick<OnboardingDependencies,"env">){
 if(actor.organizationId!==actor.authContext.organizationId||actor.actorId!==actor.authContext.userAccountId)throw new OnboardingAccessError();
 const ctx={...actor,authContext:restoreAuthorizationCap(captureAuthorizationCap(actor.authContext))},native=await nativeOnboardingOwnerPackageReviewSource(ctx,tx,input,deps),facts=native.validation.facts,property=facts.property;if(!property||!facts.agreement)throw new OnboardingConfigurationError();
 const {clock,rules,now,metadata,checks}=await ownerPackageRuleMetadata(ctx,tx,{
   propertyId:native.review.propertyId,ownerId:native.review.ownerId,city:property.cityId,region:property.regionId,agreementId:facts.agreement.id
 });
 let sourceBytes=0;for(const row of metadata){const size=await rules.sourceValueBytes(row.id);if(size===null||!Number.isSafeInteger(size)||size<0||(sourceBytes+=size)>onboardingMaximumConfigurationRecordBytes)throw new OnboardingConfigurationError();}
 const values=[];for(const row of metadata){const current=await rules.sourceWitness(row.id);if(!current||current.xmin!==row.xmin||current.tuple!==row.tuple||current.key!==row.key||current.version!==row.version||current.lifecycle!=="ACTIVE"||current.archivedAt||!current.createdBy)throw new OnboardingConflictError();values.push(current.value);}
 const policy=onboardingOwnerPackagePolicySchema.parse(values[0]),content=onboardingOwnerPackageContentSchema.parse(values[1]),repository=new OnboardingOwnerPackageRepository(tx,ctx.organizationId),access=await repository.ownerAccessWitnesses(native.review.ownerId,native.review.propertyId),active=access.filter(row=>row.accountStatus==="ACTIVE"&&row.personId!==null&&row.personVersion!==null&&row.personArchivedAt===null),supported=ownerPortalConfiguredCapabilities(),capabilities=onboardingOwnerAccessCapabilitiesSchema.parse(Object.fromEntries(Object.entries(supported).map(([key,available])=>[key,active.length>0&&available]))),accessFingerprint=jsonbFingerprint(JSON.parse(JSON.stringify({access,supported}))),ownerAccess=onboardingOwnerAccessFactsSchema.parse({source:"CANONICAL_OWNER_PORTAL_ACCESS",organizationId:ctx.organizationId,ownerId:native.review.ownerId,propertyId:native.review.propertyId,asOf:now.toISOString(),fingerprint:accessFingerprint,accessIds:[...new Set(active.map(row=>row.id))],accountIds:[...new Set(active.map(row=>row.accountId))],capabilities}),report=buildOnboardingOwnerPackage({review:native.review,validation:native.validation,content,ownerAccess});
 await recheckAccountAuthorization(ctx,tx,await clock.clock(),checks,new OnboardingAccessError());
 const latest=await nativeOnboardingOwnerPackageReviewSource(ctx,tx,input,deps),freshAccess=await repository.ownerAccessWitnesses(native.review.ownerId,native.review.propertyId);if(latest.fingerprint!==native.fingerprint||jsonbFingerprint(JSON.parse(JSON.stringify({access:freshAccess,supported:ownerPortalConfiguredCapabilities()})))!==accessFingerprint)throw new OnboardingConflictError();
 for(const row of metadata){const selected=await rules.resolveMetadata({key:row.key,scopes:await new ReservationConfigScopeRepository(tx,ctx.organizationId).scopes({propertyId:native.review.propertyId,ownerId:native.review.ownerId,asOf:await clock.clock()}),asOf:await clock.clock()}),fresh=await rules.sourceMetadataWitness(row.id);if(selected?.id!==row.id||!fresh||fresh.xmin!==row.xmin||fresh.tuple!==row.tuple)throw new OnboardingConflictError();}
 return{report,policy,policySources:metadata,fingerprint:jsonbFingerprint(JSON.parse(JSON.stringify({native:native.fingerprint,metadata,accessFingerprint})))};
}
