import {randomUUID,randomBytes,createHash} from "node:crypto";
import {PrismaClient,type Prisma} from "@prisma/client";
import {it,expect,beforeAll,afterAll,afterEach,vi} from "vitest";
import {withTenant} from "@/platform/db/tenant";
import {authContextForAccount} from "@/platform/authz/account-context";
import {nativeSupplierPriceFixture} from "./support/laundry-pricing-fixture";
import {provisionIntegrationRole} from "./support/database-role";
import {originalPrototypeMethod} from "./support/original-prototype-method";
import {reportOperationIssue} from "@/modules/reservations/application/operation-evidence";
import {previewMaintenanceIssueContext} from "@/modules/maintenance/application/issue-context-service";
import {MaintenanceIssueAccessError} from "@/modules/maintenance/domain/issue-context";
import {DocumentRepository} from "@/modules/documents/infrastructure/document-repository";
import {previewMaintenanceIssueLink,publishMaintenanceIssueLink,recoverMaintenanceIssueLink,maintenanceIssueCommandStatus} from "@/modules/maintenance/application/issue-link-service";
import {MaintenanceIssueContextRepository} from "@/modules/maintenance/infrastructure/issue-context-repository";
import {readMaintenanceIssue} from "@/modules/maintenance/application/issue-read-service";
import {readMaintenanceIssueHistory} from "@/modules/maintenance/application/issue-history-service";
import {maintenanceIssueSourceChoices} from "@/modules/maintenance/application/issue-source-choices";
import {createSupplier} from "@/modules/finance/application/supplier-service";
import {listAuditHistory} from "@/modules/audit/application/audit-service";
import {MaintenanceIssueConflictError} from "@/modules/maintenance/domain/issue-context";
import {createExpenseDraft} from "@/modules/finance/application/expense-service";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {reviewDocumentUpload,admitDocumentUpload,uploadDocumentBytes} from "@/modules/documents/application/document-archive";
import {nativeDocumentObjectFixture} from "./support/document-object-store-fixture";
import {createServer} from "node:http";
import {attachOperationEvidence} from "@/modules/reservations/application/operation-evidence";
let admin:PrismaClient,db:PrismaClient;
beforeAll(async()=>{
 const url=new URL(process.env.TEST_DATABASE_URL!);if(!["127.0.0.1","localhost"].includes(url.hostname)||!(url.pathname.startsWith("/alvillas_automation_")||process.env.GITHUB_ACTIONS==="true"&&url.pathname==="/alvillas_os"))throw Error("Owned maintenance context database required");
 admin=new PrismaClient({datasourceUrl:url.toString()});await provisionIntegrationRole(admin,"alvillas_ops_tests");url.username=url.password="alvillas_ops_tests";db=new PrismaClient({datasourceUrl:url.toString()});
});
afterEach(()=>vi.restoreAllMocks());afterAll(async()=>{await db?.$disconnect();await admin?.$disconnect();});
async function fixture(extraKeys:string[]=[]){
 const f=await nativeSupplierPriceFixture(admin,db),grants:Record<string,string>={};
 // Global guest records require their own authority; a booking grant alone
 // cannot expose another personal record through a linked operational issue.
 await withTenant(db,f.organizationId,async tx=>{for(const key of new Set(["task:view","issue:view","issue:create","issue:edit","audit_log:view","team_member:view","guest:view",...extraKeys])){const permission=await tx.permission.findFirstOrThrow({where:{organizationId:f.organizationId,key}}),role=await tx.role.create({data:{organizationId:f.organizationId,key:"maintenance_context_"+randomUUID(),name:"Original maintenance context "+key}});await tx.rolePermission.create({data:{organizationId:f.organizationId,roleId:role.id,permissionId:permission.id}});grants[key]=(await tx.roleAssignment.create({data:{organizationId:f.organizationId,userAccountId:f.account.id,personId:f.person.id,roleId:role.id,scopeType:"organization",validFrom:new Date("2020-01-01")}})).id;}});
 const actor={...f.actor,personId:f.person.id,authContext:{...await authContextForAccount(f.organizationId,f.account.id,{db}),personId:f.person.id}},task=await withTenant(db,f.organizationId,tx=>tx.operationTask.findFirstOrThrow({where:{organizationId:f.organizationId,reservationId:f.reservation.id}})),id=await reportOperationIssue(actor,{taskId:task.id,title:"Original maintenance report",description:"A real maintenance issue reported through the native operational writer",severity:"NORMAL",idempotencyKey:randomUUID()},f.deps);
 return{...f,actor,task,issueId:id,grants:{...f.grants,...grants}};
}

function afterIdentityRead<T>(query: Prisma.PrismaPromise<T>, completed: () => Promise<void>) {
 return new Proxy(query, {
  get(target, property, receiver): unknown {
   if (property !== "then") return Reflect.get(target, property, receiver) as unknown;
   const afterRead: typeof target.then = (fulfilled, rejected) => target.then(async rows => {
    await completed();
    return rows;
   }).then(fulfilled, rejected);
   return afterRead;
  },
 });
}
it("reviews original task issues with independent native property, reservation, guest, person and supplier context without financial effects",async()=>{
 const f=await fixture(),sourceIds=[{kind:"PROPERTY",id:f.property.id},{kind:"RESERVATION",id:f.reservation.id},{kind:"GUEST",id:f.reservation.guestId!},{kind:"TASK",id:f.task.id},{kind:"PERSON",id:f.person.id},{kind:"SUPPLIER",id:f.supplier.id}],before=await withTenant(db,f.organizationId,async tx=>({issues:await tx.operationIssue.count({where:{organizationId:f.organizationId}}),money:await tx.financialTransaction.count({where:{organizationId:f.organizationId}}),stock:await tx.inventoryMovement.count({where:{organizationId:f.organizationId}})}));
 const result=await previewMaintenanceIssueContext(f.actor,{issueId:f.issueId,sources:sourceIds},f.deps);expect(result.issue).toMatchObject({id:f.issueId,taskId:f.task.id,propertyId:f.property.id,title:"Original maintenance report"});expect(result.sources.map(source=>source.reference)).toEqual(sourceIds);expect(result.sources.map(source=>source.dataClass)).toEqual(["operational","operational","guest","operational","personal","personal"]);expect(result.reviewFingerprint).toMatch(/^[a-f0-9]{64}$/u);
 expect(await withTenant(db,f.organizationId,async tx=>({issues:await tx.operationIssue.count({where:{organizationId:f.organizationId}}),money:await tx.financialTransaction.count({where:{organizationId:f.organizationId}}),stock:await tx.inventoryMovement.count({where:{organizationId:f.organizationId}})}))).toEqual(before);
 await expect(previewMaintenanceIssueContext(f.actor,{issueId:f.issueId,sources:[{kind:"ASSET",id:randomUUID()}]},f.deps)).rejects.toBeInstanceOf(MaintenanceIssueAccessError);
});
it("rejects a source withdrawn during disclosure and foreign native issues before exposing their context",async()=>{
 const f=await fixture(),other=await fixture();await expect(previewMaintenanceIssueContext(f.actor,{issueId:other.issueId,sources:[]},f.deps)).rejects.toBeInstanceOf(MaintenanceIssueAccessError);
 const original=Reflect.get<typeof DocumentRepository.prototype,"documentSource">(DocumentRepository.prototype,"documentSource");let withdrawn=false;
 vi.spyOn(DocumentRepository.prototype,"documentSource").mockImplementation(async function(this:DocumentRepository,...args){const result=await original.apply(this,args);if(!withdrawn&&args[0].kind==="SUPPLIER"){withdrawn=true;await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["supplier:view"]},data:{archivedAt:new Date()}}));}return result;});
 await expect(previewMaintenanceIssueContext(f.actor,{issueId:f.issueId,sources:[{kind:"SUPPLIER",id:f.supplier.id}]},f.deps)).rejects.toBeInstanceOf(MaintenanceIssueAccessError);
});
it("rechecks source grants after the final Maintenance selector query", async () => {
 const f = await fixture();
 const input = { issueId: f.issueId, kind: "SUPPLIER" };
 const initial = await maintenanceIssueSourceChoices(f.actor, input, f.deps);
 expect(initial.items.map(item => item.reference.id)).toContain(f.supplier.id);
 const disclosureCount = () => withTenant(db, f.organizationId, tx => tx.auditLog.count({
  where: { organizationId: f.organizationId, resourceId: f.issueId, action: "maintenance.issue.sources.read" },
 }));
 const before = await disclosureCount();

 const original = originalPrototypeMethod(MaintenanceIssueContextRepository.prototype, "candidates");
 let reads = 0;
 vi.spyOn(MaintenanceIssueContextRepository.prototype, "candidates").mockImplementation(function (this: MaintenanceIssueContextRepository, selection) {
  return afterIdentityRead(original.call(this, selection), async () => {
   if (++reads === 2) await withTenant(db, f.organizationId, tx => tx.roleAssignment.update({
    where: { id: f.grants["supplier:view"] }, data: { archivedAt: new Date() },
   }));
  });
 });

 await expect(maintenanceIssueSourceChoices(f.actor, input, f.deps)).rejects.toBeInstanceOf(MaintenanceIssueAccessError);
 expect(reads).toBe(2);
 expect(await disclosureCount()).toBe(before);
});

it.each([
 ["context", readMaintenanceIssue, "active"],
 ["history", readMaintenanceIssueHistory, "history"],
] as const)("rechecks source grants after the final Maintenance %s query", async (_view, read, method) => {
 const f = await fixture();
 const input = { issueId: f.issueId };
 const intent = { ...input, expectedVersion: "0", operation: "ATTACH", source: { kind: "SUPPLIER", id: f.supplier.id },
  reason: "Link an authorized supplier before checking late authority withdrawal" };
 const review = await previewMaintenanceIssueLink(f.actor, intent, f.deps);
 await publishMaintenanceIssueLink(f.actor, { intent: review.intent, reviewFingerprint: review.reviewFingerprint, idempotencyKey: randomUUID() }, f.deps);
 expect(JSON.stringify(await read(f.actor, input, f.deps))).toContain(f.supplier.id);

 let reads = 0;
 const revoke = async () => {
  if (++reads === 2) await withTenant(db, f.organizationId, tx => tx.roleAssignment.update({
   where: { id: f.grants["supplier:view"] }, data: { archivedAt: new Date() },
  }));
 };
 const prototype = MaintenanceIssueContextRepository.prototype;
 if (method === "active") {
  const original = originalPrototypeMethod(prototype, "active");
  vi.spyOn(prototype, "active").mockImplementation(function (this: MaintenanceIssueContextRepository, issueId) {
   return afterIdentityRead(original.call(this, issueId), revoke);
  });
 } else {
  const original = originalPrototypeMethod(prototype, "history");
  vi.spyOn(prototype, "history").mockImplementation(function (this: MaintenanceIssueContextRepository, issueId, before) {
   return afterIdentityRead(original.call(this, issueId, before), revoke);
  });
 }

 await expect(read(f.actor, input, f.deps)).rejects.toBeInstanceOf(MaintenanceIssueAccessError);
 expect(reads).toBe(2);
});
it("records original issue links once with immutable attach/detach history, actor recovery and negative closure without changing the issue or money",async()=>{
 const f=await fixture(),intent={issueId:f.issueId,expectedVersion:"0",operation:"ATTACH",source:{kind:"SUPPLIER",id:f.supplier.id},reason:"Link the independently authorized original maintenance supplier"},before=await withTenant(db,f.organizationId,async tx=>({issues:await tx.operationIssue.findMany({where:{organizationId:f.organizationId}}),money:await tx.financialTransaction.count({where:{organizationId:f.organizationId}}),stock:await tx.inventoryMovement.count({where:{organizationId:f.organizationId}})}));
 const review=await previewMaintenanceIssueLink(f.actor,intent,f.deps),nonce=randomUUID(),command={intent:review.intent,reviewFingerprint:review.reviewFingerprint,idempotencyKey:nonce},rows=await Promise.all([publishMaintenanceIssueLink(f.actor,command,f.deps),publishMaintenanceIssueLink(f.actor,command,f.deps)]);expect(rows[0].contextId).toBe(rows[1].contextId);expect(rows.map(row=>row.replayed).sort()).toEqual([false,true]);
 expect(await recoverMaintenanceIssueLink(f.actor,{issueId:f.issueId,idempotencyKey:nonce},f.deps)).toMatchObject({recorded:true,receipt:{contextId:rows[0].contextId,version:"1"}});
 await expect(withTenant(db,f.organizationId,tx=>tx.$executeRawUnsafe("UPDATE maintenance_issue_context SET source_id=$1::uuid WHERE organization_id=$2::uuid AND id=$3::uuid",randomUUID(),f.organizationId,rows[0].contextId))).rejects.toThrow(/ledger rows are append-only/);
 const detach=await previewMaintenanceIssueLink(f.actor,{...intent,expectedVersion:"1",operation:"DETACH",reason:"Unlink the original context without deleting its attributed history"},f.deps);await publishMaintenanceIssueLink(f.actor,{intent:detach.intent,reviewFingerprint:detach.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);
 expect(await withTenant(db,f.organizationId,tx=>new MaintenanceIssueContextRepository(tx,f.organizationId).active(f.issueId))).toEqual([]);expect(await withTenant(db,f.organizationId,tx=>new MaintenanceIssueContextRepository(tx,f.organizationId).history(f.issueId))).toHaveLength(2);
 const next=await previewMaintenanceIssueLink(f.actor,{...intent,expectedVersion:"2"},f.deps),closed=randomUUID();expect(await recoverMaintenanceIssueLink(f.actor,{issueId:f.issueId,idempotencyKey:closed},f.deps)).toEqual({recorded:false,receipt:null});await expect(publishMaintenanceIssueLink(f.actor,{intent:next.intent,reviewFingerprint:next.reviewFingerprint,idempotencyKey:closed},f.deps)).rejects.toThrow();
 expect(await withTenant(db,f.organizationId,async tx=>({issues:await tx.operationIssue.findMany({where:{organizationId:f.organizationId}}),money:await tx.financialTransaction.count({where:{organizationId:f.organizationId}}),stock:await tx.inventoryMovement.count({where:{organizationId:f.organizationId}})}))).toEqual(before);
});
it("rolls back an issue context and receipt when original source permission is withdrawn after insertion",async()=>{
 const f=await fixture(),intent={issueId:f.issueId,expectedVersion:"0",operation:"ATTACH",source:{kind:"SUPPLIER",id:f.supplier.id},reason:"Keep the original supplier authority independent at issue-link commit"},review=await previewMaintenanceIssueLink(f.actor,intent,f.deps),nonce=randomUUID(),original=Reflect.get<typeof MaintenanceIssueContextRepository.prototype,"insert">(MaintenanceIssueContextRepository.prototype,"insert");
 vi.spyOn(MaintenanceIssueContextRepository.prototype,"insert").mockImplementation(async function(this:MaintenanceIssueContextRepository,value){const result=await original.call(this,value);await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["supplier:view"]},data:{archivedAt:new Date()}}));return result;});
 await expect(publishMaintenanceIssueLink(f.actor,{intent:review.intent,reviewFingerprint:review.reviewFingerprint,idempotencyKey:nonce},f.deps)).rejects.toBeInstanceOf(MaintenanceIssueAccessError);vi.restoreAllMocks();
 expect(await withTenant(db,f.organizationId,tx=>new MaintenanceIssueContextRepository(tx,f.organizationId).history(f.issueId))).toEqual([]);expect(await withTenant(db,f.organizationId,tx=>tx.outboxEvent.count({where:{organizationId:f.organizationId,idempotencyKey:"maintenance-issue-context:"+f.actor.actorId+":"+nonce}}))).toBe(0);
});
it("keeps an operational issue readable while masking an independently protected original source",async()=>{
 const f=await fixture(),intent={issueId:f.issueId,expectedVersion:"0",operation:"ATTACH",source:{kind:"SUPPLIER",id:f.supplier.id},reason:"Retain the original issue context without expanding access to its private supplier"},review=await previewMaintenanceIssueLink(f.actor,intent,f.deps),nonce=randomUUID(),recorded=await publishMaintenanceIssueLink(f.actor,{intent:review.intent,reviewFingerprint:review.reviewFingerprint,idempotencyKey:nonce},f.deps);
 expect(await readMaintenanceIssue(f.actor,{issueId:f.issueId},f.deps)).toMatchObject({version:"1",sources:[{state:"VISIBLE",reference:{kind:"SUPPLIER",id:f.supplier.id},dataClass:"personal"}]});
 await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["supplier:view"]},data:{archivedAt:new Date()}}));
 const masked=await readMaintenanceIssue(f.actor,{issueId:f.issueId},f.deps);expect(masked.issue.id).toBe(f.issueId);expect(masked.sources).toEqual([{state:"MASKED",contextId:recorded.contextId,kind:"SUPPLIER"}]);expect(JSON.stringify(masked)).not.toContain(f.supplier.id);await expect(recoverMaintenanceIssueLink(f.actor,{issueId:f.issueId,idempotencyKey:nonce},f.deps)).rejects.toBeInstanceOf(MaintenanceIssueAccessError);
 const status=await maintenanceIssueCommandStatus(f.actor,{issueId:f.issueId,idempotencyKey:nonce},f.deps);expect(status).toMatchObject({state:"RECORDED",contextId:recorded.contextId,version:"1",issueId:f.issueId,idempotencyKey:nonce});expect(JSON.stringify(status)).not.toContain(f.supplier.id);expect(Object.keys(status).sort()).toEqual(["actorId","contextId","idempotencyKey","issueId","organizationId","state","version"]);
});
it("shows original context history only through its independent source authority and masks general audit details",async()=>{
 const f=await fixture(),reason="Private original maintenance context note "+randomUUID(),intent={issueId:f.issueId,expectedVersion:"0",operation:"ATTACH",source:{kind:"SUPPLIER",id:f.supplier.id},reason},review=await previewMaintenanceIssueLink(f.actor,intent,f.deps),recorded=await publishMaintenanceIssueLink(f.actor,{intent:review.intent,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);
 expect(await readMaintenanceIssueHistory(f.actor,{issueId:f.issueId},f.deps)).toMatchObject({items:[{operation:"ATTACH",detail:{reference:{kind:"SUPPLIER",id:f.supplier.id},reason}}],next:null});
 const audit=await listAuditHistory(f.actor,{resourceType:"maintenance_issue_context",resourceId:recorded.contextId},f.deps);expect(audit.rows).toHaveLength(1);expect(JSON.stringify(audit.rows)).not.toContain(reason);
 await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["supplier:view"]},data:{archivedAt:new Date()}}));
 expect(await readMaintenanceIssueHistory(f.actor,{issueId:f.issueId},f.deps)).toMatchObject({items:[{id:recorded.contextId,kind:"SUPPLIER",detail:null}]});
});
it("pages original source choices with opaque actor/filter/permission-bound cursors and no competing catalog",async()=>{
 const f=await fixture(),query="Original source directory "+randomUUID(),ids=[];
 for(let index=0;index<21;index++){const supplier=await createSupplier(f.actor,{displayName:query+" "+index,category:"MAINTENANCE",idempotencyKey:randomUUID(),reason:"Create an original supplier for the actual bounded maintenance source selector"},f.deps);ids.push(supplier.id);}
 const first=await maintenanceIssueSourceChoices(f.actor,{issueId:f.issueId,kind:"SUPPLIER",query},f.deps);expect(first.items).toHaveLength(20);expect(first.next).not.toBeNull();expect(first.authorizationStamp).toMatch(/^[a-f0-9]{64}$/u);
 const second=await maintenanceIssueSourceChoices(f.actor,{issueId:f.issueId,kind:"SUPPLIER",query,cursor:first.next!},f.deps);expect(second.items).toHaveLength(1);expect(second.next).toBeNull();expect(new Set([...first.items,...second.items].map(row=>row.reference.id))).toEqual(new Set(ids));
 await expect(maintenanceIssueSourceChoices(f.actor,{issueId:f.issueId,kind:"SUPPLIER",query:query+" changed",cursor:first.next!},f.deps)).rejects.toBeInstanceOf(MaintenanceIssueConflictError);
 expect(await maintenanceIssueSourceChoices(f.actor,{issueId:f.issueId,kind:"ASSET"},f.deps)).toMatchObject({ready:true,items:[],next:null});
 // A time boundary invalidates a cursor even when no grant row is edited.
 const expires=new Date(Date.now()+60000);await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["supplier:view"]},data:{validTo:expires}}));
 const beforeExpiry=await maintenanceIssueSourceChoices(f.actor,{issueId:f.issueId,kind:"SUPPLIER",query},f.deps);expect(beforeExpiry.next).not.toBeNull();
 vi.spyOn(DocumentRepository.prototype,"clock").mockResolvedValue(new Date(expires.getTime()+1));
 await expect(maintenanceIssueSourceChoices(f.actor,{issueId:f.issueId,kind:"SUPPLIER",query,cursor:beforeExpiry.next!},f.deps)).rejects.toBeInstanceOf(MaintenanceIssueConflictError);vi.restoreAllMocks();
 await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["supplier:view"]},data:{archivedAt:new Date()}}));await expect(maintenanceIssueSourceChoices(f.actor,{issueId:f.issueId,kind:"SUPPLIER",query,cursor:first.next!},f.deps)).rejects.toBeInstanceOf(MaintenanceIssueConflictError);
});
it("links original encrypted documents, archive and field photos and native expense facts without copying or posting their money",async()=>{
 const f=await fixture(["document:view","document:create","property_finance:view","expense:create","expense:view","financial_transaction:view","task:edit"]),env:NodeJS.ProcessEnv={NODE_ENV:"test",ENCRYPTION_KEYS:"owned_maintenance:"+randomBytes(32).toString("base64")},objects=await nativeDocumentObjectFixture(env),png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j36sAAAAASUVORK5CYII=","base64"),photoBytes:Buffer[]=[];
 const photos=createServer((request,response)=>{void(async()=>{if(request.method!=="PUT"||request.headers["content-type"]!=="image/png"){response.writeHead(400).end();return;}for await(const part of request as AsyncIterable<Uint8Array>)photoBytes.push(Buffer.from(part));response.writeHead(200).end();})().catch(()=>response.destroy());});
 await new Promise<void>(resolve=>photos.listen(0,"127.0.0.1",resolve));
 try{
  await withTenant(db,f.organizationId,tx=>new ConfigRuleRepository(tx,f.organizationId).createVersion({key:"documents.archive",scopeType:"property",scopeId:f.property.id,createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),reason:"Retain original maintenance evidence through the existing encrypted archive",value:{source:"NATIVE_DOCUMENT_ARCHIVE",encryption:"APP_MANAGED_AEAD",history:"APPEND_ONLY",downloads:"AUTHORIZED_SERVER_PROXY",storage_url_seconds:30,upload_admission:{window_seconds:3600,max_requests:100},types:[{key:"maintenance_invoice",labels:{en:"Maintenance invoice",fr:"Facture de maintenance",ar:"فاتورة الصيانة"},category:"INVOICE",sources:["PROPERTY"],privacy:["financial"],content_types:["application/pdf"],max_bytes:1048576},{key:"maintenance_photo",labels:{en:"Maintenance photo",fr:"Photo de maintenance",ar:"صورة الصيانة"},category:"PROPERTY",sources:["PROPERTY"],privacy:["operational"],content_types:["image/png"],max_bytes:1048576}]}}));
  async function upload(typeKey:string,contentType:"application/pdf"|"image/png",bytes:Buffer){const metadata={documentId:null,source:{kind:"PROPERTY"as const,id:f.property.id},typeKey,kind:"FILE"as const,locale:"en"as const,title:"Original maintenance "+typeKey,fileName:contentType==="image/png"?"original.png":"original.pdf",contentType,fileSize:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex"),supersedesId:null,effectiveFrom:null,templateKey:null},review=await reviewDocumentUpload(f.actor,metadata,{db,env}),admission=await admitDocumentUpload(f.actor,{...metadata,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID(),reason:"Retain original maintenance bytes in the native encrypted archive"},{db,env}),saved=await uploadDocumentBytes(f.actor,{admissionId:admission.id},bytes,{db,env,objects:objects.objects});if(!saved.version)throw Error("Original maintenance document version required");return saved.version;}
  const invoice=await upload("maintenance_invoice","application/pdf",Buffer.from("%PDF-1.7\nOriginal supplier repair invoice 500.25 MAD\n%%EOF\n")),photo=await upload("maintenance_photo","image/png",png),address=photos.address();if(!address||typeof address==="string")throw Error("Owned field photo storage required");
  const field=await attachOperationEvidence(f.actor,{taskId:f.task.id,note:"Original maintenance field photograph",contentType:"image/png",idempotencyKey:randomUUID()},png,{...f.deps,storage:{createSignedUploadUrl:()=>Promise.resolve({url:"http://127.0.0.1:"+address.port+"/original.png"}),createSignedDownloadUrl:()=>Promise.resolve({url:"http://127.0.0.1:"+address.port+"/original.png"})}});expect(Buffer.concat(photoBytes)).toEqual(png);if(!field.id)throw Error("Original field evidence required");
  const funding=await withTenant(db,f.organizationId,tx=>tx.ledgerAccount.create({data:{organizationId:f.organizationId,code:"MAINTENANCE_ORIGINAL_BANK",name:"Owned original maintenance test bank",accountType:"ASSET_LOCATION",normalSide:"DEBIT"}})),expense=await createExpenseDraft(f.actor,{propertyId:f.property.id,reservationId:f.reservation.id,amount:"500.25",currency:"MAD",category:"maintenance",purpose:"Original authorized repair estimate",occurredOn:new Date().toISOString().slice(0,10),fundingAccountId:funding.id,emergency:false,idempotencyKey:randomUUID(),reason:"Record through the original expense writer before linking the issue"},f.deps);
  const sources=[{kind:"DOCUMENT",provider:"DOCUMENT_VERSION",id:invoice.id},{kind:"PHOTO",provider:"DOCUMENT_VERSION",id:photo.id},{kind:"PHOTO",provider:"FIELD_EVIDENCE",id:field.id},{kind:"EXPENSE",id:expense.id}],before=await withTenant(db,f.organizationId,async tx=>({expense:await tx.expense.findUniqueOrThrow({where:{id:expense.id}}),money:await tx.financialTransaction.count({where:{organizationId:f.organizationId}}),stock:await tx.inventoryMovement.count({where:{organizationId:f.organizationId}})}));
  for(const [index,source]of sources.entries()){const review=await previewMaintenanceIssueLink(f.actor,{issueId:f.issueId,expectedVersion:String(index),operation:"ATTACH",source,reason:"Link original independently authorized maintenance evidence without another financial writer"},f.deps);await publishMaintenanceIssueLink(f.actor,{intent:review.intent,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);}
  const visible=await readMaintenanceIssue(f.actor,{issueId:f.issueId},f.deps);expect(visible.sources.filter(source=>source.state==="VISIBLE")).toHaveLength(4);expect(JSON.stringify(visible)).not.toContain("500.25");expect(visible.sources).toContainEqual(expect.objectContaining({state:"VISIBLE",reference:sources[0],dataClass:"financial",navigation:{kind:"DOCUMENT_VERSION",documentId:invoice.documentId,version:invoice.number}}));
  expect((await maintenanceIssueSourceChoices(f.actor,{issueId:f.issueId,kind:"DOCUMENT",query:"maintenance_invoice"},f.deps)).items.map(row=>row.reference.id)).toContain(invoice.id);expect((await maintenanceIssueSourceChoices(f.actor,{issueId:f.issueId,kind:"PHOTO",provider:"FIELD_EVIDENCE"},f.deps)).items.map(row=>row.reference.id)).toContain(field.id);
  await expect(previewMaintenanceIssueContext(f.actor,{issueId:f.issueId,sources:[{kind:"PHOTO",provider:"DOCUMENT_VERSION",id:invoice.id}]},f.deps)).rejects.toBeInstanceOf(MaintenanceIssueAccessError);
  await withTenant(db,f.organizationId,async tx=>{for(const key of["expense:view","document:view"])await tx.roleAssignment.update({where:{id:f.grants[key]},data:{archivedAt:new Date()}});});
  const masked=await readMaintenanceIssue(f.actor,{issueId:f.issueId},f.deps);expect(masked.sources.filter(source=>source.state==="MASKED")).toHaveLength(3);expect(masked.sources.filter(source=>source.state==="VISIBLE")).toHaveLength(1);expect(JSON.stringify(masked)).not.toContain(expense.id);expect(JSON.stringify(masked)).not.toContain(invoice.id);
  expect(await withTenant(db,f.organizationId,async tx=>({expense:await tx.expense.findUniqueOrThrow({where:{id:expense.id}}),money:await tx.financialTransaction.count({where:{organizationId:f.organizationId}}),stock:await tx.inventoryMovement.count({where:{organizationId:f.organizationId}})}))).toEqual(before);
 }finally{await objects.close();photos.closeAllConnections();await new Promise<void>((resolve,reject)=>photos.close(error=>error?reject(error):resolve()));}
});
