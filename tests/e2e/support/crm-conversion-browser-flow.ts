import {randomUUID} from "node:crypto";
import {expect} from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import {getDocument} from "pdfjs-dist/legacy/build/pdf.mjs";
import {createElement} from "react";
import {Document as PdfDocument,Page as PdfPage,Text as PdfText,renderToBuffer} from "@react-pdf/renderer";
import {withTenant} from "@/platform/db/tenant";
import {bootstrapOrganizationId} from "@/platform/identity/bootstrap";
import {authContextForAccount} from "@/platform/authz/account-context";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {reviewLeadStage,admitLeadStage} from "@/modules/crm/application/lead-stage-service";
import {leadStages,leadPipelinePolicySchema} from "@/modules/crm/domain/lead-pipeline";
import {leadConversionPolicyKey} from "@/modules/crm/domain/lead-conversion";
import {documentArchivePolicySchema} from "@/modules/documents/domain/document-policy";
import {downloadDocumentVersion} from "@/modules/documents/application/document-archive";
import {signatureWebhookOutboxKey} from "@/modules/documents/application/document-signature-webhook";
import {executeSignatureWebhookReference} from "@/modules/documents/application/document-signature-webhook-worker";
import {SignedSignatureRepository} from "@/modules/documents/infrastructure/signed-signature-repository";
import {executeSignedArchiveReference} from "@/modules/documents/application/document-signed-archive-worker";
import {signedArchiveOutboxKey} from "@/modules/documents/application/document-signed-archive-admission";
import {nativeLeadContractBrowserFlow,type LeadContractBrowserContext} from "./crm-contract-browser-flow";
import {nativeLeadDocumentBrowserTemplates,selectNativeLeadDocumentBrowserTemplates,privateNativeLeadBrowserStorage,nativeLeadBrowserFinancial} from "./crm-document-fixtures";
import {acknowledgementBarrier} from "./acknowledgement-barrier";
import {forwardBrowserPostOnce} from "./forward-browser-post";
import {signatureFixtureEnvironment} from "./signature-fixture-config";
import {documentFixtureObjects} from "./document-fixture-objects";
import {assertSignedPdfPreservesOriginal} from "@/modules/documents/infrastructure/document-pdf-metadata";
import en from "../../../messages/en.json" with {type:"json"};
import fr from "../../../messages/fr.json" with {type:"json"};
import ar from "../../../messages/ar.json" with {type:"json"};

const messages={en,fr,ar};
async function completeOriginal({page,db,provider,signatureId,documentVersionId,deps:transport,f}:LeadContractBrowserContext){
 const deps={...transport,env:{...process.env,...signatureFixtureEnvironment}};
 const actor={organizationId:bootstrapOrganizationId,actorId:f.account.id,authContext:await authContextForAccount(bootstrapOrganizationId,f.account.id,{db})},secret=signatureFixtureEnvironment.DOCUMENSO_WEBHOOK_SECRET;if(!secret)throw Error("Owned DOCUMENSO_WEBHOOK_SECRET required for actual completion acceptance");
 const reference=async(key:string)=>withTenant(db,bootstrapOrganizationId,async tx=>({organizationId:bootstrapOrganizationId,outboxEventId:(await tx.outboxEvent.findUniqueOrThrow({where:{organizationId_idempotencyKey:{organizationId:bootstrapOrganizationId,idempotencyKey:key}}})).id}));
 async function callback(event:"DOCUMENT_OPENED"|"DOCUMENT_COMPLETED"){
  const prepared=await withTenant(db,bootstrapOrganizationId,tx=>tx.signatureProviderEvidence.findFirstOrThrow({where:{signatureId,kind:"PREPARED"}}));
  if(!prepared.providerRequestId)throw Error("Actual retained provider request required");
  const actual=await provider.provider.readSignatureRequest({requestId:prepared.providerRequestId,reference:signatureId});
  const path=`/api/webhooks/documenso/${bootstrapOrganizationId}/${prepared.providerScopeHash}`;
  const data={event,createdAt:new Date().toISOString(),payload:{envelopeId:prepared.providerRequestId,externalId:signatureId,source:"DOCUMENT",status:actual.status,completedAt:provider.state.lifecycle.completedAt??null,recipients:actual.recipients.map(recipient=>({id:recipient.id,envelopeId:prepared.providerRequestId,role:recipient.role,readStatus:recipient.readStatus,signingStatus:recipient.signingStatus,sendStatus:recipient.sendStatus,signedAt:recipient.signedAt,expiresAt:recipient.expiresAt}))}};
  if(event==="DOCUMENT_OPENED"){
   const rejected=await page.request.post(path,{data});
   expect(rejected.status()).toBe(401);expect(await rejected.json()).toEqual({received:false});
   expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.signatureProviderWebhook.count({where:{signatureId}}))).toBe(0);
  }
  const received=await page.request.post(path,{headers:{"x-documenso-secret":secret},data});
  expect(received.status()).toBe(200);expect(received.headers()["cache-control"]).toBe("private, no-store");expect(await received.json()).toEqual({received:true});
  const receipt=await withTenant(db,bootstrapOrganizationId,tx=>tx.signatureProviderWebhook.findFirstOrThrow({where:{signatureId,eventType:event}}));
  expect(await executeSignatureWebhookReference(await reference(signatureWebhookOutboxKey(receipt.id)),deps)).toEqual({webhookId:receipt.id,state:"RECORDED"});
 }
 provider.state.lifecycle.readStatus="OPENED";await callback("DOCUMENT_OPENED");const original=await downloadDocumentVersion(actor,{versionId:documentVersionId},deps),task=getDocument({data:new Uint8Array(original.bytes),useSystemFonts:false,useWorkerFetch:false,useWasm:false,disableFontFace:true,verbosity:0}),pages=[];
 try{const pdf=await task.promise;for(let number=1;number<=pdf.numPages;number++){const page=await pdf.getPage(number),box=page.getViewport({scale:1}),text=(await page.getTextContent()).items.map(item=>"str"in item?item.str:"").join(" ");pages.push(createElement(PdfPage,{key:number,size:[box.width,box.height]},createElement(PdfText,{style:{fontSize:8},hyphenationCallback:(word:string)=>[word]},text),createElement(PdfText,{style:{fontSize:8}},"Owned native conversion signing representation; no legal acceptance claim")));}}finally{await task.destroy();}
 provider.state.signedPdf=new Uint8Array(await renderToBuffer(createElement(PdfDocument,{},...pages)));await assertSignedPdfPreservesOriginal(original.bytes,provider.state.signedPdf);provider.state.certificatePdf=new Uint8Array(await renderToBuffer(createElement(PdfDocument,{},createElement(PdfPage,{size:"A4"},createElement(PdfText,{},"Owned native conversion completion certificate")))));provider.state.lifecycle={status:"COMPLETED",readStatus:"OPENED",signingStatus:"SIGNED",signedAt:new Date().toISOString(),completedAt:new Date().toISOString()};await callback("DOCUMENT_COMPLETED");
 const archive=await withTenant(db,bootstrapOrganizationId,tx=>new SignedSignatureRepository(tx,bootstrapOrganizationId).signedArchiveForSignature(signatureId));if(!archive)throw Error("Actual immutable signed archive required");
 const archiveReference=await reference(signedArchiveOutboxKey(archive.id));
 const archiveDeps={...deps,objects:documentFixtureObjects(new URL(page.url()).origin,{write:true})};
 expect(await executeSignedArchiveReference(archiveReference,archiveDeps)).toEqual({archiveId:archive.id,state:"COMPLETE"});
 expect((await downloadDocumentVersion(actor,{versionId:documentVersionId},deps)).bytes).toEqual(original.bytes);
 const published=await withTenant(db,bootstrapOrganizationId,tx=>new SignedSignatureRepository(tx,bootstrapOrganizationId).signedArchive(archive.id));
 const signed=published?.artifacts.find(artifact=>artifact.kind==="SIGNED_ORIGINAL")?.admission.version;
 const certificate=published?.artifacts.find(artifact=>artifact.kind==="CERTIFICATE")?.admission.version;
 if(!signed||!certificate)throw Error("Expected versioned signed and certificate archives");
 expect(signed).toMatchObject({number:1,supersedesId:null});expect(certificate).toMatchObject({number:1,supersedesId:null});
 expect(Buffer.from((await downloadDocumentVersion(actor,{versionId:signed.id},deps)).bytes)).toEqual(Buffer.from(provider.state.signedPdf));
 expect(Buffer.from((await downloadDocumentVersion(actor,{versionId:certificate.id},deps)).bytes)).toEqual(Buffer.from(provider.state.certificatePdf));
 return{actor,archive};
}


import type {Page,BrowserContext,TestInfo} from "@playwright/test";
import type {AccountActorContext} from "@/platform/authz/session-context";
import type {LeadConversion} from "@prisma/client";
export type LeadConversionBrowserContext=LeadContractBrowserContext&{actor:AccountActorContext;conversion:LeadConversion;references:NonNullable<LeadStageDraft["evidenceReferences"]>;mode:"CREATE"|"LINK"};
export async function nativeLeadConversionBrowserFlow(page:Page,context:BrowserContext,locale:"en"|"fr"|"ar",info:TestInfo,mode:"CREATE"|"LINK",options:{permissions?:readonly string[];websiteAssessment?:boolean;afterConversion?:(value:LeadConversionBrowserContext)=>Promise<void>;advancePipeline?:(value:LeadContractBrowserContext&{actor:AccountActorContext;references:NonNullable<LeadStageDraft["evidenceReferences"]>;pipeline:LeadPipelinePolicy})=>Promise<string>}={}){
 await nativeLeadContractBrowserFlow(page,context,locale,info,{leadEmail:randomUUID()+"@native-conversion.test",websiteAssessment:options.websiteAssessment,permissions:["owner:view","owner:create","owner:edit",...(options.permissions??[])],afterSent:async value=>{
  const{db,f,provider,signatureId,errors}=value,{actor,archive}=await completeOriginal(value),financial=await nativeLeadBrowserFinancial(db),ownerCount=await withTenant(db,bootstrapOrganizationId,tx=>tx.owner.count());let existingOwner:{id:string;displayName:string;email:string|null}|null=null;
  if(mode==="LINK"){
   const displayName="Actual independently selected Owner "+randomUUID(),email=randomUUID()+"@existing-owner.test";await page.goto(`/${locale}/app/owners`);await expect(page.getByTestId("owner-create-form")).toBeVisible();await expect.poll(()=>page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}))).toEqual({width:360,scroll:360});await page.getByTestId("owner-display-name").fill(displayName);await page.getByTestId("owner-email").fill(email);await page.getByTestId("owner-preferred-locale").selectOption("en");await page.getByTestId("owner-submit").click();await expect(page).toHaveURL(new RegExp("/"+locale+"/app/owners/[a-f0-9-]+$"));
   const owners=await withTenant(db,bootstrapOrganizationId,tx=>tx.owner.findMany({where:{createdBy:f.account.id,email},select:{id:true,displayName:true,email:true}}));expect(owners).toHaveLength(1);existingOwner=owners[0];expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.auditLog.count({where:{actorId:f.account.id,action:"owner.create",resourceId:owners[0].id}}))).toBe(1);
  }
  const existing=existingOwner;
  await withTenant(db,bootstrapOrganizationId,async tx=>{const config=new ConfigRuleRepository(tx,bootstrapOrganizationId),current=await config.resolve({key:"documents.archive",scopes:[{scopeType:"organization",scopeId:null}],asOf:new Date()});if(!current)throw Error("Actual approved archive policy required");const policy=documentArchivePolicySchema.parse(current.parsedValue),contract=policy.types.find(type=>type.key==="management_contract");if(!contract)throw Error("Actual approved contract classification required");await config.createVersion({key:"documents.archive",scopeType:"organization",createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value:{...policy,types:[...policy.types.filter(type=>type.key!=="acquisition_proposal"),{...contract,key:"acquisition_proposal"}]},reason:"Owned explicit original proposal and signed acquisition contract configuration"});await config.createVersion({key:leadConversionPolicyKey,scopeType:"organization",createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value:{source:"NATIVE_REVIEWED_LEAD_OWNER_CONVERSION",history:"APPEND_ONLY_ORIGINAL_CONVERSION",prerequisite:"NATIVE_SIGNED_STAGE_AND_COMPLETED_ARCHIVE",modes:["CREATE","LINK"],admission:{requests:1000,window_seconds:3600}},reason:"Owned technical conversion policy; no hosted or legal acceptance claim"});});
  await page.goto(`/${locale}/app/documents?lead=${f.lead.id}`);
  await expect(page.getByTestId("document-archive-workspace")).toBeVisible();
  const variants = await nativeLeadDocumentBrowserTemplates(page, f, "acquisition_proposal");
  await selectNativeLeadDocumentBrowserTemplates(page, f, variants);
  await page.getByTestId("generation-language").selectOption(locale === "ar" ? "fr" : locale);
  const proposalTitle = "Actual retained conversion proposal " + randomUUID();
  await page.getByTestId("generation-title").fill(proposalTitle);
  await page.getByTestId("generation-reason").fill("Actual reviewed original proposal before native conversion");
  await page.getByTestId("generation-review").click();
  await expect(page.getByTestId("generation-reviewed")).toBeVisible();
  const [proposalPublication] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === "/api/documents/generation/complete" &&
      response.request().method() === "POST", { timeout: 20_000 }),
    page.getByTestId("generation-generate").click(),
  ]);
  expect(proposalPublication.status()).toBe(200);
  await expect(page.getByTestId("document-version")).toHaveCount(1);
  const proposal=await withTenant(db,bootstrapOrganizationId,tx=>tx.documentVersion.findFirstOrThrow({where:{title:proposalTitle,document:{leadId:f.lead.id}}})),events=await withTenant(db,bootstrapOrganizationId,tx=>tx.signatureEvent.findMany({where:{signatureId,state:{in:["SENT","VIEWED"]}}})),references=[{kind:"PROPOSAL_VERSION"as const,sourceId:proposal.id},{kind:"CONTRACT_VERSION"as const,sourceId:value.documentVersionId},{kind:"SIGNATURE_SENT"as const,sourceId:events.find(event=>event.state==="SENT")!.id},{kind:"SIGNATURE_VIEWED"as const,sourceId:events.find(event=>event.state==="VIEWED")!.id},{kind:"SIGNATURE_SIGNED_ARCHIVE"as const,sourceId:archive.id}],pipeline=await withTenant(db,bootstrapOrganizationId,async tx=>{const rule=await new ConfigRuleRepository(tx,bootstrapOrganizationId).resolve({key:"crm.pipeline",scopes:[{scopeType:"organization",scopeId:null}],asOf:new Date()});return leadPipelinePolicySchema.parse(rule?.parsedValue);});
  let previousRevisionId:string|null=null;if(options.advancePipeline)previousRevisionId=await options.advancePipeline({...value,actor,references,pipeline});else for(const toStage of leadStages.slice(1,9)){const edge=pipeline.transitions.find(edge=>edge.to===toStage&&edge.kind==="ADVANCE")!,draft={leadId:f.lead.id,previousRevisionId,toStage,evidenceReferences:references.filter(proof=>edge.evidence.includes(proof.kind))},review=await reviewLeadStage(actor,draft,{db}),receipt=await admitLeadStage(actor,{...draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Actual ordered original signed acquisition before conversion"},{db});previousRevisionId=receipt.id;}
  const ownerBefore=existing?await withTenant(db,bootstrapOrganizationId,tx=>tx.$queryRaw`SELECT to_jsonb(o) AS body,xmin::text AS xmin FROM owner o WHERE id=${existing.id}::uuid`):null,posts=provider.calls.filter(call=>call.method==="POST").length;
  await page.goto(`/${locale}/app/crm?lead=${f.lead.id}`);await expect(page.getByTestId("lead-current-details")).toBeVisible();await page.getByTestId("lead-open-conversion").click();await expect(page.getByTestId("lead-conversion-panel")).toBeVisible();await page.getByTestId("lead-conversion-mode").selectOption(mode);
  if(existing){await page.getByTestId("lead-conversion-query").fill(existing.email!);await page.getByTestId("lead-conversion-search").click();await expect(page.getByTestId("lead-conversion-owner-choice")).toHaveCount(1);await page.getByTestId("lead-conversion-owner-choice").check();}
  const reason = "PRIVATE-CONVERSION-" + randomUUID();
  await page.getByTestId("lead-conversion-reason").fill(reason);
  const [conversionReview] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === "/api/crm/leads/conversion/review" &&
      response.request().method() === "POST", { timeout: 20_000 }),
    page.getByTestId("lead-conversion-review").click(),
  ]);
  expect(conversionReview.status()).toBe(200);
  await expect(page.getByTestId("lead-conversion-owner")).toContainText(existing?.displayName ?? f.owner);
  const ack=acknowledgementBarrier();let admissions=0;await page.route("**/api/crm/leads/conversion/admit",async route=>{try{admissions++;expect(await forwardBrowserPostOnce(route.request())).toBe(200);await route.abort();ack.resolve();}catch(error){ack.reject(error);throw error;}});await page.getByRole("button",{name:messages[locale].LeadWorkspace.conversion.confirm,exact:true}).click();await ack.promise;await expect(page.getByTestId("lead-recover-conversion")).toBeEnabled();await page.unroute("**/api/crm/leads/conversion/admit");
  const receipt=await withTenant(db,bootstrapOrganizationId,tx=>tx.leadConversion.findFirstOrThrow({where:{leadId:f.lead.id}})),nonceKey="alvillas.crm.conversion."+f.scope;expect(admissions).toBe(1);expect(receipt.signedStageId).toBe(previousRevisionId);expect(receipt.signedArchiveId).toBe(archive.id);expect(await page.evaluate(key=>sessionStorage.getItem(key),nonceKey)).toBe(receipt.commandKey);for(const text of[f.owner,f.input.fields.email!,reason,existing?.displayName??""]){if(text)expect(await privateNativeLeadBrowserStorage(page)).not.toContain(text);}
  const audits=await withTenant(db,bootstrapOrganizationId,tx=>tx.auditLog.findMany({where:{action:"crm.lead_converted",resourceId:f.lead.id}}));
  expect(audits).toHaveLength(1);expect(audits[0]).toMatchObject({actorId:f.account.id,after:{leadId:f.lead.id,ownerId:receipt.ownerId,conversionId:receipt.id,signedArchiveId:archive.id}});
  await page.reload();await page.getByTestId("lead-recover-conversion").click();await expect(page.getByTestId("lead-status")).toContainText(messages[locale].LeadWorkspace.states.saved);expect(await page.evaluate(key=>sessionStorage.getItem(key),nonceKey)).toBeNull();await page.getByTestId("lead-open-conversion").click();await expect(page.getByTestId("lead-conversion-owner")).toContainText(existing?.displayName??f.owner);expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.owner.count())).toBe(ownerCount+1);expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.leadConversion.count({where:{leadId:f.lead.id}}))).toBe(1);expect(provider.calls.filter(call=>call.method==="POST")).toHaveLength(posts);
  if(existing){expect(receipt.ownerId).toBe(existing.id);expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.$queryRaw`SELECT to_jsonb(o) AS body,xmin::text AS xmin FROM owner o WHERE id=${existing.id}::uuid`)).toEqual(ownerBefore);}else expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.owner.findUniqueOrThrow({where:{id:receipt.ownerId}}))).toMatchObject({displayName:f.owner,email:f.input.fields.email,preferredLocale:f.input.locale,notes:null,legalName:null});
  expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.ownerPortalAccess.count({where:{ownerId:receipt.ownerId}}))).toBe(0);expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.ownerPayoutMethod.count({where:{ownerId:receipt.ownerId}}))).toBe(0);expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.propertyOwner.count({where:{ownerId:receipt.ownerId}}))).toBe(0);expect(await nativeLeadBrowserFinancial(db)).toEqual(financial);await page.setViewportSize({width:360,height:800});await expect.poll(()=>page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth}))).toEqual({width:360,scroll:360});expect((await new AxeBuilder({page}).include("main").analyze()).violations).toEqual([]);expect(errors).toEqual([]);await page.screenshot({path:info.outputPath("actual-original-owner-conversion-"+mode+"-"+locale+"-360.png"),fullPage:true});
  if(options.afterConversion)await options.afterConversion({...value,actor,conversion:receipt,mode,references});
  await withTenant(db,bootstrapOrganizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["owner:view"]},data:{validTo:new Date("2020-01-02")}}));const denied=await page.request.post("/api/crm/leads/conversion/read",{headers:{"content-type":"application/json","x-alvillas-crm-scope":f.scope},data:{leadId:f.lead.id}});expect(denied.status()).toBe(403);expect(await denied.text()).not.toContain(reason);await page.getByTestId("lead-open-conversion").click();await expect(page.getByTestId("lead-private-unavailable")).toBeVisible();expect(await nativeLeadBrowserFinancial(db)).toEqual(financial);
 }});
}

import type {LeadStageDraft,LeadPipelinePolicy} from "@/modules/crm/domain/lead-pipeline";
