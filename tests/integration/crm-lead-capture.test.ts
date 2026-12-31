import {randomBytes,randomUUID,createHash} from "node:crypto";
import {PrismaClient,type Prisma} from "@prisma/client";
import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";
import {withTenant,type TenantTransaction,type TenantTransactionRunner} from "@/platform/db/tenant";
import {authContextForAccount} from "@/platform/authz/account-context";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import * as auditWriter from "@/platform/audit/audit-writer";
import {captureLead,captureWebsiteLead,getWebsiteAssessmentForm,readLead} from "@/modules/crm/application/lead-capture-service";
import {leadCapturePolicyKey,type LeadCapturePolicy} from "@/modules/crm/domain/lead-capture";
import {provisionIntegrationRole} from "./support/database-role";
import {appendNativeLeadFinancialSentinel,nativeLeadFinancialGuard,nativeLeadFixture,nativeLeadInput,nativeWebsiteAssessmentInput,nativeWebsiteAssessmentNotice,nativeWebsiteLeadInput} from "./support/lead-fixture";

let admin:PrismaClient,db:PrismaClient,financial:Awaited<ReturnType<typeof nativeLeadFinancialGuard>>;
const crmOrganizations:string[]=[];
const env={NODE_ENV:"test" as const,ENCRYPTION_KEYS:"native-lead:"+randomBytes(32).toString("base64")};
const deps=()=>({db,env});
const websiteDeps=(organizationId:string)=>({db,env:{...env,AUTH_SECRET:randomBytes(32).toString("hex"),ALVILLAS_PUBLIC_ORGANIZATION_ID:organizationId}});
beforeAll(async()=>{
  const url=process.env.TEST_DATABASE_URL;if(!url||!["127.0.0.1","localhost"].includes(new URL(url).hostname))throw Error("Owned native CRM database required");
  admin=new PrismaClient({datasourceUrl:url});await provisionIntegrationRole(admin,"alvillas_ops_tests");const scoped=new URL(url);scoped.username=scoped.password="alvillas_ops_tests";db=new PrismaClient({datasourceUrl:scoped.toString()});financial=await nativeLeadFinancialGuard(admin,db);
});
afterAll(async()=>{vi.restoreAllMocks();try{if(financial)await financial.assertPreserved(crmOrganizations);}finally{await db?.$disconnect();await admin?.$disconnect();}});
type Fixture=Awaited<ReturnType<typeof nativeLeadFixture>>;
const fixture=async(changes:Partial<LeadCapturePolicy>={})=>{const result=await nativeLeadFixture(admin,db,changes);crmOrganizations.push(result.organizationId);return result;};
const withdraw=(f:Fixture,kind:string)=>withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.assignments[kind]},data:{validTo:new Date("2020-01-02")}}));
const policy=(f:Fixture,value:LeadCapturePolicy)=>withTenant(db,f.organizationId,tx=>new ConfigRuleRepository(tx,f.organizationId).createVersion({key:leadCapturePolicyKey,scopeType:"organization",createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value,reason:"Actual independently approved CRM policy replacement"}));
const counts=(f:Fixture)=>withTenant(db,f.organizationId,async tx=>({leads:await tx.lead.count(),captures:await tx.auditLog.count({where:{action:"crm.lead_captured"}}),events:await tx.outboxEvent.count({where:{type:"crm.lead_captured"}})}));

describe("actual private native CRM acquisition capture",()=>{
  it.each(["MANUAL","REFERRAL","WEBSITE"]as const)("persists %s once with an encrypted original and actual atomic audit/outbox",async channel=>{
    const f=await fixture(channel==="WEBSITE"?{website_notice:nativeWebsiteAssessmentNotice()}:{});
    const website=websiteDeps(f.organizationId);
    const form=channel==="WEBSITE"?await getWebsiteAssessmentForm("en",website):null;
    if(channel==="WEBSITE"&&!form)throw new Error("The approved website intake must issue its original form");
    const input=form?nativeWebsiteAssessmentInput(form):nativeLeadInput({channel});
    if(form)await new Promise(resolve=>setTimeout(resolve,1_000));
    const result=channel==="WEBSITE"?await captureWebsiteLead(f.organizationId,input,website):await captureLead(f.ctx,input,deps());
    expect(result).toMatchObject({initialStage:"NEW",channel,replayed:false});
    const native=await withTenant(db,f.organizationId,async tx=>({lead:await tx.lead.findFirstOrThrow({where:{id:result.id}}),audit:await tx.auditLog.findFirstOrThrow({where:{resourceId:result.id,action:"crm.lead_captured"}}),event:await tx.outboxEvent.findFirstOrThrow({where:{idempotencyKey:"crm.lead.captured:"+result.id}})}));
    expect(native.lead.createdBy).toBe(f.account.id);expect(native.lead.policySnapshot).toEqual({id:f.rule.id,version:f.rule.version,value:f.rule.value});expect(native.lead.payloadSchemaVersion).toBe(1);
    expect(createHash("sha256").update(native.lead.encryptedPayload).digest("hex")).toBe(native.lead.payloadSha256);
    expect(Buffer.from(native.lead.encryptedPayload).includes(Buffer.from(input.fields.email!))).toBe(false);
    expect(native.audit.actorId).toBe(channel==="WEBSITE"?null:f.account.id);expect(native.audit.requestId).toBe(native.lead.requestId);
    expect(native.event.payload).toEqual({leadId:result.id,channel,sourceKey:input.sourceKey});
    expect(JSON.stringify({receipt:result,audit:native.audit,event:native.event})).not.toContain(input.fields.email);
    expect(await readLead(f.ctx,{leadId:result.id},deps())).toMatchObject({id:result.id,fields:input.fields});expect(await counts(f)).toEqual({leads:1,captures:1,events:1});
  });
  it("isolates Preview issuance, capture and recovery to the active MFA policy author and records the original decision", async () => {
    const f = await fixture({website_notice:nativeWebsiteAssessmentNotice()}), org = f.organizationId;
    const publicDeps = websiteDeps(org), preview = {db,env:{...publicDeps.env,VERCEL_ENV:"preview"}};
    const identity = {organizationId:org,userAccountId:f.account.id};
    const session = () => withTenant(admin,org,tx=>tx.authSession.create({data:{
      ...identity,deviceId:randomUUID(),sessionVersion:f.account.sessionVersion,expiresAt:new Date(Date.now()+600000)
    }}));
    const current = await session();
    const operator = {...identity,personId:f.person.id,sessionId:current.id};
    const valid = {...preview,previewOperator:operator};
    expect(await getWebsiteAssessmentForm("fr",valid)).toBeNull();
    await withTenant(admin,org,async tx=>{
      await tx.userAccount.update({where:{id:f.account.id},data:{mfaRequired:true}});
      await tx.authCredential.create({data:{...identity,type:"TOTP",secretEncrypted:randomUUID()}});
    });
    const form=await getWebsiteAssessmentForm("fr",valid);
    if (!form) throw new Error("Current Preview operator must receive the public assessment");
    const input=nativeWebsiteAssessmentInput(form);
    for (const previewOperator of [null,{...operator,personId:randomUUID()},{...operator,sessionId:randomUUID()},
      {...operator,userAccountId:randomUUID()},{...operator,organizationId:randomUUID()}]) {
      const denied={...preview,previewOperator};
      expect(await getWebsiteAssessmentForm("fr",denied)).toBeNull();
      await expect(captureWebsiteLead(org,input,denied)).rejects.toThrow("lead_unavailable");
    }
    expect(await withTenant(db,org,tx=>tx.rateLimitBucket.count())).toBe(0);
    await new Promise(resolve=>setTimeout(resolve,1000));
    const other=await session();
    await expect(captureWebsiteLead(org,input,{...preview,previewOperator:{...operator,sessionId:other.id}})).rejects.toThrow("lead_validation");
    await expect(captureWebsiteLead(org,input,publicDeps)).rejects.toThrow("lead_validation");
    expect(await counts(f)).toEqual({leads:0,captures:0,events:0});
    const requestId=randomUUID(), lead=await captureWebsiteLead(org,input,{...valid,requestId});
    const audit=await withTenant(db,org,tx=>tx.auditLog.findFirstOrThrow({where:{resourceId:lead.id,action:"crm.lead_captured"}}));
    expect(audit).toMatchObject({actorId:null,organizationId:org,requestId,deviceId:current.deviceId,before:null,
      reason:"Property assessment requested through the verified website form", occurredAt:new Date(lead.createdAt),
      after:{principalId:f.account.id,leadId:lead.id,channel:"WEBSITE",policyId:f.rule.id,assessment:{
        locale:"fr",initialStage:"NEW",policyVersion:f.rule.version,noticeSha256:form.noticeSha256,
        formIssuedAt:new Date(form.issuedAt*1000).toISOString(),authorization:"ORGANIZATION_LEAD_CREATE_AND_CONFIGURE",access:"PREVIEW_POLICY_AUTHOR"
      }}});
    for (const value of [current.id,form.signature,form.idempotencyKey,input.fields.email!]) expect(JSON.stringify(audit)).not.toContain(value);
    const secondForm=await getWebsiteAssessmentForm("en",valid);
    if (!secondForm) throw new Error("The operator is still active");
    await new Promise(resolve=>setTimeout(resolve,1000));
    const write=auditWriter.writeAuditEvent;
    let revoked=false;
    const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async (tx,event)=>{
      await write(tx,event);
      if(event.action==="crm.lead_captured"){
        await withTenant(admin,org,t=>t.authSession.update({where:{id:current.id},data:{revokedAt:new Date()}}));
        revoked=true;
      }
    });
    try {
      await expect(captureWebsiteLead(org,nativeWebsiteAssessmentInput(secondForm),valid)).rejects.toThrow("lead_unavailable");
    } finally { spy.mockRestore(); }
    expect(revoked).toBe(true);
    expect(await getWebsiteAssessmentForm("fr",valid)).toBeNull();
    await expect(captureWebsiteLead(org,input,valid)).rejects.toThrow("lead_unavailable");
    expect(await counts(f)).toEqual({leads:1,captures:1,events:1});
  });
  it("denies a new public intake while the organization has no published assessment form",async()=>{
    const f=await fixture(),website=websiteDeps(f.organizationId);
    expect(await getWebsiteAssessmentForm("en",website)).toBeNull();
    await expect(captureWebsiteLead(f.organizationId,nativeWebsiteLeadInput(),website)).rejects.toThrow("lead_configuration_unavailable");
    expect(await counts(f)).toEqual({leads:0,captures:0,events:0});
    expect(await withTenant(db,f.organizationId,tx=>tx.rateLimitBucket.count())).toBe(0);
  });
  it("binds an assessment submission to the published notice and its server-issued form", async () => {
    const notice = nativeWebsiteAssessmentNotice();
    const f = await fixture({ website_notice: notice });
    const website = websiteDeps(f.organizationId);
    const form = await getWebsiteAssessmentForm("ar", website);
    expect(form?.notice).toBe(notice.form.notice_content.ar);
    if (!form) throw new Error("Approved website assessment form expected");
    const {websiteForm:proof,...input}=nativeWebsiteAssessmentInput(form);
    await expect(captureWebsiteLead(f.organizationId, input, website)).rejects.toThrow("lead_validation");
    await expect(captureWebsiteLead(f.organizationId, { ...input, websiteForm: { ...proof, website: "automated" } }, website)).rejects.toThrow();
    await expect(captureWebsiteLead(f.organizationId, { ...input, idempotencyKey: randomUUID(), websiteForm: proof }, website)).rejects.toThrow("lead_validation");
    expect(await counts(f)).toEqual({ leads: 0, captures: 0, events: 0 });
    await new Promise(resolve => setTimeout(resolve, 1_000));
    const accepted = await captureWebsiteLead(f.organizationId, { ...input, websiteForm: proof }, website);
    expect(accepted).toMatchObject({ locale: "ar", channel: "WEBSITE", replayed: false });
    expect(await captureWebsiteLead(f.organizationId, { ...input, websiteForm: proof }, website)).toMatchObject({ id: accepted.id, replayed: true });
    await policy(f,{...f.policy,website_notice:{approval_reference:notice.approval_reference,notice_sha256:notice.notice_sha256}});
    expect(await getWebsiteAssessmentForm("ar",website)).toBeNull();
    expect(await captureWebsiteLead(f.organizationId,input,website)).toMatchObject({id:accepted.id,replayed:true});
    await expect(captureWebsiteLead(f.organizationId,{...input,idempotencyKey:randomUUID()},website)).rejects.toThrow("lead_configuration_unavailable");
    expect(await counts(f)).toEqual({ leads: 1, captures: 1, events: 1 });
  });

  it("canonicalizes an uppercase nonce for durable exact recovery",async()=>{
    const f=await fixture(),input=nativeLeadInput(),first=await captureLead(f.ctx,{...input,idempotencyKey:input.idempotencyKey.toUpperCase()},deps()),again=await captureLead(f.ctx,input,deps());
    expect(again).toEqual({...first,replayed:true});expect(await counts(f)).toEqual({leads:1,captures:1,events:1});
  });
  it("serializes simultaneous exact commands into one original capture",async()=>{
    const f=await fixture(),input=nativeLeadInput(),results=await Promise.all([captureLead(f.ctx,input,deps()),captureLead(f.ctx,input,deps())]);
    expect(new Set(results.map(row=>row.id)).size).toBe(1);expect(results.map(row=>row.replayed).sort()).toEqual([false,true]);expect(await counts(f)).toEqual({leads:1,captures:1,events:1});
  });
  it("rejects changed private fields under an already admitted nonce",async()=>{
    const f=await fixture(),input=nativeLeadInput();await captureLead(f.ctx,input,deps());await expect(captureLead(f.ctx,{...input,fields:{...input.fields,notes:"Different private command"}},deps())).rejects.toThrow("lead_command_conflict");expect(await counts(f)).toEqual({leads:1,captures:1,events:1});
  });
  it("recovers an original snapshot after its source choice is retired",async()=>{
    const f=await fixture(),input=nativeLeadInput(),saved=await captureLead(f.ctx,input,deps());await policy(f,{...f.policy,sources:[{...f.policy.sources[0],key:"replacement"}]});
    expect(await captureLead(f.ctx,input,deps())).toEqual({...saved,replayed:true});expect((await readLead(f.ctx,{leadId:saved.id},deps())).fields).toEqual(input.fields);
  });
  it("keeps a lost acknowledgement bound to its original actor",async()=>{
    const f=await fixture(),input=nativeLeadInput();await captureLead(f.ctx,input,deps());const other=await withTenant(db,f.organizationId,async tx=>{
      const person=await tx.person.create({data:{organizationId:f.organizationId,displayName:"Independent CRM operator"}}),account=await tx.userAccount.create({data:{organizationId:f.organizationId,personId:person.id}}),assignment=await tx.roleAssignment.findFirstOrThrow({where:{id:f.assignments.create}});
      await tx.roleAssignment.create({data:{organizationId:f.organizationId,userAccountId:account.id,personId:person.id,roleId:assignment.roleId,scopeType:"organization",validFrom:new Date("2020-01-01")}});return{person,account};
    });
    const ctx={organizationId:f.organizationId,actorId:other.account.id,authContext:{...await authContextForAccount(f.organizationId,other.account.id,{db}),personId:other.person.id}};
    await expect(captureLead(ctx,input,deps())).rejects.toThrow("lead_command_conflict");expect(await counts(f)).toEqual({leads:1,captures:1,events:1});
  });
  it("never automatically creates or associates an existing person, owner or property",async()=>{
    const f=await fixture(),input=nativeLeadInput();await withTenant(db,f.organizationId,tx=>tx.person.create({data:{organizationId:f.organizationId,displayName:input.fields.ownerContact!,email:input.fields.email}}));
    const before=await withTenant(db,f.organizationId,async tx=>({persons:await tx.person.count(),owners:await tx.owner.count(),properties:await tx.property.count()}));
    await captureLead(f.ctx,input,deps());expect(await withTenant(db,f.organizationId,async tx=>({persons:await tx.person.count(),owners:await tx.owner.count(),properties:await tx.property.count()}))).toEqual(before);
  });
  it.each(["create","view"])("rechecks independent stored %s authority",async kind=>{
    const f=await fixture(),input=nativeLeadInput(),saved=await captureLead(f.ctx,input,deps());await withdraw(f,kind);
    if(kind==="create")await expect(captureLead(f.ctx,input,deps())).rejects.toThrow("lead_unavailable");else await expect(readLead(f.ctx,{leadId:saved.id},deps())).rejects.toThrow("lead_unavailable");
  });
  it.each(["create","view"])("never borrows %s permission absent from the held authority",async kind=>{
    const f=await fixture(),saved=await captureLead(f.ctx,nativeLeadInput(),deps()),key="lead:"+kind;
    const held={...f.ctx,authContext:{...f.ctx.authContext,permissions:new Set([...f.ctx.authContext.permissions].filter(value=>value!==key)),assignments:f.ctx.authContext.assignments?.map(row=>({...row,permissions:new Set([...row.permissions].filter(value=>value!==key))}))}};
    if(kind==="create")await expect(captureLead(held,nativeLeadInput(),deps())).rejects.toThrow("lead_unavailable");else await expect(readLead(held,{leadId:saved.id},deps())).rejects.toThrow("lead_unavailable");
  });
  it.each(["create","configure"])("requires the actual website policy author to retain unconditional %s authority",async kind=>{
    const f=await fixture();await withdraw(f,kind);await expect(captureWebsiteLead(f.organizationId,nativeWebsiteLeadInput(),deps())).rejects.toThrow("lead_unavailable");expect(await counts(f)).toEqual({leads:0,captures:0,events:0});
  });
  it("does not use a conditional organization create grant for public admission",async()=>{
    const f=await fixture();await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.assignments.create},data:{conditions:{statuses:["NEW"]}}}));
    await expect(captureWebsiteLead(f.organizationId,nativeWebsiteLeadInput(),deps())).rejects.toThrow("lead_unavailable");expect(await counts(f)).toEqual({leads:0,captures:0,events:0});
  });
  it("commits the configured quota even when admission validation denies a command",async()=>{
    const f=await fixture({rate_limit:{requests:1,window_seconds:3600}}),invalid=nativeLeadInput({sourceKey:"unconfigured"});await expect(captureLead(f.ctx,invalid,deps())).rejects.toThrow("lead_validation");
    await expect(captureLead(f.ctx,nativeLeadInput(),deps())).rejects.toThrow("lead_rate_limited");const buckets=await withTenant(db,f.organizationId,tx=>tx.rateLimitBucket.findMany());expect(buckets).toHaveLength(1);expect(buckets[0].count).toBe(2);expect(await counts(f)).toEqual({leads:0,captures:0,events:0});
  });
  it("isolates original rows and recovery nonces between actual tenants",async()=>{
    const own=await fixture(),other=await fixture(),input=nativeLeadInput(),saved=await captureLead(own.ctx,input,deps());
    expect(await withTenant(db,other.organizationId,tx=>tx.lead.findMany({where:{id:saved.id}}))).toEqual([]);await expect(readLead(other.ctx,{leadId:saved.id},deps())).rejects.toThrow("lead_unavailable");
    expect((await captureLead(other.ctx,input,deps())).id).not.toBe(saved.id);expect(await counts(own)).toEqual({leads:1,captures:1,events:1});expect(await counts(other)).toEqual({leads:1,captures:1,events:1});
  });
  it("rejects an incoherent tenant or actor before writing anything",async()=>{
    const f=await fixture(),other=await fixture();await expect(captureLead({...f.ctx,organizationId:other.organizationId},nativeLeadInput(),deps())).rejects.toThrow("lead_unavailable");await expect(captureLead({...f.ctx,actorId:randomUUID()},nativeLeadInput(),deps())).rejects.toThrow("lead_unavailable");expect(await counts(f)).toEqual({leads:0,captures:0,events:0});
  });
  it.each(["manual-as-website","website-as-manual","changed-notice","unapproved-key"])("fails closed for %s",async mode=>{
    const f=await fixture(mode==="changed-notice"?{website_notice:nativeWebsiteAssessmentNotice()}:{}),input=nativeWebsiteLeadInput();
    if(mode==="manual-as-website")await expect(captureWebsiteLead(f.organizationId,nativeLeadInput(),deps())).rejects.toThrow("lead_validation");
    else if(mode==="website-as-manual")await expect(captureLead(f.ctx,input,deps())).rejects.toThrow("lead_validation");
    else if(mode==="changed-notice"){
      const website=websiteDeps(f.organizationId),form=await getWebsiteAssessmentForm("en",website);
      if(!form)throw new Error("The current published form is required to test a changed acknowledgement");
      const original=nativeWebsiteAssessmentInput(form);
      await new Promise(resolve=>setTimeout(resolve,1_000));
      await expect(captureWebsiteLead(f.organizationId,{...original,websiteAcknowledgement:{...original.websiteAcknowledgement,noticeSha256:"b".repeat(64)}},website)).rejects.toThrow("lead_validation");
    }
    else await expect(captureLead(f.ctx,{...nativeLeadInput(),organizationId:f.organizationId},deps())).rejects.toThrow();
    expect(await counts(f)).toEqual({leads:0,captures:0,events:0});
  });
  it("rejects update/delete even under the native database administrator",async()=>{
    const f=await fixture(),saved=await captureLead(f.ctx,nativeLeadInput(),deps());await expect(admin.lead.update({where:{id:saved.id},data:{locale:"en"}})).rejects.toThrow("append-only");await expect(admin.lead.delete({where:{id:saved.id}})).rejects.toThrow("append-only");expect(await counts(f)).toEqual({leads:1,captures:1,events:1});
  });
  it("rejects an otherwise valid native row without its actual atomic audit",async()=>{
    const f=await fixture(),saved=await captureLead(f.ctx,nativeLeadInput(),deps()),row=await withTenant(db,f.organizationId,tx=>tx.lead.findFirstOrThrow({where:{id:saved.id}}));
    await expect(withTenant(db,f.organizationId,tx=>tx.lead.create({data:{...row,id:randomUUID(),commandKey:randomUUID(),policySnapshot:row.policySnapshot as Prisma.InputJsonValue,authorizationCap:row.authorizationCap as Prisma.InputJsonValue}}))).rejects.toThrow("atomic private actor audit");expect(await counts(f)).toEqual({leads:1,captures:1,events:1});
  });
  it.each(["capture","read"]as const)("withholds %s after actual grant withdrawal at the audit boundary",async operation=>{
    const f=await fixture(),saved=operation==="read"?await captureLead(f.ctx,nativeLeadInput(),deps()):null,original=auditWriter.writeAuditEvent;let changed=false;
    const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await original(tx,event);if(!changed&&event.action===(operation==="read"?"crm.lead_read":"crm.lead_captured")){changed=true;await withdraw(f,operation==="read"?"view":"create");}return result;});
    try{if(saved)await expect(readLead(f.ctx,{leadId:saved.id},deps())).rejects.toThrow("lead_unavailable");else await expect(captureLead(f.ctx,nativeLeadInput(),deps())).rejects.toThrow("lead_unavailable");}finally{spy.mockRestore();}
    expect(changed).toBe(true);expect(await counts(f)).toEqual(saved?{leads:1,captures:1,events:1}:{leads:0,captures:0,events:0});expect(await withTenant(db,f.organizationId,tx=>tx.auditLog.count({where:{action:"crm.lead_read"}}))).toBe(0);
  });
  it("rolls back admission and its audit/outbox after a late native policy change",async()=>{
    const f=await fixture(),original=auditWriter.writeAuditEvent;let active:TenantTransaction|null=null,changed=false;
    const observed:TenantTransactionRunner={$transaction:(work,options)=>db.$transaction(async tx=>{active=tx;try{return await work(tx);}finally{active=null;}},options)};
    const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await original(tx,event);if(!changed&&event.action==="crm.lead_captured"){changed=true;if(!active)throw Error("Actual CRM transaction required");await new ConfigRuleRepository(active,f.organizationId).createVersion({key:leadCapturePolicyKey,scopeType:"organization",createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value:{...f.policy,processing_approval_reference:"independently replaced approval"},reason:"Actual late approval replacement"});}return result;});
    try{await expect(captureLead(f.ctx,nativeLeadInput(),{...deps(),db:observed})).rejects.toThrow("lead_command_conflict");}finally{spy.mockRestore();}expect(changed).toBe(true);expect(await counts(f)).toEqual({leads:0,captures:0,events:0});
  });
  it("fails closed on missing encryption keys and preserves original financial tuples",async()=>{
    const f=await fixture();await expect(captureLead(f.ctx,nativeLeadInput(),{db,env:{NODE_ENV:"test"}})).rejects.toThrow("lead_configuration_unavailable");expect(await counts(f)).toEqual({leads:0,captures:0,events:0});await financial.assertPreserved(crmOrganizations);
  });
  it("preserves every original financial tuple while another tenant appends a real exact-Money journal",async()=>{
    const f=await fixture(),[saved,independent]=await Promise.all([captureLead(f.ctx,nativeLeadInput(),deps()),appendNativeLeadFinancialSentinel(admin,db)]);
    expect(saved.initialStage).toBe("NEW");expect(independent.journal.postings.map(row=>row.amount.toFixed(2))).toEqual(["9007199254740993.07","9007199254740993.07"]);
    expect(financial.before.some(row=>row.id===independent.journal.id)).toBe(false);await financial.assertPreserved(crmOrganizations);expect(await counts(f)).toEqual({leads:1,captures:1,events:1});
    await expect(financial.assertPreserved([...crmOrganizations,independent.organizationId])).rejects.toThrow("CRM must never create financial journals or postings");
  });
});
