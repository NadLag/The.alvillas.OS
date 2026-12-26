import {captureAuthorizationCap, restoreAuthorizationCap} from "@/platform/authz/authorization-cap";
import { headers } from "next/headers";
import { CoreRepository } from "@/modules/core/infrastructure/core-repository";
import {
  agreementNoticeConfigKey,
  approvalThresholdsConfigSchema,
  commissionConfigKey,
  expenseTreatmentConfigSchema,
  payoutScheduleConfigSchema
} from "@/platform/config/rule-registry";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import {
  bookingChannelInputSchema,
  managementAgreementInputSchema,
  managementAgreementRuleKeys,
  managementAgreementConfigValues,
  managementAgreementAmendmentInputSchema,
  ownerInputSchema,
  registerPayoutMethodSchema,
  propertyHouseRulesUpdateSchema,
  propertyLifecycleTransitionInputSchema,
  propertyOnboardingHeadlineUpdateSchema,
  propertyOperatingProfileInputSchema,
  propertyInputSchema,
  propertyOwnershipInputSchema,
  type BookingChannelInput,
  type BookingChannelSummary,
  type ManagementAgreementAmendmentInput,
  type ManagementAgreementInput,
  type ManagementAgreementRuleSummary,
  type ManagementAgreementSummary,
  type OwnerInput,
  type OwnerSummary,
  type PropertyDirectoryEntry,
  type PropertyInput,
  type PropertyLifecycleStatus,
  type PropertyLifecycleTransitionInput,
  type PropertyOperatingProfileInput,
  type PropertyOwnershipInput,
  type PropertySummary
} from "@/modules/core/domain/owner-property";
import { writeAuditEvent } from "@/platform/audit/audit-writer";
import { authorize, authorizeCollection, scopeType, scopeId, type AuthContext, type Scope } from "@/platform/authz/authorize";
import { prisma } from "@/platform/db/client";
import { withTenant, type TenantTransactionRunner } from "@/platform/db/tenant";
import {CoreAuthorizationError,CoreNotFoundError,CoreValidationError,type CoreActorContext} from "@/modules/core/application/core-access";
export {CoreAuthorizationError,CoreNotFoundError,CoreValidationError} from "@/modules/core/application/core-access";
import {financialRuleAccess,financialRuleSourceChecks,protectedFinancialRuleKey,recheckFinancialRuleAccess} from "@/platform/config/financial-rule-authority";
import {assertAccountAuthorization,recheckAccountAuthorization,type CurrentAuthorityCheck} from "@/platform/authz/current-authority";
import {authContextForAccountInTransaction} from "@/platform/authz/account-context";

type CoreServiceDeps = {
  db?: TenantTransactionRunner;
  requestId?: string;
  ipAddress?: string | null;
};

type AuditMeta = {
  requestId: string;
  ipAddress: string | null;
};

function assertAllowed(
  ctx: CoreActorContext,
  action: "view" | "create" | "edit",
  resource: "owner" | "property",
  id?: string
): void {
  const allowed = id
    ? authorize(ctx.authContext, action, {
        type: resource,
        organizationId: ctx.organizationId,
        id,
        ownerId: resource === "owner" ? id : undefined,
        propertyId: resource === "property" ? id : undefined
      })
    : authorizeCollection(ctx.authContext, action, resource);

  if (!allowed) {
    throw new CoreAuthorizationError();
  }
}

const agreementConfigKeys = managementAgreementRuleKeys;

/** Configuration permission cannot grant the underlying financial sources. */
export function canAccessManagementAgreementFinancialRules(ctx:CoreActorContext):boolean{
  return agreementConfigKeys.filter(key=>protectedFinancialRuleKey(key)).every(key=>financialRuleAccess(ctx.authContext,"view",new Date(),key));
}

function assertAgreementFinancialAllowed(ctx:CoreActorContext):void{
  if(!canAccessManagementAgreementFinancialRules(ctx))throw new CoreAuthorizationError();
}

async function currentAgreementFinancialAuthority(ctx:CoreActorContext,tx:Parameters<typeof recheckFinancialRuleAccess>[1],propertyId:string,write=false){
  const checks:CurrentAuthorityCheck[]=[{action:write?"edit":"view",resource:{type:"property",organizationId:ctx.organizationId,id:propertyId,propertyId}},...(write?["create","configure"]as const:["view"]as const).map(action=>({action,unconditional:true,resource:{type:"config_rule",organizationId:ctx.organizationId,id:"agreement:"+propertyId,propertyId,dataClass:"financial"as const}})),...agreementConfigKeys.filter(key=>key!==commissionConfigKey).flatMap(key=>financialRuleSourceChecks(ctx.organizationId,key))];
  await recheckFinancialRuleAccess(ctx,tx,commissionConfigKey,checks,new CoreAuthorizationError());
}

const propertyLifecycleTransitions: Record<PropertyLifecycleStatus, readonly PropertyLifecycleStatus[]> = {
  DRAFT: ["ONBOARDING"],
  ONBOARDING: ["ACTIVE"],
  ACTIVE: ["PAUSED"],
  PAUSED: ["ACTIVE", "OFFBOARDED"],
  OFFBOARDED: []
};

export type PropertyLifecycleRequirement = {
  key:
    | "ownership"
    | "operating_profile"
    | "onboarding_profile"
    | "photos"
    | "management_agreement";
  passed: boolean;
};

export function allowedPropertyLifecycleTransitions(
  status: PropertyLifecycleStatus
): readonly PropertyLifecycleStatus[] {
  return propertyLifecycleTransitions[status];
}

function assertConfigAllowed(
  ctx: CoreActorContext,
  action: "view" | "create" | "configure",
  propertyId: string
): void {
  const allowed = authorize(ctx.authContext, action, {
    type: "config_rule",
    organizationId: ctx.organizationId,
    id: `agreement:${propertyId}`,
    propertyId
  });

  if (!allowed) {
    throw new CoreAuthorizationError();
  }
}

async function auditMeta(deps: CoreServiceDeps): Promise<AuditMeta> {
  if (deps.requestId) {
    return {
      requestId: deps.requestId,
      ipAddress: deps.ipAddress ?? null
    };
  }

  const requestHeaders = await headers();

  return {
    requestId: requestHeaders.get("x-request-id") ?? crypto.randomUUID(),
    ipAddress: requestHeaders.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null
  };
}

function db(deps: CoreServiceDeps): TenantTransactionRunner {
  return deps.db ?? prisma;
}

export function parseOwnerInput(input: unknown) {
  return ownerInputSchema.safeParse(input);
}

export function parsePropertyInput(input: unknown) {
  return propertyInputSchema.safeParse(input);
}

export function parsePropertyOperatingProfileInput(input: unknown) {
  return propertyOperatingProfileInputSchema.safeParse(input);
}

export function parsePropertyOwnershipInput(input: unknown) {
  return propertyOwnershipInputSchema.safeParse(input);
}

export function parsePropertyLifecycleTransitionInput(input: unknown) {
  return propertyLifecycleTransitionInputSchema.safeParse(input);
}

export function parseBookingChannelInput(input: unknown) {
  return bookingChannelInputSchema.safeParse(input);
}

export function parseManagementAgreementInput(input: unknown) {
  return managementAgreementInputSchema.safeParse(input);
}

export function parseManagementAgreementAmendmentInput(input: unknown) {
  return managementAgreementAmendmentInputSchema.safeParse(input);
}

function latestRule(
  agreement: ManagementAgreementSummary,
  key: string
): ManagementAgreementRuleSummary | null {
  return (
    agreement.rules
      .filter((rule) => rule.key === key)
      .sort((left, right) => right.version - left.version)[0] ?? null
  );
}

function compactAgreementSummary(agreement: ManagementAgreementSummary): Record<string, unknown> {
  const commission = latestRule(agreement, commissionConfigKey);
  const payout = latestRule(agreement, "finance.payout_schedule");
  const notice = latestRule(agreement, agreementNoticeConfigKey);

  return {
    id: agreement.id,
    propertyId: agreement.propertyId,
    reference: agreement.reference,
    status: agreement.status,
    effectiveFrom: agreement.effectiveFrom,
    effectiveTo: agreement.effectiveTo,
    commission: commission?.value ?? null,
    payout: payout?.value ?? null,
    notice: notice?.value ?? null,
    ruleIds: agreement.rules.map((rule) => ({
      id: rule.id,
      key: rule.key,
      version: rule.version
    }))
  };
}

function compactBookingChannelSummary(channel: BookingChannelSummary): Record<string, unknown> {
  return {
    id: channel.id,
    propertyId: channel.propertyId,
    sourceKey: channel.sourceKey,
    displayName: channel.displayName,
    externalListingId: channel.externalListingId,
    listingUrl: channel.listingUrl,
    syncMode: channel.syncMode,
    importEnabled: channel.importEnabled,
    exportEnabled: channel.exportEnabled,
    maskedSyncEndpoint: channel.maskedSyncEndpoint,
    status: channel.status
  };
}

export type LifecycleAgreement = Pick<ManagementAgreementSummary, "status"> & {
  rules: readonly Pick<ManagementAgreementSummary["rules"][number], "key" | "lifecycle">[];
};

export function propertyLifecycleReadiness(
  property: PropertySummary,
  agreements: readonly LifecycleAgreement[]
): PropertyLifecycleRequirement[] {
  const shareTotal = property.owners.reduce((total, owner) => total + owner.shareBps, 0);
  const primaryOwners = property.owners.filter((owner) => owner.isPrimary).length;
  const activeAgreement = agreements.some(
    (agreement) =>
      agreement.status === "ACTIVE" &&
      agreementConfigKeys.every((key) =>
        agreement.rules.some((rule) => rule.key === key && rule.lifecycle === "ACTIVE")
      )
  );

  return [
    {
      key: "ownership",
      passed: property.owners.length > 0 && shareTotal === 10000 && primaryOwners === 1
    },
    {
      key: "operating_profile",
      passed: Boolean(property.operatingProfile)
    },
    {
      key: "onboarding_profile",
      passed: Boolean(property.onboardingProfile?.headline)
    },
    {
      key: "photos",
      passed: property.photoUrls.length > 0 || Boolean(property.onboardingProfile?.photoGallery.length)
    },
    {
      key: "management_agreement",
      passed: activeAgreement
    }
  ];
}

function assertLifecycleTransitionAllowed(
  property: PropertySummary,
  nextStatus: PropertyLifecycleStatus,
  agreements: readonly ManagementAgreementSummary[]
): void {
  const allowed = allowedPropertyLifecycleTransitions(property.status);

  if (!allowed.includes(nextStatus)) {
    throw new CoreValidationError(`Property cannot move from ${property.status} to ${nextStatus}`);
  }

  if (nextStatus === "ACTIVE") {
    const failed = propertyLifecycleReadiness(property, agreements).filter((requirement) => !requirement.passed);

    if (failed.length > 0) {
      throw new CoreValidationError(
        `Property is missing activation requirements: ${failed.map((requirement) => requirement.key).join(", ")}`
      );
    }
  }
}

const agreementRuleValues=managementAgreementConfigValues;

function validateAgreementRule(rule: { key: string; value: unknown }): void {
  if (rule.key === "finance.approval_thresholds") {
    approvalThresholdsConfigSchema.parse(rule.value);
  } else if (rule.key === "finance.expense_treatment") {
    expenseTreatmentConfigSchema.parse(rule.value);
  } else if (rule.key === "finance.payout_schedule") {
    payoutScheduleConfigSchema.parse(rule.value);
  }
}

export async function createOwner(
  ctx: CoreActorContext,
  input: OwnerInput,
  deps: CoreServiceDeps = {}
): Promise<OwnerSummary> {
  assertAllowed(ctx, "create", "owner");
  const meta = await auditMeta(deps);

  return withTenant(db(deps), ctx.organizationId, async (tx) => {
    const repository = new CoreRepository(tx, ctx.organizationId);
    const owner = await repository.createOwner(input, ctx.actorId);
    if (!authorize(ctx.authContext, "create", { type: "owner", organizationId: ctx.organizationId,
      id: owner.id, ownerId: owner.id })) throw new CoreAuthorizationError();

    await writeAuditEvent(tx, {
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      action: "owner.create",
      resourceType: "owner",
      resourceId: owner.id,
      ipAddress: meta.ipAddress,
      propertyScopeId: null,
      after: owner,
      reason: "S2 owner creation",
      requestId: meta.requestId,
      occurredAt: new Date()
    });

    return owner;
  });
}

// Discard grants for individual properties and other record types before checking
// an owner-wide destination. Cross-table identifiers can have the same value.
function payoutMethodAuthority(auth: AuthContext, ownerId: string): AuthContext {
  const coversOwner = (scope: Scope) => scopeType(scope) === "organization" ||
    (scopeType(scope) === "owner" && scopeId(scope) === ownerId);
  return {...auth, scopes: auth.scopes.filter(coversOwner),
    assignments: auth.assignments?.filter(grant => coversOwner(grant.scope))};
}

function payoutMethodChecks(organizationId: string, ownerId: string): CurrentAuthorityCheck[] {
  const owner = { organizationId, type: "owner", id: ownerId, ownerId };
  // An owner can use this method across properties. A single property's grant cannot create it.
  const finance = { organizationId, type: "financial_transaction", ownerId, dataClass: "financial" as const };
  return [
    {action: "view", resource: owner, unconditional: true},
    {action: "edit", resource: owner, unconditional: true},
    {action: "view", resource: finance, unconditional: true},
    {action: "create", resource: finance, unconditional: true}
  ];
}

export function canRegisterOwnerPayoutMethod(ctx: CoreActorContext, ownerId: string): boolean {
  try {
    const authContext = payoutMethodAuthority(ctx.authContext, ownerId);
    assertAccountAuthorization({...ctx,authContext}, authContext, new Date(),
      payoutMethodChecks(ctx.organizationId, ownerId), new CoreAuthorizationError());
    return true;
  } catch (error) {
    if (error instanceof CoreAuthorizationError) return false;
    throw error;
  }
}

export async function registerOwnerPayoutMethod(context: CoreActorContext, raw: unknown, deps: CoreServiceDeps = {}) {
  const parsed = registerPayoutMethodSchema.safeParse(raw);
  if (!parsed.success) throw new CoreValidationError();
  const {ownerId} = parsed.data;
  const ctx = {...context, authContext: payoutMethodAuthority(
    restoreAuthorizationCap(captureAuthorizationCap(context.authContext)), ownerId)};
  if (!canRegisterOwnerPayoutMethod(ctx, ownerId)) throw new CoreAuthorizationError();
  const checks = payoutMethodChecks(ctx.organizationId, ownerId);
  const meta = await auditMeta(deps);

  return withTenant(db(deps), ctx.organizationId, async tx => {
    const repository = new CoreRepository(tx, ctx.organizationId);
    const recheck = async () => {
      const stored = await authContextForAccountInTransaction(tx, ctx.organizationId, ctx.actorId);
      assertAccountAuthorization(ctx, payoutMethodAuthority(stored, ownerId), await repository.clock(),
        checks, new CoreAuthorizationError());
    };
    await recheck();
    await repository.lockOwnerIdentity(ownerId);
    await recheck();
    const result = await repository.registerPayoutMethod(parsed.data, ctx.actorId);
    if (!result) throw new CoreValidationError();
    if (!result.replay) {
      await writeAuditEvent(tx, {
        organizationId: ctx.organizationId, actorId: ctx.actorId,
        action: "owner.payout_method.registered", resourceType: "owner", resourceId: ownerId,
        after: { ownerId, payoutMethodId: result.id, isDefault: false },
        reason: "Registered a separately selectable owner payout destination", propertyScopeId: null,
        requestId: meta.requestId, ipAddress: meta.ipAddress, occurredAt: await repository.clock()
      });
    }
    await recheck();
    return result;
  });
}

async function readOwnerDirectory<T extends { id: string }>(
  ctx: CoreActorContext,
  deps: CoreServiceDeps,
  read: (repository: CoreRepository) => Promise<T[]>
): Promise<T[]> {
  assertAllowed(ctx, "view", "owner");

  return withTenant(db(deps), ctx.organizationId, async (tx) =>
    (await read(new CoreRepository(tx, ctx.organizationId))).filter((owner) =>
      authorize(ctx.authContext, "view", {
        type: "owner",
        organizationId: ctx.organizationId,
        id: owner.id,
        ownerId: owner.id
      })
    )
  );
}

export function listOwners(ctx: CoreActorContext, deps: CoreServiceDeps = {}): Promise<OwnerSummary[]> {
  return readOwnerDirectory(ctx, deps, (repository) => repository.listOwners());
}

export function listOwnerChoices(ctx: CoreActorContext, deps: CoreServiceDeps = {}) {
  return readOwnerDirectory(ctx, deps, (repository) => repository.listOwnerChoices());
}

export async function getOwner(
  ctx: CoreActorContext,
  ownerId: string,
  deps: CoreServiceDeps = {}
): Promise<OwnerSummary> {
  assertAllowed(ctx, "view", "owner", ownerId);

  const owner = await withTenant(db(deps), ctx.organizationId, async (tx) =>
    new CoreRepository(tx, ctx.organizationId).findOwner(ownerId)
  );

  if (!owner) {
    throw new CoreNotFoundError();
  }

  return owner;
}

export async function revokeOwnerRepresentative(ctx: CoreActorContext, ownerId: string, representativeId: string,
  deps: CoreServiceDeps = {}) {
  assertAllowed(ctx, "edit", "owner", ownerId);
  const meta = await auditMeta(deps);
  return withTenant(db(deps), ctx.organizationId, async tx => {
    const before = await new CoreRepository(tx, ctx.organizationId).revokeOwnerRepresentative(ownerId, representativeId);
    if (!before) throw new CoreNotFoundError();
    if (!before.changed) return;
    await writeAuditEvent(tx, {
      organizationId: ctx.organizationId, actorId: ctx.actorId, action: "owner.representative.revoke",
      resourceType: "owner", resourceId: ownerId, ipAddress: meta.ipAddress,
      before: { representativeId, status: before.status }, after: { representativeId, status: "REVOKED" },
      reason: "Owner representative delegation revoked", requestId: meta.requestId, occurredAt: new Date()
    });
  });
}

export async function createProperty(
  ctx: CoreActorContext,
  input: PropertyInput,
  deps: CoreServiceDeps = {}
): Promise<PropertySummary> {
  assertAllowed(ctx, "create", "property");
  const meta = await auditMeta(deps);

  return withTenant(db(deps), ctx.organizationId, async (tx) => {
    const repository = new CoreRepository(tx, ctx.organizationId);
    const owner = await repository.findOwner(input.ownerId);

    if (!owner) {
      throw new CoreNotFoundError("Owner does not exist in this tenant");
    }

    const property = await repository.createProperty(input, ctx.actorId);
    if (!authorize(ctx.authContext, "create", { type: "property", organizationId: ctx.organizationId,
      id: property.id, propertyId: property.id, ownerId: input.ownerId, city: property.cityId, region: property.regionId })) throw new CoreAuthorizationError();

    await writeAuditEvent(tx, {
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      action: "property.create",
      resourceType: "property",
      resourceId: property.id,
      ipAddress: meta.ipAddress,
      propertyScopeId: property.id,
      after: property,
      reason: "S2 property creation",
      requestId: meta.requestId,
      occurredAt: new Date()
    });

    return property;
  });
}

export async function listProperties(
  ctx: CoreActorContext,
  deps: CoreServiceDeps = {}
): Promise<PropertyDirectoryEntry[]> {
  assertAllowed(ctx, "view", "property");

  return withTenant(db(deps), ctx.organizationId, async (tx) =>
    (await new CoreRepository(tx, ctx.organizationId).listProperties()).filter((property) =>
      authorize(ctx.authContext, "view", {
        type: "property",
        organizationId: ctx.organizationId,
        id: property.id,
        propertyId: property.id,
        city: property.cityId,
        region: property.regionId
      })
    )
  );
}

export async function getProperty(
  ctx: CoreActorContext,
  propertyId: string,
  deps: CoreServiceDeps = {}
): Promise<PropertySummary> {
  assertAllowed(ctx, "view", "property", propertyId);

  const property = await withTenant(db(deps), ctx.organizationId, async (tx) =>
    new CoreRepository(tx, ctx.organizationId).findProperty(propertyId)
  );

  if (!property) {
    throw new CoreNotFoundError();
  }

  return property;
}

export async function transitionPropertyLifecycle(
  ctx: CoreActorContext,
  input: PropertyLifecycleTransitionInput,
  deps: CoreServiceDeps = {}
): Promise<PropertySummary> {
  assertAllowed(ctx, "edit", "property", input.propertyId);
  const meta = await auditMeta(deps);

  return withTenant(db(deps), ctx.organizationId, async (tx) => {
    const repository = new CoreRepository(tx, ctx.organizationId);
    const before = await repository.findProperty(input.propertyId);

    if (!before) {
      throw new CoreNotFoundError();
    }

    const agreements = await repository.listManagementAgreementsForProperty(input.propertyId, agreementConfigKeys);
    assertLifecycleTransitionAllowed(before, input.status, agreements);

    const property = await repository.updatePropertyStatus(input.propertyId, input.status);

    if (!property) {
      throw new CoreNotFoundError();
    }

    await writeAuditEvent(tx, {
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      action: "property.lifecycle.transition",
      resourceType: "property",
      resourceId: property.id,
      ipAddress: meta.ipAddress,
      propertyScopeId: property.id,
      before: {
        status: before.status
      },
      after: {
        status: property.status,
        readiness: propertyLifecycleReadiness(before, agreements)
      },
      reason: input.reason,
      requestId: meta.requestId,
      occurredAt: new Date()
    });

    return {
      ...property,
      lifecycleEvents: await repository.listPropertyLifecycleEvents(property.id)
    };
  });
}

export async function updatePropertyOnboardingHeadline(ctx: CoreActorContext, raw: unknown, deps: CoreServiceDeps = {}) {
  if (!ctx.authContext.permissions.has("property:edit")) throw new CoreAuthorizationError();
  const input = propertyOnboardingHeadlineUpdateSchema.parse(raw);
  const meta = await auditMeta(deps);

  await withTenant(db(deps), ctx.organizationId, async (tx) => {
    const repository = new CoreRepository(tx, ctx.organizationId);
    await repository.lockOnboardingProperty(input.propertyId);
    const property = await repository.findProperty(input.propertyId);
    if (!property) throw new CoreNotFoundError();

    const checks: CurrentAuthorityCheck[] = [{
      action: "edit",
      resource: {
        type: "property",
        organizationId: ctx.organizationId,
        id: property.id,
        propertyId: property.id,
        city: property.cityId ?? undefined,
        region: property.regionId ?? undefined,
        status: property.status,
        occurredAt: property.createdAt
      }
    }];
    const checkAccess = async () => recheckAccountAuthorization(ctx, tx, await repository.clock(), checks, new CoreAuthorizationError());
    await checkAccess();
    const before = property.onboardingProfile?.headline ?? null;
    if (before === input.headline) return;

    await repository.updatePropertyOnboardingHeadline(property.id, input.headline, ctx.actorId);
    await writeAuditEvent(tx, {
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      action: "property.onboarding_headline.update",
      resourceType: "property",
      resourceId: property.id,
      ipAddress: meta.ipAddress,
      propertyScopeId: property.id,
      before: { headline: before },
      after: { headline: input.headline },
      reason: input.reason,
      requestId: meta.requestId,
      occurredAt: await repository.clock()
    });
    await checkAccess();
  });
}

export class PropertyHouseRulesConflictError extends Error {
  constructor() { super("property_house_rules_changed"); }
}

export async function updatePropertyHouseRules(ctx: CoreActorContext, raw: unknown, deps: CoreServiceDeps = {}) {
  if (ctx.organizationId !== ctx.authContext.organizationId || ctx.actorId !== ctx.authContext.userAccountId ||
      !ctx.authContext.permissions.has("property:edit")) throw new CoreAuthorizationError();
  const input = propertyHouseRulesUpdateSchema.parse(raw);
  const meta = await auditMeta(deps);

  return withTenant(db(deps), ctx.organizationId, async tx => {
    const repository = new CoreRepository(tx, ctx.organizationId);
    await repository.lockOnboardingProperty(input.propertyId);
    const property = await repository.findProperty(input.propertyId);
    if (!property) throw new CoreNotFoundError();
    const checks: CurrentAuthorityCheck[] = [{ action: "edit", resource: {
      type: "property", organizationId: ctx.organizationId, id: property.id, propertyId: property.id,
      city: property.cityId ?? undefined, region: property.regionId ?? undefined, status: property.status, occurredAt: property.createdAt
    } }];
    const checkAccess = async () => recheckAccountAuthorization(ctx, tx, await repository.clock(), checks, new CoreAuthorizationError());
    await checkAccess();
    const original = property.onboardingProfile?.houseRules ?? [];
    if (JSON.stringify(original) !== JSON.stringify(input.expectedRules)) throw new PropertyHouseRulesConflictError();
    if (JSON.stringify(original) === JSON.stringify(input.rules)) return;
    await repository.updatePropertyHouseRules(property.id, input.rules, ctx.actorId);
    await writeAuditEvent(tx, {
      organizationId: ctx.organizationId, actorId: ctx.actorId, action: "property.house_rules.update", resourceType: "property",
      resourceId: property.id, propertyScopeId: property.id, before: { houseRules: original }, after: { houseRules: input.rules },
      reason: input.reason, requestId: meta.requestId, ipAddress: meta.ipAddress, occurredAt: await repository.clock()
    });
    await checkAccess();
  });
}

export async function upsertPropertyBookingChannel(
  ctx: CoreActorContext,
  input: BookingChannelInput,
  deps: CoreServiceDeps = {}
): Promise<BookingChannelSummary> {
  if(ctx.organizationId!==ctx.authContext.organizationId||ctx.actorId!==ctx.authContext.userAccountId||!ctx.authContext.permissions.has("property:edit"))throw new CoreAuthorizationError();
  const meta = await auditMeta(deps);

  return withTenant(db(deps), ctx.organizationId, async (tx) => {
    const repository = new CoreRepository(tx, ctx.organizationId);
    const check=async()=>{
      const[property]=await repository.onboardingPropertyHeads([input.propertyId]);if(!property)throw new CoreNotFoundError();
      const stored=await authContextForAccountInTransaction(tx,ctx.organizationId,ctx.actorId),now=await repository.clock();
      assertAccountAuthorization(ctx,stored,now,[{action:"edit",resource:{type:"property",organizationId:ctx.organizationId,id:property.id,propertyId:property.id,city:property.cityId??undefined,region:property.regionId??undefined,status:property.status,occurredAt:property.createdAt}}],new CoreAuthorizationError());
    };
    await check();
    await repository.lockOnboardingProperty(input.propertyId);
    await check();
    const before = await repository.findBookingChannel(input.propertyId, input.sourceKey);
    const channel = await repository.upsertBookingChannel(input, ctx.actorId);

    if (!channel) {
      throw new CoreNotFoundError();
    }

    await writeAuditEvent(tx, {
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      action: "property.booking_channel.upsert",
      resourceType: "booking_channel",
      resourceId: channel.id,
      ipAddress: meta.ipAddress,
      propertyScopeId: input.propertyId,
      before: before ? compactBookingChannelSummary(before) : null,
      after: compactBookingChannelSummary(channel),
      reason: `F-ORG-10 ${input.sourceKey} booking channel configuration`,
      requestId: meta.requestId,
      occurredAt: new Date()
    });

    await check();
    return channel;
  });
}

export async function listPropertyManagementAgreements(
  ctx: CoreActorContext,
  propertyId: string,
  deps: CoreServiceDeps = {}
): Promise<ManagementAgreementSummary[]> {
  assertAllowed(ctx, "view", "property", propertyId);
  assertConfigAllowed(ctx, "view", propertyId);
  assertAgreementFinancialAllowed(ctx);

  return withTenant(db(deps), ctx.organizationId, async (tx) => {
    await currentAgreementFinancialAuthority(ctx,tx,propertyId);
    const repository = new CoreRepository(tx, ctx.organizationId);
    const property = await repository.findProperty(propertyId);

    if (!property) {
      throw new CoreNotFoundError();
    }

    const agreements=await repository.listManagementAgreementsForProperty(propertyId, agreementConfigKeys);
    await writeAuditEvent(tx,{organizationId:ctx.organizationId,actorId:ctx.actorId,action:"owner_agreement.read",resourceType:"property",resourceId:propertyId,propertyScopeId:propertyId,after:{count:agreements.length,rules:agreementConfigKeys.map(key=>({key}))},requestId:deps.requestId??crypto.randomUUID(),occurredAt:new Date()});
    await currentAgreementFinancialAuthority(ctx,tx,propertyId);
    return agreements;
  });
}

export async function createManagementAgreement(
  ctx: CoreActorContext,
  input: ManagementAgreementInput,
  deps: CoreServiceDeps = {}
): Promise<ManagementAgreementSummary> {
  assertAllowed(ctx, "edit", "property", input.propertyId);
  assertConfigAllowed(ctx, "create", input.propertyId);
  assertConfigAllowed(ctx, "configure", input.propertyId);
  assertAgreementFinancialAllowed(ctx);
  const meta = await auditMeta(deps);

  return withTenant(db(deps), ctx.organizationId, async (tx) => {
    await currentAgreementFinancialAuthority(ctx,tx,input.propertyId,true);
    const repository = new CoreRepository(tx, ctx.organizationId);
    const property = await repository.findProperty(input.propertyId);

    if (!property) {
      throw new CoreNotFoundError();
    }

    const agreement = await repository.createManagementAgreement(input, ctx.actorId);
    const configRepository = new ConfigRuleRepository(tx, ctx.organizationId);

    for (const rule of agreementRuleValues(input)) {
      validateAgreementRule(rule);

      await configRepository.createVersion({
        key: rule.key,
        scopeType: "agreement",
        scopeId: agreement.id,
        value: rule.value,
        effectiveFrom: input.effectiveFrom,
        effectiveTo: input.effectiveTo,
        lifecycle: input.status === "DRAFT" ? "DRAFT" : input.status === "ENDED" ? "RETIRED" : "ACTIVE",
        createdBy: ctx.actorId,
        reason: input.reason
      });
    }

    const created = (await repository.listManagementAgreementsForProperty(input.propertyId, agreementConfigKeys)).find(
      (candidate) => candidate.id === agreement.id
    );

    if (!created) {
      throw new CoreNotFoundError("Management agreement was not created");
    }

    await writeAuditEvent(tx, {
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      action: "owner_agreement.changed",
      resourceType: "property",
      resourceId: property.id,
      ipAddress: meta.ipAddress,
      propertyScopeId: property.id,
      after: compactAgreementSummary(created),
      reason: input.reason,
      requestId: meta.requestId,
      occurredAt: new Date()
    });

    await currentAgreementFinancialAuthority(ctx,tx,input.propertyId,true);
    return created;
  });
}

export async function amendManagementAgreement(
  ctx: CoreActorContext,
  input: ManagementAgreementAmendmentInput,
  deps: CoreServiceDeps = {}
): Promise<ManagementAgreementSummary> {
  assertAllowed(ctx, "edit", "property", input.propertyId);
  assertConfigAllowed(ctx, "create", input.propertyId);
  assertConfigAllowed(ctx, "configure", input.propertyId);
  assertAgreementFinancialAllowed(ctx);
  const meta = await auditMeta(deps);

  return withTenant(db(deps), ctx.organizationId, async (tx) => {
    await currentAgreementFinancialAuthority(ctx,tx,input.propertyId,true);
    const repository = new CoreRepository(tx, ctx.organizationId);
    const before = await repository.findManagementAgreement(input.agreementId, agreementConfigKeys);

    if (!before || before.propertyId !== input.propertyId) {
      throw new CoreNotFoundError();
    }

    const configRepository = new ConfigRuleRepository(tx, ctx.organizationId);

    for (const rule of agreementRuleValues(input)) {
      validateAgreementRule(rule);

      await configRepository.createVersion({
        key: rule.key,
        scopeType: "agreement",
        scopeId: before.id,
        value: rule.value,
        effectiveFrom: input.effectiveFrom,
        effectiveTo: input.effectiveTo,
        lifecycle: "ACTIVE",
        createdBy: ctx.actorId,
        reason: input.reason
      });
    }

    const after = await repository.findManagementAgreement(input.agreementId, agreementConfigKeys);

    if (!after) {
      throw new CoreNotFoundError("Management agreement amendment was not created");
    }

    await writeAuditEvent(tx, {
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      action: "owner_agreement.changed",
      resourceType: "property",
      resourceId: after.propertyId,
      ipAddress: meta.ipAddress,
      propertyScopeId: after.propertyId,
      before: compactAgreementSummary(before),
      after: compactAgreementSummary(after),
      reason: input.reason,
      requestId: meta.requestId,
      occurredAt: new Date()
    });

    await currentAgreementFinancialAuthority(ctx,tx,input.propertyId,true);
    return after;
  });
}

export async function updatePropertyOwnership(
  ctx: CoreActorContext,
  input: PropertyOwnershipInput,
  deps: CoreServiceDeps = {}
): Promise<PropertySummary> {
  assertAllowed(ctx, "edit", "property", input.propertyId);
  if (!authorize(ctx.authContext, "edit", { type: "financial_transaction", organizationId: ctx.organizationId,
    propertyId: input.propertyId, dataClass: "financial" })) throw new CoreAuthorizationError();
  const parsed = propertyOwnershipInputSchema.safeParse(input);
  if (!parsed.success) throw new CoreValidationError();
  const ownershipInput = parsed.data;
  const meta = await auditMeta(deps);

  return withTenant(db(deps), ctx.organizationId, async (tx) => {
    const repository = new CoreRepository(tx, ctx.organizationId);
    const before = await repository.findProperty(input.propertyId);

    if (!before) {
      throw new CoreNotFoundError();
    }

    const property = await repository.replacePropertyOwnership(ownershipInput, ctx.actorId);

    if (!property) {
      throw new CoreNotFoundError();
    }

    await writeAuditEvent(tx, {
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      action: "property.ownership.update",
      resourceType: "property",
      resourceId: property.id,
      ipAddress: meta.ipAddress,
      propertyScopeId: property.id,
      before: {
        owners: before.owners
      },
      after: {
        owners: property.owners
      },
      reason: ownershipInput.reason,
      requestId: meta.requestId,
      occurredAt: new Date()
    });

    return property;
  });
}

export async function updatePropertyOperatingProfile(
  ctx: CoreActorContext,
  propertyId: string,
  input: PropertyOperatingProfileInput,
  deps: CoreServiceDeps = {}
): Promise<PropertySummary> {
  assertAllowed(ctx, "edit", "property", propertyId);
  const meta = await auditMeta(deps);

  return withTenant(db(deps), ctx.organizationId, async (tx) => {
    const repository = new CoreRepository(tx, ctx.organizationId);
    const before = await repository.findProperty(propertyId);

    if (!before) {
      throw new CoreNotFoundError();
    }

    const property = await repository.replacePropertyOperatingProfile(propertyId, input, ctx.actorId);

    if (!property) {
      throw new CoreNotFoundError();
    }

    await writeAuditEvent(tx, {
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      action: "property.operating_profile.update",
      resourceType: "property",
      resourceId: property.id,
      ipAddress: meta.ipAddress,
      propertyScopeId: property.id,
      before: {
        operatingProfile: before.operatingProfile
      },
      after: {
        operatingProfile: property.operatingProfile
      },
      reason: "F-ORG-06 property operating profile update",
      requestId: meta.requestId,
      occurredAt: new Date()
    });

    return property;
  });
}
