import type {AccountActorContext} from "@/platform/authz/session-context";
import type {TenantTransaction} from "@/platform/db/tenant";
import {assertAccountAuthorization,recheckAccountAuthorization,type CurrentAuthorityCheck} from "@/platform/authz/current-authority";
import {jsonbFingerprint} from "@/platform/http/command-fingerprint";
import {inventoryMovementChecks,inventoryMovementReadAuthorityInTransaction} from "./movement-service";
import {InventoryRepository} from "../infrastructure/inventory-repository";
import {InventoryReorderRepository} from "../infrastructure/reorder-repository";
import type {InventoryReorderSignal} from "../domain/reorder-event";
import {inventoryMinimumsForLocation,inventoryReorderRecommendation} from "../domain/reorder";
import {configuredInventoryItem} from "../domain/item-definition";
import {InventoryCatalogAccessError} from "../domain/catalog-errors";

type ReorderScope={propertyId:string|null;propertyCity:string|null;propertyRegion:string|null};
function sourceChecks(actor:AccountActorContext,signal:InventoryReorderSignal,location:ReorderScope){
 const source={organizationId:actor.organizationId,propertyId:location.propertyId,city:location.propertyCity,region:location.propertyRegion,dataClass:"operational"as const},checks:CurrentAuthorityCheck[]=[...inventoryMovementChecks(actor.organizationId),{action:"view",resource:{...source,type:"config_rule",id:signal.minimumRule.id},...location.propertyId?{unconditional:true}:{organizationOnly:true}}];
 if(location.propertyId)checks.push({action:"view",unconditional:true,resource:{...source,type:"property",id:location.propertyId}});
 return checks;
}

/** Authority is needed at each action and audit boundary, including when a predicate fails.
 * Only the stock decision needs the full position and effective minimum under the stream lock. */
export async function recheckInventoryReorderAccess(
 actor:AccountActorContext, tx:TenantTransaction, signal:InventoryReorderSignal,
 property:{id:string;cityId:string|null;regionId:string|null}|null, additional:CurrentAuthorityCheck[]
){
 const source=await new InventoryReorderRepository(tx,actor.organizationId).authorizationSource({
  ...signal.source,locationId:signal.location.id,itemId:signal.item.id,revision:signal.position.revision
 });
 if(!source||signal.organizationId!==actor.organizationId||source.actorId!==signal.actorId||
   source.key!==signal.item.key||source.category!==signal.item.category||source.unit!==signal.item.unit||
   source.kind!==signal.location.kind||source.propertyId!==signal.location.propertyId||
   (property?.id??null)!==source.propertyId||(property?.cityId??null)!==source.cityId||
   (property?.regionId??null)!==source.regionId)throw new InventoryCatalogAccessError();
 await recheckAccountAuthorization(actor,tx,source.now,[...sourceChecks(actor,signal,source),...additional],new InventoryCatalogAccessError());
}

/** Native operational sources are checked independently of automation access.
 * Staleness suppresses an effect; it never extends a caller's source rights. */
async function reorderReferences(actor:AccountActorContext,tx:TenantTransaction,signal:InventoryReorderSignal){
 const context=await inventoryMovementReadAuthorityInTransaction(actor,tx),repository=new InventoryReorderRepository(tx,actor.organizationId);
 const [item,location,original]=await Promise.all([context.inventory.catalogItemById(signal.item.id),context.inventory.locationCatalogById(signal.location.id),repository.originalSource({...signal.source,locationId:signal.location.id,itemId:signal.item.id,revision:signal.position.revision})]);
 if(signal.organizationId!==actor.organizationId||!item||!location||!original||original.actorId!==signal.actorId||item.key!==signal.item.key||item.category!==signal.item.category||item.unit!==signal.item.unit||location.kind!==signal.location.kind||location.propertyId!==signal.location.propertyId)throw new InventoryCatalogAccessError();
 const checks=sourceChecks(actor,signal,location);
 assertAccountAuthorization(actor,context.stored,context.now,checks,new InventoryCatalogAccessError());
 return{context,checks,repository,item,location,original};
}
export async function inventoryReorderAuthorityInTransaction(actor:AccountActorContext,tx:TenantTransaction,signal:InventoryReorderSignal){
 const {context,checks,repository,item,location,original}=await reorderReferences(actor,tx,signal);
 const snapshot=await repository.snapshotForCatalog(location,item,context.now),minimum=snapshot?inventoryMinimumsForLocation(snapshot.rule.parsedValue,location.id).find(value=>value.item===item.key):undefined,definition=minimum?configuredInventoryItem(minimum,item):null,recommendation=minimum&&snapshot?inventoryReorderRecommendation(minimum,snapshot.position):null;
 const fresh=Boolean(snapshot&&minimum&&definition&&definition.category===item.category&&definition.unit===item.unit&&!item.archivedAt&&!location.archivedAt&&!location.propertyArchivedAt&&snapshot.rule.id===signal.minimumRule.id&&snapshot.rule.version===signal.minimumRule.version&&snapshot.timezone===signal.timezone&&jsonbFingerprint(snapshot.position)===jsonbFingerprint(signal.position)&&recommendation?.belowMinimum&&recommendation.basis===signal.basis&&recommendation.minimum===signal.minimum&&recommendation.target===signal.target&&recommendation.current===signal.current&&recommendation.suggestedQuantity===signal.suggestedQuantity);
 await recheckAccountAuthorization(actor,tx,await context.inventory.catalogClock(),checks,new InventoryCatalogAccessError());
 return{...context,checks,item,location,snapshot,fresh,witness:jsonbFingerprint({cap:context.cap,item,location,original,position:snapshot?.position,rule:snapshot?.rule.id,version:snapshot?.rule.version,timezone:snapshot?.timezone,fresh})};
}
export async function lockInventoryReorderSourceInTransaction(actor:AccountActorContext,tx:TenantTransaction,signal:InventoryReorderSignal){
 // The event has already been authorized. Lock its exact canonical keys, then
 // re-read the live catalog and calculate stock only after acquiring the locks.
 if(signal.organizationId!==actor.organizationId)throw new InventoryCatalogAccessError();
 await new InventoryRepository(tx,actor.organizationId).lockMovementStreamBatch([{item:signal.item,locations:[signal.location]}]);
 return inventoryReorderAuthorityInTransaction(actor,tx,signal);
}
