import type {AccountActorContext} from "@/platform/authz/session-context";
import {recheckAccountAuthorization,type CurrentAuthorityCheck} from "@/platform/authz/current-authority";
import type {TenantTransaction} from "@/platform/db/tenant";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {ReservationConfigScopeRepository} from "@/platform/config/reservation-scope-repository";
import {financialRuleSourceChecks} from "@/platform/config/financial-rule-authority";
import {OnboardingRepository} from "../infrastructure/onboarding-repository";
import {onboardingOwnerPackagePolicyKey,onboardingOwnerPackageContentKey} from "../domain/onboarding-owner-package-policy";
import {OnboardingAccessError,OnboardingConfigurationError} from "../domain/onboarding-wizard";

type Scope = {propertyId:string;ownerId:string;city:string|null;region:string|null;agreementId:string};

/** Review and generation use the same active sources. No agreement wording is read here. */
export async function ownerPackageRuleMetadata(actor:AccountActorContext,tx:TenantTransaction,input:Scope) {
  const {organizationId}=actor;
  const {propertyId,ownerId,city,region,agreementId}=input;
  const scope={organizationId,propertyId,ownerId,city,region};
  const clock=new OnboardingRepository(tx,organizationId),rules=new ConfigRuleRepository(tx,organizationId);
  const now=await clock.clock();
  const scopes=await new ReservationConfigScopeRepository(tx,organizationId).scopes({propertyId,ownerId,asOf:now});
  const checks:CurrentAuthorityCheck[]=[
    ...financialRuleSourceChecks(organizationId,onboardingOwnerPackageContentKey,"export"),
    {action:"view",resource:{...scope,type:"identity",dataClass:"personal"}}
  ];
  const metadata=[];
  for(const key of [onboardingOwnerPackagePolicyKey,onboardingOwnerPackageContentKey]){
    const selected=await rules.resolveMetadata({key,scopes,asOf:now});
    const row=selected?await rules.sourceMetadataWitness(selected.id):null;
    if(!selected||!row||!row.createdBy||row.lifecycle!=="ACTIVE"||row.archivedAt||row.key!==key||
        row.version!==selected.version||row.scopeType!==selected.scopeType||row.scopeId!==selected.scopeId||
        (row.scopeType==="agreement"&&row.scopeId!==agreementId))throw new OnboardingConfigurationError();
    metadata.push(row);
    for(const action of ["view","export"] as const){
      for(const id of [key,row.id]){
        checks.push({action,resource:{...scope,type:"config_rule",id,status:row.lifecycle,occurredAt:row.createdAt}});
      }
    }
  }
  await recheckAccountAuthorization(actor,tx,await clock.clock(),checks,new OnboardingAccessError());
  return {clock,rules,now,metadata,checks};
}
