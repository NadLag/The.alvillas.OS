import {randomBytes,randomUUID} from "node:crypto";
import {getDocument} from "pdfjs-dist/legacy/build/pdf.mjs";
import {PrismaClient} from "@prisma/client";
import {afterAll,afterEach,beforeAll,describe,expect,it,vi} from "vitest";
import {withTenant,type TenantTransaction} from "@/platform/db/tenant";
import {authContextForAccount} from "@/platform/authz/account-context";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {writePropertyConfiguration} from "@/platform/config/property-configuration";
import {nativeOnboardingOwnerPackageSource} from "@/modules/onboarding/application/onboarding-owner-package-source";
import {OnboardingOwnerPackageRepository} from "@/modules/onboarding/infrastructure/onboarding-owner-package-repository";
import {OnboardingAccessError,OnboardingConflictError,OnboardingConfigurationError} from "@/modules/onboarding/domain/onboarding-wizard";
import {onboardingOwnerPackageContentKey,onboardingOwnerPackagePolicyKey} from "@/modules/onboarding/domain/onboarding-owner-package-policy";
import {DocumentRepository} from "@/modules/documents/infrastructure/document-repository";
import {prepareDocumentGeneration,reviewDocumentGeneration} from "@/modules/documents/application/document-generation-review";
import {admitDocumentGeneration,recoverDocumentGeneration} from "@/modules/documents/application/document-generation-admission";
import {publishDocumentGeneration} from "@/modules/documents/application/document-generation-publication";
import {downloadDocumentVersion,readDocumentHistory} from "@/modules/documents/application/document-archive";
import {DocumentAccessError,DocumentConflictError,DocumentConfigurationError} from "@/modules/documents/domain/document-command";
import {onboardingServicesRuleKey} from "@/platform/onboarding/contracts";
import {readDocumentSources} from "@/modules/documents/application/document-workspace";
import {reviewOnboardingConfiguration,admitOnboardingConfiguration,reviewOnboardingActivation} from "@/modules/onboarding/application/onboarding-service";
import * as audit from "@/platform/audit/audit-writer";
import {nativeDocumentObjectFixture} from "./support/document-object-store-fixture";
import {nativeOnboardingOwnerPackageFixture} from "./support/onboarding-owner-package-fixture";
import {nativeLeadFinancialGuard} from "./support/lead-fixture";
import {provisionIntegrationRole} from "./support/database-role";

let admin:PrismaClient,db:PrismaClient,financial:Awaited<ReturnType<typeof nativeLeadFinancialGuard>>,storage:Awaited<ReturnType<typeof nativeDocumentObjectFixture>>;
const organizations:string[]=[],env:NodeJS.ProcessEnv={NODE_ENV:"test",ENCRYPTION_KEYS:"native-owner-package:"+randomBytes(32).toString("base64")};
beforeAll(async()=>{const value=process.env.TEST_DATABASE_URL,url=value?new URL(value):null;if(!url||!["localhost","127.0.0.1"].includes(url.hostname)||!(url.pathname==="/alvillas_automation_onboarding237_owner_package_20261111"||url.pathname==="/alvillas_automation_onb238_report_capacity_20261112"||process.env.GITHUB_ACTIONS==="true"&&url.pathname==="/alvillas_os"))throw Error("Owned migrated237 native owner-package database required");admin=new PrismaClient({datasourceUrl:value});expect((await admin.$queryRaw<Array<{count:number}>>`SELECT count(*)::int AS count FROM _prisma_migrations WHERE migration_name='20261111190000_onboarding_report_document_sources' AND finished_at IS NOT NULL AND rolled_back_at IS NULL`)[0].count).toBe(1);await provisionIntegrationRole(admin,"alvillas_ops_tests");url.username=url.password="alvillas_ops_tests";db=new PrismaClient({datasourceUrl:url.toString()});financial=await nativeLeadFinancialGuard(admin,db);storage=await nativeDocumentObjectFixture(env);});
afterEach(()=>vi.restoreAllMocks());afterAll(async()=>{try{if(financial)await financial.assertPreserved(organizations);}finally{await storage?.close();await db?.$disconnect();await admin?.$disconnect();}});
async function fixture(){const f=await nativeOnboardingOwnerPackageFixture(admin,db,env,storage);organizations.push(f.organizationId);return f;}
type Fixture=Awaited<ReturnType<typeof fixture>>;
const read=(f:Fixture)=>withTenant(db,f.organizationId,tx=>nativeOnboardingOwnerPackageSource(f.ctx,tx,f.sourceInput,f.deps));
const withdraw=(f:Fixture,key:string)=>withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants[key]},data:{archivedAt:new Date()}}));
const configure=(f:Fixture,key:string,value:unknown)=>withTenant(db,f.organizationId,tx=>new ConfigRuleRepository(tx,f.organizationId).createVersion({key,scopeType:"property",scopeId:f.review.propertyId!,createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value,reason:"Explicit actual current owner package source correction"}));
const generationDraft=(f:Fixture)=>({templateVersionId:f.definitions[0].versionId,variantVersionIds:f.definitions.map(row=>row.versionId),source:{kind:"ONBOARDING"as const,id:f.review.id},title:"Actual complete approved native owner report",effectiveFrom:null});
describe("native owner package sources use actual Review, approved wording, documents and access",()=>{
 it("denies activation review entirely when original financial export authority is withdrawn",async()=>{
  const f=await fixture(),request={...f.activationDraft,includeEffectOrder:true,includePreparation:true};
  const original=await reviewOnboardingActivation(f.ctx,request,f.deps);
  expect(original).toMatchObject({preparation:{ownerPackageRulesAvailable:true}});
  await withdraw(f,"financial_transaction:export");
  await expect(reviewOnboardingActivation(f.ctx,request,f.deps)).rejects.toBeInstanceOf(OnboardingAccessError);
 });
 it("reports current package retirement without changing the approval fingerprint or disclosing rule identities",async()=>{
  const f=await fixture(),request={...f.activationDraft,includeEffectOrder:true,includePreparation:true};
  const original=await reviewOnboardingActivation(f.ctx,request,f.deps);
  expect(original).toMatchObject({preparation:{workflowCatalogReady:false,ownerPackageRulesAvailable:true}});
  await withTenant(db,f.organizationId,tx=>new ConfigRuleRepository(tx,f.organizationId).createVersion({
   key:onboardingOwnerPackagePolicyKey,scopeType:"property",scopeId:f.review.propertyId!,createdBy:f.account.id,
   effectiveFrom:f.rule.effectiveFrom,value:f.packagePolicy,lifecycle:"RETIRED",reason:"Retire the package policy before approval"
  }));
  const result=await reviewOnboardingActivation(f.ctx,request,f.deps);
  expect(result).toEqual({...original,preparation:{workflowCatalogReady:false,ownerPackageRulesAvailable:false}});
 });
 it("maps current native Team withdrawal to document denial before admitting a report",async()=>{const f=await fixture();await withdraw(f,"team_member:view");await expect(reviewDocumentGeneration(f.ctx,generationDraft(f),f.deps)).rejects.toBeInstanceOf(DocumentAccessError);expect(await withTenant(db,f.organizationId,tx=>tx.documentInstance.count())).toBe(0);});
 it("maps a real later service-price correction to a document source conflict",async()=>{const f=await fixture(),selected=f.original.validation.facts.services?.rule;if(!selected)throw Error("Actual reviewed service rule required");await withTenant(db,f.organizationId,async tx=>{const repository=new ConfigRuleRepository(tx,f.organizationId),original=await repository.sourceMetadataWitness(selected.id);if(!original)throw Error("Actual original service rule required");await repository.createVersion({key:onboardingServicesRuleKey,scopeType:selected.scopeType,scopeId:selected.scopeId,createdBy:f.account.id,effectiveFrom:original.effectiveFrom,value:{services:[{key:"actual_corrected_service",name:{en:"Actual corrected service",fr:"Service réellement corrigé"},available:true,pricing_model:"FIXED",amount:"999.00",currency:"MAD"}]},reason:"Append a correction at the actual reviewed service rule scope and effective date"});});await expect(reviewDocumentGeneration(f.ctx,generationDraft(f),f.deps)).rejects.toBeInstanceOf(DocumentConflictError);expect(await withTenant(db,f.organizationId,tx=>tx.documentInstance.count())).toBe(0);});
 it("maps stale approved agreement wording to unavailable document configuration",async()=>{const f=await fixture();await configure(f,onboardingOwnerPackageContentKey,{...f.content,agreement_rules:f.content.agreement_rules.map((row,index)=>index?row:{...row,value_fingerprint:"0".repeat(64)})});await expect(reviewDocumentGeneration(f.ctx,generationDraft(f),f.deps)).rejects.toBeInstanceOf(DocumentConfigurationError);expect(await withTenant(db,f.organizationId,tx=>tx.documentInstance.count())).toBe(0);});
 it.each(["NOT_REVIEW","NO_FINANCIAL","NO_SENSITIVE"])("enforces the actual immutable document source guard for %s",async mode=>{const f=await fixture(),id=mode==="NOT_REVIEW"?f.services.id:f.review.id;await expect(withTenant(db,f.organizationId,tx=>tx.document.create({data:{organizationId:f.organizationId,sourceKind:"ONBOARDING",sourceId:id,onboardingRevisionId:id,typeKey:"owner_onboarding_report",kind:"FILE",locale:"en",title:"Actual invalid source rejected before any archive admission",privacy:mode==="NO_FINANCIAL"?["sensitive"]:mode==="NO_SENSITIVE"?["financial"]:["sensitive","financial"],sourceSnapshot:{},policySnapshot:{},commandKey:randomUUID(),commandHash:"0".repeat(64),createdBy:f.account.id}}))).rejects.toThrow(mode==="NOT_REVIEW"?/actual tenant-bound native Review/:/document_onboarding_source_privacy/);expect(await withTenant(db,f.organizationId,tx=>tx.document.count())).toBe(2);});
 it("paginates thirty actual Review sources and fences the extra next-page witness after audit",async()=>{const f=await fixture();let current=f.review;for(let index=0;index<31;index++){const draft={...f.configurationDraft,previousRevisionId:current.id},review=await reviewOnboardingConfiguration(f.ctx,draft,f.deps);current=await admitOnboardingConfiguration(f.ctx,{...draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Actual immutable Review correction for native source pagination"},f.deps);}const first=await readDocumentSources(f.ctx,{kind:"ONBOARDING",query:""},f.deps);expect(first.items).toHaveLength(30);expect(first.next).toBeTruthy();const second=await readDocumentSources(f.ctx,{kind:"ONBOARDING",query:"",cursor:first.next},f.deps);expect(second.items).toHaveLength(2);expect(second.next).toBeNull();expect(new Set([...first.items,...second.items].map(row=>row.source.id)).size).toBe(32);const write=audit.writeAuditEvent;let changed=0;vi.spyOn(audit,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await write(tx,event);if(event.organizationId===f.organizationId&&event.action==="documents.sources_read"){changed++;await(tx as unknown as TenantTransaction).property.update({where:{id:f.review.propertyId!},data:{name:"Actual changed next-page source metadata"}});}return result;});await expect(readDocumentSources(f.ctx,{kind:"ONBOARDING",query:""},f.deps)).rejects.toThrow("document_source_changed");expect(changed).toBe(1);expect((await withTenant(db,f.organizationId,tx=>tx.property.findUniqueOrThrow({where:{id:f.review.propertyId!}}))).name).toBe(f.original.validation.facts.property!.name);},120000);
 it("preserves a completed original after current configuration and creation authority change",async()=>{const f=await fixture(),draft={templateVersionId:f.definitions[1].versionId,variantVersionIds:f.definitions.map(row=>row.versionId),source:{kind:"ONBOARDING",id:f.review.id},title:f.definitions[1].definition.title,effectiveFrom:null},review=await reviewDocumentGeneration(f.ctx,draft,f.deps),intent=await admitDocumentGeneration(f.ctx,{...draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Preserve the actual original owner report across later source corrections"},f.deps),complete=await publishDocumentGeneration(f.ctx,{instanceId:intent.id},{...f.deps,objects:storage.objects}),original=await downloadDocumentVersion(f.ctx,{versionId:complete.versionId},{...f.deps,objects:storage.objects});await withdraw(f,"financial_transaction:export");await withdraw(f,"onboarding:edit");await withTenant(db,f.organizationId,tx=>tx.property.update({where:{id:f.review.propertyId!},data:{name:"Actual later canonical property correction"}}));f.ctx.authContext={...await authContextForAccount(f.organizationId,f.account.id,{db}),personId:f.person.id};expect((await downloadDocumentVersion(f.ctx,{versionId:complete.versionId},{...f.deps,objects:storage.objects})).bytes).toEqual(original.bytes);expect((await readDocumentHistory(f.ctx,{documentId:complete.documentId},f.deps)).versions).toHaveLength(1);await withdraw(f,"owner_statement:export");await expect(downloadDocumentVersion(f.ctx,{versionId:complete.versionId},{...f.deps,objects:storage.objects})).rejects.toBeInstanceOf(DocumentAccessError);},120000);
 it("renders and archives genuine English and French PDFs from all six native sections",async()=>{
  const f=await fixture(),propertyId=f.configurationDraft.target.propertyId;
  await withTenant(db,f.organizationId,tx=>writePropertyConfiguration({...f.ctx,personId:f.person.id},{
   propertyId,ownerId:f.review.ownerId,key:onboardingServicesRuleKey,reason:"Approve the current quote currency and available services",
   value:{services:[
    {key:"airport_quote",name:{en:"Airport transfer quote",fr:"Devis transfert aéroport"},available:true,pricing_model:"CUSTOM",currency:"EUR"},
    {key:"guided_walk",name:{en:"Guided walk",fr:"Visite guidée"},available:true,pricing_model:"PER_GUEST",amount:"42.00",currency:"MAD"},
   ]},
  },{tx,requestId:randomUUID(),ipAddress:null}));
  const reviewDraft={...f.configurationDraft,previousRevisionId:f.review.id},checked=await reviewOnboardingConfiguration(f.ctx,reviewDraft,f.deps);
  expect(checked.validation.facts.services?.settings?.services.find(row=>row.key==="airport_quote")).toMatchObject({amount:null,currency:"EUR"});
  const approved=await admitOnboardingConfiguration(f.ctx,{...reviewDraft,idempotencyKey:randomUUID(),
   reviewFingerprint:checked.reviewFingerprint,reason:"Review the approved quote currency and current property configuration",
  },f.deps),versions=[];
  for(const definition of f.definitions){
   const french=definition.definition.locale==="fr",quote=french?"Devis personnalisé":"Custom quote",currency=french?"Code de devise: EUR":"Currency code: EUR";
   const draft={templateVersionId:definition.versionId,variantVersionIds:f.definitions.map(row=>row.versionId),
    source:{kind:"ONBOARDING"as const,id:approved.id},title:definition.definition.title,effectiveFrom:null,
   },prepared=await prepareDocumentGeneration(f.ctx,draft,f.deps),blocks=prepared.renderInput.source.blocks;
   expect(prepared.renderInput.source.privacy).toEqual(expect.arrayContaining(["financial","sensitive"]));
   expect(blocks).toHaveLength(6);
   expect(blocks[0].text).toContain(f.original.validation.facts.property!.name);
   expect(blocks[2].text).toContain(f.original.validation.facts.agreement!.reference);
   for(const section of[blocks[1],blocks[4]]){
    expect(section.text).toContain(quote);
    expect(section.text).toContain(currency);
   }
   const input={...draft,idempotencyKey:randomUUID(),reviewFingerprint:prepared.reviewFingerprint,reason:"Generate the complete original native bilingual owner package"};
   const receipt=await admitDocumentGeneration(f.ctx,input,f.deps),complete=await publishDocumentGeneration(f.ctx,{instanceId:receipt.id},{...f.deps,objects:storage.objects});
   expect(complete.state).toBe("COMPLETE");expect(complete.versionId).toBeTruthy();
   const file=await downloadDocumentVersion(f.ctx,{versionId:complete.versionId},{...f.deps,objects:storage.objects});
   expect(Buffer.from(file.bytes).subarray(0,5).toString()).toBe("%PDF-");
   const task=getDocument({data:new Uint8Array(file.bytes),useSystemFonts:false,useWorkerFetch:false,useWasm:false,disableFontFace:true,verbosity:0});
   try{
    const pdf=await task.promise,text=[];
    for(let page=1;page<=pdf.numPages;page++)text.push((await(await pdf.getPage(page)).getTextContent()).items.map(item=>"str"in item?item.str:"").join(" "));
    const rendered=text.join(" ");
    expect(rendered).toContain(f.original.validation.facts.property!.name);
    expect(rendered).toContain(f.original.validation.facts.agreement!.reference);
    expect(rendered).toContain(quote);expect(rendered).toContain(currency);
    expect(pdf.numPages).toBeGreaterThanOrEqual(2);
   }finally{await task.destroy();}
   expect(await recoverDocumentGeneration(f.ctx,{idempotencyKey:input.idempotencyKey},f.deps)).toEqual(complete);
   expect(await publishDocumentGeneration(f.ctx,{instanceId:receipt.id},{...f.deps,objects:storage.objects})).toEqual(complete);
   expect((await readDocumentHistory(f.ctx,{documentId:complete.documentId},f.deps)).document).toMatchObject({kind:"INSTANCE",source:{kind:"ONBOARDING",id:approved.id}});
   versions.push(complete.versionId);
  }
  expect(new Set(versions).size).toBe(2);
  await withTenant(db,f.organizationId,async tx=>{
   expect(await tx.documentInstance.count()).toBe(2);
   expect(await tx.documentVersion.count()).toBe(4);
   expect(await tx.operationTask.count()).toBe(0);
   expect((await tx.property.findUniqueOrThrow({where:{id:propertyId}})).status).toBe("DRAFT");
  });
 },180000);
 it("denies native report generation after independent Owner-statement export withdrawal",async()=>{const f=await fixture();await withdraw(f,"owner_statement:export");await expect(reviewDocumentGeneration(f.ctx,{templateVersionId:f.definitions[0].versionId,variantVersionIds:f.definitions.map(row=>row.versionId),source:{kind:"ONBOARDING",id:f.review.id},title:"Actual owner package",effectiveFrom:null},f.deps)).rejects.toBeInstanceOf(DocumentAccessError);expect(await withTenant(db,f.organizationId,tx=>tx.documentInstance.count())).toBe(0);});
 it("projects all six sections from ten genuine admissions and two completed encrypted templates",async()=>{const f=await fixture(),source=await read(f);expect(source.policy).toEqual(f.packagePolicy);expect(source.report.provenance.revisionId).toBe(f.review.id);expect(source.report.provenance.ownerId).toBe(f.review.ownerId);expect(source.report.property.details.id).toBe(f.review.propertyId);expect(source.report.financialAgreement.id).toBe(f.content.agreement_id);expect(source.report.responsibilities).toEqual(f.content.responsibilities);expect(source.report.ownerAccess.capabilities).toEqual({portal:true,statements:true,approvals:false,documents:false,reports:false});expect(source.report.providedServices.additional).toEqual(f.content.additional_services);expect(source.report.operatingModel.members.length).toBeGreaterThan(0);expect(storage.storedObjects()).toBeGreaterThanOrEqual(2);await withTenant(db,f.organizationId,async tx=>{expect(await tx.documentVersion.count({where:{id:{in:f.definitions.map(row=>row.versionId)}}})).toBe(2);expect(await tx.propertyOnboardingRevision.count()).toBe(10);expect(await tx.propertyOnboardingActivationRequest.count()).toBe(0);expect(await tx.operationTask.count()).toBe(0);expect((await tx.property.findUniqueOrThrow({where:{id:f.review.propertyId!}})).status).toBe("DRAFT");});});
 it("has a stable source fingerprint across process clocks without claiming extra portal powers",async()=>{const f=await fixture(),first=await read(f),second=await read(f);expect(second.fingerprint).toBe(first.fingerprint);expect(second.report.ownerAccess.capabilities).toEqual(first.report.ownerAccess.capabilities);});
 it.each(["financial_transaction:view","financial_transaction:export","company_ledger:view","company_ledger:export","expense:view","expense:export","owner_statement:view","owner_statement:export","identity:view","team_member:view","onboarding:edit","config_rule:export"])("denies independent current %s withdrawal before exposing package values",async key=>{const f=await fixture();expect(f.grants[key]).toBeTruthy();await withdraw(f,key);await expect(read(f)).rejects.toBeInstanceOf(OnboardingAccessError);});
 it("retains the held authorization cap after a current independent finance grant is restored",async()=>{const f=await fixture();await withdraw(f,"financial_transaction:export");f.ctx.authContext={...await authContextForAccount(f.organizationId,f.account.id,{db}),personId:f.person.id};await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["financial_transaction:export"]},data:{archivedAt:null}}));await expect(read(f)).rejects.toBeInstanceOf(OnboardingAccessError);});
 it.each(["SUSPENDED_ACCOUNT","ARCHIVED_PERSON","WITHDRAWN_ACCESS"])("derives unavailable owner access from actual %s without changing setup facts",async mode=>{const f=await fixture();await withTenant(db,f.organizationId,async tx=>{if(mode==="SUSPENDED_ACCOUNT")await tx.userAccount.update({where:{id:f.portalAccount.id},data:{status:"SUSPENDED"}});else if(mode==="ARCHIVED_PERSON")await tx.person.update({where:{id:f.portalPerson.id},data:{archivedAt:new Date()}});else await tx.ownerPortalAccess.update({where:{id:f.portalAccess.id},data:{archivedAt:new Date()}});});expect(Object.values((await read(f)).report.ownerAccess.capabilities)).toEqual([false,false,false,false,false]);});
 it("rejects approved content pinned to a different agreement rule fingerprint",async()=>{const f=await fixture();await configure(f,onboardingOwnerPackageContentKey,{...f.content,agreement_rules:f.content.agreement_rules.map((row,index)=>index?row:{...row,value_fingerprint:"0".repeat(64)})});await expect(read(f)).rejects.toBeInstanceOf(OnboardingConfigurationError);});
 it("rejects a canonical Property correction after the retained Review",async()=>{const f=await fixture();await withTenant(db,f.organizationId,tx=>tx.property.update({where:{id:f.review.propertyId!},data:{name:"Actual later property correction"}}));await expect(read(f)).rejects.toBeInstanceOf(OnboardingConflictError);});
 it("does not infer a package policy after explicit retirement",async()=>{const f=await fixture();await withTenant(db,f.organizationId,tx=>new ConfigRuleRepository(tx,f.organizationId).createVersion({key:onboardingOwnerPackagePolicyKey,scopeType:"property",scopeId:f.review.propertyId!,createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value:f.packagePolicy,lifecycle:"RETIRED",reason:"Explicit append-only package policy retirement"}));await expect(read(f)).rejects.toBeInstanceOf(OnboardingConfigurationError);});
 it("rolls back a portal withdrawal during source materialization",async()=>{const f=await fixture(),original=Object.getOwnPropertyDescriptor(OnboardingOwnerPackageRepository.prototype,"ownerAccessWitnesses")!.value as OnboardingOwnerPackageRepository["ownerAccessWitnesses"];let calls=0;vi.spyOn(OnboardingOwnerPackageRepository.prototype,"ownerAccessWitnesses").mockImplementation(async function(this:OnboardingOwnerPackageRepository,ownerId,propertyId){const result=await original.call(this,ownerId,propertyId);if(++calls===1)await(this as unknown as {tx:TenantTransaction}).tx.ownerPortalAccess.update({where:{id:f.portalAccess.id},data:{archivedAt:new Date()}});return result;});await expect(read(f)).rejects.toBeInstanceOf(OnboardingConflictError);expect(calls).toBe(2);expect((await withTenant(db,f.organizationId,tx=>tx.ownerPortalAccess.findUniqueOrThrow({where:{id:f.portalAccess.id}}))).archivedAt).toBeNull();});
 it("resolves actual Review document metadata through tenant RLS without reading package values",async()=>{const f=await fixture(),native=await withTenant(db,f.organizationId,tx=>new DocumentRepository(tx,f.organizationId).documentSource({kind:"ONBOARDING",id:f.review.id}));expect(native?.resource).toMatchObject({type:"owner",id:f.review.ownerId,ownerId:f.review.ownerId,propertyId:f.review.propertyId});expect(native?.archived).toBe(false);const foreign=await fixture();expect(await withTenant(db,foreign.organizationId,tx=>new DocumentRepository(tx,foreign.organizationId).documentSource({kind:"ONBOARDING",id:f.review.id}))).toBeNull();});
});
