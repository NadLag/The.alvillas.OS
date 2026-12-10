import {randomUUID} from "node:crypto";
import {z} from "zod";
import type {Prisma} from "@prisma/client";
import {prisma} from "@/platform/db/client";
import {withTenant,type TenantTransaction,type TenantTransactionRunner} from "@/platform/db/tenant";
import type {AccountActorContext} from "@/platform/authz/session-context";
import {recheckAccountAuthorization} from "@/platform/authz/current-authority";
import {jsonbFingerprint} from "@/platform/http/command-fingerprint";
import {writeAuditEvent} from "@/platform/audit/audit-writer";
import {inspectInventoryPurchaseExpense,lockInventoryPurchaseExpenseSource,inventoryPurchaseReceiptChoices} from "@/platform/ledger/inventory-purchase-source";
import {inventoryMovementAuthorityInTransaction,inventoryMovementSourcesInTransaction,verifyInventoryMovementSourcesInTransaction,previewInventoryMovementInTransaction,publishInventoryMovement,getInventoryMovement} from "./movement-service";
import {InventoryPurchaseRepository} from "../infrastructure/purchase-repository";
import {InventoryRepository} from "../infrastructure/inventory-repository";
import {InventoryCatalogAccessError,InventoryCatalogConflictError,InventoryCatalogDefinitionError} from "../domain/catalog-errors";
import {inventoryItemCancellationSchema} from "../domain/item-command";
import {inventoryMovementReceiptSchema} from "../domain/movement-command";
import {inventoryPurchaseEntrySchema,inventoryPurchaseContextSchema,inventoryPurchaseDraftSchema,inventoryPurchaseCommandSchema,inventoryPurchaseProofSchema,inventoryPurchaseReceiptSchema,inventoryPurchaseReviewSchema,inventoryPurchaseReceived,inventoryPurchaseSourceReceived,inventoryPurchaseCancelled,inventoryPurchaseReceiptKey,inventoryPurchaseSourceKey,canonicalInventoryPurchaseLines,type InventoryPurchaseDraft} from "../domain/purchase-expense";
type Dependencies={db?:TenantTransactionRunner;requestId?:string};
// Receiving verifies the original financial evidence and every affected stock stream in one transaction.
const receivingTransactionOptions = { timeout: 90_000 };
const json=(value:unknown)=>JSON.parse(JSON.stringify(value))as Prisma.InputJsonObject;
async function purchaseSources(actor:AccountActorContext,tx:TenantTransaction,draft:InventoryPurchaseDraft){
 const context=await inventoryMovementAuthorityInTransaction(actor,tx,["create"]);
 const repository=new InventoryPurchaseRepository(tx,actor.organizationId);
 const {recheck,...source}=await inspectInventoryPurchaseExpense(actor,tx,draft.source);
 const proof=inventoryPurchaseProofSchema.parse(source);
 if(await repository.byOriginal(proof.kind,proof.rootId))throw new InventoryCatalogConflictError();
 const draftLines=canonicalInventoryPurchaseLines(draft.lines);
 const stocks=[];
 for(const line of draftLines){
  const stock=await inventoryMovementSourcesInTransaction(actor,context,line.itemId,[line.locationId],[],true);
  if(proof.propertyId&&stock.locations.some(location=>location.propertyId&&location.propertyId!==proof.propertyId))throw new InventoryCatalogDefinitionError();
  stocks.push(stock);
 }
 return {...context,checks:[...context.checks,...stocks.flatMap(stock=>stock.checks)],repository,proof,recheck,draftLines,stocks};
}
async function prepare(actor:AccountActorContext,tx:TenantTransaction,draft:InventoryPurchaseDraft){
 const {draftLines,...sources}=await purchaseSources(actor,tx,draft);
 const lines=[];
 for(const line of draftLines){
  lines.push(await previewInventoryMovementInTransaction(actor,tx,{kind:"PURCHASE",...line,reason:draft.reason}));
 }
 await sources.recheck();
 return {...sources,lines,reviewFingerprint:jsonbFingerprint({draft,source:sources.proof.fingerprint,lines:lines.map(line=>line.reviewFingerprint)})};
}
export async function previewInventoryPurchase(actor:AccountActorContext,raw:unknown,deps:Dependencies={}){
 const draft=inventoryPurchaseDraftSchema.parse(raw);return withTenant(deps.db??prisma,actor.organizationId,async tx=>{const first=await prepare(actor,tx,draft),last=await prepare(actor,tx,draft);if(first.reviewFingerprint!==last.reviewFingerprint)throw new InventoryCatalogConflictError();return inventoryPurchaseReviewSchema.parse({draft,reviewFingerprint:last.reviewFingerprint,source:last.proof,lines:last.lines});},receivingTransactionOptions);
}
async function receipt(actor:AccountActorContext,tx:TenantTransaction,nonce:string,ownerOnly=true){
 const context=await inventoryMovementAuthorityInTransaction(actor,tx),repository=new InventoryPurchaseRepository(tx,actor.organizationId),event=await repository.byNonce(nonce);if(event?.type!==inventoryPurchaseReceived)throw new InventoryCatalogConflictError();const value=inventoryPurchaseReceiptSchema.parse(event.payload);if(value.organizationId!==actor.organizationId||ownerOnly&&value.actorId!==actor.actorId||value.idempotencyKey!==nonce)throw new InventoryCatalogAccessError();const current=await inspectInventoryPurchaseExpense(actor,tx,value.draft.source,true);if(current.rootId!==value.source.rootId||current.transactionId!==value.source.transactionId||current.receiptSha256!==value.source.receiptSha256)throw new InventoryCatalogConflictError();const original=await repository.byOriginal(value.source.kind,value.source.rootId);if(original?.type!==inventoryPurchaseSourceReceived||jsonbFingerprint(original.payload)!==jsonbFingerprint(value))throw new InventoryCatalogConflictError();
 const expected=canonicalInventoryPurchaseLines(value.draft.lines);if(expected.length!==value.movements.length)throw new InventoryCatalogConflictError();for(const[index,movement]of value.movements.entries()){const native=await repository.outbox.byIdempotencyKey("inventory-movement:"+movement.groupId);if(native?.type!=="inventory.movement.recorded"||jsonbFingerprint(inventoryMovementReceiptSchema.parse(native.payload))!==jsonbFingerprint(movement)||movement.kind!=="PURCHASE"||movement.lines.length!==1||movement.lines[0].itemId!==expected[index].itemId||movement.lines[0].locationId!==expected[index].locationId||movement.lines[0].quantity!==expected[index].quantity)throw new InventoryCatalogConflictError();await getInventoryMovement(actor,{id:movement.groupId},{db:repository.runner()});}await current.recheck();await recheckAccountAuthorization(actor,tx,await context.inventory.catalogClock(),context.checks,new InventoryCatalogAccessError());return value;
}
export async function publishInventoryPurchase(actor:AccountActorContext,raw:unknown,deps:Dependencies={}){
 const command=inventoryPurchaseCommandSchema.parse(raw);return withTenant(deps.db??prisma,actor.organizationId,async tx=>{
  const inventory=new InventoryRepository(tx,actor.organizationId),repository=new InventoryPurchaseRepository(tx,actor.organizationId);await inventory.lockMovementCommand("purchase:"+command.idempotencyKey);await inventoryMovementAuthorityInTransaction(actor,tx);const existing=await repository.byNonce(command.idempotencyKey);if(existing){if(existing.type!==inventoryPurchaseReceived)throw new InventoryCatalogConflictError();const value=await receipt(actor,tx,command.idempotencyKey);if(jsonbFingerprint({draft:value.draft,reviewFingerprint:value.reviewFingerprint})!==jsonbFingerprint({draft:command.draft,reviewFingerprint:command.reviewFingerprint}))throw new InventoryCatalogConflictError();return{...value,replayed:true};}
  await lockInventoryPurchaseExpenseSource(actor,tx,command.draft.source);
  const initial=await purchaseSources(actor,tx,command.draft);
  await initial.recheck();
  await inventory.lockMovementCommand("purchase-source:"+initial.proof.kind+":"+initial.proof.rootId);
  await inventory.lockMovementStreamBatch(initial.stocks.map(stock=>({item:stock.item,locations:stock.locations})));
  const prepared=await prepare(actor,tx,command.draft);
  if(prepared.reviewFingerprint!==command.reviewFingerprint)throw new InventoryCatalogConflictError();
  const movements=[];
  for(const line of prepared.lines){const{replayed,...movement}=await publishInventoryMovement(actor,{draft:line.draft,reviewFingerprint:line.reviewFingerprint,idempotencyKey:randomUUID()},{db:repository.runner(),requestId:deps.requestId});if(replayed)throw new InventoryCatalogConflictError();movements.push(movement);}
  const now=await inventory.catalogClock(),value=inventoryPurchaseReceiptSchema.parse({schemaVersion:1,organizationId:actor.organizationId,actorId:actor.actorId,idempotencyKey:command.idempotencyKey,draft:command.draft,reviewFingerprint:command.reviewFingerprint,source:prepared.proof,movements,receivedAt:now.toISOString()});await writeAuditEvent(tx,{organizationId:actor.organizationId,actorId:actor.actorId,action:inventoryPurchaseReceived,resourceType:"inventory_purchase",resourceId:command.idempotencyKey,propertyScopeId:prepared.proof.propertyId,after:json({receiptId:value.idempotencyKey,movementGroupIds:value.movements.map(movement=>movement.groupId),sourceKind:value.source.kind}),reason:command.draft.reason,requestId:deps.requestId??randomUUID(),occurredAt:now});await writeAuditEvent(tx,{organizationId:actor.organizationId,actorId:actor.actorId,action:"inventory.purchase.financial_source_linked",resourceType:"financial_transaction",resourceId:value.source.transactionId,propertyScopeId:value.source.propertyId,after:json({receiptId:value.idempotencyKey,movementGroupIds:value.movements.map(movement=>movement.groupId)}),reason:command.draft.reason,requestId:deps.requestId??randomUUID(),occurredAt:now});await repository.outbox.append(inventoryPurchaseReceived,json(value),inventoryPurchaseReceiptKey(command.idempotencyKey),now);await repository.outbox.append(inventoryPurchaseSourceReceived,json(value),inventoryPurchaseSourceKey(value.source.kind,value.source.rootId),now);await prepared.recheck();for(const stock of prepared.stocks)await verifyInventoryMovementSourcesInTransaction(actor,tx,{source:stock,checks:prepared.checks,cap:prepared.cap});await recheckAccountAuthorization(actor,tx,await inventory.catalogClock(),prepared.checks,new InventoryCatalogAccessError());await prepared.recheck();return{...value,replayed:false};
 },receivingTransactionOptions);
}
export async function recoverInventoryPurchase(actor:AccountActorContext,raw:unknown,deps:Dependencies={}){
 const input=z.object({idempotencyKey:z.uuid()}).strict().parse(raw);return withTenant(deps.db??prisma,actor.organizationId,async tx=>{const context=await inventoryMovementAuthorityInTransaction(actor,tx),repository=new InventoryPurchaseRepository(tx,actor.organizationId);await context.inventory.lockMovementCommand("purchase:"+input.idempotencyKey);const existing=await repository.byNonce(input.idempotencyKey);if(existing?.type===inventoryPurchaseReceived)return{recorded:true as const,receipt:await receipt(actor,tx,input.idempotencyKey)};const value=inventoryItemCancellationSchema.parse({schemaVersion:1,organizationId:actor.organizationId,actorId:actor.actorId,...input});if(existing){if(existing.type!==inventoryPurchaseCancelled||jsonbFingerprint(existing.payload)!==jsonbFingerprint(value))throw new InventoryCatalogAccessError();}else{const now=await context.inventory.catalogClock();await writeAuditEvent(tx,{organizationId:actor.organizationId,actorId:actor.actorId,action:inventoryPurchaseCancelled,resourceType:"inventory_purchase_command",resourceId:input.idempotencyKey,after:value,reason:"Close an original receiving command that was not recorded",requestId:deps.requestId??randomUUID(),occurredAt:now});await repository.outbox.append(inventoryPurchaseCancelled,value,inventoryPurchaseReceiptKey(input.idempotencyKey),now);}await recheckAccountAuthorization(actor,tx,await context.inventory.catalogClock(),context.checks,new InventoryCatalogAccessError());return{recorded:false as const,receipt:null};});
}

export async function inventoryPurchaseContext(actor:AccountActorContext,raw:unknown,deps:Dependencies={}){
 const input=inventoryPurchaseEntrySchema.extend({before:z.uuid().optional()}).strict().parse(raw);return withTenant(deps.db??prisma,actor.organizationId,async tx=>{const context=await inventoryMovementAuthorityInTransaction(actor,tx),repository=new InventoryPurchaseRepository(tx,actor.organizationId),choices=await inventoryPurchaseReceiptChoices(actor,tx,input),original=await repository.byOriginal(input.kind,choices.rootId);let existing=null;if(original){const native=inventoryPurchaseReceiptSchema.parse(original.payload),value=await receipt(actor,tx,native.idempotencyKey,false);existing={idempotencyKey:value.idempotencyKey,receivedAt:value.receivedAt,movementGroupIds:value.movements.map(movement=>movement.groupId)};}let canReceive=true;try{await inventoryMovementAuthorityInTransaction(actor,tx,["create"]);}catch(error){if(!(error instanceof InventoryCatalogAccessError))throw error;canReceive=false;}await recheckAccountAuthorization(actor,tx,await context.inventory.catalogClock(),context.checks,new InventoryCatalogAccessError());return inventoryPurchaseContextSchema.parse({entry:{kind:input.kind,id:input.id},originId:choices.originId,reference:choices.reference,amount:choices.amount,items:choices.items,next:choices.next,canReceive,existing});});
}
