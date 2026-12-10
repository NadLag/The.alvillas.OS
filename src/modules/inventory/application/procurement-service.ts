import {prisma} from "@/platform/db/client";
import {withTenant,type TenantTransaction,type TenantTransactionRunner} from "@/platform/db/tenant";
import type {AccountActorContext} from "@/platform/authz/session-context";
import {assertAccountAuthorization,recheckAccountAuthorization,type CurrentAuthorityCheck} from "@/platform/authz/current-authority";
import {present} from "@/platform/authz/present";
import {jsonbFingerprint} from "@/platform/http/command-fingerprint";
import {writeAuditEvent} from "@/platform/audit/audit-writer";
import {resolveExportRateLimit} from "@/platform/rate-limit/export-admission";
import {inventoryProcurementExportRateLimitKey} from "@/platform/rate-limit/export-policy";
import {consumeRateLimit} from "@/platform/rate-limit/postgres-rate-limiter";
import {inventoryMovementReadAuthorityInTransaction,inventoryMovementAuthorityInTransaction} from "./movement-service";
import {inventoryMinimumsForLocation,inventoryReorderRecommendation} from "../domain/reorder";
import {configuredInventoryItem} from "../domain/item-definition";
import {inventoryProcurementSelectionSchema,inventoryProcurementListSchema} from "../domain/procurement-list";
import {InventoryProcurementRepository} from "../infrastructure/procurement-repository";
import {InventoryCatalogAccessError,InventoryCatalogConflictError,InventoryCatalogRateLimitError} from "../domain/catalog-errors";

async function prepareAuthority(actor: AccountActorContext, tx: TenantTransaction, locationId: string, exporting: boolean) {
  const context = exporting
    ? await inventoryMovementAuthorityInTransaction(actor, tx, ["export"])
    : await inventoryMovementReadAuthorityInTransaction(actor, tx);
  const location = await context.inventory.locationCatalogById(locationId);
  if (!location || location.archivedAt || location.propertyArchivedAt) throw new InventoryCatalogAccessError();
  const checks: CurrentAuthorityCheck[] = [
    ...context.checks,
    { action: "view", organizationOnly: true, resource: { type: "config_rule", organizationId: actor.organizationId, dataClass: "operational" } }
  ];
  if (location.propertyId) checks.push({
    action: "view", unconditional: true,
    resource: {
      type: "property", id: location.propertyId, propertyId: location.propertyId, city: location.propertyCity,
      region: location.propertyRegion, organizationId: actor.organizationId, dataClass: "operational"
    }
  });
  assertAccountAuthorization(actor, context.stored, context.now, checks, new InventoryCatalogAccessError());
  const exportChecks: CurrentAuthorityCheck[] = ["inventory_movement", "inventory_item", "inventory_location", "config_rule"].map(type => ({
    action: "export", organizationOnly: true, resource: { type, organizationId: actor.organizationId, dataClass: "operational" }
  }));
  let canExport = true;
  try {
    assertAccountAuthorization(actor, context.stored, context.now, exportChecks, new InventoryCatalogAccessError());
  } catch (error) {
    if (!(error instanceof InventoryCatalogAccessError) || exporting) throw error;
    canExport = false;
  }
  if (canExport) checks.push(...exportChecks);
  return { context, location, checks, canExport };
}

async function prepare(actor:AccountActorContext,tx:TenantTransaction,input:ReturnType<typeof inventoryProcurementSelectionSchema.parse>,exporting:boolean){
 const { context, location, checks, canExport } = await prepareAuthority(actor, tx, input.locationId, exporting);
 const repository=new InventoryProcurementRepository(tx,actor.organizationId),rule=await repository.policy(location.propertyId,context.now),configured=rule?inventoryMinimumsForLocation(rule.parsedValue,location.id):[],streams=await repository.streams(location.id,configured.map(row=>row.item)),byKey=new Map(streams.map(row=>[row.key,row])),items=[];
 for(const setting of configured){const row=byKey.get(setting.item),definition=configuredInventoryItem(setting,row),condition=!row?"MISSING"as const:row.archivedAt?"RETIRED"as const:!definition||definition.category!==row.category||definition.unit!==row.unit?"INCOMPATIBLE"as const:"READY"as const,recommendation=definition?inventoryReorderRecommendation(setting,row?{quantity:row.quantity,reserved:row.reserved,damaged:row.damaged,revision:row.revision}:{quantity:"0",reserved:"0",damaged:"0",revision:"0"}):null,name=definition?.name??{en:setting.item,fr:setting.item};if(![setting.item,...Object.values(name)].some(value=>value.toLocaleLowerCase().includes(input.query.toLocaleLowerCase())))continue;if(condition==="READY"&&!recommendation?.belowMinimum)continue;items.push({key:setting.item,itemId:row?.id??null,name,unit:row?.unit??definition?.unit??null,condition,requirement:recommendation&&rule?{basis:recommendation.basis,minimum:recommendation.minimum,target:recommendation.target,current:recommendation.current,suggestedQuantity:recommendation.suggestedQuantity,belowMinimum:recommendation.belowMinimum,ruleId:rule.id,version:rule.version}:null});}
 items.sort((a,b)=>a.key.localeCompare(b.key));const value=inventoryProcurementListSchema.parse({selection:input,location:{id:location.id,label:location.label,propertyName:location.propertyName},policy:rule?{id:rule.id,version:rule.version}:null,items,canExport,observedAt:context.now.toISOString()});return{...context,checks,value,propertyId:location.propertyId,witness:jsonbFingerprint({cap:context.cap,location,rule,streams,value:{...value,observedAt:null}})};
}
export async function inventoryProcurementList(
  actor: AccountActorContext, raw: unknown,
  deps: { db?: TenantTransactionRunner; exporting?: boolean; requestId?: string } = {}
) {
  const input = inventoryProcurementSelectionSchema.parse(raw);
  const db = deps.db ?? prisma;
  const exporting = deps.exporting ?? false;
  const requestId = deps.requestId ?? crypto.randomUUID();

  if (exporting) {
    const decision = await withTenant(db, actor.organizationId, async tx => {
      const { context } = await prepareAuthority(actor, tx, input.locationId, true);
      const policy = await resolveExportRateLimit(tx, {
        organizationId: actor.organizationId, key: inventoryProcurementExportRateLimitKey, requestId,
        reason: "Initialize inventory procurement export rate limit"
      });
      if (!policy) throw new Error("An active inventory procurement export rate limit is required");
      return consumeRateLimit(tx, actor.organizationId, {
        key: "inventory.procurement.export:" + actor.actorId, limit: policy.requests, windowSeconds: policy.window_seconds,
        now: context.now
      });
    });
    if (!decision.allowed) throw new InventoryCatalogRateLimitError(decision.resetAt);
  }

  return withTenant(db, actor.organizationId, async tx => {
    const before = await prepare(actor, tx, input, exporting);
    const after = await prepare(actor, tx, input, exporting);
    if (before.witness !== after.witness) throw new InventoryCatalogConflictError();
    if (exporting) await writeAuditEvent(tx, {
      organizationId: actor.organizationId, actorId: actor.actorId, action: "inventory.procurement.exported",
      resourceType: "inventory_location", resourceId: after.value.location.id, propertyScopeId: after.propertyId,
      after: { itemCount: after.value.items.length, ruleId: after.value.policy?.id ?? null },
      reason: "Export the current authorized inventory procurement list", requestId,
      occurredAt: await after.inventory.catalogClock()
    });
    await recheckAccountAuthorization(actor, tx, await after.inventory.catalogClock(), after.checks, new InventoryCatalogAccessError());
    return inventoryProcurementListSchema.parse(present(
      { ...actor.authContext, visibleDataClasses: new Set(["operational"] as const) }, "view",
      { type: "inventory_movement", organizationId: actor.organizationId, data: after.value },
      Object.fromEntries(Object.keys(after.value).map(key => [key, { dataClass: "operational" as const }])),
      after.now
    ));
  });
}
