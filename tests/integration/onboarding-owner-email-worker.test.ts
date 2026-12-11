import {createServer} from "node:http";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {PrismaClient,type OutboxEvent} from "@prisma/client";
import {Webhook} from "svix";
import {afterAll,afterEach,beforeAll,describe,expect,it,vi} from "vitest";
import {withTenant} from "@/platform/db/tenant";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {ResendEmailProvider,type HttpTransport} from "@/platform/providers/real";
import {createInngestOutboxHandlers} from "@/platform/events/inngest";
import {onboardingOwnerEmailEvent} from "@/platform/events/onboarding-owner-email";
import {OutboxRetryError} from "@/platform/events/outbox-dispatcher";
import {verifyDigestReceipt} from "@/platform/email/digest-receipt";
import * as ownerEmailTemplate from "@/platform/email/onboarding-owner-package";
import {jsonbFingerprint} from "@/platform/http/command-fingerprint";
import {recordDigestReceipt} from "@/platform/notifications/digest-service";
import * as source from "@/platform/notifications/onboarding-owner-email-source";
import {reviewOnboardingOwnerPackage,admitOnboardingOwnerPackage,recoverOnboardingOwnerPackage} from "@/modules/onboarding/application/onboarding-owner-package-service";
import {reviewOnboardingOwnerDelivery,admitOnboardingOwnerDelivery,recoverOnboardingOwnerDelivery} from "@/modules/onboarding/application/onboarding-owner-delivery-service";
import {onboardingOwnerDeliveryPolicyKey} from "@/modules/onboarding/domain/onboarding-owner-delivery-policy";
import {DocumentObjectStore} from "@/modules/documents/infrastructure/document-object-store";
import {publishOwnerPackageDocument} from "@/platform/documents/owner-package-documents";
import {nativeOnboardingOwnerPackageFixture} from "./support/onboarding-owner-package-fixture";
import {nativeDocumentObjectFixture} from "./support/document-object-store-fixture";
import {nativeLeadFinancialGuard} from "./support/lead-fixture";
import {provisionIntegrationRole} from "./support/database-role";

type PackageFixture=Awaited<ReturnType<typeof nativeOnboardingOwnerPackageFixture>>;
type Fixture=PackageFixture&{packageId:string};
type Wire={to:string[];subject:string;text:string;html:string;tags:Array<{name:string;value:string}>;attachments:Array<{filename:string;content:string}>};
let admin:PrismaClient,db:PrismaClient,f:Fixture,storage:Awaited<ReturnType<typeof nativeDocumentObjectFixture>>,financial:Awaited<ReturnType<typeof nativeLeadFinancialGuard>>,provider:ResendEmailProvider;
let packageFixture:PackageFixture,admittedPackage:Awaited<ReturnType<typeof admitOnboardingOwnerPackage>>;
const archivedVersions=new Map<string,string>();
const env:NodeJS.ProcessEnv={NODE_ENV:"test",ENCRYPTION_KEYS:"native-owner-worker:"+randomBytes(32).toString("base64"),RESEND_API_KEY:"owned_loopback_only",EMAIL_FROM:"operations@example.test"},organizations:string[]=[],requests:Array<{key:string;body:string;wire:Wire}>=[],accepted=new Map<string,{id:string;body:string}>();
let dropAcknowledgement=false;
const server=createServer((request,response)=>{void(async()=>{
 if(request.method!=="POST"||request.url!=="/emails"){response.writeHead(404).end();return;}
 const chunks:Buffer[]=[];for await(const chunk of request as AsyncIterable<Uint8Array>)chunks.push(Buffer.from(chunk));const body=Buffer.concat(chunks).toString("utf8"),key=String(request.headers["idempotency-key"]??"");if(!key){response.writeHead(400).end();return;}requests.push({key,body,wire:JSON.parse(body)as Wire});let original=accepted.get(key);if(original&&original.body!==body){response.writeHead(409,{"content-type":"application/json"}).end(JSON.stringify({name:"invalid_idempotent_request"}));return;}if(!original){original={id:randomUUID(),body};accepted.set(key,original);}if(dropAcknowledgement){dropAcknowledgement=false;response.destroy();return;}response.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({id:original.id}));
 })().catch(()=>response.destroy());});
beforeAll(async function prepareNativeReview(){
 const value=process.env.TEST_DATABASE_URL,url=value?new URL(value):null;if(!url||!["localhost","127.0.0.1"].includes(url.hostname)||!(url.pathname==="/alvillas_automation_onb240_email_worker_20261112"||process.env.GITHUB_ACTIONS==="true"&&url.pathname==="/alvillas_os"))throw Error("Owned migrated240 canonical owner email worker database required");admin=new PrismaClient({datasourceUrl:value});expect((await admin.$queryRaw<Array<{count:number}>>`SELECT count(*)::int AS count FROM _prisma_migrations WHERE migration_name='20261112120000_native_owner_package_delivery' AND finished_at IS NOT NULL AND rolled_back_at IS NULL`)[0].count).toBe(1);await provisionIntegrationRole(admin,"alvillas_ops_tests");url.username=url.password="alvillas_ops_tests";db=new PrismaClient({datasourceUrl:url.toString()});financial=await nativeLeadFinancialGuard(admin,db);storage=await nativeDocumentObjectFixture(env);
 packageFixture=await nativeOnboardingOwnerPackageFixture(admin,db,env,storage);
 organizations.push(packageFixture.organizationId);
},120000);
beforeAll(async function admitBilingualPackage(){
 const {review:reviewedRevision,ctx,deps}=packageFixture;
 const draft={sessionId:reviewedRevision.sessionId,reviewRevisionId:reviewedRevision.id};
 const review=await reviewOnboardingOwnerPackage(ctx,draft,deps);
 admittedPackage=await admitOnboardingOwnerPackage(ctx,{
  ...draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,
  reason:"Complete genuine bilingual original for canonical email worker verification",
 },deps);
 expect(admittedPackage).toMatchObject({state:"PENDING"});
 expect(admittedPackage.documents.map(document=>document.locale).sort()).toEqual(["en","fr"]);
},120000);
for(const locale of ["en","fr"] as const){
 beforeAll(async function publishPackageOriginal(){
  const original=admittedPackage.documents.find(document=>document.locale===locale);
  if(!original||original.state!=="PENDING"||original.versionId)throw Error(`Expected the admitted ${locale} original`);
  const {ctx,deps}=packageFixture;
  const published=await publishOwnerPackageDocument(ctx,{instanceId:original.instanceId},{...deps,objects:storage.objects});
  expect(published).toMatchObject({state:"COMPLETE",id:original.instanceId,documentId:original.documentId});
  if(!published.versionId)throw Error(`Expected the archived ${locale} PDF version`);
  archivedVersions.set(locale,published.versionId);
 },120000);
}
beforeAll(async function recoverCompleteBilingualPackage(){
 const {ctx,deps}=packageFixture;
 const recovered=await recoverOnboardingOwnerPackage(ctx,{
  sessionId:admittedPackage.sessionId,idempotencyKey:admittedPackage.idempotencyKey,
 },deps);
 expect(recovered).toMatchObject({recorded:true,package:{
  packageId:admittedPackage.packageId,state:"COMPLETE",
  documents:admittedPackage.documents.map(document=>({...document,state:"COMPLETE",versionId:archivedVersions.get(document.locale)})),
 }});
 f={...packageFixture,packageId:admittedPackage.packageId};
},120000);
beforeAll(async function configureOwnedDelivery(){
 await withTenant(db,f.organizationId,async tx=>{const rules=new ConfigRuleRepository(tx,f.organizationId);await rules.createVersion({key:onboardingOwnerDeliveryPolicyKey,scopeType:"property",scopeId:f.review.propertyId!,createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value:{source:"NATIVE_COMPLETED_OWNER_PACKAGE",channel:"EMAIL",template:"NATIVE_OWNER_PACKAGE_EMAIL_V1",locales:["en","fr"]},reason:"Actual approved bilingual owner delivery policy"});await rules.createVersion({key:"notification.email.delivery_policy",scopeType:"organization",scopeId:null,createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value:{maxAttempts:3,backoffSeconds:1,maxBackoffSeconds:1,retryWindowHours:23},reason:"Explicit native fixture canonical email retry policy"});});
 await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const address=server.address();if(!address||typeof address==="string")throw Error("Owned provider listener required");const transport:HttpTransport=(url,init)=>{expect(url).toBe("https://api.resend.com/emails");return fetch("http://127.0.0.1:"+address.port+"/emails",init);};provider=new ResendEmailProvider(env,transport);
},120000);
afterEach(()=>{vi.restoreAllMocks();dropAcknowledgement=false;});
afterAll(async()=>{try{if(financial)await financial.assertPreserved(organizations);if(f)await withTenant(db,f.organizationId,async tx=>{expect((await tx.property.findUniqueOrThrow({where:{id:f.review.propertyId!}})).status).toBe("DRAFT");expect(await tx.operationTask.count()).toBe(0);});}finally{await storage?.close();if(server.listening){server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}await db?.$disconnect();await admin?.$disconnect();}});
async function intent(){const review=await reviewOnboardingOwnerDelivery(f.ctx,{packageId:f.packageId},f.deps),command={packageId:f.packageId,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Native actual original email via the canonical worker and verified receipts"},pending=await admitOnboardingOwnerDelivery(f.ctx,command,f.deps),event=await withTenant(db,f.organizationId,async tx=>{const row=await tx.ownerOnboardingDelivery.findUniqueOrThrow({where:{id:pending.id}});return tx.outboxEvent.findUniqueOrThrow({where:{id:row.outboxEventId}});});return{command,pending,event};}
async function run(event:OutboxEvent,options:{env?:NodeJS.ProcessEnv;now?:Date;objects?:DocumentObjectStore}={}){const handlers=createInngestOutboxHandlers(options.env??env,()=>{throw Error("External Inngest transport is forbidden in native owned verification");},provider,{db,objects:options.objects??storage.objects,now:options.now});await handlers[onboardingOwnerEmailEvent](event);}
const delivery=(event:OutboxEvent)=>withTenant(db,f.organizationId,tx=>tx.notificationDelivery.findFirstOrThrow({where:{eventId:event.id}}));
async function signed(event:OutboxEvent,type:"email.delivered"|"email.bounced",template="onboarding_owner_package"){
 const row=await delivery(event);if(!row.providerId)throw Error("Actual provider acknowledgement required");const secret="whsec_"+randomBytes(32).toString("base64"),id="msg_"+randomUUID(),now=new Date(),body=JSON.stringify({type,created_at:now.toISOString(),data:{email_id:row.providerId,tags:{template,organization_id:f.organizationId,delivery_id:row.id},...(type==="email.bounced"?{bounce:{type:"Permanent"}}:{})}}),headers=new Headers({"svix-id":id,"svix-timestamp":String(Math.floor(now.getTime()/1000)),"svix-signature":new Webhook(secret).sign(id,now,body)}),receipt=verifyDigestReceipt(body,headers,secret);expect(receipt).not.toBeNull();return recordDigestReceipt(receipt,{db});
}

describe("native owner package canonical email worker with actual PostgreSQL and owned HTTP",()=>{
 it("sends both exact archived PDFs, distinguishes acceptance from signed delivery, and replays without another POST",async()=>{
  const saved=await intent(),before=requests.length;await run(saved.event);const row=await delivery(saved.event);expect(row).toMatchObject({status:"ACCEPTED",attemptCount:1,deliveredAt:null});expect(row.providerId).toBeTruthy();expect(requests).toHaveLength(before+1);const wire=requests.at(-1)!.wire;expect(wire.to).toEqual([f.original.validation.facts.owner!.email]);expect(wire.tags).toContainEqual({name:"template",value:"onboarding_owner_package"});
  expect(saved.pending.locale).toBe("fr");
  expect(wire.html).toContain('lang="fr"');
  expect(wire.text).toContain("Anglais (owner-package-en.pdf)");
  expect(wire.text).toContain("Français (owner-package-fr.pdf)");
  expect(wire.html).toContain('<li>Français (<bdi dir="ltr">owner-package-fr.pdf</bdi>)</li>');
  expect(wire.text).not.toContain("owner-package-ar.pdf");
  const original=await withTenant(db,f.organizationId,tx=>tx.ownerOnboardingDelivery.findUniqueOrThrow({where:{id:saved.pending.id}})),plan=original.documentPlan as Array<{locale:string;sha256:string;byteSize:number}>;expect(wire.attachments.map(item=>({filename:item.filename,sha256:createHash("sha256").update(Buffer.from(item.content,"base64")).digest("hex"),byteSize:Buffer.from(item.content,"base64").length}))).toEqual(plan.map(item=>({filename:"owner-package-"+item.locale+".pdf",sha256:item.sha256,byteSize:item.byteSize})));
  expect(await recoverOnboardingOwnerDelivery(f.ctx,{packageId:f.packageId,idempotencyKey:saved.command.idempotencyKey},f.deps)).toMatchObject({delivery:{state:"ACCEPTED",deliveryRecordId:row.id,deliveredAt:null}});expect(await signed(saved.event,"email.delivered")).toBe(true);expect(await recoverOnboardingOwnerDelivery(f.ctx,{packageId:f.packageId,idempotencyKey:saved.command.idempotencyKey},f.deps)).toMatchObject({delivery:{state:"DELIVERED",deliveryRecordId:row.id}});await run(saved.event);expect(requests).toHaveLength(before+1);
 },120000);
 it("sends a pending original whose email rendering predates the current template",async()=>{
  const render=ownerEmailTemplate.renderOnboardingOwnerPackageEmails;
  const originalText="Dossier de bienvenue déjà approuvé pour ce propriétaire.";
  const originalHtml='<html lang="fr"><body><p>Le dossier déjà approuvé est joint.</p></body></html>';
  const previousRenderer=vi.spyOn(ownerEmailTemplate,"renderOnboardingOwnerPackageEmails").mockImplementation(input=>{
   const {source,variants}=render(input);
   const original=variants.map(email=>email.locale==="fr"?{...email,text:originalText,html:originalHtml}:email);
   const selected=original.find(email=>email.locale===source.ownerLocale);
   if(!selected)throw Error("The previously admitted owner language is required");
   return{source,variants:original,selected,fingerprint:jsonbFingerprint({source,variants:original})};
  });
  const saved=await intent();
  previousRenderer.mockRestore();
  const before=requests.length;
  await run(saved.event);
  const wire=requests.at(-1)!.wire;
  expect(wire.text).toBe(originalText);
  expect(wire.html).toBe(originalHtml);
  expect(wire.attachments.map(item=>item.filename)).toEqual(["owner-package-en.pdf","owner-package-fr.pdf"]);
  expect(await signed(saved.event,"email.delivered")).toBe(true);
  const repeated=await admitOnboardingOwnerDelivery(f.ctx,saved.command,f.deps);
  expect(repeated).toMatchObject({id:saved.pending.id,state:"DELIVERED",replayed:true});
  expect(requests).toHaveLength(before+1);
 },120000);
 it("recovers a genuinely lost provider acknowledgement under the same key, bytes and original through key rotation",async()=>{
  const saved=await intent(),before=requests.length,count=accepted.size;dropAcknowledgement=true;await expect(run(saved.event)).rejects.toBeInstanceOf(OutboxRetryError);const pending=await delivery(saved.event);expect(pending).toMatchObject({status:"PENDING",attemptCount:1,providerId:null});expect(pending.nextAttemptAt).toBeTruthy();const rotated={...env,ENCRYPTION_KEYS:"worker-rotated:"+randomBytes(32).toString("base64")+","+env.ENCRYPTION_KEYS};await run(saved.event,{env:rotated,now:pending.nextAttemptAt!});expect(await delivery(saved.event)).toMatchObject({id:pending.id,status:"ACCEPTED",attemptCount:2});expect(requests).toHaveLength(before+2);expect(accepted.size).toBe(count+1);expect(requests.at(-1)!.key).toBe(requests.at(-2)!.key);expect(requests.at(-1)!.body).toBe(requests.at(-2)!.body);
 },120000);
 it.each(["financial_transaction:export","company_ledger:export","expense:export","owner_statement:export","team_member:view"])("suppresses queued delivery after current independent %s withdrawal",async key=>{const saved=await intent(),before=requests.length;await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants[key]},data:{archivedAt:new Date()}}));try{await run(saved.event);expect(await delivery(saved.event)).toMatchObject({status:"SUPPRESSED",attemptCount:0,errorCode:"preferences_or_access_changed"});expect(requests).toHaveLength(before);}finally{await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants[key]},data:{archivedAt:null}}));}},120000);
 it("rechecks actual financial authority between canonical preparation and send",async()=>{const saved=await intent(),before=requests.length,validate=source.validateOnboardingOwnerEmail;let count=0;vi.spyOn(source,"validateOnboardingOwnerEmail").mockImplementation(async(tx,event,capture,deps)=>{count++;const result=await validate(tx,event,capture,deps);if(count===1)await tx.roleAssignment.update({where:{id:f.grants["owner_statement:export"]},data:{archivedAt:new Date()}});return result;});try{await run(saved.event);expect(await delivery(saved.event)).toMatchObject({status:"SUPPRESSED",attemptCount:0,errorCode:"preferences_or_access_changed"});expect(requests).toHaveLength(before);expect(count).toBe(2);}finally{await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["owner_statement:export"]},data:{archivedAt:null}}));}},120000);
 it("rejects corrupted archived ciphertext before any provider POST without overwriting an original",async()=>{const saved=await intent(),before=requests.length,bad=createServer((_request,response)=>response.writeHead(200,{"content-type":"application/octet-stream"}).end(Buffer.from("corrupted owned-loopback object")));await new Promise<void>(resolve=>bad.listen(0,"127.0.0.1",resolve));const address=bad.address();if(!address||typeof address==="string")throw Error("Owned corrupt archive listener required");const objects=new DocumentObjectStore({createSignedUploadUrl:()=>{throw Error("Original archive writes forbidden");},createSignedDownloadUrl:()=>Promise.resolve({url:"http://127.0.0.1:"+address.port+"/original"})},fetch,env);try{await expect(run(saved.event,{objects})).rejects.toBeInstanceOf(OutboxRetryError);expect(await delivery(saved.event)).toMatchObject({status:"FAILED",attemptCount:0});expect(requests).toHaveLength(before);}finally{bad.closeAllConnections();await new Promise<void>((resolve,reject)=>bad.close(error=>error?reject(error):resolve()));}},120000);
 it("fails closed without the document key ring even when an unrelated auth secret exists",async()=>{const saved=await intent(),before=requests.length;await expect(run(saved.event,{env:{...env,ENCRYPTION_KEYS:undefined,AUTH_SECRET:"unrelated-auth-secret-is-not-document-key-material"}})).rejects.toBeInstanceOf(OutboxRetryError);expect(await delivery(saved.event)).toMatchObject({status:"FAILED",attemptCount:0});expect(requests).toHaveLength(before);},120000);
 it("rejects a signed receipt for the wrong canonical template without advancing acceptance",async()=>{const saved=await intent();await run(saved.event);expect(await signed(saved.event,"email.delivered","identity_invitation")).toBe(false);expect(await delivery(saved.event)).toMatchObject({status:"ACCEPTED",deliveredAt:null});},120000);
 it("retains a signed permanent bounce and suppresses a later queued package to the same actual recipient",async()=>{const saved=await intent();await run(saved.event);expect(await signed(saved.event,"email.delivered")).toBe(true);expect(await signed(saved.event,"email.bounced")).toBe(true);expect(await delivery(saved.event)).toMatchObject({status:"BOUNCED",errorCode:"hard_bounce"});const later=await intent(),before=requests.length;await run(later.event);expect(await delivery(later.event)).toMatchObject({status:"SUPPRESSED",errorCode:"recipient_suppressed",attemptCount:0});expect(requests).toHaveLength(before);},120000);
});
