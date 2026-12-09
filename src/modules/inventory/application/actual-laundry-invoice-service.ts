import {randomUUID} from "node:crypto";
import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {prisma} from "@/platform/db/client";
import {withTenant,type TenantTransaction,type TenantTransactionRunner} from "@/platform/db/tenant";
import type {AccountActorContext} from "@/platform/authz/session-context";
import {jsonbFingerprint} from "@/platform/http/command-fingerprint";
import {assertAccountAuthorization,recheckAccountAuthorization,type CurrentAuthorityCheck} from "@/platform/authz/current-authority";
import {writeAuditEvent} from "@/platform/audit/audit-writer";
import {inspectActualLaundryInvoiceSource,lockActualLaundryInvoiceSource,actualLaundryNativeInvoiceChoices,actualLaundryNativeInvoice,actualLaundryNativeDocuments,actualLaundryDocumentChecks} from "@/platform/ledger/laundry-invoice-source";
import {actualLaundryInvoiceDraftSchema,actualLaundryInvoiceSelectionSchema,actualLaundryExpectedSchema,actualLaundrySourceSchema,actualLaundryInvoiceCommandSchema,actualLaundryInvoiceReceiptSchema,actualLaundryInvoiceCancellationSchema,actualLaundryInvoiceReceiptKey} from "../domain/actual-laundry-invoice";
import {InventoryMovementRepository} from "../infrastructure/movement-repository";
import {ActualLaundryInvoiceRepository} from "../infrastructure/actual-laundry-invoice-repository";
import {LaundryBatchRepository} from "../infrastructure/laundry-batch-repository";
import {InventoryCatalogAccessError,InventoryCatalogConflictError} from "../domain/catalog-errors";
import {expectedLaundryAssessmentInTransaction} from "./expected-laundry-invoice-service";
import {inventoryMovementAuthorityInTransaction} from "./movement-service";
type Dependencies={db?:TenantTransactionRunner;requestId?:string};
const json=(value:unknown)=>JSON.parse(JSON.stringify(value))as Prisma.InputJsonObject;
const writeChecks=(organizationId:string,operation:"LINK"|"REPLACE"|"VOID"):CurrentAuthorityCheck[]=>[{action:operation==="VOID"?"edit":"create",organizationOnly:true,resource:{type:"supplier_invoice",organizationId,dataClass:"financial"}}];
function sourceContext(batch:Awaited<ReturnType<typeof expectedLaundryAssessmentInTransaction>>["batch"]){if(!batch.head.supplierId)throw new InventoryCatalogAccessError();return{supplierId:batch.head.supplierId,propertyIds:[...new Set([...batch.source.stocks[0].locations.flatMap(row=>row.propertyId?[row.propertyId]:[]),...batch.source.stocks[0].reservations.map(row=>row.propertyId)])].sort(),reservationIds:batch.source.stocks[0].reservations.map(row=>row.id)};}
type RetainedAssessment = Awaited<ReturnType<typeof expectedLaundryAssessmentInTransaction>>;

export async function recheckExpectedLaundryAssociation(actor:AccountActorContext,tx:TenantTransaction,retained:RetainedAssessment){
 const current=await expectedLaundryAssessmentInTransaction(actor,tx,retained.head.id);
 if(current.batch.witness!==retained.batch.witness)throw new InventoryCatalogConflictError();
 return current;
}

/** Inspect an association using the caller's already authorized assessment for the same transaction. */
export async function readActualLaundryAssociationSnapshot(actor:AccountActorContext,tx:TenantTransaction,id:string,retained?:RetainedAssessment,allowArchived=true){
 if(retained&&(retained.repository.tx!==tx||retained.repository.organizationId!==actor.organizationId||
   retained.batch.context.stored.userAccountId!==actor.actorId))throw new InventoryCatalogAccessError();
 const repository=new ActualLaundryInvoiceRepository(tx,actor.organizationId),head=await repository.head(id);
 if(!head)throw new InventoryCatalogAccessError();
 const expected=retained?.head.id===head.expectedInvoiceId?retained:await expectedLaundryAssessmentInTransaction(actor,tx,head.expectedInvoiceId);
 if(expected.batch.head.id!==head.batchId)throw new InventoryCatalogConflictError();
 const selection=actualLaundryInvoiceSelectionSchema.parse(await repository.selection(id));
 const source=await inspectActualLaundryInvoiceSource(actor,tx,selection,sourceContext(expected.batch),allowArchived);
 const value=actualLaundryInvoiceReceiptSchema.parse(await repository.original(id));
 if(value.organizationId!==actor.organizationId||value.associationId!==id||value.draft.batchId!==head.batchId||value.draft.expectedInvoiceId!==head.expectedInvoiceId||value.draft.selection.invoiceId!==head.invoiceId||value.draft.selection.revisionId!==head.revisionId||value.draft.selection.receiptVersionId!==head.receiptVersionId||jsonbFingerprint(value.actual.lines)!==jsonbFingerprint(source.lines)||jsonbFingerprint(value.actual.total)!==jsonbFingerprint(source.total)||value.actual.receipt.sha256!==source.receipt.sha256)throw new InventoryCatalogConflictError();
 const recheckOriginal=async()=>{
  await source.recheck();
  if(jsonbFingerprint(head)!==jsonbFingerprint(await repository.head(id)))throw new InventoryCatalogConflictError();
 };
 return{repository,head,expected,source,value,recheckOriginal};
}
async function association(actor:AccountActorContext,tx:TenantTransaction,id:string){
 const captured=await readActualLaundryAssociationSnapshot(actor,tx,id);
 const latest=await recheckExpectedLaundryAssociation(actor,tx,captured.expected);
 await captured.recheckOriginal();
 await recheckAccountAuthorization(actor,tx,await latest.batch.context.inventory.catalogClock(),[
  ...latest.batch.source.checks,...latest.quote.selected.checks,...captured.source.checks
 ],new InventoryCatalogAccessError());
 return captured;
}
export const actualLaundryAssociationInTransaction=association;
async function prepare(actor:AccountActorContext,tx:TenantTransaction,draft:ReturnType<typeof actualLaundryInvoiceDraftSchema.parse>){
 const expected=await expectedLaundryAssessmentInTransaction(actor,tx,draft.expectedInvoiceId),batch=expected.batch;if(batch.head.id!==draft.batchId)throw new InventoryCatalogAccessError();const repository=new ActualLaundryInvoiceRepository(tx,actor.organizationId),prior=draft.supersedesId?await association(actor,tx,draft.supersedesId):null;if(prior&&(prior.head.batchId!==draft.batchId||await repository.successor(prior.head.id)))throw new InventoryCatalogConflictError();if(draft.operation==="VOID"&&(!prior||prior.head.operation==="VOID"||prior.head.expectedInvoiceId!==draft.expectedInvoiceId||jsonbFingerprint(prior.value.draft.selection)!==jsonbFingerprint(draft.selection)))throw new InventoryCatalogConflictError();const source=await inspectActualLaundryInvoiceSource(actor,tx,draft.selection,sourceContext(batch),draft.operation==="VOID"),claims=await repository.activeLines(draft.selection.lineIds),batchAssociations=await repository.activeBatch(draft.batchId);if(draft.operation!=="VOID"&&(claims.some(row=>row.associationId!==draft.supersedesId)||batchAssociations.some(row=>row.id!==draft.supersedesId&&(row.expectedInvoiceId!==draft.expectedInvoiceId||row.invoiceId===draft.selection.invoiceId&&row.revisionId!==draft.selection.revisionId))))throw new InventoryCatalogConflictError();
 return{repository,expected,batch,source,prior,claims,batchAssociations,fingerprint:jsonbFingerprint({expected:expected.value,batch:batch.witness,source:source.fingerprint,prior:prior?.head??null,claims,batchAssociations})};
}
async function verify(actor:AccountActorContext,tx:TenantTransaction,draft:ReturnType<typeof actualLaundryInvoiceDraftSchema.parse>,value:Awaited<ReturnType<typeof prepare>>,recorded=false){
 const sourceChecks=[...value.source.checks,...(value.prior?.source.checks??[])];
 const writeAuthority=recorded?writeChecks(actor.organizationId,draft.operation):[];
 await recheckAccountAuthorization(actor,tx,await value.batch.context.inventory.catalogClock(),[
  ...value.batch.source.checks,...value.expected.quote.selected.checks,...sourceChecks,...writeAuthority
 ],new InventoryCatalogAccessError());
 // The retained assessment also rechecks the original batch and quote sources.
 const expected=await expectedLaundryAssessmentInTransaction(actor,tx,draft.expectedInvoiceId);
 if(expected.batch.witness!==value.batch.witness||jsonbFingerprint(expected.value)!==jsonbFingerprint(value.expected.value))throw new InventoryCatalogConflictError();
 if(value.prior){
  const prior=await association(actor,tx,value.prior.head.id);
  if(jsonbFingerprint(prior.head)!==jsonbFingerprint(value.prior.head)||prior.source.fingerprint!==value.prior.source.fingerprint)throw new InventoryCatalogConflictError();
 }
 if(!recorded&&(jsonbFingerprint(await value.repository.activeBatch(draft.batchId))!==jsonbFingerprint(value.batchAssociations)||jsonbFingerprint(await value.repository.activeLines(draft.selection.lineIds))!==jsonbFingerprint(value.claims)||value.prior&&await value.repository.successor(value.prior.head.id)))throw new InventoryCatalogConflictError();
 await value.source.recheck();
 await recheckAccountAuthorization(actor,tx,await expected.batch.context.inventory.catalogClock(),[
  ...expected.batch.source.checks,...expected.quote.selected.checks,...sourceChecks,...writeAuthority
 ],new InventoryCatalogAccessError());
}
function projection(draft:ReturnType<typeof actualLaundryInvoiceDraftSchema.parse>,value:Awaited<ReturnType<typeof prepare>>){return{draft,reviewFingerprint:jsonbFingerprint({draft,source:value.fingerprint}),sourceFingerprint:value.fingerprint,expected:{id:value.expected.value.assessmentId,batchSequence:value.expected.value.batchSequence,currency:value.expected.value.result.currency,total:value.expected.value.result.total,status:value.expected.value.result.status},actual:actualLaundrySourceSchema.parse({invoice:value.source.invoice,lines:value.source.lines,total:value.source.total,receipt:value.source.receipt,fingerprint:value.source.fingerprint})};}
/** A supplier's actual amount stays in its native invoice currency. Different
 * currencies remain explicit; this read never invents a conversion or a charge. */
export async function previewActualLaundryInvoice(actor:AccountActorContext,raw:unknown,deps:Dependencies={}){
 const draft=actualLaundryInvoiceDraftSchema.parse(raw);return withTenant(deps.db??prisma,actor.organizationId,async tx=>{
  const value=await prepare(actor,tx,draft);
  await verify(actor,tx,draft,value);
  return projection(draft,value);
 });
}
async function saved(actor:AccountActorContext,tx:TenantTransaction,nonce:string){const repository=new ActualLaundryInvoiceRepository(tx,actor.organizationId),event=await repository.outbox.byIdempotencyKey(actualLaundryInvoiceReceiptKey(nonce));if(!event)return null;if(event.type!=="laundry.actual_invoice.recorded")throw new InventoryCatalogConflictError();const value=actualLaundryInvoiceReceiptSchema.parse(event.payload);if(value.organizationId!==actor.organizationId||value.actorId!==actor.actorId||value.idempotencyKey!==nonce)throw new InventoryCatalogAccessError();const current=await association(actor,tx,value.associationId);if(jsonbFingerprint(current.value)!==jsonbFingerprint(value))throw new InventoryCatalogConflictError();return value;}
export async function publishActualLaundryInvoice(actor:AccountActorContext,raw:unknown,deps:Dependencies={}){
 const command=actualLaundryInvoiceCommandSchema.parse(raw);
 const {draft,idempotencyKey}=command;
 const {actorId,organizationId}=actor;
 const requestHash=jsonbFingerprint(command);
 return withTenant(deps.db??prisma,organizationId,async tx=>{
  const repository=new ActualLaundryInvoiceRepository(tx,organizationId);
  await repository.lockCommand(idempotencyKey);
  const authority=await inventoryMovementAuthorityInTransaction(actor,tx);
  await recheckAccountAuthorization(actor,tx,await authority.inventory.catalogClock(),writeChecks(organizationId,draft.operation),new InventoryCatalogAccessError());
  const existing=await saved(actor,tx,idempotencyKey);
  if(existing){
   if(existing.requestHash!==requestHash)throw new InventoryCatalogConflictError();
   return{...existing,replayed:true};
  }
  await lockActualLaundryInvoiceSource(tx,organizationId,draft.selection.invoiceId);
  await repository.lockInvoice(draft.selection.invoiceId);
  await new LaundryBatchRepository(tx,organizationId).lock(draft.batchId);

  const latest=await prepare(actor,tx,draft);
  const review=projection(draft,latest);
  if(review.reviewFingerprint!==command.reviewFingerprint)throw new InventoryCatalogConflictError();
  const {id,now}=await repository.identity();
  const value=actualLaundryInvoiceReceiptSchema.parse({schemaVersion:1,organizationId,actorId,associationId:id,idempotencyKey,requestHash,
   createdAt:now.toISOString(),...review});
  await repository.insert(value);
  await writeAuditEvent(tx,{organizationId,actorId,action:"laundry.actual_invoice.recorded",resourceType:"laundry_actual_invoice",resourceId:id,
   after:json(value),reason:draft.reason,requestId:deps.requestId??randomUUID(),occurredAt:now});
  await repository.outbox.append("laundry.actual_invoice.recorded",json(value),actualLaundryInvoiceReceiptKey(idempotencyKey),now);
  await verify(actor,tx,draft,latest,true);
  return{...value,replayed:false};
 });
}
export async function recoverActualLaundryInvoice(actor:AccountActorContext,raw:unknown,deps:Dependencies={}){
 const input=z.object({idempotencyKey:z.uuid()}).strict().parse(raw);
 return withTenant(deps.db??prisma,actor.organizationId,async tx=>{
  const repository=new ActualLaundryInvoiceRepository(tx,actor.organizationId);
  await repository.lockCommand(input.idempotencyKey);
  const authority=await inventoryMovementAuthorityInTransaction(actor,tx);
  const event=await repository.outbox.byIdempotencyKey(actualLaundryInvoiceReceiptKey(input.idempotencyKey));
  if(event&&event.type!=="laundry.actual_invoice.cancelled")return{recorded:true as const,receipt:await saved(actor,tx,input.idempotencyKey)};
  // Either association writer may close an unknown command. Unlink-only actors
  // must be able to recover a lost VOID acknowledgement without create access.
  let checks:CurrentAuthorityCheck[]|undefined;
  for(const operation of ["LINK","VOID"] as const){
   const candidate=[...authority.checks,...writeChecks(actor.organizationId,operation)];
   try{assertAccountAuthorization(actor,authority.stored,authority.now,candidate,new InventoryCatalogAccessError());checks=candidate;break;}
   catch(error){if(!(error instanceof InventoryCatalogAccessError))throw error;}
  }
  if(!checks)throw new InventoryCatalogAccessError();
  await recheckAccountAuthorization(actor,tx,await authority.inventory.catalogClock(),checks,new InventoryCatalogAccessError());
  const value=actualLaundryInvoiceCancellationSchema.parse({schemaVersion:1,organizationId:actor.organizationId,actorId:actor.actorId,...input});
  if(event){if(jsonbFingerprint(event.payload)!==jsonbFingerprint(value))throw new InventoryCatalogAccessError();}
  else{
   const now=await authority.inventory.catalogClock();
   await writeAuditEvent(tx,{organizationId:actor.organizationId,actorId:actor.actorId,action:"laundry.actual_invoice.cancelled",resourceType:"laundry_actual_invoice_command",resourceId:input.idempotencyKey,after:json(value),reason:"Close an original actual-invoice association command that was not recorded",requestId:deps.requestId??randomUUID(),occurredAt:now});
   await repository.outbox.append("laundry.actual_invoice.cancelled",json(value),actualLaundryInvoiceReceiptKey(input.idempotencyKey),now);
  }
  await recheckAccountAuthorization(actor,tx,await authority.inventory.catalogClock(),checks,new InventoryCatalogAccessError());
  return{recorded:false as const,receipt:null};
 });
}
export async function getActualLaundryInvoice(actor:AccountActorContext,raw:unknown,deps:Dependencies={}){const input=z.object({id:z.uuid()}).strict().parse(raw);return withTenant(deps.db??prisma,actor.organizationId,async tx=>{const value=await association(actor,tx,input.id),successor=await value.repository.successor(input.id);await value.source.recheck();if(successor!==await value.repository.successor(input.id))throw new InventoryCatalogConflictError();await recheckAccountAuthorization(actor,tx,await value.expected.batch.context.inventory.catalogClock(),[...value.expected.batch.source.checks,...value.expected.quote.selected.checks,...value.source.checks],new InventoryCatalogAccessError());return{receipt:value.value,receiptNumber:value.source.receiptNumber,successorId:successor,active:successor===null&&value.head.operation!=="VOID",needsReview:value.source.invoice.version!==value.value.actual.invoice.version};});}
const contextInput=z.object({batchId:z.uuid(),expectedInvoiceId:z.uuid()}).strict();
async function contextExpected(actor:AccountActorContext,tx:TenantTransaction,input:z.infer<typeof contextInput>){const expected=await expectedLaundryAssessmentInTransaction(actor,tx,input.expectedInvoiceId);if(expected.batch.head.id!==input.batchId)throw new InventoryCatalogAccessError();return expected;}
async function finishRead(actor:AccountActorContext,tx:TenantTransaction,value:RetainedAssessment,checks:CurrentAuthorityCheck[]=[]){const latest=await recheckExpectedLaundryAssociation(actor,tx,value);await recheckAccountAuthorization(actor,tx,await latest.batch.context.inventory.catalogClock(),[...latest.batch.source.checks,...latest.quote.selected.checks,...checks],new InventoryCatalogAccessError());}
export async function actualLaundryInvoiceContext(actor:AccountActorContext,raw:unknown,deps:Dependencies={}){const input=contextInput.parse(raw);return withTenant(deps.db??prisma,actor.organizationId,async tx=>{const expected=await contextExpected(actor,tx,input),context=sourceContext(expected.batch),sources:Array<{kind:"PROPERTY"|"RESERVATION"|"SUPPLIER";id:string;label:string}>=[];for(const id of context.propertyIds){const property=await expected.batch.context.inventory.locationCatalogProperty(id);if(!property)throw new InventoryCatalogAccessError();sources.push({kind:"PROPERTY",id,label:property.name});}sources.push({kind:"SUPPLIER",id:context.supplierId,label:expected.batch.source.provider.items[0].label});for(const row of expected.batch.source.stocks[0].reservations){const label=await new InventoryMovementRepository(tx,actor.organizationId).reservationLabel(row.id);if(!label)throw new InventoryCatalogAccessError();sources.push({kind:"RESERVATION",id:row.id,label});}const can=(operation:"LINK"|"VOID")=>{try{assertAccountAuthorization(actor,expected.batch.context.stored,expected.batch.context.now,writeChecks(actor.organizationId,operation),new InventoryCatalogAccessError());return true;}catch(error){if(error instanceof InventoryCatalogAccessError)return false;throw error;}};await finishRead(actor,tx,expected);return{...input,supplier:{id:context.supplierId,label:expected.batch.source.provider.items[0].label},sources,expected:actualLaundryExpectedSchema.parse({id:expected.value.assessmentId,batchSequence:expected.value.batchSequence,currency:expected.value.result.currency,total:expected.value.result.total,status:expected.value.result.status}),capabilities:{record:can("LINK"),void:can("VOID")}};});}
export async function actualLaundryInvoiceChoices(actor:AccountActorContext,raw:unknown,deps:Dependencies={}){const input=contextInput.extend({query:z.string().trim().max(160).default(""),after:z.uuid().optional()}).parse(raw);return withTenant(deps.db??prisma,actor.organizationId,async tx=>{const expected=await contextExpected(actor,tx,input),result=await actualLaundryNativeInvoiceChoices(actor,tx,{...sourceContext(expected.batch),query:input.query,...input.after?{after:input.after}:{}});await finishRead(actor,tx,expected);return result;});}
export async function actualLaundryInvoiceSelection(actor:AccountActorContext,raw:unknown,deps:Dependencies={}){const input=contextInput.extend({invoiceId:z.uuid()}).parse(raw);return withTenant(deps.db??prisma,actor.organizationId,async tx=>{const expected=await contextExpected(actor,tx,input),result=await actualLaundryNativeInvoice(actor,tx,input.invoiceId,sourceContext(expected.batch));await finishRead(actor,tx,expected);return result;});}
export async function actualLaundryInvoiceDocuments(actor:AccountActorContext,raw:unknown,deps:Dependencies={}){const input=contextInput.extend({source:z.object({kind:z.enum(["PROPERTY","RESERVATION","SUPPLIER"]),id:z.uuid()}).strict(),cursor:z.string().max(4096).optional(),documentId:z.uuid().optional()}).parse(raw);return withTenant(deps.db??prisma,actor.organizationId,async tx=>{const expected=await contextExpected(actor,tx,input),context=sourceContext(expected.batch);if(!(input.source.kind==="PROPERTY"&&context.propertyIds.includes(input.source.id)||input.source.kind==="RESERVATION"&&context.reservationIds.includes(input.source.id)||input.source.kind==="SUPPLIER"&&context.supplierId===input.source.id))throw new InventoryCatalogAccessError();const result=await actualLaundryNativeDocuments(actor,tx,input,deps.requestId??randomUUID()),checks=await actualLaundryDocumentChecks(actor,tx,input.source,result.receipt?[result.receipt.documentId]:result.items.map(row=>row.id));await finishRead(actor,tx,expected,checks);return result;});}
export async function actualLaundryInvoiceHistory(actor:AccountActorContext,raw:unknown,deps:Dependencies={}){
 const input=contextInput.extend({before:z.uuid().optional()}).parse(raw);
 return withTenant(deps.db??prisma,actor.organizationId,async tx=>{
  const expected=await contextExpected(actor,tx,input);
  const repository=new ActualLaundryInvoiceRepository(tx,actor.organizationId),rows=await repository.page(input.batchId,input.before);
  const assessments=new Map([[expected.head.id,expected]]),originals=[],items=[],checks:CurrentAuthorityCheck[]=[];
  for(const row of rows.slice(0,20)){
   const captured=await readActualLaundryAssociationSnapshot(actor,tx,row.id,assessments.get(row.expectedInvoiceId));
   if(captured.head.batchId!==input.batchId||captured.head.expectedInvoiceId!==row.expectedInvoiceId)throw new InventoryCatalogConflictError();
   assessments.set(row.expectedInvoiceId,captured.expected);
   originals.push(captured.recheckOriginal);
   checks.push(...captured.source.checks);
   items.push({id:row.id,operation:captured.value.draft.operation,invoiceNumber:captured.value.actual.invoice.invoiceNumber,
    total:captured.value.actual.total,createdAt:captured.value.createdAt,active:!row.superseded&&captured.head.operation!=="VOID"});
  }
  for(const assessment of assessments.values()){
   const latest=await recheckExpectedLaundryAssociation(actor,tx,assessment);
   checks.push(...latest.batch.source.checks,...latest.quote.selected.checks);
  }
  for(const recheck of originals)await recheck();
  if(jsonbFingerprint(rows)!==jsonbFingerprint(await repository.page(input.batchId,input.before)))throw new InventoryCatalogConflictError();
  await recheckAccountAuthorization(actor,tx,await expected.batch.context.inventory.catalogClock(),checks,new InventoryCatalogAccessError());
  return{items,next:rows.length>20?rows[19].id:null};
 });
}
