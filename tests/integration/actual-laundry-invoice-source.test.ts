import { InventoryReportRepository } from "@/modules/finance/infrastructure/inventory-report-repository";
import { originalPrototypeMethod } from "./support/original-prototype-method";
import {randomUUID,randomBytes,createHash} from "node:crypto";
import {PrismaClient} from "@prisma/client";
import {beforeAll,afterAll,afterEach,it,expect,vi} from "vitest";
import {withTenant} from "@/platform/db/tenant";
import {authContextForAccount} from "@/platform/authz/account-context";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {inspectActualLaundryInvoiceSource} from "@/platform/ledger/laundry-invoice-source";
import {nativeSupplierPriceFixture} from "./support/laundry-pricing-fixture";
import {nativeDocumentObjectFixture} from "./support/document-object-store-fixture";
import {provisionIntegrationRole} from "./support/database-role";
import {createSupplierInvoice,updateSupplierInvoice} from "@/modules/finance/application/supplier-invoice-service";
import {reviewDocumentUpload,admitDocumentUpload,uploadDocumentBytes} from "@/modules/documents/application/document-archive";
import {previewActualLaundryInvoice,publishActualLaundryInvoice,recoverActualLaundryInvoice,getActualLaundryInvoice} from "@/modules/inventory/application/actual-laundry-invoice-service";
import {ActualLaundryInvoiceRepository} from "@/modules/inventory/infrastructure/actual-laundry-invoice-repository";
import {actualLaundryInvoiceContext,actualLaundryInvoiceChoices,actualLaundryInvoiceSelection,actualLaundryInvoiceDocuments,actualLaundryInvoiceHistory} from "@/modules/inventory/application/actual-laundry-invoice-service";
import {actualLaundryContextSchema,actualLaundryInvoiceChoicesSchema,actualLaundryInvoiceChoiceSchema,actualLaundryDocumentsSchema,actualLaundryReviewSchema,actualLaundryHistorySchema,actualLaundryDetailSchema,actualLaundryPublishedSchema} from "@/modules/inventory/domain/actual-laundry-view";
import {listAuditHistory} from "@/modules/audit/application/audit-service";
import {previewExpectedLaundryInvoice,publishExpectedLaundryInvoice} from "@/modules/inventory/application/expected-laundry-invoice-service";
import {previewLaundryBatch,createLaundryBatch} from "@/modules/inventory/application/laundry-batch-service";
import {createConfigRuleVersion} from "@/modules/config/application/config-service";
import {DocumentRepository} from "@/modules/documents/infrastructure/document-repository";
import {InventoryCatalogAccessError,InventoryCatalogConflictError} from "@/modules/inventory/domain/catalog-errors";
import {readVarianceWorkflow,commandVarianceWorkflow,recoverVarianceWorkflow,readVarianceWorkflowHistory} from "@/modules/finance/application/variance-workflow-service";
import {readVarianceCenter} from "@/modules/finance/application/variance-center-service";
import {VarianceWorkflowRepository} from "@/modules/finance/infrastructure/variance-workflow-repository";
import {authorizeVarianceSource} from "@/platform/reconciliation/variance-source-authority";
import {VarianceWorkflowConfigurationError,VarianceWorkflowSourceError} from "@/modules/finance/domain/variance-workflow";
import {varianceDetailSchema} from "@/modules/finance/domain/variance-workspace";
import {readLaundryPriceChange,previewSupplierPrice,publishSupplierPrice,recoverSupplierPrice,getSupplierPriceVersion} from "@/modules/inventory/application/supplier-price-service";
import {laundryPriceChangeContextSchema} from "@/modules/inventory/domain/laundry-price-change-view";
import {SupplierPriceRepository} from "@/modules/inventory/infrastructure/supplier-price-repository";
let admin:PrismaClient,db:PrismaClient;
beforeAll(async()=>{const url=new URL(process.env.TEST_DATABASE_URL!);if(!["127.0.0.1","localhost"].includes(url.hostname)||!(url.pathname.startsWith("/alvillas_automation_")||process.env.GITHUB_ACTIONS==="true"&&url.pathname==="/alvillas_os"))throw Error("Owned native laundry invoice source database required");admin=new PrismaClient({datasourceUrl:url.toString()});await provisionIntegrationRole(admin,"alvillas_ops_tests");url.username=url.password="alvillas_ops_tests";db=new PrismaClient({datasourceUrl:url.toString()});});
afterAll(async()=>{vi.restoreAllMocks();await db?.$disconnect();await admin?.$disconnect();});afterEach(()=>vi.restoreAllMocks());
it("rejects invoice history when receipt access is revoked during the final page read", async () => {
  const fixture = await associationFixture();
  const reviewed = await previewActualLaundryInvoice(fixture.actor, fixture.input, fixture.deps);
  await publishActualLaundryInvoice(fixture.actor, { draft: reviewed.draft, reviewFingerprint: reviewed.reviewFingerprint,
    idempotencyKey: randomUUID() }, fixture.deps);
  const originalPage = originalPrototypeMethod(ActualLaundryInvoiceRepository.prototype, "page");
  let reads = 0;
  vi.spyOn(ActualLaundryInvoiceRepository.prototype, "page").mockImplementation(async function (this: ActualLaundryInvoiceRepository, ...args) {
    const rows = await originalPage.call(this, ...args);
    if (++reads === 2) {
      await withTenant(db, fixture.organizationId, tx => tx.roleAssignment.update({ where: { id: fixture.grants["document:view"] },
        data: { archivedAt: new Date() } }));
    }
    return rows;
  });
  await expect(actualLaundryInvoiceHistory(fixture.actor, { batchId: fixture.batch.batchId,
    expectedInvoiceId: fixture.input.expectedInvoiceId }, fixture.deps)).rejects.toBeInstanceOf(InventoryCatalogAccessError);
  expect(reads).toBe(2);
});
it("associates original lines exactly once, recovers their durable original receipt and closes an unrecorded command without posting again",async()=>{const f=await associationFixture(),review=await previewActualLaundryInvoice(f.actor,f.input,f.deps),command={draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},values=await Promise.all([publishActualLaundryInvoice(f.actor,command,f.deps),publishActualLaundryInvoice(f.actor,command,f.deps)]);expect(values[0].associationId).toBe(values[1].associationId);expect(values.map(value=>value.replayed).sort()).toEqual([false,true]);expect(values[0].actual.total.amount).toBe("172.00");
 const monetary = await withTenant(db, f.organizationId, tx => new InventoryReportRepository(tx, f.organizationId).money({
   propertyId: null, currency: values[0].actual.total.currency, startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() + 1_000)
 }));
 expect(monetary).toEqual(expect.arrayContaining([{ key: "inventoryLaundryActual", amount: "172.00" }, { key: "inventoryLaundryVariance", amount: "13.00" }]));
 expect(await recoverActualLaundryInvoice(f.actor,{idempotencyKey:command.idempotencyKey},f.deps)).toMatchObject({recorded:true,receipt:{associationId:values[0].associationId}});expect(await getActualLaundryInvoice(f.actor,{id:values[0].associationId},f.deps)).toMatchObject({active:true,receipt:{expected:{total:"159.00"},actual:{total:{amount:"172.00"}}}});await expect(previewActualLaundryInvoice(f.actor,f.input,f.deps)).rejects.toThrow();const nonce=randomUUID();expect(await recoverActualLaundryInvoice(f.actor,{idempotencyKey:nonce},f.deps)).toEqual({recorded:false,receipt:null});await expect(publishActualLaundryInvoice(f.actor,{...command,idempotencyKey:nonce},f.deps)).rejects.toThrow();expect(await withTenant(db,f.organizationId,async tx=>({financial:await tx.financialTransaction.count({where:{organizationId:f.organizationId}}),stock:await tx.inventoryMovement.count({where:{organizationId:f.organizationId}}),invoices:await tx.supplierInvoice.count({where:{organizationId:f.organizationId}})}))).toEqual({financial:0,stock:0,invoices:1});});
it("recovers unlink-only commands without granting invoice creation",async()=>{
 const f=await associationFixture(),first=await previewActualLaundryInvoice(f.actor,f.input,f.deps),linked=await publishActualLaundryInvoice(f.actor,{draft:first.draft,reviewFingerprint:first.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);
 await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["supplier_invoice:create"]},data:{archivedAt:new Date()}}));
 const actor={...f.actor,authContext:{...await authContextForAccount(f.organizationId,f.account.id,{db}),personId:f.person.id}};
 const review=await previewActualLaundryInvoice(actor,{...f.input,operation:"VOID",supersedesId:linked.associationId,reason:"Unlink only with independent edit authority and recover the original acknowledgement"},f.deps),nonce=randomUUID();
 const unlinked=await publishActualLaundryInvoice(actor,{draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:nonce},f.deps);
 expect(await recoverActualLaundryInvoice(actor,{idempotencyKey:nonce},f.deps)).toMatchObject({recorded:true,receipt:{associationId:unlinked.associationId}});
 expect(await recoverActualLaundryInvoice(actor,{idempotencyKey:randomUUID()},f.deps)).toEqual({recorded:false,receipt:null});
 await expect(publishActualLaundryInvoice(actor,{draft:first.draft,reviewFingerprint:first.reviewFingerprint,idempotencyKey:randomUUID()},f.deps)).rejects.toBeInstanceOf(InventoryCatalogAccessError);
});
it("serves usable native invoice and encrypted receipt selections and keeps correction/unlink history immutable and independently private",async()=>{
 const f=await associationFixture(),base={batchId:f.batch.batchId,expectedInvoiceId:f.expected.assessmentId},context=actualLaundryContextSchema.parse(await actualLaundryInvoiceContext(f.actor,base,f.deps));expect(context.capabilities).toEqual({record:true,void:true});expect(actualLaundryInvoiceChoicesSchema.parse(await actualLaundryInvoiceChoices(f.actor,{...base,query:f.input.selection.invoiceId},f.deps)).items).toEqual([]);const choices=actualLaundryInvoiceChoicesSchema.parse(await actualLaundryInvoiceChoices(f.actor,{...base,query:f.revision.invoiceNumber},f.deps));expect(choices.items.map(row=>row.id)).toContain(f.invoice.id);expect(actualLaundryInvoiceChoiceSchema.parse(await actualLaundryInvoiceSelection(f.actor,{...base,invoiceId:f.invoice.id},f.deps))).toMatchObject({revisionId:f.revision.id,currency:"MAD"});const source={kind:"PROPERTY"as const,id:f.property.id},docs=actualLaundryDocumentsSchema.parse(await actualLaundryInvoiceDocuments(f.actor,{...base,source},f.deps));expect(docs.items).toContainEqual({id:(await withTenant(db,f.organizationId,tx=>new DocumentRepository(tx,f.organizationId).version(f.selection.receiptVersionId)))!.documentId,label:"Original laundry invoice"});const selected=actualLaundryDocumentsSchema.parse(await actualLaundryInvoiceDocuments(f.actor,{...base,source,documentId:docs.items[0].id},f.deps));expect(selected.receipt?.versionId).toBe(f.selection.receiptVersionId);
 async function record(draft:unknown){const review=actualLaundryReviewSchema.parse(await previewActualLaundryInvoice(f.actor,draft,f.deps));return actualLaundryPublishedSchema.parse(await publishActualLaundryInvoice(f.actor,{draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps));}const first=await record(f.input),second=await record({...f.input,operation:"REPLACE",supersedesId:first.associationId,reason:"Correct the original association narrative without rewriting its evidence"});expect(actualLaundryDetailSchema.parse(await getActualLaundryInvoice(f.actor,{id:first.associationId},f.deps))).toMatchObject({active:false,successorId:second.associationId});const unlinked=await record({...second.draft,operation:"VOID",supersedesId:second.associationId,reason:"Unlink the original association while retaining the original accounting and file"});expect((await getActualLaundryInvoice(f.actor,{id:unlinked.associationId},f.deps)).active).toBe(false);expect(await withTenant(db,f.organizationId,tx=>new ActualLaundryInvoiceRepository(tx,f.organizationId).activeLines(f.selection.lineIds))).toEqual([]);const linked=await record(f.input),history=actualLaundryHistorySchema.parse(await actualLaundryInvoiceHistory(f.actor,base,f.deps));expect(history.items).toHaveLength(4);expect(history.items.filter(row=>row.active).map(row=>row.id)).toEqual([linked.associationId]);const audit=await listAuditHistory(f.actor,{resourceType:"laundry_actual_invoice",resourceId:linked.associationId},f.deps);expect(audit.rows[0].after).toEqual(expect.objectContaining({associationId:linked.associationId}));await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["document:view"]},data:{archivedAt:new Date()}}));expect(JSON.stringify((await listAuditHistory(f.actor,{resourceType:"laundry_actual_invoice",resourceId:linked.associationId},f.deps)).rows[0].after)).not.toContain("172.00");await expect(getActualLaundryInvoice(f.actor,{id:linked.associationId},f.deps)).rejects.toBeInstanceOf(InventoryCatalogAccessError);
});
it("rolls back an association when receipt authority is withdrawn after insertion and rejects foreign-tenant reads",async()=>{const f=await associationFixture(),review=await previewActualLaundryInvoice(f.actor,f.input,f.deps),nonce=randomUUID(),original=originalPrototypeMethod(ActualLaundryInvoiceRepository.prototype,"insert");vi.spyOn(ActualLaundryInvoiceRepository.prototype,"insert").mockImplementation(async function(this:ActualLaundryInvoiceRepository,value){const result=await original.call(this,value);await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["document:view"]},data:{archivedAt:new Date()}}));return result;});await expect(publishActualLaundryInvoice(f.actor,{draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:nonce},f.deps)).rejects.toBeInstanceOf(InventoryCatalogAccessError);expect(await withTenant(db,f.organizationId,tx=>new ActualLaundryInvoiceRepository(tx,f.organizationId).page(f.batch.batchId))).toEqual([]);expect(await withTenant(db,f.organizationId,tx=>tx.outboxEvent.count({where:{organizationId:f.organizationId,idempotencyKey:"laundry-actual-invoice:"+nonce}}))).toBe(0);vi.restoreAllMocks();const other=await associationFixture(),next=await previewActualLaundryInvoice(other.actor,other.input,other.deps),recorded=await publishActualLaundryInvoice(other.actor,{draft:next.draft,reviewFingerprint:next.reviewFingerprint,idempotencyKey:randomUUID()},other.deps);await expect(getActualLaundryInvoice(f.actor,{id:recorded.associationId},f.deps)).rejects.toBeInstanceOf(InventoryCatalogAccessError);});
it("requires explicit correction for another native invoice revision or retained estimate and rejects rewritten monetary evidence",async()=>{
 const f=await associationFixture(),review=await previewActualLaundryInvoice(f.actor,f.input,f.deps),first=await publishActualLaundryInvoice(f.actor,{draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);await expect(withTenant(db,f.organizationId,tx=>tx.$executeRawUnsafe("UPDATE laundry_actual_invoice SET total=1 WHERE organization_id=$1::uuid AND id=$2::uuid",f.organizationId,first.associationId))).rejects.toThrow(/immutable/);
 await updateSupplierInvoice(f.actor,{id:f.invoice.id,expectedVersion:0,invoiceNumber:f.revision.invoiceNumber,currency:"MAD",purpose:f.revision.purpose,issuedOn:f.revision.issuedOn.toISOString().slice(0,10),dueOn:null,lines:[{propertyId:f.property.id,reservationId:f.reservation.id,category:"laundry",costCenter:null,amount:"172.00"},{propertyId:f.property.id,reservationId:f.reservation.id,category:"laundry",costCenter:null,amount:"23.00"}],reason:"Retain original invoice revision history while recording another original supplier line"},f.deps);const revision=await withTenant(db,f.organizationId,tx=>tx.supplierInvoiceRevision.findFirstOrThrow({where:{organizationId:f.organizationId,invoiceId:f.invoice.id,version:1},include:{lines:{orderBy:{position:"asc"}}}})),updated={...f.input,selection:{...f.selection,revisionId:revision.id,lineIds:[revision.lines[0].id]}};await expect(previewActualLaundryInvoice(f.actor,updated,f.deps)).rejects.toThrow();const corrected=await previewActualLaundryInvoice(f.actor,{...updated,operation:"REPLACE",supersedesId:first.associationId},f.deps),second=await publishActualLaundryInvoice(f.actor,{draft:corrected.draft,reviewFingerprint:corrected.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);expect((await getActualLaundryInvoice(f.actor,{id:first.associationId},f.deps)).receipt.actual.total.amount).toBe("172.00");const baselineReview=await previewExpectedLaundryInvoice(f.actor,{...f.expected.draft,reason:"Retain another explicit expected baseline without changing any original monetary evidence"},f.deps),baseline=await publishExpectedLaundryInvoice(f.actor,{draft:baselineReview.draft,reviewFingerprint:baselineReview.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);await expect(previewActualLaundryInvoice(f.actor,{...updated,expectedInvoiceId:baseline.assessmentId,selection:{...updated.selection,lineIds:[revision.lines[1].id]}},f.deps)).rejects.toThrow();expect((await getActualLaundryInvoice(f.actor,{id:second.associationId},f.deps)).active).toBe(true);
});
async function varianceFixture(){
 const f=await associationFixture(),review=await previewActualLaundryInvoice(f.actor,f.input,f.deps),recorded=await publishActualLaundryInvoice(f.actor,{draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);
 return{...f,recorded,source:{provider:"LAUNDRY" as const,id:f.expected.assessmentId},varianceDeps:{...f.deps,authorizeSource:authorizeVarianceSource}};
}
it("withholds the full queue and detail when a laundry receipt archive policy expires", async () => {
 const f = await varianceFixture();
 await withTenant(db, f.organizationId, async tx => {
  const config = new ConfigRuleRepository(tx, f.organizationId);
  const policy = await config.resolve({ key: "documents.archive", scopes: [{ scopeType: "property", scopeId: f.property.id }] });
  if (!policy) throw new Error("Expected the original property archive policy");
  await config.retireVersion({ ruleId: policy.id, effectiveFrom: new Date(), createdBy: f.account.id,
   reason: "End the property receipt archive policy after recording the original invoice" });
 });
 const reads = () => withTenant(db, f.organizationId, tx => tx.auditLog.count({
  where: { organizationId: f.organizationId, action: { in: ["finance.variance_workflow.read", "reconciliation.variance_center.read"] } }
 }));
 const before = await reads();
 await expect(readVarianceCenter(f.actor, { provider: "LAUNDRY", status: "ALL" }, f.varianceDeps))
  .rejects.toBeInstanceOf(VarianceWorkflowConfigurationError);
 await expect(readVarianceWorkflow(f.actor, { source: f.source }, f.varianceDeps))
  .rejects.toBeInstanceOf(VarianceWorkflowConfigurationError);
 expect(await reads()).toBe(before);
});
it("withholds a laundry variance and rolls back its read audit when receipt permission changes after source capture",async()=>{
 const f=await varianceFixture();
 const original=originalPrototypeMethod(VarianceWorkflowRepository.prototype,"source");
 let withdrawn=false;
 vi.spyOn(VarianceWorkflowRepository.prototype,"source").mockImplementation(async function(this:VarianceWorkflowRepository,input){
  const result=await original.call(this,input);
  if(!withdrawn&&input.provider==="LAUNDRY"&&input.id===f.source.id){
   withdrawn=true;
   await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["document:view"]},data:{archivedAt:new Date()}}));
  }
  return result;
 });
 await expect(readVarianceWorkflow(f.actor,{source:f.source},f.varianceDeps)).rejects.toBeInstanceOf(VarianceWorkflowSourceError);
 expect(withdrawn).toBe(true);
 const audits=await withTenant(db,f.organizationId,tx=>tx.auditLog.count({where:{organizationId:f.organizationId,
  resourceId:f.source.id,action:"finance.variance_workflow.read"}}));
 expect(audits).toBe(0);
});
it("routes exact laundry totals through the existing variance queue and attributed resolution/recovery without another posting",async()=>{
 const f=await varianceFixture(),detail=varianceDetailSchema.parse(await readVarianceWorkflow(f.actor,{source:f.source},f.varianceDeps));
 expect(detail).toMatchObject({status:"OPEN",facts:{kind:"MONEY",currency:"MAD",expected:"159.00",actual:"172.00",variance:"13.00"}});
 const queue=await readVarianceCenter(f.actor,{provider:"LAUNDRY",status:"ALL"},f.varianceDeps);expect(queue.items.map(row=>row.detail.source.id)).toEqual([f.source.id]);
 const assignment={source:f.source,operation:"ASSIGN",assignedTo:f.actor.actorId,version:detail.version,sourceFingerprint:detail.sourceFingerprint,reason:"Assign review of the actual original laundry variance"},assigned=await commandVarianceWorkflow(f.actor,{intent:assignment,idempotencyKey:randomUUID()},f.varianceDeps);
 const current=await readVarianceWorkflow(f.actor,{source:f.source},f.varianceDeps),intent={source:f.source,operation:"RESOLVE",version:assigned.version,sourceFingerprint:current.sourceFingerprint,reason:"Review the retained estimate against the original supplier receipt",action:"Accept the documented original thirteen dirham difference"},nonce=randomUUID();
 await expect(commandVarianceWorkflow(f.actor,{intent,idempotencyKey:nonce},f.varianceDeps)).rejects.toBeInstanceOf(VarianceWorkflowSourceError);
 await withTenant(db,f.organizationId,async tx=>{const grant=await tx.roleAssignment.findFirstOrThrow({where:{organizationId:f.organizationId,id:f.grants["supplier_invoice:edit"]}}),permission=await tx.permission.findFirstOrThrow({where:{organizationId:f.organizationId,key:"supplier_invoice:approve"}});await tx.rolePermission.create({data:{organizationId:f.organizationId,roleId:grant.roleId,permissionId:permission.id}});});
 const actor={...f.actor,authContext:{...await authContextForAccount(f.organizationId,f.account.id,{db}),personId:f.person.id}},resolved=await commandVarianceWorkflow(actor,{intent,idempotencyKey:nonce},f.varianceDeps);
 expect(await recoverVarianceWorkflow(actor,{source:f.source,idempotencyKey:nonce},f.varianceDeps)).toMatchObject({receipt:{eventId:resolved.eventId}});
 expect(await readVarianceWorkflow(actor,{source:f.source},f.varianceDeps)).toMatchObject({status:"RESOLVED",assignedTo:actor.actorId,resolvedBy:actor.actorId});
 expect((await readVarianceWorkflowHistory(actor,{source:f.source},f.varianceDeps)).rows).toHaveLength(2);
 expect(await withTenant(db,f.organizationId,async tx=>({journal:await tx.financialTransaction.count({where:{organizationId:f.organizationId}}),stock:await tx.inventoryMovement.count({where:{organizationId:f.organizationId}})}))).toEqual({journal:0,stock:0});
});
it("marks changed original laundry revisions unavailable for resolution and preserves the original comparison",async()=>{
 const f=await varianceFixture(),before=await readVarianceWorkflow(f.actor,{source:f.source},f.varianceDeps);
 await updateSupplierInvoice(f.actor,{id:f.invoice.id,expectedVersion:0,invoiceNumber:f.revision.invoiceNumber,currency:"MAD",purpose:f.revision.purpose,issuedOn:f.revision.issuedOn.toISOString().slice(0,10),dueOn:null,lines:[{propertyId:f.property.id,reservationId:f.reservation.id,category:"laundry",costCenter:null,amount:"180.00"}],reason:"Record a corrected native supplier invoice without replacing original evidence"},f.deps);
 const changed=await readVarianceWorkflow(f.actor,{source:f.source},f.varianceDeps);expect(changed).toMatchObject({status:"SOURCE_CHANGED",facts:{actual:"172.00",variance:"13.00"}});expect(changed.sourceFingerprint).not.toBe(before.sourceFingerprint);
 await expect(commandVarianceWorkflow(f.actor,{intent:{source:f.source,version:changed.version,sourceFingerprint:changed.sourceFingerprint,operation:"ASSIGN",assignedTo:f.actor.actorId,reason:"A changed original source must be corrected before resolution"},idempotencyKey:randomUUID()},f.varianceDeps)).rejects.toBeInstanceOf(VarianceWorkflowSourceError);
 const revision=await withTenant(db,f.organizationId,tx=>tx.supplierInvoiceRevision.findFirstOrThrow({where:{organizationId:f.organizationId,invoiceId:f.invoice.id,version:1},include:{lines:true}})),review=await previewActualLaundryInvoice(f.actor,{...f.input,operation:"REPLACE",supersedesId:f.recorded.associationId,selection:{...f.selection,revisionId:revision.id,lineIds:revision.lines.map(line=>line.id)}},f.deps);
 await publishActualLaundryInvoice(f.actor,{draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);
 expect(await readVarianceWorkflow(f.actor,{source:f.source},f.varianceDeps)).toMatchObject({status:"OPEN",facts:{actual:"180.00",variance:"21.00"}});
});
it("keeps unmatched laundry currencies separate, handles unlinking and denies withdrawn receipt or foreign tenant authority",async()=>{
 const f=await varianceFixture(),revision=await updateSupplierInvoice(f.actor,{id:f.invoice.id,expectedVersion:0,invoiceNumber:f.revision.invoiceNumber,currency:"EUR",purpose:f.revision.purpose,issuedOn:f.revision.issuedOn.toISOString().slice(0,10),dueOn:null,lines:[{propertyId:f.property.id,reservationId:f.reservation.id,category:"laundry",costCenter:null,amount:"172.00"}],reason:"Keep the supplier actual original currency without inventing foreign exchange"},f.deps);expect(revision.id).toBe(f.invoice.id);
 const current=await withTenant(db,f.organizationId,tx=>tx.supplierInvoiceRevision.findFirstOrThrow({where:{organizationId:f.organizationId,invoiceId:f.invoice.id,version:1},include:{lines:true}})),review=await previewActualLaundryInvoice(f.actor,{...f.input,operation:"REPLACE",supersedesId:f.recorded.associationId,selection:{...f.selection,revisionId:current.id,lineIds:current.lines.map(line=>line.id)}},f.deps),replaced=await publishActualLaundryInvoice(f.actor,{draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);
 expect(varianceDetailSchema.parse(await readVarianceWorkflow(f.actor,{source:f.source},f.varianceDeps))).toMatchObject({status:"SOURCE_CHANGED",facts:{kind:"UNAVAILABLE",variance:null,reason:"CURRENCY_MISMATCH",expectedMoney:{amount:"159.00",currency:"MAD"},actualMoney:[{amount:"172.00",currency:"EUR"}]}});
 const unlink=await previewActualLaundryInvoice(f.actor,{...replaced.draft,operation:"VOID",supersedesId:replaced.associationId},f.deps);await publishActualLaundryInvoice(f.actor,{draft:unlink.draft,reviewFingerprint:unlink.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);
 expect(await readVarianceWorkflow(f.actor,{source:f.source},f.varianceDeps)).toMatchObject({status:"SOURCE_CHANGED",facts:{kind:"UNAVAILABLE",reason:"NO_ACTUAL",actualMoney:[]}});
 const other=await varianceFixture();await expect(readVarianceWorkflow(f.actor,{source:other.source},f.varianceDeps)).rejects.toBeInstanceOf(VarianceWorkflowSourceError);
 await withTenant(db,other.organizationId,tx=>tx.roleAssignment.update({where:{id:other.grants["document:view"]},data:{archivedAt:new Date()}}));await expect(readVarianceWorkflow(other.actor,{source:other.source},other.varianceDeps)).rejects.toBeInstanceOf(VarianceWorkflowSourceError);
});
async function priceChangeFixture(){
 const f=await varianceFixture(),context=laundryPriceChangeContextSchema.parse(await readLaundryPriceChange(f.actor,{associationId:f.recorded.associationId},f.deps));
 const draft={kind:"CREATE",supplierId:context.basis.supplier.id,scope:context.basis.scope,policy:{...context.basis.policy,prices:context.basis.policy.prices.map(price=>({...price,amount:price.item===f.item.key?"17.20":price.amount}))},lifecycle:"DRAFT",effectiveFrom:new Date().toISOString(),effectiveTo:null,evidence:context.evidence,reason:"Confirm original supplier-stated unit rates without inferring tax or charges from the invoice total"};
 return{...f,priceContext:context,priceDraft:draft};
}
it("rejects a newer native supplier price version committed during the protected price read",async()=>{
 const f=await priceChangeFixture();
 const prior=originalPrototypeMethod(SupplierPriceRepository.prototype,"head");
 const latest=originalPrototypeMethod(ConfigRuleRepository.prototype,"latestScopeMetadata");
 let basisSelected=false,recorded=false;
 vi.spyOn(ConfigRuleRepository.prototype,"latestScopeMetadata").mockImplementation(function(this:ConfigRuleRepository,...input){
  if(input[0]===f.key)basisSelected=true;
  return latest.apply(this,input);
 });
 vi.spyOn(SupplierPriceRepository.prototype,"head").mockImplementation(async function(this:SupplierPriceRepository,id){
  const result=await prior.call(this,id);
  if(basisSelected&&id===f.priceContext.basis.id&&!recorded){
   recorded=true;
   const update={...f.priceDraft,evidence:undefined,reason:"Record a new native supplier price draft while the original price is being read"};
   const review=await previewSupplierPrice(f.actor,update,f.deps);
   await publishSupplierPrice(f.actor,{draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);
  }
  return result;
 });
 await expect(readLaundryPriceChange(f.actor,{associationId:f.recorded.associationId},f.deps)).rejects.toBeInstanceOf(InventoryCatalogConflictError);
 expect(recorded).toBe(true);
});
it("detects a possible laundry rate change and publishes/replays a source-bound native price version without changing prior invoices or stock",async()=>{
 const f=await priceChangeFixture();expect(f.priceContext).toMatchObject({state:"POSSIBLE_CHANGE",expected:{amount:"159.00"},actual:{amount:"172.00"},affected:[f.item.key]});
 const review=await previewSupplierPrice(f.actor,f.priceDraft,f.deps),nonce=randomUUID(),command={draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:nonce},saved=await Promise.all([publishSupplierPrice(f.actor,command,f.deps),publishSupplierPrice(f.actor,command,f.deps)]);expect(saved[0].versionId).toBe(saved[1].versionId);expect(saved.map(row=>row.replayed).sort()).toEqual([false,true]);
 expect(await recoverSupplierPrice(f.actor,{idempotencyKey:nonce},f.deps)).toMatchObject({recorded:true,receipt:{versionId:saved[0].versionId,draft:{evidence:{associationId:f.recorded.associationId}}}});
 const published=await getSupplierPriceVersion(f.actor,{id:saved[0].versionId},f.deps),original=await getSupplierPriceVersion(f.actor,{id:f.priceContext.basis.id},f.deps);expect(published.policy.prices.find(price=>price.item===f.item.key)?.amount).toBe("17.20");expect(original.policy.prices.find(price=>price.item===f.item.key)?.amount).toBe("15.90");expect(published.policy.billing).toEqual(original.policy.billing);
 expect(await readVarianceWorkflow(f.actor,{source:f.source},f.varianceDeps)).toMatchObject({facts:{expected:"159.00",actual:"172.00",variance:"13.00"}});
 expect(await withTenant(db,f.organizationId,async tx=>({journal:await tx.financialTransaction.count({where:{organizationId:f.organizationId}}),stock:await tx.inventoryMovement.count({where:{organizationId:f.organizationId}}),invoices:await tx.supplierInvoice.count({where:{organizationId:f.organizationId}})}))).toEqual({journal:0,stock:0,invoices:1});
});
it("rejects stale laundry rate bases, changed billing/currency, absent confirmation and unrelated tenant evidence",async()=>{
 const f=await priceChangeFixture();
 await expect(previewSupplierPrice(f.actor,{...f.priceDraft,evidence:{...f.priceDraft.evidence,confirmedUnitPrices:false}},f.deps)).rejects.toThrow();
 await expect(previewSupplierPrice(f.actor,{...f.priceDraft,policy:{...f.priceDraft.policy,currency:"EUR"}},f.deps)).rejects.toThrow();
 await expect(previewSupplierPrice(f.actor,{...f.priceDraft,policy:{...f.priceDraft.policy,billing:{quantityBasis:"SENT",billableConditions:["USABLE"]}}},f.deps)).rejects.toThrow();
 const independent={...f.priceDraft,evidence:undefined,reason:"Retain a newer native supplier price draft before reviewing another update"},review=await previewSupplierPrice(f.actor,independent,f.deps);await publishSupplierPrice(f.actor,{draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);
 await expect(previewSupplierPrice(f.actor,f.priceDraft,f.deps)).rejects.toThrow();
 const other=await varianceFixture();await expect(readLaundryPriceChange(other.actor,{associationId:f.recorded.associationId},other.deps)).rejects.toBeInstanceOf(InventoryCatalogAccessError);
});
it("rolls back a laundry price version when original receipt access is withdrawn after native insertion and protects recovery disclosure",async()=>{
 const f=await priceChangeFixture(),review=await previewSupplierPrice(f.actor,f.priceDraft,f.deps),nonce=randomUUID(),original=originalPrototypeMethod(SupplierPriceRepository.prototype,"insertReference");
 vi.spyOn(SupplierPriceRepository.prototype,"insertReference").mockImplementation(async function(this:SupplierPriceRepository,input){const result=await original.call(this,input);await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["document:view"]},data:{archivedAt:new Date()}}));return result;});
 await expect(publishSupplierPrice(f.actor,{draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:nonce},f.deps)).rejects.toBeInstanceOf(InventoryCatalogAccessError);vi.restoreAllMocks();
 expect(await withTenant(db,f.organizationId,tx=>tx.outboxEvent.count({where:{organizationId:f.organizationId,idempotencyKey:"laundry-supplier-price:"+nonce}}))).toBe(0);
 await expect(readLaundryPriceChange(f.actor,{associationId:f.recorded.associationId},f.deps)).rejects.toBeInstanceOf(InventoryCatalogAccessError);
 const other=await priceChangeFixture(),next=await previewSupplierPrice(other.actor,other.priceDraft,other.deps),savedNonce=randomUUID();await publishSupplierPrice(other.actor,{draft:next.draft,reviewFingerprint:next.reviewFingerprint,idempotencyKey:savedNonce},other.deps);await withTenant(db,other.organizationId,tx=>tx.roleAssignment.update({where:{id:other.grants["document:view"]},data:{archivedAt:new Date()}}));await expect(recoverSupplierPrice(other.actor,{idempotencyKey:savedNonce},other.deps)).rejects.toBeInstanceOf(InventoryCatalogAccessError);
});
async function fixture(){
 const f=await nativeSupplierPriceFixture(admin,db),grants:Record<string,string>={};
 await withTenant(db,f.organizationId,async tx=>{
  for(const key of["supplier_invoice:create","supplier_invoice:edit","document:create","document:view","property_finance:view","audit_log:view","audit_log:export"]){const permission=await tx.permission.findFirstOrThrow({where:{organizationId:f.organizationId,key}}),role=await tx.role.create({data:{organizationId:f.organizationId,key:"actual_laundry_invoice_"+randomUUID(),name:"Actual native invoice evidence authority "+key}});await tx.rolePermission.create({data:{organizationId:f.organizationId,roleId:role.id,permissionId:permission.id}});grants[key]=(await tx.roleAssignment.create({data:{organizationId:f.organizationId,userAccountId:f.account.id,personId:f.person.id,roleId:role.id,scopeType:"organization",validFrom:new Date("2020-01-01")}})).id;}
  await new ConfigRuleRepository(tx,f.organizationId).createVersion({key:"documents.archive",scopeType:"property",scopeId:f.property.id,createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),reason:"Configure actual original encrypted laundry supplier invoice retention",value:{source:"NATIVE_DOCUMENT_ARCHIVE",encryption:"APP_MANAGED_AEAD",history:"APPEND_ONLY",downloads:"AUTHORIZED_SERVER_PROXY",storage_url_seconds:30,upload_admission:{window_seconds:3600,max_requests:100},upload_transport:{window_seconds:3600,max_requests:100},types:[{key:"laundry_invoice",labels:{en:"Laundry invoice",fr:"Facture de blanchisserie",ar:"فاتورة الغسيل"},category:"INVOICE",sources:["PROPERTY"],privacy:["financial"],content_types:["application/pdf"],max_bytes:1048576}]}});
 });
 const actor={...f.actor,authContext:{...await authContextForAccount(f.organizationId,f.account.id,{db}),personId:f.person.id}},input={supplierId:f.supplier.id,invoiceNumber:"ORIGINAL-LAUNDRY-"+randomUUID(),currency:"MAD",purpose:"Actual original laundry invoice recorded through the canonical financial writer",issuedOn:new Date().toISOString().slice(0,10),dueOn:null,lines:[{propertyId:f.property.id,reservationId:f.reservation.id,category:"laundry",costCenter:null,amount:"172.00"}],idempotencyKey:randomUUID(),reason:"Retain the actual supplier amount without creating a second expense"},invoice=await createSupplierInvoice(actor,input,f.deps),revision=await withTenant(db,f.organizationId,tx=>tx.supplierInvoiceRevision.findFirstOrThrow({where:{organizationId:f.organizationId,invoiceId:invoice.id},include:{lines:true}})),bytes=Buffer.from("%PDF-1.7\nActual original laundry invoice "+input.invoiceNumber+" 172.00 MAD\n%%EOF\n"),env:NodeJS.ProcessEnv={NODE_ENV:"test",ENCRYPTION_KEYS:"owned_laundry:"+randomBytes(32).toString("base64")},objects=await nativeDocumentObjectFixture(env);
 try{
  const metadata={documentId:null,source:{kind:"PROPERTY"as const,id:f.property.id},typeKey:"laundry_invoice",kind:"FILE"as const,locale:"en"as const,title:"Original laundry invoice",fileName:"original-laundry-invoice.pdf",contentType:"application/pdf"as const,fileSize:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex"),supersedesId:null,effectiveFrom:null,templateKey:null},review=await reviewDocumentUpload(actor,metadata,{db,env}),admission=await admitDocumentUpload(actor,{...metadata,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID(),reason:"Retain actual original supplier invoice bytes in the existing private archive"},{db,env}),saved=await uploadDocumentBytes(actor,{admissionId:admission.id},bytes,{db,env,objects:objects.objects});if(!saved.version)throw Error("Actual original encrypted laundry invoice required");
  return{...f,actor,input,invoice,revision,grants:{...f.grants,...grants},selection:{invoiceId:invoice.id,revisionId:revision.id,lineIds:revision.lines.map(line=>line.id),receiptVersionId:saved.version.id},context:{supplierId:f.supplier.id,propertyIds:[f.property.id],reservationIds:[f.reservation.id]},sha256:metadata.sha256};
 }finally{await objects.close();}
}
it("proves actual native invoice entry and its original encrypted receipt without posting, paying or moving stock",async()=>{
 const f=await fixture(),facts=()=>withTenant(db,f.organizationId,async tx=>({journals:await tx.financialTransaction.count({where:{organizationId:f.organizationId}}),postings:await tx.posting.count({where:{organizationId:f.organizationId}}),stock:await tx.inventoryMovement.count({where:{organizationId:f.organizationId}})})),before=await facts(),source=await withTenant(db,f.organizationId,async tx=>{const value=await inspectActualLaundryInvoiceSource(f.actor,tx,f.selection,f.context);await value.recheck();return value;});expect(source).toMatchObject({invoice:{id:f.invoice.id,revisionId:f.revision.id,state:"DRAFT",supplierId:f.supplier.id},total:{amount:"172.00",currency:"MAD"},receipt:{versionId:f.selection.receiptVersionId,sha256:f.sha256}});expect(source.lines).toHaveLength(1);expect(await facts()).toEqual(before);
});
it("rejects foreign supplier/property ancestry and detects a later native invoice revision",async()=>{
 const f=await fixture();for(const context of[{...f.context,supplierId:randomUUID()},{...f.context,propertyIds:[randomUUID()]}])await expect(withTenant(db,f.organizationId,tx=>inspectActualLaundryInvoiceSource(f.actor,tx,f.selection,context))).rejects.toBeInstanceOf(InventoryCatalogAccessError);
 await withTenant(db,f.organizationId,async tx=>{const source=await inspectActualLaundryInvoiceSource(f.actor,tx,f.selection,f.context);await updateSupplierInvoice(f.actor,{id:f.invoice.id,expectedVersion:0,invoiceNumber:f.input.invoiceNumber,currency:f.input.currency,purpose:f.input.purpose,issuedOn:f.input.issuedOn,dueOn:null,lines:[{...f.input.lines[0],amount:"180.00"}],reason:"A new native revision retains the original invoice evidence"},f.deps);await expect(source.recheck()).rejects.toBeInstanceOf(InventoryCatalogAccessError);});await expect(withTenant(db,f.organizationId,tx=>inspectActualLaundryInvoiceSource(f.actor,tx,f.selection,f.context))).rejects.toBeInstanceOf(InventoryCatalogAccessError);expect((await withTenant(db,f.organizationId,tx=>inspectActualLaundryInvoiceSource(f.actor,tx,f.selection,f.context,true))).total.amount).toBe("172.00");
});
it("fails closed when financial authority disappears after the final receipt metadata read",async()=>{
 const f=await fixture(),original=originalPrototypeMethod(DocumentRepository.prototype,"version");vi.spyOn(DocumentRepository.prototype,"version").mockImplementation(async function(this:DocumentRepository,...args){const result=await original.apply(this,args);await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["supplier_invoice:view"]},data:{archivedAt:new Date()}}));return result;});await expect(withTenant(db,f.organizationId,tx=>inspectActualLaundryInvoiceSource(f.actor,tx,f.selection,f.context))).rejects.toBeInstanceOf(InventoryCatalogAccessError);
});
it("reviews original custody, expected estimate, actual invoice revision and receipt together without a second accounting engine",async()=>{
 const f=await fixture(),policy={...f.policy,billing:{quantityBasis:"PLANNED",billableConditions:["USABLE"]}},quote=await createConfigRuleVersion(f.actor,{key:f.key,valueJson:JSON.stringify(policy),scopeType:"organization",lifecycle:"ACTIVE",effectiveFrom:new Date("2020-01-01"),reason:"Configure the actual original laundry quote for native invoice comparison"},f.deps),draft={sourceLocationId:f.home.id,outboundTransitId:f.outbound.id,laundryLocationId:f.laundry.id,inboundTransitId:f.inbound.id,returnLocationId:f.home.id,supplierId:f.supplier.id,reservationId:f.reservation.id,lines:[{itemId:f.item.id,condition:"USABLE",quantity:"10"}],reason:"Actual original planned custody before supplier invoice association"},batchReview=await previewLaundryBatch(f.actor,draft,f.deps),batch=await createLaundryBatch(f.actor,{draft:batchReview.draft,reviewFingerprint:batchReview.reviewFingerprint,idempotencyKey:randomUUID()},f.deps),expectedReview=await previewExpectedLaundryInvoice(f.actor,{batchId:batch.batchId,quoteVersionId:quote.id,pricingPropertyId:f.property.id,priceAt:new Date().toISOString(),reason:"Retain the original native laundry cost baseline"},f.deps),expected=await publishExpectedLaundryInvoice(f.actor,{draft:expectedReview.draft,reviewFingerprint:expectedReview.reviewFingerprint,idempotencyKey:randomUUID()},f.deps),input={batchId:batch.batchId,expectedInvoiceId:expected.assessmentId,selection:f.selection,reason:"Review the actual original invoice and its original uploaded evidence"},preview=await previewActualLaundryInvoice(f.actor,input,f.deps);
 expect(preview.expected).toMatchObject({id:expected.assessmentId,total:"159.00",currency:"MAD"});expect(preview.actual).toMatchObject({invoice:{id:f.invoice.id,revisionId:f.revision.id},total:{amount:"172.00",currency:"MAD"},receipt:{sha256:f.sha256}});expect(await withTenant(db,f.organizationId,async tx=>({financial:await tx.financialTransaction.count({where:{organizationId:f.organizationId}}),stock:await tx.inventoryMovement.count({where:{organizationId:f.organizationId}}),invoices:await tx.supplierInvoice.count({where:{organizationId:f.organizationId}})}))).toEqual({financial:0,stock:0,invoices:1});
});

async function associationFixture(){ const f=await fixture(),policy={...f.policy,billing:{quantityBasis:"PLANNED",billableConditions:["USABLE"]}},quote=await createConfigRuleVersion(f.actor,{key:f.key,valueJson:JSON.stringify(policy),scopeType:"organization",lifecycle:"ACTIVE",effectiveFrom:new Date("2020-01-01"),reason:"Configure the actual original laundry quote for native invoice comparison"},f.deps),draft={sourceLocationId:f.home.id,outboundTransitId:f.outbound.id,laundryLocationId:f.laundry.id,inboundTransitId:f.inbound.id,returnLocationId:f.home.id,supplierId:f.supplier.id,reservationId:f.reservation.id,lines:[{itemId:f.item.id,condition:"USABLE",quantity:"10"}],reason:"Actual original planned custody before supplier invoice association"},batchReview=await previewLaundryBatch(f.actor,draft,f.deps),batch=await createLaundryBatch(f.actor,{draft:batchReview.draft,reviewFingerprint:batchReview.reviewFingerprint,idempotencyKey:randomUUID()},f.deps),expectedReview=await previewExpectedLaundryInvoice(f.actor,{batchId:batch.batchId,quoteVersionId:quote.id,pricingPropertyId:f.property.id,priceAt:new Date().toISOString(),reason:"Retain the original native laundry cost baseline"},f.deps),expected=await publishExpectedLaundryInvoice(f.actor,{draft:expectedReview.draft,reviewFingerprint:expectedReview.reviewFingerprint,idempotencyKey:randomUUID()},f.deps),input={batchId:batch.batchId,expectedInvoiceId:expected.assessmentId,selection:f.selection,reason:"Review the actual original invoice and its original uploaded evidence"};return{...f,batch,expected,input};}
