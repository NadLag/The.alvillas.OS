import {nativeLeadConversionFixture,conversionPolicy} from "./support/lead-conversion-fixture";
import {randomBytes,randomUUID} from "node:crypto";
import {createServer,type Server} from "node:http";
import {PrismaClient} from "@prisma/client";
import {beforeAll,afterAll,describe,it,expect,vi} from "vitest";
import {withTenant,type TenantTransaction,type TenantTransactionRunner} from "@/platform/db/tenant";
import * as auditWriter from "@/platform/audit/audit-writer";

import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {createOwner} from "@/modules/core/application/core-service";
import {ownerInputSchema} from "@/modules/core/domain/owner-property";
import {reviewLeadStage,admitLeadStage} from "@/modules/crm/application/lead-stage-service";
import {reviewLeadProfile,admitLeadProfile} from "@/modules/crm/application/lead-profile-service";
import {reviewLeadConversion,admitLeadConversion,recoverLeadConversion,readLeadConversion,readLeadConversionChoices,readLeadConversionOptions} from "@/modules/crm/application/lead-conversion-service";
import {leadConversionPolicyKey} from "@/modules/crm/domain/lead-conversion";
import {leadCapturePolicyKey,leadCapturePolicySchema} from "@/modules/crm/domain/lead-capture";

import {DocumentObjectStore} from "@/modules/documents/infrastructure/document-object-store";





import * as ownerSources from "@/platform/crm/lead-owner-source";



import {provisionIntegrationRole} from "./support/database-role";
import {nativeLeadArchiveFixture} from "./support/lead-document-fixture";
import {nativeLeadContractFixtures} from "./support/lead-contract-fixture";
import {nativeLeadFinancialGuard} from "./support/lead-fixture";
import type {ownedSignatureProvider} from "./support/document-signature-provider";
import {transactionQueryMeter} from "./support/transaction-query-meter";

let admin:PrismaClient,db:PrismaClient,server:Server,base:string,financial:Awaited<ReturnType<typeof nativeLeadFinancialGuard>>,harness:ReturnType<typeof nativeLeadContractFixtures>;
const providers:Array<Awaited<ReturnType<typeof ownedSignatureProvider>>>=[],organizations:string[]=[],env={NODE_ENV:"test"as const,ENCRYPTION_KEYS:"conversion-native:"+randomBytes(32).toString("base64")},encrypted=new Map<string,Buffer>(),objects=()=>new DocumentObjectStore({createSignedUploadUrl:({key})=>Promise.resolve({url:base+"/"+key}),createSignedDownloadUrl:({key})=>Promise.resolve({url:base+"/"+key})},fetch,env);

beforeAll(async()=>{
 const raw=process.env.TEST_DATABASE_URL,target=raw?new URL(raw):null;if(!target||!["localhost","127.0.0.1"].includes(target.hostname)||!(target.pathname.startsWith("/alvillas_automation_crm_proposal_contract")||process.env.GITHUB_ACTIONS==="true"&&target.pathname==="/alvillas_os"))throw Error("Owned native Lead-conversion database required");
 admin=new PrismaClient({datasourceUrl:raw});await provisionIntegrationRole(admin,"alvillas_ops_tests");const scoped=new URL(raw!);scoped.username=scoped.password="alvillas_ops_tests";db=new PrismaClient({datasourceUrl:scoped.toString()});financial=await nativeLeadFinancialGuard(admin,db);
 server=createServer((request,response)=>{void(async()=>{const key=request.url!;if(request.method==="PUT"){if(request.headers["if-none-match"]!=="*"){response.writeHead(400).end();return;}const chunks:Buffer[]=[];for await(const chunk of request as AsyncIterable<Uint8Array>)chunks.push(Buffer.from(chunk));if(encrypted.has(key))response.writeHead(412).end();else{encrypted.set(key,Buffer.concat(chunks));response.writeHead(200).end();}}else{const bytes=encrypted.get(key);if(bytes)response.writeHead(200,{"content-length":bytes.length}).end(bytes);else response.writeHead(404).end();}})().catch(()=>response.destroy());});await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const address=server.address();if(!address||typeof address==="string")throw Error("Owned encrypted conversion archive transport required");base="http://127.0.0.1:"+address.port;harness=nativeLeadContractFixtures({admin,db,env,objects,organizations,providers});
});
afterAll(async()=>{vi.restoreAllMocks();try{if(financial)await financial.assertPreserved(organizations);}finally{for(const provider of providers)await provider.close();await db?.$disconnect();await admin?.$disconnect();if(server){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}}});
async function fixture(){return nativeLeadConversionFixture({admin,db,env,harness});}
async function convert(f:Awaited<ReturnType<typeof fixture>>){const review=await reviewLeadConversion(f.ctx,f.draft,{db,env}),command={...f.draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"PRIVATE reviewed original conversion "+randomUUID()},receipt=await admitLeadConversion(f.ctx,command,{db,env});return{review,command,receipt};}
describe("native reviewed Lead to Owner conversion",()=>{
 it("reviews the complete signed lineage with a bounded native transaction and unchanged original proofs",async()=>{
  const f=await fixture(),url=new URL(process.env.TEST_DATABASE_URL!);url.username=url.password="alvillas_ops_tests";const measured=new PrismaClient({datasourceUrl:url.toString(),log:[{emit:"event",level:"query"}]}),measure=transactionQueryMeter(listener=>measured.$on("query",listener)),calls=f.http.calls.length;
  try{const sample=await measure(()=>reviewLeadConversion(f.ctx,f.draft,{db:measured,env})),original=await reviewLeadConversion(f.ctx,f.draft,{db,env});expect(sample.queries).toBeLessThanOrEqual(700);expect(sample.result).toEqual(original);expect(sample.result.owner).toMatchObject({displayName:f.input.fields.ownerContact,email:f.input.fields.email});expect(f.http.calls).toHaveLength(calls);expect(await withTenant(db,f.organizationId,tx=>tx.owner.count())).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.leadConversion.count())).toBe(0);}finally{await measured.$disconnect();}
 });
 it.each(["signature:view","document:export","lead:export"])("withholds a signed conversion review after actual %s is removed at its audit",async key=>{
  const f=await fixture(),original=auditWriter.writeAuditEvent;let changed=0;const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await original(tx,event);if(event.action==="crm.lead_conversion_reviewed"){changed++;await(tx as unknown as TenantTransaction).roleAssignment.update({where:{id:f.grants[key]},data:{validTo:new Date("2020-01-02")}});}return result;});
  try{await expect(reviewLeadConversion(f.ctx,f.draft,{db,env})).rejects.toThrow(/lead_unavailable|document_unavailable/u);expect(changed).toBe(1);expect(await withTenant(db,f.organizationId,tx=>tx.auditLog.count({where:{action:"crm.lead_conversion_reviewed"}}))).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.roleAssignment.findUniqueOrThrow({where:{id:f.grants[key]}}))).toMatchObject({validTo:null});expect(await withTenant(db,f.organizationId,tx=>tx.owner.count())).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.leadConversion.count())).toBe(0);}finally{spy.mockRestore();}
 });
 it("creates one actual Owner from native contact and recovers the original nonce without financial or provider effects",async()=>{
  const f=await fixture(),calls=f.http.calls.length,{review,command,receipt}=await convert(f);expect(review.owner).toMatchObject({displayName:f.input.fields.ownerContact,email:f.input.fields.email,preferredLocale:f.input.locale});
  const owner=await withTenant(db,f.organizationId,tx=>tx.owner.findUniqueOrThrow({where:{id:receipt.ownerId}}));expect(owner).toMatchObject({displayName:f.input.fields.ownerContact,email:f.input.fields.email,phone:f.input.fields.phone??null,preferredLocale:f.input.locale,notes:null,legalName:null,createdBy:f.account.id});
  const recover=await recoverLeadConversion(f.ctx,{idempotencyKey:command.idempotencyKey},{db,env});expect(recover).toMatchObject({recorded:true,conversion:{id:receipt.id,ownerId:owner.id,replayed:true}});expect(await admitLeadConversion(f.ctx,command,{db,env})).toMatchObject({id:receipt.id,ownerId:owner.id,replayed:true});expect(await withTenant(db,f.organizationId,tx=>tx.owner.count())).toBe(1);expect(await withTenant(db,f.organizationId,tx=>tx.leadConversion.count())).toBe(1);expect(f.http.calls).toHaveLength(calls);
  const row=await withTenant(db,f.organizationId,tx=>tx.leadConversion.findUniqueOrThrow({where:{id:receipt.id}}));for(const text of[f.input.fields.ownerContact!,f.input.fields.email!,command.reason])expect(Buffer.from(row.encryptedPayload).includes(Buffer.from(text))).toBe(false);expect(await readLeadConversion(f.ctx,{leadId:f.lead.id},{db,env})).toMatchObject({conversion:{id:receipt.id},originalOwner:{displayName:owner.displayName},reason:command.reason});
  const stage=await withTenant(db,f.organizationId,tx=>tx.leadStageRevision.findFirstOrThrow({where:{leadId:f.lead.id},orderBy:{number:"desc"}}));expect(stage.toStage).toBe("SIGNED");await expect(admitLeadConversion(f.ctx,{...command,reason:"Changed original conversion intent"},{db,env})).rejects.toThrow("lead_conversion_changed");
 });
 it("links an explicitly reviewed existing Owner without rewriting its identity or tuple",async()=>{
  const f=await fixture(),owner=await createOwner(f.ctx,ownerInputSchema.parse({displayName:"Existing actual independently authorized Owner",email:randomUUID()+"@existing.test",preferredLocale:"en"}),{db,requestId:randomUUID()}),before=await withTenant(db,f.organizationId,tx=>tx.$queryRaw`SELECT to_jsonb(o) AS body,xmin::text AS xmin FROM owner o WHERE id=${owner.id}::uuid`),draft={...f.draft,target:{mode:"LINK"as const,ownerId:owner.id}},review=await reviewLeadConversion(f.ctx,draft,{db,env}),saved=await admitLeadConversion(f.ctx,{...draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Explicit actual existing Owner match; no overwrite"},{db,env});expect(saved.ownerId).toBe(owner.id);expect(await withTenant(db,f.organizationId,tx=>tx.owner.count())).toBe(1);expect(await withTenant(db,f.organizationId,tx=>tx.$queryRaw`SELECT to_jsonb(o) AS body,xmin::text AS xmin FROM owner o WHERE id=${owner.id}::uuid`)).toEqual(before);expect((await readLeadConversion(f.ctx,{leadId:f.lead.id},{db,env})).originalOwner).toMatchObject({displayName:owner.displayName,email:owner.email});
 });
 it("preserves the existing Owner after duplicate-email creation is rejected and requires explicit reviewed linking",async()=>{
  const f=await fixture(),owner=await createOwner(f.ctx,ownerInputSchema.parse({displayName:"Actual previously registered contact",email:f.input.fields.email}),{db,requestId:randomUUID()}),before=await withTenant(db,f.organizationId,tx=>tx.$queryRaw`SELECT to_jsonb(o) AS body,xmin::text AS xmin FROM owner o WHERE id=${owner.id}::uuid`),review=await reviewLeadConversion(f.ctx,f.draft,{db,env});
  await expect(admitLeadConversion(f.ctx,{...f.draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Actual existing contact must not be silently duplicated or selected"},{db,env})).rejects.toThrow("lead_conversion_changed");expect(await withTenant(db,f.organizationId,tx=>tx.owner.count())).toBe(1);expect(await withTenant(db,f.organizationId,tx=>tx.leadConversion.count())).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.outboxEvent.count({where:{type:"crm.lead_converted"}}))).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.auditLog.count({where:{action:"crm.lead_converted"}}))).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.$queryRaw`SELECT to_jsonb(o) AS body,xmin::text AS xmin FROM owner o WHERE id=${owner.id}::uuid`)).toEqual(before);
  const draft={...f.draft,target:{mode:"LINK"as const,ownerId:owner.id}},linked=await reviewLeadConversion(f.ctx,draft,{db,env}),saved=await admitLeadConversion(f.ctx,{...draft,idempotencyKey:randomUUID(),reviewFingerprint:linked.reviewFingerprint,reason:"Explicit actual existing contact selected with independent Owner authority"},{db,env});expect(saved.ownerId).toBe(owner.id);expect(await withTenant(db,f.organizationId,tx=>tx.owner.count())).toBe(1);expect(await withTenant(db,f.organizationId,tx=>tx.$queryRaw`SELECT to_jsonb(o) AS body,xmin::text AS xmin FROM owner o WHERE id=${owner.id}::uuid`)).toEqual(before);
 });
 it.each(["lead:view","lead:export","lead:edit","owner:view","owner:create"])("denies removed current %s before mapping source identity or creating an Owner",async key=>{
  const f=await fixture(),spy=vi.spyOn(ownerSources,"nativeLeadOwnerInput");try{await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants[key]},data:{validTo:new Date("2020-01-02")}}));await expect(reviewLeadConversion(f.ctx,f.draft,{db,env})).rejects.toThrow("lead_unavailable");expect(spy).not.toHaveBeenCalled();expect(await withTenant(db,f.organizationId,tx=>tx.owner.count())).toBe(0);}finally{spy.mockRestore();}
 });
 it("does not let a held actor borrow newly granted Owner creation authority",async()=>{
  const f=await fixture(),held={...f.ctx,authContext:{...f.ctx.authContext,permissions:new Set([...f.ctx.authContext.permissions].filter(key=>key!=="owner:create")),assignments:f.ctx.authContext.assignments?.map(value=>({...value,permissions:new Set([...value.permissions].filter(key=>key!=="owner:create"))}))}};await expect(reviewLeadConversion(held,f.draft,{db,env})).rejects.toThrow("lead_unavailable");expect(await withTenant(db,f.organizationId,tx=>tx.owner.count())).toBe(0);
 });
 it("closes a stale profile review and copies the explicit corrected native contact without re-entry",async()=>{
  const f=await fixture(),old=await reviewLeadConversion(f.ctx,f.draft,{db,env}),draft={leadId:f.lead.id,previousRevisionId:null,sourceKey:f.input.sourceKey,locale:"en",fields:{...f.input.fields,ownerContact:"Corrected actual acquisition contact",email:"UPPERCASE@EXAMPLE.TEST"}},review=await reviewLeadProfile(f.ctx,draft,{db,env}),saved=await admitLeadProfile(f.ctx,{...draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Explicit actual native contact correction"},{db,env});await expect(admitLeadConversion(f.ctx,{...f.draft,idempotencyKey:randomUUID(),reviewFingerprint:old.reviewFingerprint,reason:"Stale original conversion review"},{db,env})).rejects.toThrow("lead_conversion_changed");const current={...f.draft,profileRevisionId:saved.id},checked=await reviewLeadConversion(f.ctx,current,{db,env}),converted=await admitLeadConversion(f.ctx,{...current,idempotencyKey:randomUUID(),reviewFingerprint:checked.reviewFingerprint,reason:"Use reviewed current native profile"},{db,env});expect(await withTenant(db,f.organizationId,tx=>tx.owner.findUniqueOrThrow({where:{id:converted.ownerId}}))).toMatchObject({displayName:draft.fields.ownerContact,email:"uppercase@example.test",preferredLocale:"en"});
 });
 it("retains one original conversion and Owner identity after later authorized Owner edits",async()=>{
  const f=await fixture(),saved=await convert(f);await withTenant(db,f.organizationId,tx=>tx.owner.update({where:{id:saved.receipt.ownerId},data:{displayName:"Actually changed after conversion",email:randomUUID()+"@changed.test"}}));expect(await recoverLeadConversion(f.ctx,{idempotencyKey:saved.command.idempotencyKey},{db,env})).toMatchObject({recorded:true,conversion:{id:saved.receipt.id}});expect((await readLeadConversion(f.ctx,{leadId:f.lead.id},{db,env})).originalOwner).toMatchObject({displayName:f.input.fields.ownerContact,email:f.input.fields.email});expect(await withTenant(db,f.organizationId,tx=>tx.owner.count())).toBe(1);
 });
 it("admits Onboarding only using its actual original conversion and keeps Go Live closed",async()=>{
  const f=await fixture(),saved=await convert(f),draft={leadId:f.lead.id,previousRevisionId:f.draft.signedStageId,toStage:"ALVILLAS_ONBOARDING",evidenceReferences:[...f.evidenceReferences,{kind:"OWNER_CONVERSION",sourceId:saved.receipt.id}]},review=await reviewLeadStage(f.ctx,draft,{db,env}),stage=await admitLeadStage(f.ctx,{...draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Explicit onboarding stage with native conversion receipt"},{db,env});expect(stage.toStage).toBe("ALVILLAS_ONBOARDING");await expect(reviewLeadStage(f.ctx,{...draft,previousRevisionId:stage.id,toStage:"GO_LIVE",evidenceReferences:[...draft.evidenceReferences,{kind:"ONBOARDING_RELEASE",sourceId:randomUUID()}]},{db,env})).rejects.toThrow("lead_pipeline_native_evidence_required");
 });
 it("rejects conversion update/delete and rejects a second independent conversion",async()=>{
  const f=await fixture(),saved=await convert(f),row=await withTenant(db,f.organizationId,tx=>tx.leadConversion.findUniqueOrThrow({where:{id:saved.receipt.id}}));await expect(withTenant(db,f.organizationId,tx=>tx.leadConversion.update({where:{id:row.id},data:{sourceKey:"rewritten"}}))).rejects.toThrow(/append.only/u);await expect(withTenant(db,f.organizationId,tx=>tx.leadConversion.delete({where:{id:row.id}}))).rejects.toThrow(/append.only/u);await expect(reviewLeadConversion(f.ctx,f.draft,{db,env})).rejects.toThrow("lead_conversion_changed");expect(await withTenant(db,f.organizationId,tx=>tx.leadConversion.findUniqueOrThrow({where:{id:row.id}}))).toEqual(row);
 });
 it("retains original conversion history after the Owner is archived and does not duplicate it",async()=>{
  const f=await fixture(),saved=await convert(f);await withTenant(db,f.organizationId,tx=>tx.owner.update({where:{id:saved.receipt.ownerId},data:{archivedAt:new Date()}}));expect(await recoverLeadConversion(f.ctx,{idempotencyKey:saved.command.idempotencyKey},{db,env})).toMatchObject({recorded:true,conversion:{id:saved.receipt.id}});expect((await readLeadConversion(f.ctx,{leadId:f.lead.id},{db,env})).originalOwner).toMatchObject({displayName:f.input.fields.ownerContact});expect(await withTenant(db,f.organizationId,tx=>tx.owner.count())).toBe(1);
 });
 it("serializes real concurrent retries and competing nonces without creating another Owner",async()=>{
  const f=await fixture(),review=await reviewLeadConversion(f.ctx,f.draft,{db,env}),command={...f.draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Concurrent exact original native conversion"},results=await Promise.all([admitLeadConversion(f.ctx,command,{db,env}),admitLeadConversion(f.ctx,command,{db,env})]);expect(new Set(results.map(row=>row.id)).size).toBe(1);expect(new Set(results.map(row=>row.ownerId)).size).toBe(1);expect(results.map(row=>row.replayed).sort()).toEqual([false,true]);await expect(admitLeadConversion(f.ctx,{...command,idempotencyKey:randomUUID()},{db,env})).rejects.toThrow("lead_conversion_changed");expect(await withTenant(db,f.organizationId,tx=>tx.owner.count())).toBe(1);expect(await withTenant(db,f.organizationId,tx=>tx.outboxEvent.count({where:{type:"crm.lead_converted"}}))).toBe(1);
 });
 it.each(["owner:create","lead:export","signature:view","document:export"])("rolls back the Owner, receipt and effects after current %s is removed by the actual conversion audit",async key=>{
  const f=await fixture(),review=await reviewLeadConversion(f.ctx,f.draft,{db,env}),original=auditWriter.writeAuditEvent;let changed=0;const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await original(tx,event);if(event.action==="crm.lead_converted"){changed++;await(tx as unknown as TenantTransaction).roleAssignment.update({where:{id:f.grants[key]},data:{validTo:new Date("2020-01-02")}});}return result;});
  try{await expect(admitLeadConversion(f.ctx,{...f.draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Actual late independent authority revocation"},{db,env})).rejects.toThrow(/lead_unavailable|document_unavailable/u);expect(changed).toBe(1);expect(await withTenant(db,f.organizationId,tx=>tx.owner.count())).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.leadConversion.count())).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.outboxEvent.count({where:{type:"crm.lead_converted"}}))).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.auditLog.count({where:{action:"crm.lead_converted"}}))).toBe(0);}finally{spy.mockRestore();}
 });
 it("rejects an actual policy replacement after canonical conversion audit without a partial Owner",async()=>{
  const f=await fixture(),review=await reviewLeadConversion(f.ctx,f.draft,{db,env}),original=auditWriter.writeAuditEvent;let changed=0;const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await original(tx,event);if(event.action==="crm.lead_converted"){changed++;await new ConfigRuleRepository(tx as unknown as TenantTransaction,f.organizationId).createVersion({key:leadConversionPolicyKey,scopeType:"organization",createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value:{...conversionPolicy,admission:{requests:101,window_seconds:3600}},reason:"Actual replacement after conversion audit"});}return result;});
  try{await expect(admitLeadConversion(f.ctx,{...f.draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Actual changed conversion configuration"},{db,env})).rejects.toThrow("lead_conversion_changed");expect(changed).toBe(1);expect(await withTenant(db,f.organizationId,tx=>tx.owner.count())).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.leadConversion.count())).toBe(0);}finally{spy.mockRestore();}
 });
 it.each(["missing","too_long"])("does not invent or truncate %s Owner contact data",async change=>{
  const f=await fixture();if(change==="missing")await withTenant(db,f.organizationId,async tx=>{const config=new ConfigRuleRepository(tx,f.organizationId),current=await config.resolve({key:leadCapturePolicyKey,scopes:[{scopeType:"organization",scopeId:null}],asOf:new Date()}),policy=leadCapturePolicySchema.parse(current?.parsedValue);await config.createVersion({key:leadCapturePolicyKey,scopeType:"organization",createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value:{...policy,required_fields:policy.required_fields.filter(field=>field!=="ownerContact")},reason:"Explicit owned capture rule permits an unnamed email contact; Owner creation must still reject it"});});
  const draft={leadId:f.lead.id,previousRevisionId:null,sourceKey:f.input.sourceKey,locale:f.input.locale,fields:{...f.input.fields,ownerContact:change==="missing"?undefined:"界".repeat(161)}},review=await reviewLeadProfile(f.ctx,draft,{db,env}),saved=await admitLeadProfile(f.ctx,{...draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Actual explicit source profile requiring a compatible contact"},{db,env});await expect(reviewLeadConversion(f.ctx,{...f.draft,profileRevisionId:saved.id},{db,env})).rejects.toThrow("lead_conversion_source_fields");expect(await withTenant(db,f.organizationId,tx=>tx.owner.count())).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.leadConversion.count())).toBe(0);
 });
 it("denies a real foreign Owner and Lead before reading their identities and hides foreign nonce recovery",async()=>{
  const f=await fixture(),foreign=await nativeLeadArchiveFixture(admin,db,env);organizations.push(foreign.organizationId);const owner=await withTenant(db,foreign.organizationId,tx=>tx.owner.create({data:{organizationId:foreign.organizationId,displayName:"Actual private foreign Owner",createdBy:foreign.account.id}})),spy=vi.spyOn(ownerSources,"nativeLeadOwnerIdentity");try{await expect(reviewLeadConversion(f.ctx,{...f.draft,target:{mode:"LINK",ownerId:owner.id}},{db,env})).rejects.toThrow("lead_unavailable");expect(spy).not.toHaveBeenCalled();await expect(readLeadConversion(f.ctx,{leadId:foreign.lead.id},{db,env})).rejects.toThrow("lead_unavailable");}finally{spy.mockRestore();}
  const saved=await convert(f),recovered=await recoverLeadConversion(foreign.ctx,{idempotencyKey:saved.command.idempotencyKey},{db,env});expect(recovered).toEqual({recorded:false,conversion:null});expect(JSON.stringify(recovered)).not.toContain(saved.receipt.id);
 });
 it("requires the selected existing Owner's actual scope before its contact identity is loaded",async()=>{
  const f=await fixture(),first=await createOwner(f.ctx,ownerInputSchema.parse({displayName:"Actual independently restricted first Owner"}),{db,requestId:randomUUID()}),second=await createOwner(f.ctx,ownerInputSchema.parse({displayName:"Actual separately scoped second Owner"}),{db,requestId:randomUUID()});await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["owner:view"]},data:{scopeType:"owner",scopeId:second.id}}));const spy=vi.spyOn(ownerSources,"nativeLeadOwnerIdentity");try{await expect(reviewLeadConversion(f.ctx,{...f.draft,target:{mode:"LINK",ownerId:first.id}},{db,env})).rejects.toThrow("lead_unavailable");expect(spy).not.toHaveBeenCalled();}finally{spy.mockRestore();}expect(await withTenant(db,f.organizationId,tx=>tx.leadConversion.count())).toBe(0);
 });
 it.each(["policy","source","audit"])("executes the actual deferred native %s guard and rolls back the canonical Owner atomically",async change=>{
  const f=await fixture(),review=await reviewLeadConversion(f.ctx,f.draft,{db,env});let creates=0;const guarded=db.$extends({query:{leadConversion:{async create({args,query}){if(change==="policy")args.data.policySnapshot={};else if(change==="source")args.data.sourceSnapshot={};const row=await query(args);creates++;return row;}}}}),checked:TenantTransactionRunner={$transaction:(work,options)=>guarded.$transaction(tx=>work(tx as unknown as TenantTransaction),options)},original=auditWriter.writeAuditEvent;
  const audit=change==="audit"?vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation((tx,event)=>original(tx,event.action==="crm.lead_converted"?{...event,requestId:randomUUID()}:event)):null;
  const message=change==="policy"?"lead conversion requires its actual approved organization policy":change==="source"?"lead conversion requires its exact current profile and native signed stage":"lead conversion requires its atomic private actor audit";
  try{await expect(admitLeadConversion(f.ctx,{...f.draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Actual deferred native conversion forgery rejection"},{db:checked,env})).rejects.toThrow(message);expect(creates).toBe(1);expect(await withTenant(db,f.organizationId,tx=>tx.owner.count())).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.leadConversion.count())).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.outboxEvent.count({where:{type:"crm.lead_converted"}}))).toBe(0);}finally{audit?.mockRestore();}
 });
 it.each(["lead:view","lead:export","lead:edit","owner:view","owner:edit"])("withholds actual Owner choices after current %s is removed at their canonical audit",async key=>{
  const f=await fixture(),owner=await createOwner(f.ctx,ownerInputSchema.parse({displayName:"Actual private Owner choices after authority withdrawal"}),{db,requestId:randomUUID()}),original=auditWriter.writeAuditEvent;let changed=0;
  const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await original(tx,event);if(event.action==="crm.lead_conversion_owner_choices_read"){changed++;await(tx as unknown as TenantTransaction).roleAssignment.update({where:{id:f.grants[key]},data:{validTo:new Date("2020-01-02")}});}return result;});
  try{await expect(readLeadConversionChoices(f.ctx,{leadId:f.lead.id,query:owner.displayName},{db,env})).rejects.toThrow(/lead_unavailable|lead_conversion_changed/u);expect(changed).toBe(1);expect(await withTenant(db,f.organizationId,tx=>tx.auditLog.count({where:{action:"crm.lead_conversion_owner_choices_read"}}))).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.roleAssignment.findUniqueOrThrow({where:{id:f.grants[key]}}))).toMatchObject({validTo:null});expect(await withTenant(db,f.organizationId,tx=>tx.owner.count())).toBe(1);}finally{spy.mockRestore();}
 });
 it.each(["owner","policy"])("withholds stale actual Owner choices after %s changes at the canonical audit",async change=>{
  const f=await fixture(),owner=await createOwner(f.ctx,ownerInputSchema.parse({displayName:"Actual private Owner choices before a concurrent correction"}),{db,requestId:randomUUID()}),original=auditWriter.writeAuditEvent;let changed=0;
  const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await original(tx,event);if(event.action==="crm.lead_conversion_owner_choices_read"){changed++;const native=tx as unknown as TenantTransaction;if(change==="owner")await native.owner.update({where:{id:owner.id},data:{displayName:"Actual corrected identity withheld from the stale search"}});else await new ConfigRuleRepository(native,f.organizationId).createVersion({key:leadConversionPolicyKey,scopeType:"organization",createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value:{...conversionPolicy,modes:["CREATE"]},reason:"Actual conversion policy closes existing Owner linking at read audit"});}return result;});
  try{await expect(readLeadConversionChoices(f.ctx,{leadId:f.lead.id,query:owner.displayName},{db,env})).rejects.toThrow("lead_conversion_changed");expect(changed).toBe(1);expect(await withTenant(db,f.organizationId,tx=>tx.auditLog.count({where:{action:"crm.lead_conversion_owner_choices_read"}}))).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.owner.findUniqueOrThrow({where:{id:owner.id}}))).toMatchObject({displayName:owner.displayName});expect(await withTenant(db,f.organizationId,tx=>tx.leadConversion.count())).toBe(0);}finally{spy.mockRestore();}
 });
 it.each(["history", "options", "choices"] as const)("withholds stale %s when a canonical conversion commits during its read audit", async kind => {
  const f = await fixture();
  const deps = { db, env };
  const target = await createOwner(f.ctx, ownerInputSchema.parse({ displayName: "Actual private concurrent matching Owner" }),
    { db, requestId: randomUUID() });
  const review = await reviewLeadConversion(f.ctx, f.draft, deps);
  const command = { ...f.draft, idempotencyKey: randomUUID(), reviewFingerprint: review.reviewFingerprint,
    reason: "Native concurrent conversion after its read audit" };
  const originals = () => withTenant(db, f.organizationId, tx => Promise.all([
    tx.lead.findUniqueOrThrow({ where: { id: f.lead.id } }),
    tx.leadStageRevision.findUniqueOrThrow({ where: { id: f.draft.signedStageId } }),
    tx.signatureSignedArchive.findUniqueOrThrow({ where: { id: f.archive.id } }),
    tx.owner.findUniqueOrThrow({ where: { id: target.id } })
  ]));
  const before = await originals();
  const providerCalls = f.http.calls.length;
  const input = { leadId: f.lead.id };
  const endpoints = {
    history: { action: "crm.lead_conversion_read", read: () => readLeadConversion(f.ctx, input, deps) },
    options: { action: "crm.lead_conversion_options_read", read: () => readLeadConversionOptions(f.ctx, input, deps) },
    choices: { action: "crm.lead_conversion_owner_choices_read", read: () => readLeadConversionChoices(f.ctx, { ...input, query: target.displayName }, deps) }
  };
  const endpoint = endpoints[kind];
  const writeAudit = auditWriter.writeAuditEvent;
  let conversions = 0;
  const spy = vi.spyOn(auditWriter, "writeAuditEvent").mockImplementation(async (tx, event) => {
    const result = await writeAudit(tx, event);
    if (event.action === endpoint.action) {
      await admitLeadConversion(f.ctx, command, deps);
      conversions++;
    }
    return result;
  });
  const read = await endpoint.read().then(value => ({ value }), (error: unknown) => ({ error })).finally(() => spy.mockRestore());

  expect(conversions).toBe(1);
  expect(await originals()).toEqual(before);
  expect(f.http.calls).toHaveLength(providerCalls);
  const recovered = await recoverLeadConversion(f.ctx, { idempotencyKey: command.idempotencyKey }, deps);
  expect(recovered).toMatchObject({ recorded: true, conversion: { leadId: f.lead.id, signedStageId: f.draft.signedStageId,
    signedArchiveId: f.archive.id, locale: f.input.locale, mode: "CREATE", replayed: true } });
  expect(read).toMatchObject({ error: { message: "lead_conversion_changed" } });
  await withTenant(db, f.organizationId, async tx => {
    expect(await tx.owner.count()).toBe(2);
    expect(await tx.leadConversion.count()).toBe(1);
    expect(await tx.outboxEvent.count({ where: { type: "crm.lead_converted" } })).toBe(1);
    expect(await tx.auditLog.count({ where: { action: endpoint.action, resourceId: f.lead.id } })).toBe(0);
  });
 });
 it("pages all500 actual independently authorized Owners with bounded native queries and private bound cursors",async()=>{
  const f=await fixture(),marker="OWNED-500-CONVERSION-"+randomUUID(),ids=Array.from({length:500},()=>randomUUID());await withTenant(db,f.organizationId,tx=>tx.owner.createMany({data:ids.map((id,index)=>({id,organizationId:f.organizationId,displayName:marker+"-"+index,createdBy:f.account.id}))}));const url=new URL(process.env.TEST_DATABASE_URL!);url.username=url.password="alvillas_ops_tests";const measured=new PrismaClient({datasourceUrl:url.toString(),log:[{emit:"event",level:"query"}]}),measure=transactionQueryMeter(listener=>measured.$on("query",listener));
  try{const seen:string[]=[];let cursor:string|null=null;do{const input:{leadId:string;query:string;cursor?:string}={leadId:f.lead.id,query:marker,...cursor?{cursor}:{}},sample=await measure<Awaited<ReturnType<typeof readLeadConversionChoices>>>(()=>readLeadConversionChoices(f.ctx,input,{db:measured,env}));expect(sample.queries).toBeLessThanOrEqual(40);expect(sample.elapsedMs).toBeLessThan(1500);expect(sample.result.owners.length).toBeLessThanOrEqual(20);seen.push(...sample.result.owners.map(owner=>owner.id));cursor=sample.result.next;if(cursor)expect(cursor).not.toContain(marker);}while(cursor);expect(seen).toHaveLength(500);expect(new Set(seen).size).toBe(500);expect([...seen].sort()).toEqual([...ids].sort());const first=await readLeadConversionChoices(f.ctx,{leadId:f.lead.id,query:marker},{db,env});expect(first.next).toBeTruthy();await expect(readLeadConversionChoices(f.ctx,{leadId:f.lead.id,query:"another actual query",cursor:first.next!},{db,env})).rejects.toThrow("lead_conversion_changed");}finally{await measured.$disconnect();}
 });
});
