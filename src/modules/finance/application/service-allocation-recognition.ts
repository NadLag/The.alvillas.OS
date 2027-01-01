import {randomUUID} from "node:crypto";
import {z} from "zod";
import {prisma} from "@/platform/db/client";
import {withTenant,type TenantTransaction,type TenantTransactionRunner} from "@/platform/db/tenant";
import {commandFingerprint} from "@/platform/http/command-fingerprint";
import {writeAuditEvent} from "@/platform/audit/audit-writer";
import {serviceAllocationAuthorityChecks} from "@/platform/authz/service-allocation-resource";
import {Money} from "@/platform/money/money";
import {ServiceAllocationAccessError,ServiceAllocationSourceChangedError} from "../domain/service-allocation";
import {readServiceAllocationSnapshot} from "../domain/service-allocation-snapshot";
import {serviceAllocationPostings} from "../domain/service-allocation-postings";
import {ServiceAllocationRepository} from "../infrastructure/service-allocation-repository";
import {ServiceAllocationPostingRepository} from "../infrastructure/service-allocation-posting-repository";
import {FinanceRepository} from "../infrastructure/finance-repository";
import {FinancialTransferRepository} from "../infrastructure/financial-transfer-repository";
import {AccountingPeriodRepository} from "../infrastructure/accounting-period-repository";
import {AccountingPeriodAdjustmentRepository} from "../infrastructure/accounting-period-adjustment-repository";
import {inspectServiceAllocationCollection} from "./service-allocation-source";
import {inspectServiceProviderCost,serviceProviderLockIdentity} from "./service-allocation-provider";
import {recheckFinanceAuthorization,type FinanceActorContext} from "./finance-access";

import {serviceAllocationRecognitionInput,serviceAllocationReversalInput} from "../domain/service-allocation-command";
export {serviceAllocationRecognitionInput,serviceAllocationReversalInput} from "../domain/service-allocation-command";
type Deps={db?:TenantTransactionRunner;requestId?:string};

type AuthorityRequirement = {
 action:"view"|"pay"|"void"|"override";
 occurredAt:Date;
 journalId?:string;
 createJournal?:boolean;
};
type AllocationSource=NonNullable<Awaited<ReturnType<ServiceAllocationRepository["source"]>>>;

/** All dates at a single checkpoint share one fresh source and current account authority. */
async function access(ctx:FinanceActorContext,tx:TenantTransaction,root:AllocationSource,...requirements:[AuthorityRequirement,...AuthorityRequirement[]]){
 const current=await new ServiceAllocationRepository(tx,ctx.organizationId).authority(root.id);
 if(!current||current.cashCollectionId!==root.cashCollectionId)throw new ServiceAllocationAccessError();
 const checks:Parameters<typeof recheckFinanceAuthorization>[3][number][]=[];
 for(const {action,occurredAt,journalId,createJournal} of requirements){
  const target={type:"service_allocation",organizationId:ctx.organizationId,id:current.id,financialRecordId:current.id,
   propertyId:current.propertyId,reservationId:current.reservationId,jobId:current.taskId,
   city:current.cityId,region:current.regionId,dataClass:"financial" as const,amount:current.amount.toFixed(2),occurredAt};
  checks.push(...serviceAllocationAuthorityChecks(target,action));
  if(action==="view")continue;
  checks.push({action,resource:{...target,type:"financial_transaction",id:journalId,financialRecordId:journalId}});
  if(createJournal)checks.push({action:"create",resource:{...target,type:"financial_transaction",id:undefined,financialRecordId:undefined}});
 }
 await recheckFinanceAuthorization(ctx,tx,await new FinanceRepository(tx,ctx.organizationId).clock(),checks,new ServiceAllocationAccessError());
}

/** Existing admitted tax, ownership and native cost decisions are frozen; current policy never silently reprices them. */
export async function recognizeServiceAllocation(ctx:FinanceActorContext,raw:unknown,deps:Deps={}){
 const requestId = deps.requestId ?? randomUUID();
 const parsed=serviceAllocationRecognitionInput.parse(raw),{currentPeriod,...original}=parsed,input={...original,currentPeriod:currentPeriod===true},intent=input.currentPeriod?input:original,requestHash=commandFingerprint({actorId:ctx.actorId,input:intent});return withTenant(deps.db??prisma,ctx.organizationId,async tx=>{
  const admissions=new ServiceAllocationRepository(tx,ctx.organizationId),postings=new ServiceAllocationPostingRepository(tx,ctx.organizationId),finance=new FinanceRepository(tx,ctx.organizationId);await admissions.lockRequest(input.idempotencyKey);
  const recovered=await postings.byNonce(input.idempotencyKey);if(recovered){if(recovered.kind!=="RECOGNITION"||recovered.sourceId!==input.sourceId||recovered.admissionId!==input.admissionId||recovered.requestHash!==requestHash||recovered.createdBy!==ctx.actorId)throw new ServiceAllocationSourceChangedError();const root=await admissions.source(recovered.sourceId);if(!root)throw new ServiceAllocationAccessError();await access(ctx,tx,root,{action:"view",occurredAt:recovered.transaction.occurredAt});return{sourceId:root.id,postingId:recovered.id,transactionId:recovered.transactionId,version:recovered.version,idempotent:true};}
  if(await admissions.admissionByNonce(input.idempotencyKey)||await admissions.bindingByNonce(input.idempotencyKey))throw new ServiceAllocationSourceChangedError();
  const root=await admissions.source(input.sourceId),admission=await admissions.admission(input.admissionId);if(!root||!admission||admission.sourceId!==root.id)throw new ServiceAllocationAccessError();await access(ctx,tx,root,{action:"view",occurredAt:await finance.clock()});
  const retained=readServiceAllocationSnapshot(admission.snapshot),at=new Date(retained.snapshot.source.completedAt),periods=new AccountingPeriodRepository(tx,ctx.organizationId);await periods.lockPostingCalendar();const closed=input.currentPeriod?await periods.postingPeriod(at):null,postedAt=input.currentPeriod?await finance.clock():at;if(input.currentPeriod&&(await periods.postingOpen(at)||!closed?.events[0]))throw new ServiceAllocationSourceChangedError();await access(ctx,tx,root,{action:"pay",occurredAt:at});
  const source=await inspectServiceAllocationCollection(ctx,{collectionId:root.cashCollectionId,completionEventId:root.completionEventId},tx,"view");await access(ctx,tx,root,{action:"pay",occurredAt:postedAt,createJournal:true});
  if(!retained.gross.equals(source.amount)||retained.snapshot.source.collectionId!==source.collection.id||retained.snapshot.source.transactionId!==source.collection.transactionId||retained.snapshot.source.taskId!==source.collection.taskId||retained.snapshot.source.propertyId!==source.collection.propertyId||retained.snapshot.source.reservationId!==source.collection.reservationId||retained.snapshot.source.completionEventId!==source.completed.event.id||retained.snapshot.source.completedAt!==source.task.completedAt!.toISOString())throw new ServiceAllocationSourceChangedError();
  const ordered=[];for(const cost of retained.providerCosts)ordered.push({cost,key:await serviceProviderLockIdentity(ctx,cost.sourceKind,cost.costId,tx)});
  const providers:Array<Awaited<ReturnType<typeof inspectServiceProviderCost>>>=[];
  for(const {cost} of ordered.sort((a,b)=>a.key.localeCompare(b.key))){const native=await inspectServiceProviderCost(ctx,cost.sourceKind,cost.costId,tx,source);await admissions.lockProvider(cost.sourceKind,cost.costId);const binding=await admissions.latestBinding(cost.sourceKind,cost.costId);
   if(native.ownerCostException?.id!==retained.snapshot.ownerCostException?.id||binding?.id!==cost.bindingId||binding.state!=="ATTACHED"||binding.sourceId!==root.id||native.transactionId!==cost.transactionId||native.partyId!==cost.partyId||!native.amount.equals(cost.amount)||native.propertyId&&native.propertyId!==source.collection.propertyId||native.reservationId&&native.reservationId!==source.collection.reservationId)throw new ServiceAllocationSourceChangedError();providers.push(native);
  }
  const company=await finance.ensureLedgerAccount({code:"ALVILLAS_SERVICE_REVENUE",name:"ALVILLAS_SERVICE_REVENUE",accountType:"ALVILLAS_OWN",normalSide:"CREDIT"}),owners=await finance.ensureLedgerAccount({code:"OWNER_PAYABLE",name:"OWNER_PAYABLE",accountType:"CLAIM_OWNERSHIP",normalSide:"CREDIT"}),tax=await finance.ensureLedgerAccount({code:"SERVICE_TAX_PAYABLE",name:"SERVICE_TAX_PAYABLE",accountType:"CLAIM_OWNERSHIP",normalSide:"CREDIT"});
  const accounts={unallocated:source.unallocatedAccount.id,companyRevenue:company.id,ownerPayable:owners.id,taxPayable:tax.id};await new FinancialTransferRepository(tx,ctx.organizationId).lockAccounts(Object.values(accounts));await admissions.lockCollection(source.collection.id);
  const latest=await postings.latest(root.id),current=await admissions.latestAdmission(root.id);if((latest?.version??0)!==input.expectedPostingVersion||current?.id!==admission.id||await postings.activeRecognition(root.id))throw new ServiceAllocationSourceChangedError();
  const recheck=async()=>{
   await source.recheckSource();
   for(const provider of providers)await provider.recheck();
   if((await admissions.latestAdmission(root.id))?.id!==admission.id)throw new ServiceAllocationSourceChangedError();
   const overrides:AuthorityRequirement[]=input.currentPeriod?[{action:"override",occurredAt:at},{action:"override",occurredAt:postedAt}]:[];
   await access(ctx,tx,root,{action:"pay",occurredAt:at},{action:"pay",occurredAt:postedAt,createJournal:true},...overrides);
  };
  await recheck();
  const draft=serviceAllocationPostings({ownerCostException:retained.snapshot.ownerCostException,source:{organizationId:ctx.organizationId,propertyId:source.collection.propertyId,reservationId:source.collection.reservationId,collectionId:source.collection.id,taskId:source.collection.taskId,completionEventId:source.completed.event.id,policyRuleId:retained.snapshot.rules.allocation.id,serviceKey:admission.serviceKey,serviceSourceId:root.id,admissionId:admission.id},accounts,gross:retained.gross,parts:retained.parts,owners:retained.owners,providerCosts:retained.providerCosts,providerTreatment:retained.snapshot.recipe.provider_treatment}),journal=await finance.createFinancialTransaction({reference:'SERVICE-ALLOCATION:'+root.id+':'+((latest?.version??0)+1),description:'SERVICE_ALLOCATION',occurredAt:postedAt,idempotencyKey:'service-allocation:'+input.idempotencyKey,createdBy:ctx.actorId,postings:draft,recheckAuthorization:recheck}),now=await finance.clock(),row=await postings.append({sourceId:root.id,admissionId:admission.id,transactionId:journal.id,version:(latest?.version??0)+1,previousPostingId:latest?.id??null,kind:"RECOGNITION",reversesPostingId:null,idempotencyKey:input.idempotencyKey,requestHash,reason:input.reason,createdBy:ctx.actorId,createdAt:now});
  const adjustment = closed ? await new AccountingPeriodAdjustmentRepository(tx,ctx.organizationId).create({
    serviceAllocationPostingId:row.id,transactionId:journal.id,periodId:closed.id,periodEventId:closed.events[0].id,
    sourceOccurredAt:at,createdBy:ctx.actorId,reason:input.reason
  }) : null;
  // The adjustment references the original posting. Record that parent first,
  // retaining the exact posting timestamp required by the atomic audit guard.
  const audit = {organizationId:ctx.organizationId,actorId:ctx.actorId,resourceType:"service_allocation",
    resourceId:root.id,propertyScopeId:source.collection.propertyId,requestId};
  await writeAuditEvent(tx,{...audit,action:"service_allocation.recognized",after:{
    sourceId:root.id,admissionId:admission.id,postingId:row.id,transactionId:journal.id,version:row.version,
    idempotencyKey:row.idempotencyKey,requestHash,postingDateMode:input.currentPeriod?"ADJUST_CLOSED_SOURCES":"SOURCE_DATES",
    accountingPeriodAdjustmentId:adjustment?.id ?? null
  },reason:row.reason,occurredAt:now});
  if (closed && adjustment) await writeAuditEvent(tx,{...audit,action:"finance.period.adjustment_posted",after:{
    adjustmentId:adjustment.id,serviceAllocationPostingId:row.id,sourceId:root.id,admissionId:admission.id,
    transactionId:journal.id,sourcePeriodId:closed.id,sourcePeriodEventId:closed.events[0].id,
    sourceOccurredAt:at.toISOString(),postedAt:journal.occurredAt.toISOString()
  },reason:input.reason,occurredAt:await finance.clock()});
  await recheck();await admissions.flushGuards();await recheck();return{sourceId:root.id,postingId:row.id,transactionId:journal.id,version:row.version,idempotent:false};
 },{timeout:120000});
}

/** An explicit exact opposite preserves every original posting and admission; no balance or original amount is edited. */
export async function reverseServiceAllocation(ctx:FinanceActorContext,raw:unknown,deps:Deps={}){
 const input=serviceAllocationReversalInput.parse(raw),requestHash=commandFingerprint({actorId:ctx.actorId,input});return withTenant(deps.db??prisma,ctx.organizationId,async tx=>{
  const admissions=new ServiceAllocationRepository(tx,ctx.organizationId),postings=new ServiceAllocationPostingRepository(tx,ctx.organizationId),finance=new FinanceRepository(tx,ctx.organizationId);await admissions.lockRequest(input.idempotencyKey);
  const recovered=await postings.byNonce(input.idempotencyKey);if(recovered){if(recovered.kind!=="REVERSAL"||recovered.reversesPostingId!==input.postingId||recovered.requestHash!==requestHash||recovered.createdBy!==ctx.actorId)throw new ServiceAllocationSourceChangedError();const root=await admissions.source(recovered.sourceId);if(!root)throw new ServiceAllocationAccessError();await access(ctx,tx,root,{action:"view",occurredAt:recovered.transaction.occurredAt});return{sourceId:root.id,postingId:recovered.id,transactionId:recovered.transactionId,version:recovered.version,idempotent:true};}
  if(await admissions.admissionByNonce(input.idempotencyKey)||await admissions.bindingByNonce(input.idempotencyKey))throw new ServiceAllocationSourceChangedError();
  const original=await postings.posting(input.postingId),root=original?await admissions.source(original.sourceId):null;if(!original||!root||original.kind!=="RECOGNITION"||original.transaction.reversesTransactionId)throw new ServiceAllocationAccessError();
  const at=await finance.clock();
  const recheck=()=>access(ctx,tx,root,
   {action:"void",occurredAt:original.transaction.occurredAt,journalId:original.transactionId},
   {action:"void",occurredAt:at,journalId:original.transactionId,createJournal:true});
  await recheck();
  // Native opposites use the current open period and retain every original closed-period posting.
  await new AccountingPeriodRepository(tx,ctx.organizationId).lockPostingCalendar();
  await new FinancialTransferRepository(tx,ctx.organizationId).lockAccounts(original.transaction.postings.map(posting=>posting.ledgerAccountId));await admissions.lockCollection(root.cashCollectionId);
  const active=await postings.activeRecognition(root.id),latest=await postings.latest(root.id);if(active?.id!==original.id||latest?.version!==input.expectedPostingVersion||original.reversedByPosting||original.transaction.reversedByTransactions.length)throw new ServiceAllocationSourceChangedError();
  await recheck();
  const journal=await finance.createFinancialTransaction({reference:'SERVICE-ALLOCATION:'+root.id+':'+(latest.version+1),description:'SERVICE_ALLOCATION_REVERSAL',occurredAt:at,idempotencyKey:'service-allocation:'+input.idempotencyKey,reversesTransactionId:original.transactionId,createdBy:ctx.actorId,postings:original.transaction.postings.map(posting=>({ledgerAccountId:posting.ledgerAccountId,side:posting.side==="DEBIT"?"CREDIT"as const:"DEBIT"as const,amount:Money.of(posting.amount.toFixed(2),posting.currency),bucket:z.string().parse(posting.bucket),dimensions:z.record(z.string(),z.unknown()).parse(posting.dimensions)})),recheckAuthorization:recheck}),now=await finance.clock(),row=await postings.append({sourceId:root.id,admissionId:original.admissionId,transactionId:journal.id,version:latest.version+1,previousPostingId:latest.id,kind:"REVERSAL",reversesPostingId:original.id,idempotencyKey:input.idempotencyKey,requestHash,reason:input.reason,createdBy:ctx.actorId,createdAt:now});
  await writeAuditEvent(tx,{organizationId:ctx.organizationId,actorId:ctx.actorId,resourceType:"service_allocation",resourceId:root.id,propertyScopeId:root.collection.propertyId,action:"service_allocation.reversed",after:{sourceId:root.id,admissionId:original.admissionId,postingId:row.id,transactionId:journal.id,originalPostingId:original.id,originalTransactionId:original.transactionId,originalTransactionIds:[original.transactionId],reversalTransactionIds:[journal.id],version:row.version,idempotencyKey:row.idempotencyKey,requestHash},reason:row.reason,requestId:deps.requestId??randomUUID(),occurredAt:now});await recheck();await admissions.flushGuards();await recheck();return{sourceId:root.id,postingId:row.id,transactionId:journal.id,version:row.version,idempotent:false};
 },{timeout:120000});
}
