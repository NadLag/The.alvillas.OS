import { supplierPriceListSupplierId } from "@/platform/config/supplier-price-list-policy";
import {configRuleKeyInputSchema} from "@/platform/config/key-contract";
import {protectedLaundryPricingKey} from "@/platform/config/laundry-pricing-policy";
import { headers } from "next/headers";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { utcEffectiveDateSchema } from "@/platform/time/utc-effective-date";
import {
  ConfigRuleRepository,
  type ConfigPropertyScopeOption,
  type ConfigRuleLifecycle,
  type ConfigRuleRecord,
  type ResolvedConfigRule
} from "@/platform/config/config-rule-repository";
import {
  configRuleSchemas,
  parseConfigRuleValue,
  schemaForConfigKey
} from "@/platform/config/rule-registry";
import { writeAuditEvent } from "@/platform/audit/audit-writer";
import { authorize, authorizeCollection,type Resource } from "@/platform/authz/authorize";
import {recheckAccountAuthorization} from "@/platform/authz/current-authority";
import {configurationPropertyHead,configurationSourceClock} from "@/platform/config/property-source";
import { present } from "@/platform/authz/present";
import { prisma } from "@/platform/db/client";
import { withTenant,type TenantTransaction,type TenantTransactionRunner } from "@/platform/db/tenant";
import type { ConfigActorContext } from "@/modules/config/application/config-access";
import { NotificationRepository } from "@/platform/notifications/notification-repository";
import { notificationRoutingSchema } from "@/platform/notifications/notification-routing";
import {authContextForAccountInTransaction} from "@/platform/authz/account-context";
import {authorizeUnconditionalSource} from "@/platform/authz/organization-authority";
import {protectedFinancialRuleKey as protectedFinancialRecurrenceKey,financialRuleAccess as recurringExpenseRuleFinancialAccess,recheckFinancialRuleAccess as recheckRecurringExpenseRuleAccess,recurringPayoutDraftPolicyKey} from "@/platform/config/financial-rule-authority";
import { protectGuestHubPropertyInformation } from "@/platform/config/guest-hub-property-information-encryption";
import { guestHubPropertyInformationKey, guestHubPropertyInformationSchema } from "@/platform/config/guest-hub-property-information";

export class ConfigAuthorizationError extends Error {
  constructor(message = "Configuration action is not authorized") {
    super(message);
    this.name = "ConfigAuthorizationError";
  }
}

export class ConfigNotFoundError extends Error {
  constructor(message = "Configuration rule was not found") {
    super(message);
    this.name = "ConfigNotFoundError";
  }
}

export class ConfigValidationError extends Error {
  constructor(message = "Configuration rule is invalid") {
    super(message);
    this.name = "ConfigValidationError";
  }
}

type ConfigServiceDeps = {
  db?: TenantTransactionRunner;
  requestId?: string;
  ipAddress?: string | null;
  ownerId?:string;
  env?: NodeJS.ProcessEnv;
};
type ConfigSourceScope=Pick<Resource,"propertyId"|"ownerId"|"city"|"region"|"dataClass">;

type AuditMeta = {
  requestId: string;
  ipAddress: string | null;
};

const uuidSchema = z.string().uuid();
export const configEffectiveDateSchema = utcEffectiveDateSchema;

export const configRuleInputSchema = z.object({
  key: configRuleKeyInputSchema,
  customFeatureFlagKey: z.string().trim().max(120).optional(),
  scopeType: z.enum(["organization", "property"]),
  scopeId: z.string().trim().optional(),
  lifecycle: z.enum(["DRAFT", "ACTIVE"]).default("ACTIVE"),
  valueJson: z.string().trim().min(2),
  effectiveFrom: configEffectiveDateSchema,
  effectiveTo: configEffectiveDateSchema.optional(),
  reason: z.string().trim().min(6).max(500)
});

export const configRuleLifecycleActionSchema = z.object({
  ruleId: uuidSchema,
  effectiveFrom: configEffectiveDateSchema,
  reason: z.string().trim().min(6).max(500)
});

export type ConfigRuleInput = z.infer<typeof configRuleInputSchema>;
export type ConfigRuleLifecycleActionInput = z.infer<typeof configRuleLifecycleActionSchema>;

export type ConfigRuleView = {
  id: string;
  key: string;
  scopeType: string;
  scopeId: string | null;
  scopeLabel: string;
  version: number;
  lifecycle: ConfigRuleLifecycle;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  createdAt: Date | null;
  reason: string;
  valueJson: string;
  changedPaths: string[];
};

export type ConfigPreview = {
  key: string;
  asOf: Date;
  resolved: ConfigRuleView | null;
};

export type ConfigAdminModel = {
  rules: ConfigRuleView[];
  properties: ConfigPropertyScopeOption[];
  preview: ConfigPreview | null;
  catalogKeys: string[];
  pagination: { next: string | null; previous: string | null };
};

export const configAdminPageSize = 50;
const configBrowseSchema = z.object({
  ruleKey: z.string().trim().min(1).max(160).optional(),
  ruleScopeType: z.enum(["organization", "property"]).optional(), ruleScopeId: uuidSchema.optional(),
  after: uuidSchema.optional(), before: uuidSchema.optional()
}).refine(value => !(value.after && value.before) && (!value.ruleScopeId || value.ruleScopeType === "property"));

function db(deps: ConfigServiceDeps): TenantTransactionRunner {
  return deps.db ?? prisma;
}

function assertCollectionAllowed(ctx: ConfigActorContext, action: "view" | "create" | "configure"): void {
  if (!authorizeCollection(ctx.authContext, action, "config_rule")) {
    throw new ConfigAuthorizationError();
  }
}

function assertRuleAllowed(
  ctx: ConfigActorContext,
  action: "view" | "create" | "configure",
  rule?: Pick<ConfigRuleRecord, "id" | "scopeType" | "scopeId"> & { key?: string },
  source:ConfigSourceScope={}
): void {
  const allowed = rule
    ? authorize(ctx.authContext, action, {
        type: "config_rule",
        organizationId: ctx.organizationId,
        id: rule.id,
        propertyId: rule.scopeType === "property" ? rule.scopeId : undefined,...source
      })
    : authorizeCollection(ctx.authContext, action, "config_rule");

  if (!allowed || (rule && !hasRuleFinancialAccess(ctx, rule.key, rule.scopeType, rule.scopeId,source))) {
    throw new ConfigAuthorizationError();
  }
}

function hasRuleFinancialAccess(
  ctx: ConfigActorContext,
  key: string | undefined,
  scopeType: string,
  scopeId: string | null,
  source:ConfigSourceScope={}
): boolean {
  // Assignment compensation is changed only through the immutable Team workflow.
  if (scopeType === "role_assignment") return false;
  if(key===recurringPayoutDraftPolicyKey&&scopeType!=="organization")return false;
  if(protectedFinancialRecurrenceKey(key))return recurringExpenseRuleFinancialAccess(ctx.authContext,"view",new Date(),key);
  if (key === "staff.compensation") return authorizeUnconditionalSource(ctx.authContext, "view", {
    type: "staff_compensation", organizationId: ctx.organizationId,
    propertyId: scopeType === "property" ? scopeId : undefined
  }, new Date());
  return key !== "services.pricing" || authorizeUnconditionalSource(ctx.authContext, "view", {
    type: "financial_transaction",
    organizationId: ctx.organizationId,
    propertyId: scopeType === "property" ? scopeId : undefined,...source
  }, new Date());
}

/** Canonical template rules carry their actual Property/Owner context through each current-authority check. */
async function propertyTemplateRuleWriteAuthority(ctx:ConfigActorContext,tx:TenantTransaction,key:string,scope:{scopeType:string;scopeId:string|null},action:"create"|"configure",ownerId?:string):Promise<ConfigSourceScope>{
 const laundryPricing = protectedLaundryPricingKey(key);
 if(!["services.pricing","inventory.minimums","ops.workflows","ops.reservation_task_templates","ops.checklists","ops.mid_stay_threshold",guestHubPropertyInformationKey].includes(key)&&!laundryPricing)return{};
 let source:ConfigSourceScope={dataClass:key==="services.pricing"||laundryPricing?"financial":"operational"};
 if(scope.scopeType==="property"){
  if(!scope.scopeId||ownerId&&!uuidSchema.safeParse(ownerId).success)throw new ConfigAuthorizationError();const property=await configurationPropertyHead(tx,ctx.organizationId,scope.scopeId);
  if(!property||ownerId&&!property.ownership.some(row=>row.ownerId===ownerId))throw new ConfigAuthorizationError();source={...source,propertyId:property.id,ownerId,city:property.cityId,region:property.regionId};
 }
 await recheckAccountAuthorization(ctx,tx,await configurationSourceClock(tx,ctx.organizationId),[{action,resource:{...source,type:"config_rule",organizationId:ctx.organizationId,id:key}},...key==="services.pricing"?[{action:"view"as const,unconditional:true,resource:{...source,type:"financial_transaction",organizationId:ctx.organizationId}}]:[]],new ConfigAuthorizationError());return source;
}

async function auditMeta(deps: ConfigServiceDeps): Promise<AuditMeta> {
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

function parseJsonObject(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch (error) {
    const validationError = new ConfigValidationError("Config rule value must be valid JSON");
    validationError.cause = error;
    throw validationError;
  }
}

function assertValidRuleValue(key: string, value: unknown): void {
  try {
    parseConfigRuleValue(key, value);
  } catch (error) {
    const validationError = new ConfigValidationError("Config rule value failed schema validation");
    validationError.cause = error;
    throw validationError;
  }
}

function normalizeKey(input: ConfigRuleInput): string {
  if (input.key === "feature_flag") {
    const suffix = input.customFeatureFlagKey?.trim();
    if (!suffix) {
      throw new ConfigValidationError("Feature flag key is required");
    }

    return `feature_flag.${suffix}`;
  }

  return input.key;
}

function normalizeScope(input: ConfigRuleInput): { scopeType: string; scopeId: string | null } {
  if (input.scopeType === "organization") {
    return { scopeType: "organization", scopeId: null };
  }

  if (!input.scopeId || !uuidSchema.safeParse(input.scopeId).success) {
    throw new ConfigValidationError("Property scope is required");
  }

  return { scopeType: "property", scopeId: input.scopeId };
}

function jsonString(value: Prisma.JsonValue): string {
  return JSON.stringify(value, null, 2);
}

function valueRecord(value: Prisma.JsonValue): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function changedPaths(current: Prisma.JsonValue, previous: Prisma.JsonValue | null): string[] {
  if (!previous) {
    return [];
  }

  const currentRecord = valueRecord(current);
  const previousRecord = valueRecord(previous);
  const keys = [...new Set([...Object.keys(currentRecord), ...Object.keys(previousRecord)])].sort();

  return keys.filter(
    (key) => JSON.stringify(currentRecord[key]) !== JSON.stringify(previousRecord[key])
  );
}

function scopeLabel(
  rule: Pick<ConfigRuleRecord, "scopeType" | "scopeId">,
  properties: readonly ConfigPropertyScopeOption[]
): string {
  if (rule.scopeType === "organization") {
    return "organization";
  }

  const property = properties.find((option) => option.id === rule.scopeId);
  return property ? `${property.name} - ${property.city}` : `${rule.scopeType}:${rule.scopeId ?? ""}`;
}

function toView(
  rule: ConfigRuleRecord,
  properties: readonly ConfigPropertyScopeOption[],
  previous: ConfigRuleRecord | null,
  ctx: ConfigActorContext
): ConfigRuleView {
  const data = {
    id: rule.id,
    key: rule.key,
    scopeType: rule.scopeType,
    scopeId: rule.scopeId,
    scopeLabel: scopeLabel(rule, properties),
    version: rule.version,
    lifecycle: rule.lifecycle,
    effectiveFrom: rule.effectiveFrom,
    effectiveTo: rule.effectiveTo,
    createdAt: rule.createdAt ?? null,
    reason: rule.reason,
    valueJson: jsonString(rule.value),
    changedPaths: changedPaths(rule.value, previous?.value ?? null)
  };
  const financial = protectedFinancialRecurrenceKey(rule.key) || rule.key === "services.pricing" || rule.key === "staff.compensation";
  return present({ ...ctx.authContext, visibleDataClasses: new Set(hasRuleFinancialAccess(ctx, rule.key, rule.scopeType, rule.scopeId) ? ["financial"] : []) }, "view",
    { type: "config_rule", organizationId: ctx.organizationId, id: rule.id, propertyId: rule.scopeType === "property" ? rule.scopeId : undefined, data },
    financial ? { valueJson: { dataClass: "financial" }, reason: { dataClass: "financial" }, changedPaths: { dataClass: "financial" } } : {}) as ConfigRuleView;
}

function resolvedToRecord(rule: ResolvedConfigRule): ConfigRuleRecord {
  return {
    id: rule.id,
    key: rule.key,
    scopeType: rule.scopeType,
    scopeId: rule.scopeId,
    value: rule.value,
    effectiveFrom: rule.effectiveFrom,
    effectiveTo: rule.effectiveTo,
    version: rule.version,
    lifecycle: rule.lifecycle,
    createdBy: rule.createdBy,
    reason: rule.reason,
    createdAt: rule.createdAt
  };
}

export function parseConfigRuleInput(input: unknown) {
  return configRuleInputSchema.safeParse(input);
}

export function parseConfigLifecycleActionInput(input: unknown) {
  return configRuleLifecycleActionSchema.safeParse(input);
}

export async function getConfigAdminModel(
  ctx: ConfigActorContext,
  input: {
    previewKey?: string;
    previewScopeType?: string;
    previewScopeId?: string | null;
    previewAsOf?: Date;
    ruleKey?: string; ruleScopeType?: string; ruleScopeId?: string; after?: string; before?: string;
  } = {},
  deps: ConfigServiceDeps = {}
): Promise<ConfigAdminModel> {
  assertCollectionAllowed(ctx, "view");
  if (ctx.actorId !== ctx.authContext.userAccountId || ctx.personId !== ctx.authContext.personId || ctx.organizationId !== ctx.authContext.organizationId)
    throw new ConfigAuthorizationError();
  const parsed = configBrowseSchema.safeParse({ ruleKey: input.ruleKey || undefined, ruleScopeType: input.ruleScopeType || undefined,
    ruleScopeId: input.ruleScopeId || undefined, after: input.after || undefined, before: input.before || undefined });
  if (!parsed.success) throw new ConfigValidationError();
  const browse = parsed.data;

  return withTenant(db(deps), ctx.organizationId, async (tx) => {
    const repository = new ConfigRuleRepository(tx, ctx.organizationId);
    const freshContext={...ctx,authContext:await authContextForAccountInTransaction(tx,ctx.organizationId,ctx.actorId)};
    const canView = (rule: Pick<ConfigRuleRecord, "id" | "key" | "scopeType" | "scopeId">) =>
      authorize(ctx.authContext, "view", {
        type: "config_rule",
        organizationId: ctx.organizationId,
        id: rule.id,
        propertyId: rule.scopeType === "property" ? rule.scopeId : undefined
      }) && hasRuleFinancialAccess(ctx, rule.key, rule.scopeType, rule.scopeId)&&
      authorize(freshContext.authContext,"view",{type:"config_rule",organizationId:ctx.organizationId,id:rule.id,propertyId:rule.scopeType==="property"?rule.scopeId:undefined})&&hasRuleFinancialAccess(freshContext,rule.key,rule.scopeType,rule.scopeId);
    const filter = { key: browse.ruleKey, scopeType: browse.ruleScopeType,
      scopeId: browse.ruleScopeType === "organization" ? null : browse.ruleScopeId, excludeScopeTypes: ["role_assignment"] };
    const matches = (rule: ConfigRuleRecord) => (!filter.key || rule.key === filter.key) && (!filter.scopeType || rule.scopeType === filter.scopeType) &&
      (filter.scopeId === undefined || rule.scopeId === filter.scopeId);
    const cursor = browse.before ?? browse.after;
    if (cursor) {
      const boundary = await repository.findById(cursor);
      if (!boundary || !matches(boundary) || !canView(boundary)) throw new ConfigValidationError();
    }
    let position = cursor; const permitted: ConfigRuleRecord[] = [];
    while (permitted.length <= configAdminPageSize) {
      const batch = await repository.list({ ...filter, take: 100, ...(browse.before ? { before: position } : { after: position }) });
      for (const rule of batch) if (canView(rule)) permitted.push(rule);
      if (batch.length < 100) break;
      position = batch.at(-1)!.id;
    }
    const more = permitted.length > configAdminPageSize;
    const visibleRules = permitted.slice(0, configAdminPageSize); if (browse.before) visibleRules.reverse();
    const predecessors = await repository.previousVersions(visibleRules);
    const properties = (await repository.listPropertyScopeOptions()).filter(property => authorize(ctx.authContext, "view", {
      type: "config_rule", organizationId: ctx.organizationId, propertyId: property.id
    }));
    if (input.previewKey) {
      const scopeType = input.previewScopeType === "property" ? "property" : "organization";
      const scopeId = scopeType === "property" ? input.previewScopeId ?? null : null;
      if (scopeType === "property" && !uuidSchema.safeParse(scopeId).success) {
        throw new ConfigValidationError();
      }
      assertRuleAllowed(ctx, "view", { id: input.previewKey, key: input.previewKey, scopeType, scopeId });
      await recheckRecurringExpenseRuleAccess(ctx,tx,input.previewKey,[{action:"view",resource:{type:"config_rule",organizationId:ctx.organizationId,id:input.previewKey,propertyId:scopeType==="property"?scopeId:undefined}}],new ConfigAuthorizationError());
    }
    const preview =
      input.previewKey && schemaForConfigKey(input.previewKey)
        ? await previewRule(repository, canView, properties, input, freshContext)
        : null;

    const protectedRules=[...visibleRules,...visibleRules.flatMap(rule=>{const previous=predecessors.get(rule.id);return previous&&canView(previous)?[previous]:[]}),...(preview?.resolved?[preview.resolved]:[])].filter(rule=>protectedFinancialRecurrenceKey(rule.key));
    for(const key of new Set(protectedRules.map(rule=>rule.key)))await recheckRecurringExpenseRuleAccess(ctx,tx,key,protectedRules.filter(rule=>rule.key===key).map(rule=>({action:"view",resource:{type:"config_rule",organizationId:ctx.organizationId,id:rule.id,propertyId:rule.scopeType==="property"?rule.scopeId:undefined}})),new ConfigAuthorizationError());
    freshContext.authContext=await authContextForAccountInTransaction(tx,ctx.organizationId,ctx.actorId);
    assertCollectionAllowed(freshContext,"view");
    if([...visibleRules,...(preview?.resolved?[preview.resolved]:[])].some(rule=>!canView(rule)))throw new ConfigAuthorizationError();
    return {
      rules: visibleRules.map(rule => { const previous = predecessors.get(rule.id); return toView(rule, properties, previous && canView(previous) ? previous : null, freshContext); }),
      properties,
      preview,
      catalogKeys: [...new Set([...Object.keys(configRuleSchemas), ...visibleRules.map(rule => rule.key),
        ...(input.previewKey && schemaForConfigKey(input.previewKey) ? [input.previewKey] : []),
        ...(browse.ruleKey && schemaForConfigKey(browse.ruleKey) ? [browse.ruleKey] : [])])].filter(key=>key!==recurringPayoutDraftPolicyKey ||
          [ctx,freshContext].every(context=>hasRuleFinancialAccess(context,key,"organization",null))).sort(),
      pagination: { next: (browse.before ? Boolean(cursor) : more) ? visibleRules.at(-1)?.id ?? null : null,
        previous: (browse.before ? more : Boolean(cursor)) ? visibleRules[0]?.id ?? null : null }
    };
  });
}

async function previewRule(
  repository: ConfigRuleRepository,
  canView: (rule: ConfigRuleRecord) => boolean,
  properties: readonly ConfigPropertyScopeOption[],
  input: {
    previewKey?: string;
    previewScopeType?: string;
    previewScopeId?: string | null;
    previewAsOf?: Date;
  },
  ctx: ConfigActorContext
): Promise<ConfigPreview> {
  const key = input.previewKey ?? "";
  const scopeType = input.previewScopeType === "property" ? "property" : "organization";
  const scopeId = scopeType === "property" ? input.previewScopeId ?? null : null;
  const asOf = input.previewAsOf ?? new Date();
  const resolved = await repository.resolve({
    key,
    asOf,
    scopes:
      scopeType === "property" && scopeId
        ? [
            { scopeType: "property", scopeId },
            { scopeType: "organization", scopeId: null }
          ]
        : [{ scopeType: "organization", scopeId: null }]
  });

  const previous = resolved ? (await repository.previousVersions([resolvedToRecord(resolved)])).get(resolved.id) : undefined;
  return {
    key,
    asOf,
    resolved: resolved&&canView(resolvedToRecord(resolved))
      ? toView(resolvedToRecord(resolved), properties, previous && canView(previous) ? previous : null, ctx)
      : null
  };
}

export async function createConfigRuleVersion(
  ctx: ConfigActorContext,
  input: ConfigRuleInput,
  deps: ConfigServiceDeps = {}
): Promise<ConfigRuleRecord> {
  assertCollectionAllowed(ctx, input.lifecycle === "DRAFT" ? "create" : "configure");
  const meta = await auditMeta(deps);
  const key = normalizeKey(input);
  if (supplierPriceListSupplierId(key)) throw new ConfigAuthorizationError();
  const scope = normalizeScope(input);
  const rawValue = parseJsonObject(input.valueJson);
  const privateGuestInformation = key === guestHubPropertyInformationKey;
  const propertyId = privateGuestInformation && scope.scopeType === "property" ? scope.scopeId : null;
  if (privateGuestInformation) {
    if (!propertyId || !guestHubPropertyInformationSchema.safeParse(rawValue).success) {
      throw new ConfigValidationError("Guest information requires valid property-scoped content");
    }
  } else {
    assertValidRuleValue(key, rawValue);
  }

  return withTenant(db(deps), ctx.organizationId, async (tx) => {
    const repository = new ConfigRuleRepository(tx, ctx.organizationId);

    const source=await propertyTemplateRuleWriteAuthority(ctx,tx,key,scope,input.lifecycle==="DRAFT"?"create":"configure",deps.ownerId);
    assertRuleAllowed(ctx, input.lifecycle === "DRAFT" ? "create" : "configure", {
      id: key,
      key,
      scopeType: scope.scopeType,
      scopeId: scope.scopeId
    },source);
    const checks=[{action:input.lifecycle==="DRAFT"?"create"as const:"configure"as const,resource:{type:"config_rule",organizationId:ctx.organizationId,id:key,propertyId:scope.scopeType==="property"?scope.scopeId:undefined}}];
    await recheckRecurringExpenseRuleAccess(ctx,tx,key,checks,new ConfigAuthorizationError());

    if (key.startsWith("notification.routing.")) await new NotificationRepository(tx, ctx.organizationId)
      .validateRoutingReferences(notificationRoutingSchema.parse(rawValue), scope.scopeId);

    const created = await repository.createVersion({
      key,
      scopeType: scope.scopeType,
      scopeId: scope.scopeId,
      value: propertyId ? protectGuestHubPropertyInformation(rawValue, ctx.organizationId, propertyId, deps.env) : rawValue,
      effectiveFrom: input.effectiveFrom,
      effectiveTo: input.effectiveTo,
      lifecycle: input.lifecycle,
      createdBy: ctx.actorId,
      reason: input.reason
    });

    await writeAuditEvent(tx, {
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      action: "config_rule.version.created",
      resourceType: "config_rule",
      resourceId: created.id,
      ipAddress: meta.ipAddress,
      propertyScopeId: created.scopeType === "property" ? created.scopeId : null,
      after: created,
      reason: input.reason,
      requestId: meta.requestId,
      occurredAt: new Date()
    });

    await recheckRecurringExpenseRuleAccess(ctx,tx,key,checks,new ConfigAuthorizationError());
    await propertyTemplateRuleWriteAuthority(ctx,tx,key,scope,input.lifecycle==="DRAFT"?"create":"configure",deps.ownerId);
    return created;
  });
}

export async function activateConfigRuleVersion(
  ctx: ConfigActorContext,
  input: ConfigRuleLifecycleActionInput,
  deps: ConfigServiceDeps = {}
): Promise<ConfigRuleRecord> {
  assertCollectionAllowed(ctx, "configure");
  const meta = await auditMeta(deps);

  return withTenant(db(deps), ctx.organizationId, async (tx) => {
    const repository = new ConfigRuleRepository(tx, ctx.organizationId);
    const source = await repository.findById(input.ruleId);

    if (!source) {
      throw new ConfigNotFoundError();
    }

    if (supplierPriceListSupplierId(source.key)) throw new ConfigAuthorizationError();
    const nativeScope = source.key === guestHubPropertyInformationKey || protectedLaundryPricingKey(source.key)
      ? await propertyTemplateRuleWriteAuthority(ctx, tx, source.key, source, "configure")
      : undefined;
    assertRuleAllowed(ctx, "configure", source, nativeScope);
    const checks=[{action:"configure"as const,resource:{type:"config_rule",organizationId:ctx.organizationId,id:source.id,propertyId:source.scopeType==="property"?source.scopeId:undefined}}];
    await recheckRecurringExpenseRuleAccess(ctx,tx,source.key,checks,new ConfigAuthorizationError());
    if (source.key.startsWith("notification.routing.")) await new NotificationRepository(tx, ctx.organizationId)
      .validateRoutingReferences(notificationRoutingSchema.parse(source.value), source.scopeId);
    const created = await repository.activateVersion({
      ruleId: input.ruleId,
      effectiveFrom: input.effectiveFrom,
      createdBy: ctx.actorId,
      reason: input.reason
    });

    await writeAuditEvent(tx, {
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      action: "config_rule.version.activated",
      resourceType: "config_rule",
      resourceId: created.id,
      ipAddress: meta.ipAddress,
      propertyScopeId: created.scopeType === "property" ? created.scopeId : null,
      before: source,
      after: created,
      reason: input.reason,
      requestId: meta.requestId,
      occurredAt: new Date()
    });

    await recheckRecurringExpenseRuleAccess(ctx,tx,source.key,checks,new ConfigAuthorizationError());
    if (nativeScope) await propertyTemplateRuleWriteAuthority(ctx, tx, source.key, source, "configure");
    return created;
  });
}

export async function retireConfigRuleVersion(
  ctx: ConfigActorContext,
  input: ConfigRuleLifecycleActionInput,
  deps: ConfigServiceDeps = {}
): Promise<ConfigRuleRecord> {
  assertCollectionAllowed(ctx, "configure");
  const meta = await auditMeta(deps);

  return withTenant(db(deps), ctx.organizationId, async (tx) => {
    const repository = new ConfigRuleRepository(tx, ctx.organizationId);
    const source = await repository.findById(input.ruleId);

    if (!source) {
      throw new ConfigNotFoundError();
    }

    if (supplierPriceListSupplierId(source.key)) throw new ConfigAuthorizationError();
    const nativeScope = source.key === guestHubPropertyInformationKey || protectedLaundryPricingKey(source.key)
      ? await propertyTemplateRuleWriteAuthority(ctx, tx, source.key, source, "configure")
      : undefined;
    assertRuleAllowed(ctx, "configure", source, nativeScope);
    const checks=[{action:"configure"as const,resource:{type:"config_rule",organizationId:ctx.organizationId,id:source.id,propertyId:source.scopeType==="property"?source.scopeId:undefined}}];
    await recheckRecurringExpenseRuleAccess(ctx,tx,source.key,checks,new ConfigAuthorizationError());
    const created = await repository.retireVersion({
      ruleId: input.ruleId,
      effectiveFrom: input.effectiveFrom,
      createdBy: ctx.actorId,
      reason: input.reason
    });

    await writeAuditEvent(tx, {
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      action: "config_rule.version.retired",
      resourceType: "config_rule",
      resourceId: created.id,
      ipAddress: meta.ipAddress,
      propertyScopeId: created.scopeType === "property" ? created.scopeId : null,
      before: source,
      after: created,
      reason: input.reason,
      requestId: meta.requestId,
      occurredAt: new Date()
    });

    await recheckRecurringExpenseRuleAccess(ctx,tx,source.key,checks,new ConfigAuthorizationError());
    if (nativeScope) await propertyTemplateRuleWriteAuthority(ctx, tx, source.key, source, "configure");
    return created;
  });
}
