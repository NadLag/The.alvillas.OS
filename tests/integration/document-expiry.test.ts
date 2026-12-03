import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { PrismaClient, type Prisma } from "@prisma/client";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { withTenant, type TenantTransaction, type TenantTransactionRunner } from "@/platform/db/tenant";
import { authContextForAccount } from "@/platform/authz/account-context";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { ensureStandardIdentitySetup } from "@/modules/identity/application/identity-service";
import { DocumentObjectStore } from "@/modules/documents/infrastructure/document-object-store";
import { reviewDocumentUpload, admitDocumentUpload, uploadDocumentBytes, recoverDocumentUpload } from "@/modules/documents/application/document-archive";
import { reviewDocumentExpiry, admitDocumentExpiry, recoverDocumentExpiry, readDocumentExpiry } from "@/modules/documents/application/document-expiry-service";
import { documentExpiryProtocol } from "@/modules/documents/domain/document-expiry";
import { commandFingerprint } from "@/platform/http/command-fingerprint";
import { FinanceRepository } from "@/modules/finance/infrastructure/finance-repository";
import { Money } from "@/platform/money/money";
import * as auditWriter from "@/platform/audit/audit-writer";
import { provisionIntegrationRole } from "./support/database-role";
import { scheduleDocumentExpiryReminders, tickDocumentExpiryReminders } from "@/modules/documents/application/document-expiry-reminders";
import { documentExpiryNoticeTarget } from "@/modules/documents/application/document-expiry-notification";
import { documentExpiryPolicySchema } from "@/modules/documents/domain/document-expiry-policy";
import { DocumentExpiryRepository } from "@/modules/documents/infrastructure/document-expiry-repository";
import { notificationDestination, ownNotificationContext } from "@/platform/notifications/notification";
import { getNotificationPage, NotificationAccessError, openNotification } from "@/platform/notifications/notification-service";

let admin:PrismaClient,db:PrismaClient,server:Server,base:string;
const objects=new Map<string,Buffer>(),env={NODE_ENV:"test" as const,ENCRYPTION_KEYS:"expiry-native:"+randomBytes(32).toString("base64")};
const store=()=>new DocumentObjectStore({createSignedUploadUrl:({key})=>Promise.resolve({url:base+"/"+key}),createSignedDownloadUrl:({key})=>Promise.resolve({url:base+"/"+key})},fetch,env);
beforeAll(async()=>{
  const url=process.env.TEST_DATABASE_URL;if(!url||!["127.0.0.1","localhost"].includes(new URL(url).hostname))throw Error("Owned native expiry database required");admin=new PrismaClient({datasourceUrl:url});await provisionIntegrationRole(admin,"alvillas_ops_tests");const scoped=new URL(url);scoped.username=scoped.password="alvillas_ops_tests";db=new PrismaClient({datasourceUrl:scoped.toString()});
  server=createServer((request,response)=>{void(async()=>{const key=request.url!;if(request.method==="PUT"){if(request.headers["if-none-match"]!=="*"){response.writeHead(400).end();return;}const chunks:Buffer[]=[];for await(const chunk of request as AsyncIterable<Uint8Array>)chunks.push(Buffer.from(chunk));if(objects.has(key))response.writeHead(412).end();else{objects.set(key,Buffer.concat(chunks));response.writeHead(200).end();}}else{const bytes=objects.get(key);if(bytes)response.writeHead(200,{"content-length":bytes.length}).end(bytes);else response.writeHead(404).end();}})().catch(()=>response.destroy());});await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const address=server.address();if(!address||typeof address==="string")throw Error("Owned private object server required");base="http://127.0.0.1:"+address.port;
});
afterAll(async()=>{vi.restoreAllMocks();await db?.$disconnect();await admin?.$disconnect();if(server){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}});
const deps=()=>({db,env});
async function fixture(financial=false){
  const organizationId=randomUUID();await admin.organization.create({data:{id:organizationId,name:"Actual native expiry acceptance",baseCurrency:"MAD"}});await ensureStandardIdentitySetup(organizationId,{db});
  const saved=await withTenant(db,organizationId,async tx=>{
    const property=await tx.property.create({data:{organizationId,name:"Actual expiry property",addressLine1:"Original entered property",city:"Marrakech",propertyType:"VILLA",bedrooms:1,bathrooms:1,maxGuests:2,amenities:[],photoUrls:[]}}),person=await tx.person.create({data:{organizationId,displayName:"Actual expiry operator"}}),account=await tx.userAccount.create({data:{organizationId,personId:person.id}});
    const groups={viewer:["document:view","document:create","document:export","property:view","property:export","config_rule:view","config_rule:configure"],financial:["financial_transaction:view","financial_transaction:export","property_finance:view","property_finance:export","company_ledger:view","company_ledger:export"],editor:["document:edit"]},assignments=new Map<string,string>();
    for(const[name,keys]of Object.entries(groups)){const role=await tx.role.create({data:{organizationId,key:"expiry_"+name+"_"+randomUUID(),name:"Explicit independent expiry "+name}}),permissions=await tx.permission.findMany({where:{organizationId,key:{in:keys}}});expect(permissions).toHaveLength(keys.length);await tx.rolePermission.createMany({data:permissions.map(permission=>({organizationId,roleId:role.id,permissionId:permission.id}))});const assignment=await tx.roleAssignment.create({data:{organizationId,userAccountId:account.id,personId:person.id,roleId:role.id,scopeType:"organization",validFrom:new Date("2020-01-01")}});assignments.set(name,assignment.id);}
    const configs=new ConfigRuleRepository(tx,organizationId);await configs.createVersion({key:"documents.archive",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:account.id,reason:"Explicit actual expiry archive policy",value:{source:"NATIVE_DOCUMENT_ARCHIVE",encryption:"APP_MANAGED_AEAD",history:"APPEND_ONLY",downloads:"AUTHORIZED_SERVER_PROXY",storage_url_seconds:30,upload_admission:{window_seconds:3600,max_requests:100},types:[{key:"expiry_document",category:financial?"INVOICE":"PROPERTY",labels:{en:"Retained document",fr:"Document conservé",ar:"وثيقة محفوظة"},sources:["PROPERTY","FINANCIAL_TRANSACTION"],privacy:financial?["financial"]:["sensitive","financial"],content_types:["application/pdf"],max_bytes:1048576}]}});
    await configs.createVersion({key:"documents.expiry_reminders",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:account.id,reason:"Explicit actual document expiry policy",value:{source:"NATIVE_DOCUMENT_VERSIONS",calendar:"ORGANIZATION_PROFILE",principal:"CURRENT_CONFIGURATION_AUTHOR",version_selection:"CURRENT_EFFECTIVE_VERSION",type_keys:["expiry_document"],change_admission:{window_seconds:3600,max_requests:100},send_at:"09:30",stages:[{key:"due",offset_days:0,repeat_every_days:3,labels:{en:"Document expiry",fr:"Échéance du document",ar:"انتهاء صلاحية الوثيقة"}}]}});return{property,person,account,assignments};
  }),ctx={organizationId,actorId:saved.account.id,authContext:{...await authContextForAccount(organizationId,saved.account.id,{db}),personId:saved.person.id}};
  const journal=financial?await withTenant(db,organizationId,async tx=>{const finance=new FinanceRepository(tx,organizationId),bank=await finance.ensureLedgerAccount({code:"EXPIRY_BANK",name:"Actual custody",accountType:"ASSET_LOCATION",normalSide:"DEBIT"}),claim=await finance.ensureLedgerAccount({code:"OWNER_PAYABLE",name:"Actual owner claim",accountType:"CLAIM_OWNERSHIP",normalSide:"CREDIT"}),amount=Money.of("9007199254740993.07","MAD"),dimensions={property_id:saved.property.id};return finance.createFinancialTransaction({reference:"EXPIRY:"+randomUUID(),description:"Original immutable expiry financial source",idempotencyKey:randomUUID(),createdBy:ctx.actorId,occurredAt:await finance.clock(),postings:[{ledgerAccountId:bank.id,side:"DEBIT",amount,bucket:"OWNER_REVENUE",dimensions},{ledgerAccountId:claim.id,side:"CREDIT",amount,bucket:"OWNER_REVENUE",dimensions}]});}):null;
  const bytes=Buffer.from("%PDF-1.7\nActual retained expiry original\n%%EOF\n"),input={documentId:null,source:journal?{kind:"FINANCIAL_TRANSACTION",id:journal.id}:{kind:"PROPERTY",id:saved.property.id},typeKey:"expiry_document",kind:"FILE",locale:"fr",title:"Actual original expiry document",fileName:"original.pdf",contentType:"application/pdf",fileSize:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex"),supersedesId:null,effectiveFrom:null,templateKey:null},review=await reviewDocumentUpload(ctx,input,deps()),uploadKey=randomUUID(),admission=await admitDocumentUpload(ctx,{...input,idempotencyKey:uploadKey,reviewFingerprint:review.reviewFingerprint,reason:"Retain the original source for actual expiry acceptance"},deps()),uploaded=await uploadDocumentBytes(ctx,{admissionId:admission.id},bytes,{...deps(),objects:store()});if(!uploaded.version)throw Error("Actual immutable document version required");return{organizationId,ctx,...saved,version:uploaded.version,documentId:uploaded.documentId,uploadKey,journal};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
const withdraw=(f:Fixture,group:string)=>withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.assignments.get(group)!},data:{validTo:new Date("2020-01-02")}}));
async function command(f:Fixture,expiresOn:string|null="2032-01-01"){
  const history=await readDocumentExpiry(f.ctx,{versionId:f.version.id},deps()),draft={versionId:f.version.id,previousRevisionId:history.current?.id??null,expiresOn},review=await reviewDocumentExpiry(f.ctx,draft,deps());return{...draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Retain the exact explicit document expiry change"};
}
const originals=(f:Fixture)=>withTenant(db,f.organizationId,tx=>tx.$queryRaw`SELECT 'document' AS kind,t.id::text,t.xmin::text,md5(to_jsonb(t)::text) AS body FROM document t WHERE organization_id=${f.organizationId}::uuid UNION ALL SELECT 'version',t.id::text,t.xmin::text,md5(to_jsonb(t)::text) FROM document_version t WHERE organization_id=${f.organizationId}::uuid UNION ALL SELECT 'journal',t.id::text,t.xmin::text,md5(to_jsonb(t)::text) FROM financial_transaction t WHERE organization_id=${f.organizationId}::uuid UNION ALL SELECT 'posting',t.id::text,t.xmin::text,md5(to_jsonb(t)::text) FROM posting t WHERE organization_id=${f.organizationId}::uuid ORDER BY kind,id`);

async function reminderFixture(financial=false){
  const f=await fixture(financial),on=await withTenant(db,f.organizationId,async tx=>{
    const now=(await tx.$queryRaw<Array<{now:Date}>>`SELECT clock_timestamp() AS now`)[0].now;
    await tx.organizationProfile.upsert({where:{organizationId:f.organizationId},create:{organizationId:f.organizationId,brandName:"Actual expiry calendar",timezone:"Etc/UTC"},update:{timezone:"Etc/UTC"}});
    const configs=new ConfigRuleRepository(tx,f.organizationId),rule=await configs.resolve({key:"documents.expiry_reminders",scopes:[{scopeType:"organization",scopeId:null}],asOf:now});if(!rule)throw Error("Actual expiry policy required");
    await configs.createVersion({key:rule.key,scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:f.ctx.actorId,reason:"Explicit native reminder occurrence acceptance",value:{...documentExpiryPolicySchema.parse(rule.value),send_at:"00:00"}});
    await configs.createVersion({key:"notification.routing.document_expiring",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:f.ctx.actorId,reason:"Explicit native document reminder audience",value:{roles:[],people:[f.person.id],assigned:false,channels:["in_app"]}});
    return now.toISOString().slice(0,10);
  });
  const saved=await admitDocumentExpiry(f.ctx,await command(f,on),deps());return{...f,on,revisionId:saved.revision.id};
}

describe("actual configured document expiry reminders",()=>{
  it("never borrows unselected role grants for its configured audience",async()=>{
    const f=await reminderFixture(),roles=await withTenant(db,f.organizationId,tx=>tx.roleAssignment.findMany({where:{id:{in:[...f.assignments.values()]}},select:{id:true,roleId:true}})),role=(name:string)=>roles.find(row=>row.id===f.assignments.get(name))!.roleId;
    const route=(selected:string[])=>withTenant(db,f.organizationId,tx=>new ConfigRuleRepository(tx,f.organizationId).createVersion({key:"notification.routing.document_expiring",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:f.account.id,reason:"Explicit independently selected expiry role audience",value:{roles:selected,people:[],assigned:false,channels:["in_app"]}}));
    await route([role("editor")]);expect((await scheduleDocumentExpiryReminders(f.organizationId,deps())).notificationsRequested).toBe(0);
    await route([role("viewer"),role("financial")]);expect((await scheduleDocumentExpiryReminders(f.organizationId,deps())).notificationsRequested).toBe(1);
    const reminder=await withTenant(db,f.organizationId,tx=>tx.documentExpiryReminder.findFirstOrThrow());expect(JSON.stringify(reminder.authorizationSnapshots)).not.toContain("document:edit");expect(await withTenant(db,f.organizationId,tx=>documentExpiryNoticeTarget(tx,f.organizationId,reminder.id,f.account.id,{env}))).not.toBeNull();
  });
  it("retains the current effective version across future amendments and withdraws it only when replaced",async()=>{
    const f=await reminderFixture(true),amend=async(previousId:string,effectiveFrom:string)=>{
      const bytes=Buffer.from("%PDF-1.7\nActual explicit immutable expiry amendment "+randomUUID()+"\n%%EOF\n"),input={documentId:f.documentId,source:{kind:"FINANCIAL_TRANSACTION",id:f.journal!.id},typeKey:"expiry_document",kind:"FILE",locale:"fr",title:"Actual retained expiry amendment",fileName:"expiry-amendment.pdf",contentType:"application/pdf",fileSize:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex"),supersedesId:previousId,effectiveFrom,templateKey:null},review=await reviewDocumentUpload(f.ctx,input,deps()),admission=await admitDocumentUpload(f.ctx,{...input,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Retain the explicit actual version effective date"},deps()),uploaded=await uploadDocumentBytes(f.ctx,{admissionId:admission.id},bytes,{...deps(),objects:store()});if(!uploaded.version)throw Error("Actual immutable expiry amendment required");return uploaded.version;
    };
    const future=await amend(f.version.id,"2099-01-01T00:00:00.000Z"),futureFixture={...f,version:future};await admitDocumentExpiry(f.ctx,await command(futureFixture,f.on),deps());expect((await scheduleDocumentExpiryReminders(f.organizationId,deps())).occurrences).toBe(1);
    const reminder=await withTenant(db,f.organizationId,tx=>tx.documentExpiryReminder.findFirstOrThrow());expect(reminder.revisionId).toBe(f.revisionId);expect(await withTenant(db,f.organizationId,tx=>documentExpiryNoticeTarget(tx,f.organizationId,reminder.id,f.account.id,{env}))).not.toBeNull();
    await amend(future.id,"2020-01-01T00:00:00.000Z");expect((await scheduleDocumentExpiryReminders(f.organizationId,deps())).occurrences).toBe(0);expect(await withTenant(db,f.organizationId,tx=>documentExpiryNoticeTarget(tx,f.organizationId,reminder.id,f.account.id,{env}))).toBeNull();expect(await withTenant(db,f.organizationId,tx=>tx.documentExpiryReminder.count())).toBe(1);
  });
  it("rolls back publication when the policy changes inside its final audit boundary",async()=>{
    const f=await reminderFixture(),write=auditWriter.writeAuditEvent;let changed=false,audited=false,activeTransaction:TenantTransaction|null=null;
    const observedDb:TenantTransactionRunner={$transaction:(work,options)=>db.$transaction(async tx=>{activeTransaction=tx;try{return await work(tx);}finally{activeTransaction=null;}},options)};
    const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{
      const result=await write(tx,event);if(!changed&&event.action==="documents.expiry_reminded"){audited=true;if(!activeTransaction)throw Error("Actual native tenant transaction required at audit boundary");changed=true;const configs=new ConfigRuleRepository(activeTransaction,f.organizationId),rule=await configs.resolve({key:"documents.expiry_reminders",scopes:[{scopeType:"organization",scopeId:null}],asOf:new Date()});if(!rule)throw Error("Actual current policy required");await configs.createVersion({key:rule.key,scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:f.account.id,reason:"Explicit late configured occurrence change",value:{...documentExpiryPolicySchema.parse(rule.value),send_at:"23:59"}});}return result;
    });
    try{await expect(scheduleDocumentExpiryReminders(f.organizationId,{...deps(),db:observedDb})).rejects.toThrow("document_source_changed");}finally{spy.mockRestore();}expect(audited).toBe(true);expect(changed).toBe(true);expect(await withTenant(db,f.organizationId,tx=>tx.documentExpiryReminder.count())).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.notification.count())).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.auditLog.count({where:{action:"documents.expiry_reminded"}}))).toBe(0);
  });
  it("publishes one durable private occurrence, actual inbox and SYSTEM audit while preserving exact financial rows",async()=>{
    const f=await reminderFixture(true),before=await originals(f);
    expect(await scheduleDocumentExpiryReminders(f.organizationId,deps())).toEqual({configured:true,occurrences:1,notificationsRequested:1});
    expect(await scheduleDocumentExpiryReminders(f.organizationId,deps())).toEqual({configured:true,occurrences:0,notificationsRequested:0});
    const saved=await withTenant(db,f.organizationId,async tx=>({reminders:await tx.documentExpiryReminder.findMany(),events:await tx.outboxEvent.findMany({where:{type:"notification.requested"}}),inbox:await tx.notification.findMany(),audit:await tx.auditLog.findMany({where:{action:"documents.expiry_reminded"}})}));
    expect(saved.reminders).toHaveLength(1);expect(saved.events).toHaveLength(1);expect(saved.inbox).toHaveLength(1);expect(saved.audit).toHaveLength(1);expect(saved.audit[0].actorId).toBeNull();
    expect(saved.events[0].payload).toEqual({kind:"document_expiring",recipientId:f.account.id,targetId:saved.reminders[0].id});expect(saved.events[0].status).toBe("DISPATCHED");
    const target=await withTenant(db,f.organizationId,tx=>documentExpiryNoticeTarget(tx,f.organizationId,saved.reminders[0].id,f.account.id,{env}));expect(target).not.toBeNull();
    for(const locale of["en","fr","ar"]as const)expect(notificationDestination(f.ctx.authContext,{kind:"document_expiring",recipientId:f.account.id,targetId:saved.reminders[0].id},target,locale)).toBe(`/${locale}/app/documents?document=${f.documentId}&version=1`);
    expect(await originals(f)).toEqual(before);
  });
  it("serializes concurrent scheduler ticks onto one occurrence and one recipient effect",async()=>{
    const f=await reminderFixture(),results=await Promise.all([scheduleDocumentExpiryReminders(f.organizationId,deps()),scheduleDocumentExpiryReminders(f.organizationId,deps())]);expect(results.reduce((sum,item)=>sum+item.occurrences,0)).toBe(1);expect(await withTenant(db,f.organizationId,tx=>tx.notification.count())).toBe(1);
  });
  it("keeps the delivered inbox reminder usable when the next occurrence starts", async () => {
    const f = await reminderFixture(true);
    const before = await originals(f);
    expect((await scheduleDocumentExpiryReminders(f.organizationId, deps())).notificationsRequested).toBe(1);
    const row = await withTenant(db, f.organizationId, tx => tx.notification.findFirstOrThrow());
    const nextOccurrence = new Date(`${f.on}T12:00:00.000Z`);
    nextOccurrence.setUTCDate(nextOccurrence.getUTCDate() + 3);
    const clock = vi.spyOn(DocumentExpiryRepository.prototype, "clock").mockResolvedValue(nextOccurrence);
    const reader = {
      organizationId: f.organizationId, accountId: f.account.id,
      authContext: ownNotificationContext(f.ctx.authContext, f.account.id)
    };

    try {
      const supersededDelivery = await withTenant(db, f.organizationId, tx =>
        documentExpiryNoticeTarget(tx, f.organizationId, row.targetId, f.account.id, { env })
      );
      expect(supersededDelivery).toBeNull();
      expect((await getNotificationPage(reader, {}, deps())).items).toContainEqual(expect.objectContaining({
        id: row.id, available: true
      }));
      await expect(openNotification(reader, row.id, "fr", deps())).resolves.toBe(
        `/fr/app/documents?document=${f.documentId}&version=1`
      );

      await withdraw(f, "financial");
      expect((await getNotificationPage(reader, {}, deps())).items).toContainEqual(expect.objectContaining({
        id: row.id, available: false
      }));
      await expect(openNotification(reader, row.id, "fr", deps())).rejects.toBeInstanceOf(NotificationAccessError);
      expect(await withTenant(db, f.organizationId, tx => tx.notification.count())).toBe(1);
      expect(await originals(f)).toEqual(before);
    } finally {
      clock.mockRestore();
    }
  });
  it("withdraws a cleared revision's destination without deleting its original receipt or outbox",async()=>{
    const f=await reminderFixture();await scheduleDocumentExpiryReminders(f.organizationId,deps());const reminder=await withTenant(db,f.organizationId,tx=>tx.documentExpiryReminder.findFirstOrThrow());
    await admitDocumentExpiry(f.ctx,await command(f,null),deps());expect(await withTenant(db,f.organizationId,tx=>documentExpiryNoticeTarget(tx,f.organizationId,reminder.id,f.account.id,{env}))).toBeNull();
    expect((await scheduleDocumentExpiryReminders(f.organizationId,deps())).occurrences).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.documentExpiryReminder.count())).toBe(1);expect(await withTenant(db,f.organizationId,tx=>tx.notification.count())).toBe(1);
  });
  it("withdraws financial access independently of retained document and source permissions",async()=>{
    const f=await reminderFixture(true);await scheduleDocumentExpiryReminders(f.organizationId,deps());const reminder=await withTenant(db,f.organizationId,tx=>tx.documentExpiryReminder.findFirstOrThrow());await withdraw(f,"financial");expect(await withTenant(db,f.organizationId,tx=>documentExpiryNoticeTarget(tx,f.organizationId,reminder.id,f.account.id,{env}))).toBeNull();
  });
  it("does not reveal a reminder to another tenant or a different recipient",async()=>{
    const f=await reminderFixture(),other=await fixture();await scheduleDocumentExpiryReminders(f.organizationId,deps());const reminder=await withTenant(db,f.organizationId,tx=>tx.documentExpiryReminder.findFirstOrThrow());
    expect(await withTenant(db,other.organizationId,tx=>documentExpiryNoticeTarget(tx,other.organizationId,reminder.id,other.account.id,{env}))).toBeNull();expect(await withTenant(db,f.organizationId,tx=>documentExpiryNoticeTarget(tx,f.organizationId,reminder.id,other.account.id,{env}))).toBeNull();
  });
  it("withdraws queued destinations after explicit routing changes",async()=>{
    const f=await reminderFixture();await scheduleDocumentExpiryReminders(f.organizationId,deps());const reminder=await withTenant(db,f.organizationId,tx=>tx.documentExpiryReminder.findFirstOrThrow());
    await withTenant(db,f.organizationId,tx=>new ConfigRuleRepository(tx,f.organizationId).createVersion({key:"notification.routing.document_expiring",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:f.account.id,reason:"Explicit native audience withdrawal acceptance",value:{roles:[],people:[randomUUID()],assigned:false,channels:["in_app"]}}));
    expect(await withTenant(db,f.organizationId,tx=>documentExpiryNoticeTarget(tx,f.organizationId,reminder.id,f.account.id,{env}))).toBeNull();expect((await scheduleDocumentExpiryReminders(f.organizationId,deps())).notificationsRequested).toBe(0);
  });
  it("keeps unconfigured tenants idle and blocks a revoked configuration principal",async()=>{
    const empty=randomUUID();await admin.organization.create({data:{id:empty,name:"Explicitly unconfigured expiry tenant",baseCurrency:"MAD"}});expect(await tickDocumentExpiryReminders(empty,deps())).toEqual({configured:false,occurrences:0,notificationsRequested:0,blocked:null});
    const f=await reminderFixture();await withdraw(f,"viewer");expect(await tickDocumentExpiryReminders(f.organizationId,deps())).toEqual({configured:true,occurrences:0,notificationsRequested:0,blocked:"authority_unavailable"});expect(await withTenant(db,f.organizationId,tx=>tx.documentExpiryReminder.count())).toBe(0);
  });
  it("rolls back the actual reminder, notification and audit after late financial authority withdrawal",async()=>{
    const f=await reminderFixture(true),write=auditWriter.writeAuditEvent;let changed=false;const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{const saved=await write(tx,event);if(!changed&&event.action==="documents.expiry_reminded"){changed=true;await withdraw(f,"financial");}return saved;});
    try{await expect(scheduleDocumentExpiryReminders(f.organizationId,deps())).rejects.toThrow("document_unavailable");}finally{spy.mockRestore();}expect(changed).toBe(true);expect(await withTenant(db,f.organizationId,tx=>tx.documentExpiryReminder.count())).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.notification.count())).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.auditLog.count({where:{action:"documents.expiry_reminded"}}))).toBe(0);
  });
});

describe("actual append-only native document expiry",()=>{
  it("sets, corrects and clears a real version expiry without changing originals or exact financial rows",async()=>{const f=await fixture(true),before=await originals(f);for(const date of["2032-01-01","2033-02-28",null])await admitDocumentExpiry(f.ctx,await command(f,date),deps());const history=await readDocumentExpiry(f.ctx,{versionId:f.version.id},deps());expect(history.revisions.map(row=>row.expiresOn)).toEqual([null,"2033-02-28","2032-01-01"]);expect(history.revisions.map(row=>row.number)).toEqual([3,2,1]);expect(history.current?.expiresOn).toBeNull();expect(await originals(f)).toEqual(before);});
  it("recovers an acknowledged-lost command and replays it once after edit withdrawal while retaining view rights",async()=>{const f=await fixture(),input=await command(f),first=await admitDocumentExpiry(f.ctx,input,deps());await withdraw(f,"editor");expect((await recoverDocumentExpiry(f.ctx,{idempotencyKey:input.idempotencyKey},deps()))).toEqual(first);expect(await admitDocumentExpiry(f.ctx,input,deps())).toEqual(first);expect((await readDocumentExpiry(f.ctx,{versionId:f.version.id},deps())).canEdit).toBe(false);expect(await withTenant(db,f.organizationId,tx=>tx.documentExpiryRevision.count())).toBe(1);expect(await withTenant(db,f.organizationId,tx=>tx.auditLog.count({where:{action:"documents.expiry_recorded"}}))).toBe(1);});
  it("rejects a changed payload under the original durable actor nonce",async()=>{const f=await fixture(),input=await command(f);await admitDocumentExpiry(f.ctx,input,deps());await expect(admitDocumentExpiry(f.ctx,{...input,expiresOn:"2034-01-01"},deps())).rejects.toThrow("document_source_changed");expect(await withTenant(db,f.organizationId,tx=>tx.documentExpiryRevision.count())).toBe(1);});
  it("does not borrow current edit grants missing from the held authorization cap",async()=>{const f=await fixture(),held={...f.ctx,authContext:{...f.ctx.authContext,permissions:new Set([...f.ctx.authContext.permissions].filter(key=>key!=="document:edit")),assignments:f.ctx.authContext.assignments?.map(assignment=>({...assignment,permissions:new Set([...assignment.permissions].filter(key=>key!=="document:edit"))}))}};await expect(reviewDocumentExpiry(held,{versionId:f.version.id,previousRevisionId:null,expiresOn:"2032-01-01"},deps())).rejects.toThrow("document_unavailable");expect((await readDocumentExpiry(held,{versionId:f.version.id},deps())).canEdit).toBe(false);});
  it("denies a financial source independently after its grant expires while document view remains",async()=>{const f=await fixture(true),input=await command(f);await admitDocumentExpiry(f.ctx,input,deps());await withdraw(f,"financial");expect((await authContextForAccount(f.organizationId,f.ctx.actorId,{db})).permissions.has("document:view")).toBe(true);await expect(readDocumentExpiry(f.ctx,{versionId:f.version.id},deps())).rejects.toThrow("document_unavailable");await expect(recoverDocumentExpiry(f.ctx,{idempotencyKey:input.idempotencyKey},deps())).rejects.toThrow("document_unavailable");});
  it("serializes concurrent reviewed commands onto one prior revision",async()=>{const f=await fixture(),first=await command(f),second={...first,idempotencyKey:randomUUID()};const results=await Promise.allSettled([admitDocumentExpiry(f.ctx,first,deps()),admitDocumentExpiry(f.ctx,second,deps())]);expect(results.filter(result=>result.status==="fulfilled")).toHaveLength(1);expect(results.filter(result=>result.status==="rejected")).toHaveLength(1);expect(await withTenant(db,f.organizationId,tx=>tx.documentExpiryRevision.count())).toBe(1);});
  it("rolls back date and actor audit after a late independent edit withdrawal",async()=>{const f=await fixture(),input=await command(f),write=auditWriter.writeAuditEvent;let changed=false;const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await write(tx,event);if(!changed&&event.action==="documents.expiry_recorded"){changed=true;await withdraw(f,"editor");}return result;});try{await expect(admitDocumentExpiry(f.ctx,input,deps())).rejects.toThrow("document_unavailable");}finally{spy.mockRestore();}expect(changed).toBe(true);expect(await withTenant(db,f.organizationId,tx=>tx.documentExpiryRevision.count())).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.auditLog.count({where:{action:"documents.expiry_recorded"}}))).toBe(0);});
  it("keeps foreign versions and expiry rows inside their actual tenant",async()=>{const own=await fixture(),other=await fixture();await admitDocumentExpiry(own.ctx,await command(own),deps());await expect(readDocumentExpiry(other.ctx,{versionId:own.version.id},deps())).rejects.toThrow("document_unavailable");expect(await withTenant(db,other.organizationId,tx=>tx.documentExpiryRevision.findMany())).toEqual([]);});
  it("rejects archive and expiry nonce reuse in both recovery directions",async()=>{const f=await fixture(),input=await command(f);await expect(admitDocumentExpiry(f.ctx,{...input,idempotencyKey:f.uploadKey},deps())).rejects.toThrow("document_unavailable");await admitDocumentExpiry(f.ctx,input,deps());await expect(recoverDocumentUpload(f.ctx,{idempotencyKey:input.idempotencyKey},deps())).rejects.toThrow("document_unavailable");});
  it("protects actual expiry history against native update and delete",async()=>{const f=await fixture(),saved=await admitDocumentExpiry(f.ctx,await command(f),deps());await expect(withTenant(db,f.organizationId,tx=>tx.documentExpiryRevision.update({where:{id:saved.revision.id},data:{expiresOn:new Date("2034-01-01")}}))).rejects.toThrow("append-only");await expect(withTenant(db,f.organizationId,tx=>tx.documentExpiryRevision.delete({where:{id:saved.revision.id}}))).rejects.toThrow("append-only");expect((await readDocumentExpiry(f.ctx,{versionId:f.version.id},deps())).revisions).toHaveLength(1);});
  it("rejects a native correction that omits its actual atomic actor audit",async()=>{const f=await fixture(),saved=await admitDocumentExpiry(f.ctx,await command(f),deps()),input=await command(f,"2033-01-01"),hash=commandFingerprint({protocol:documentExpiryProtocol,input});await expect(withTenant(db,f.organizationId,async tx=>{const row=await tx.documentExpiryRevision.findFirstOrThrow({where:{id:saved.revision.id}}),[clock]=await tx.$queryRaw<Array<{now:Date}>>`SELECT clock_timestamp() AS now`;await tx.documentExpiryRevision.create({data:{...row,id:randomUUID(),previousId:row.id,number:row.number+1,expiresOn:new Date("2033-01-01"),commandKey:input.idempotencyKey,commandHash:hash,authorizationCap:row.authorizationCap as Prisma.InputJsonValue,sourceSnapshot:row.sourceSnapshot as Prisma.InputJsonValue,policySnapshot:row.policySnapshot as Prisma.InputJsonValue,input:{...input,protocol:documentExpiryProtocol},createdAt:clock.now}});await tx.$executeRawUnsafe("SET CONSTRAINTS document_expiry_revision_guard IMMEDIATE");})).rejects.toThrow("atomic private actor audit");expect((await readDocumentExpiry(f.ctx,{versionId:f.version.id},deps())).revisions).toHaveLength(1);});
});
