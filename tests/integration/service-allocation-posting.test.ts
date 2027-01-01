import { PerformanceReportRepository } from "@/modules/finance/infrastructure/performance-report-repository";
import {randomUUID} from "node:crypto";
import {execFileSync} from "node:child_process";
import {PrismaClient} from "@prisma/client";
import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";
import {withTenant} from "@/platform/db/tenant";
import {Money} from "@/platform/money/money";
import {authContextForAccount} from "@/platform/authz/account-context";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {EmployeeCompensationRunAccessError} from "@/modules/finance/domain/employee-compensation-run";
import {EmployeeCompensationClaimRepository} from "@/modules/finance/infrastructure/employee-compensation-claim-repository";
import {ServiceAllocationSourceRepository} from "@/modules/finance/infrastructure/service-allocation-source-repository";
import {ServiceAllocationRepository} from "@/modules/finance/infrastructure/service-allocation-repository";
import {ServiceAllocationPostingRepository} from "@/modules/finance/infrastructure/service-allocation-posting-repository";
import {FinanceRepository} from "@/modules/finance/infrastructure/finance-repository";
import {reviewServiceAllocation,admitServiceAllocation} from "@/modules/finance/application/service-allocation-admission";
import {recognizeServiceAllocation,reverseServiceAllocation} from "@/modules/finance/application/service-allocation-recognition";
import {executeServiceAllocationCommand,recoverServiceAllocationCommand,requestServiceAllocationCommand} from "@/modules/finance/application/service-allocation-command-service";
import {readServiceAllocationWorkspace} from "@/modules/finance/application/service-allocation-workspace-service";
import {serviceAllocationCollectionsSchema,serviceAllocationCollectionSchema,serviceAllocationDetailSchema,serviceAllocationProvidersSchema,serviceAllocationProviderHistorySchema} from "@/modules/finance/domain/service-allocation-workspace";
import {changeServiceProviderBinding} from "@/modules/finance/application/service-allocation-provider-binding";
import {ServiceAllocationAccessError,ServiceAllocationSourceChangedError} from "@/modules/finance/domain/service-allocation";
import {getSupplierInvoice} from "@/modules/finance/application/supplier-invoice-service";
import {voidSupplierInvoiceClaim,postSupplierPayment,voidSupplierPayment} from "@/modules/finance/application/supplier-payment-service";
import * as supplierPayments from "@/modules/finance/application/supplier-payment-service";
import {postEmployeeCompensationSettlement,voidEmployeeCompensationSettlement} from "@/modules/finance/application/employee-compensation-settlement";
import {getOwnerLedger} from "@/modules/finance/application/owner-ledger-service";
import {getOwnerMoneyMovements} from "@/modules/owner-portal/application/owner-money-movements";
import {getOwnerFinancialReport} from "@/modules/owner-portal/application/owner-financial-report";
import {ownerPortalActorContextFromSession} from "@/modules/owner-portal/application/owner-portal-access";
import {OwnerMoneyMovementRepository} from "@/modules/owner-portal/infrastructure/owner-money-movement-repository";
import {postFinancialTransfer,voidFinancialTransfer} from "@/modules/finance/application/financial-transfer-service";
import {getCompanyLedger} from "@/modules/finance/application/company-ledger-service";
import {getPropertyFinance} from "@/modules/finance/application/property-finance-service";
import {correctEmployeeCompensationClaim} from "@/modules/finance/application/employee-compensation-correction";
import {CashCustodyRepository} from "@/modules/finance/infrastructure/cash-custody-repository";
import {readCashCustodyBalances} from "@/platform/ledger/cash-custody-balance-repository";
import {AccountingPeriodAdjustmentRepository} from "@/modules/finance/infrastructure/accounting-period-adjustment-repository";
import {closeAccountingPeriod,getAccountingPeriod} from "@/modules/finance/application/accounting-period-service";
import * as auditWriter from "@/platform/audit/audit-writer";
import {serviceAllocationFixtures} from "./support/service-allocation-admission-fixture";
import {provisionIntegrationRole} from "./support/database-role";

const url=process.env.TEST_DATABASE_URL;let admin:PrismaClient,db:PrismaClient;
beforeAll(async()=>{const target=url?new URL(url):null;if(!target||!["127.0.0.1","localhost"].includes(target.hostname)||!(target.pathname.startsWith("/alvillas_automation_")||process.env.GITHUB_ACTIONS==="true"&&target.pathname==="/alvillas_os"))throw Error("Dedicated service journal acceptance database required");execFileSync(process.execPath,["node_modules/prisma/build/index.js","migrate","deploy"],{env:{...process.env,DATABASE_URL:url},stdio:"pipe"});admin=new PrismaClient({datasourceUrl:url});await provisionIntegrationRole(admin,"alvillas_ops_tests");const scoped=new URL(url!);scoped.username="alvillas_ops_tests";scoped.password="alvillas_ops_tests";db=new PrismaClient({datasourceUrl:scoped.toString()});});
afterAll(async()=>{await db?.$disconnect();await admin?.$disconnect();});
const fixtures=serviceAllocationFixtures(()=>db,()=>admin);
async function fixture(){const f=await fixtures.fixture();await withTenant(db,f.org,async tx=>{const keys=["service_allocation:pay","service_allocation:void","financial_transaction:pay","financial_transaction:void"],permissions=await tx.permission.findMany({where:{key:{in:keys}}});expect(permissions).toHaveLength(keys.length);await tx.rolePermission.createMany({data:permissions.map(permission=>({organizationId:f.org,roleId:f.role.id,permissionId:permission.id}))});});return{...f,ctx:{...f.ctx,authContext:{...await authContextForAccount(f.org,f.account.id,{db}),personId:f.person.id}}};}
type Fixture=Awaited<ReturnType<typeof fixture>>;
async function admit(f:Fixture,providers:Array<{componentKey:string;bindingId:string}>=[]){const input={...f.reviewInput,providers},review=await reviewServiceAllocation(f.ctx,input,{db});return admitServiceAllocation(f.ctx,{...input,expectedVersion:review.version,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID(),reason:"Admit the actual original service journal source"},{db});}
const command=(admission:Awaited<ReturnType<typeof admit>>,expectedPostingVersion=0)=>({sourceId:admission.sourceId,admissionId:admission.admissionId,expectedPostingVersion,idempotencyKey:randomUUID(),reason:"Recognize the actual reviewed original service proceeds"});
const financial=(f:Fixture)=>withTenant(db,f.org,tx=>tx.$queryRaw<Array<{kind:string;id:string;xmin:string;body:unknown}>>`SELECT 'journal' AS kind,id::text,xmin::text,to_jsonb(t) AS body FROM financial_transaction t WHERE organization_id=${f.org}::uuid UNION ALL SELECT 'posting',id::text,xmin::text,to_jsonb(p) FROM posting p WHERE organization_id=${f.org}::uuid ORDER BY kind,id`);
async function originalRows(f:Fixture,before:Awaited<ReturnType<typeof financial>>){const keys=new Set(before.map(row=>row.kind+':'+row.id));expect((await financial(f)).filter(row=>keys.has(row.kind+':'+row.id))).toEqual(before);}

async function closedSource(){
 const initial=await fixture(),current=await withTenant(db,initial.org,tx=>new FinanceRepository(tx,initial.org).clock()),at=new Date(Date.UTC(current.getUTCFullYear(),current.getUTCMonth()-1,15,12)),originalCashClock=Reflect.get<CashCustodyRepository,"clock">(CashCustodyRepository.prototype,"clock");
 vi.useFakeTimers({toFake:["Date"],now:at});const financialClock=vi.spyOn(FinanceRepository.prototype,"clock").mockResolvedValue(at),cashClock=vi.spyOn(CashCustodyRepository.prototype,"clock").mockImplementation(async function(this:CashCustodyRepository){return{...await originalCashClock.call(this),now:at};});
 let source:{f:Fixture;admission:Awaited<ReturnType<typeof admit>>};try{const f=await fixture();source={f,admission:await admit(f)};}finally{cashClock.mockRestore();financialClock.mockRestore();vi.useRealTimers();}
 const {f}=source;await withTenant(db,f.org,async tx=>{const keys=["financial_transaction:configure","financial_transaction:override","service_allocation:override"],permissions=await tx.permission.findMany({where:{key:{in:keys}}});expect(permissions).toHaveLength(keys.length);await tx.rolePermission.createMany({data:permissions.map(permission=>({organizationId:f.org,roleId:f.role.id,permissionId:permission.id}))});});
 const ctx={...f.ctx,authContext:{...await authContextForAccount(f.org,f.account.id,{db}),personId:f.person.id}},closed=await closeAccountingPeriod(ctx,{month:at.toISOString().slice(0,7),expectedVersion:0,idempotencyKey:randomUUID(),reason:"Close the actual original service period before first recognition"},{db});return{...source,ctx,closed,at};
}

describe("native exact service allocation journals",()=>{
 it.each([true, false])("shows only owner-attributed physical cash from native collection and handover, full attribution %s",async fullyAttributed=>{
  const f=await fixture();
  const {account,person,owner,bank,cash}=await withTenant(db,f.org,async tx=>{
   const owner=await tx.propertyOwner.findFirstOrThrow({where:{organizationId:f.org,propertyId:f.property.id}});
   const person=await tx.person.create({data:{organizationId:f.org,displayName:"Independent scoped owner"}});
   const account=await tx.userAccount.create({data:{organizationId:f.org,personId:person.id,email:`owner-funds-${randomUUID()}@example.test`}});
   await tx.ownerPortalAccess.create({data:{organizationId:f.org,userAccountId:account.id,ownerId:owner.ownerId}});
   if(fullyAttributed)await new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.service_allocation",scopeType:"organization",
    effectiveFrom:new Date("2020-01-01"),createdBy:f.account.id,reason:"Authorize the actual entire original cash receipt for this single owner",
    value:{...fixtures.policy,services:[{...fixtures.policy.services[0],components:[{key:"owner",beneficiary:"OWNER",mode:"BASIS_POINTS",basis_points:10000},
     {key:"company",beneficiary:"COMPANY",mode:"REMAINDER"}]}]}});
   const bank=await new FinanceRepository(tx,f.org).ensureLedgerAccount({code:"BANK_OWNER_FUNDS_NATIVE",name:"Private receiving bank account",
    accountType:"ASSET_LOCATION",normalSide:"DEBIT"});
   const handoverView=await tx.permission.findFirstOrThrow({where:{organizationId:f.org,key:"property_finance:view"}});
   await tx.rolePermission.create({data:{organizationId:f.org,roleId:f.role.id,permissionId:handoverView.id}});
   const cash=await tx.cashCollection.findFirstOrThrow({where:{organizationId:f.org,id:f.input.collectionId}});
   return {account,person,owner,bank,cash};
  });
  const scope=await ownerPortalActorContextFromSession({user:{id:account.id,personId:person.id,organizationId:f.org,email:account.email,
   preferredLocale:"en",sessionId:randomUUID(),sessionRevoked:false,securitySetupRequired:false},expires:new Date(Date.now()+3600000).toISOString()},{db});
  if(!scope)throw Error("The current scoped owner access must exist");
  const handoverActor={...f.ctx,authContext:{...await authContextForAccount(f.org,f.account.id,{db}),personId:f.person.id}};
  const get=(page=1)=>getOwnerMoneyMovements(scope,f.property.id,{currency:"MAD"},page,{db,requestId:randomUUID()});
  const report=()=>getOwnerFinancialReport(scope,f.property.id,String(cash.recordedAt.getUTCFullYear()),"MAD",{db,requestId:randomUUID()});
  const admission=await admit(f);
  const recognized=await recognizeServiceAllocation(f.ctx,command(admission),{db});
  const initial=await get();
  expect(initial.movements).toMatchObject([{rail:"SERVICE_CASH",location:"FIELD_CASH",reversal:false}]);
  expect(JSON.stringify(initial.movements)).not.toContain(cash.collectorPersonId);
  expect(JSON.stringify(initial.movements)).not.toContain(cash.custodyAccountId);
  expect(initial.heldFieldCash?.toJSON().amount??null).toBe(fullyAttributed?"0.07":null);
  expect((await report()).funds.heldFieldCash?.toJSON().amount??null).toBe(fullyAttributed?"0.07":null);
  const emptyPage=await get(2);
  expect(emptyPage.movements).toEqual([]);
  expect(emptyPage.more).toBe(false);
  expect(emptyPage.collected).toEqual(initial.collected);
  expect(emptyPage.payable.toJSON()).toEqual(initial.payable.toJSON());
  const before=await financial(f);
  const separateProperty=await fixture();
  await expect(getOwnerMoneyMovements(scope,separateProperty.property.id,{currency:"MAD"},1,{db,requestId:randomUUID()})).rejects.toThrow();
  const handover=await postFinancialTransfer(handoverActor,{fromAccountId:cash.custodyAccountId,toAccountId:bank.id,kind:"CUSTODY_HANDOVER",
   cashCollectionId:cash.id,amount:"0.03",currency:"MAD",purpose:"Partial handover of the original cash source",
   idempotencyKey:randomUUID(),reason:"Confirm the actual cash moved out of field custody"},{db});
  const updated=await get();
  expect(updated.payable.toJSON()).toEqual(initial.payable.toJSON());
  expect(updated.heldFieldCash?.toJSON().amount??null).toBe(fullyAttributed?"0.04":null);
  const reportAfterHandover=await report();
  expect(reportAfterHandover.funds.heldFieldCash?.toJSON().amount??null).toBe(fullyAttributed?"0.04":null);
  expect(reportAfterHandover.funds.payable.toJSON()).toEqual(initial.payable.toJSON());
  expect(updated.movements).toEqual(initial.movements);
  expect(JSON.stringify(updated)).not.toContain(bank.name);
  const handoverMoment=await withTenant(db,f.org,tx=>tx.financialTransaction.findFirstOrThrow({where:{organizationId:f.org,id:handover.id},select:{occurredAt:true}}));
  await withTenant(db,f.org,async tx=>{
   const earlier=await readCashCustodyBalances(tx,f.org,[cash],handoverMoment.occurredAt);
   expect(Money.of(earlier[0].amount,"MAD").toJSON().amount).toBe("0.07");
  });
  await voidFinancialTransfer(handoverActor,{id:handover.id,reason:"Append the opposite of the native cash handover"},{db});
  expect((await get()).heldFieldCash?.toJSON().amount??null).toBe(fullyAttributed?"0.07":null);
  await reverseServiceAllocation(f.ctx,{postingId:recognized.postingId,expectedPostingVersion:1,idempotencyKey:randomUUID(),
   reason:"Append the opposite of the original full accounting attribution"},{db});
  const reversed=await get();
  expect(reversed.heldFieldCash).toBeNull();
  expect((await report()).funds.heldFieldCash).toBeNull();
  expect(reversed.movements.map(row=>row.amount.toJSON().amount)).toEqual([fullyAttributed?"-0.07":"-0.04",fullyAttributed?"0.07":"0.04"]);
  expect((await get(2)).collected.map(([rail,total])=>[rail,total.toJSON().amount])).toEqual([["SERVICE_CASH","0.00"]]);
  const movementPage=(offset:bigint)=>withTenant(db,f.org,tx=>new OwnerMoneyMovementRepository(tx,f.org).movementPage({
   ownerId:owner.ownerId,propertyId:f.property.id,currency:"MAD",periodStart:new Date(0),periodEnd:new Date(Date.now()+86_400_000)
  },{offset,size:1}));
  const [oppositePage,originalPage]=await Promise.all([movementPage(0n),movementPage(1n)]);
  expect(oppositePage.rows.map(row=>row.id)).toEqual([reversed.movements[0].id]);
  expect(originalPage.rows.map(row=>row.id)).toEqual([reversed.movements[1].id]);
  expect(oppositePage.more).toBe(true);
  expect(originalPage.more).toBe(false);
  expect(originalPage.totals).toEqual(oppositePage.totals);
  await originalRows(f,before);
  await withTenant(db,f.org,tx=>tx.ownerPortalAccess.updateMany({where:{organizationId:f.org,ownerId:owner.ownerId,userAccountId:account.id},data:{archivedAt:new Date()}}));
  await expect(get()).rejects.toThrow();
  await expect(report()).rejects.toThrow();
 });
 it("preserves an existing owner-services reporting bucket on direct bank-funded ownership history",async()=>{
  const f=await fixture(),owner=await withTenant(db,f.org,tx=>tx.propertyOwner.findFirstOrThrow({where:{propertyId:f.property.id}}));await withTenant(db,f.org,async tx=>{const finance=new FinanceRepository(tx,f.org),bank=await finance.ensureLedgerAccount({code:"LEGACY_SERVICE_BANK",name:"Original direct income bank",accountType:"ASSET_LOCATION",normalSide:"DEBIT"}),payable=await finance.ensureLedgerAccount({code:"OWNER_PAYABLE",name:"OWNER_PAYABLE",accountType:"CLAIM_OWNERSHIP",normalSide:"CREDIT"}),dimensions={organization_id:f.org,owner_id:owner.ownerId,property_id:f.property.id,source:"DIRECT"};await finance.createFinancialTransaction({reference:"LEGACY-DIRECT-SERVICE:"+randomUUID(),description:"Existing owner service reporting history",occurredAt:await finance.clock(),idempotencyKey:randomUUID(),createdBy:f.account.id,postings:[{ledgerAccountId:bank.id,side:"DEBIT",amount:Money.of("0.07","MAD"),bucket:"OWNER_SERVICES",dimensions},{ledgerAccountId:payable.id,side:"CREDIT",amount:Money.of("0.07","MAD"),bucket:"OWNER_SERVICES",dimensions}]});await new ServiceAllocationRepository(tx,f.org).flushGuards();expect(await tx.serviceAllocationPosting.count()).toBe(0);});expect((await getOwnerLedger(f.ctx,{ownerId:owner.ownerId,propertyId:f.property.id,currency:"MAD"},{db})).closingBalance).toBe("0.07");
 });
 it.each(["RENAMED_BUCKETS","PARTIAL_IDENTITY","OWNER_ONLY_WITHOUT_MARKERS"]as const)("rejects a raw service acknowledgement bypass using %s",async mode=>{
  const f=await fixture();if(mode==="OWNER_ONLY_WITHOUT_MARKERS")await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.service_allocation",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:f.account.id,value:{...fixtures.policy,services:[{...fixtures.policy.services[0],components:[{key:"owner",beneficiary:"OWNER",mode:"BASIS_POINTS",basis_points:10000},{key:"company",beneficiary:"COMPANY",mode:"REMAINDER"}]}]},reason:"Explicit all-owner original service allocation for acknowledgement protection"}));const admission=await admit(f),posted=await recognizeServiceAllocation(f.ctx,command(admission),{db}),before=await financial(f);await expect(withTenant(db,f.org,async tx=>{const original=await new ServiceAllocationPostingRepository(tx,f.org).posting(posted.postingId);if(mode==="OWNER_ONLY_WITHOUT_MARKERS")expect(original!.transaction.postings).toHaveLength(2);await new FinanceRepository(tx,f.org).createFinancialTransaction({reference:"ATTEMPT-HIDDEN-SERVICE:"+randomUUID(),description:"Attempt to remove original service source identity",occurredAt:original!.transaction.occurredAt,idempotencyKey:randomUUID(),createdBy:f.account.id,postings:original!.transaction.postings.map(row=>({ledgerAccountId:row.ledgerAccountId,side:row.side as "DEBIT"|"CREDIT",amount:Money.of(row.amount.toFixed(2),row.currency),bucket:"UNRELATED_REPORTING_LABEL",dimensions:mode==="PARTIAL_IDENTITY"?{service_source_id:admission.sourceId}:{}}))});await new ServiceAllocationRepository(tx,f.org).flushGuards();})).rejects.toThrow(/native reviewed source acknowledgement/u);expect(await financial(f)).toEqual(before);
 });
 it.each(["SUPPLIER_INVOICE_LINE","EMPLOYEE_COST"]as const)("retains native %s provider payments and opposites at their original whole-payable scope",async kind=>{
  const f=await fixture(),provider=kind==="SUPPLIER_INVOICE_LINE"?await fixtures.supplierProvider(f):await fixtures.employeeProvider(f);if(kind==="EMPLOYEE_COST")await withTenant(db,f.org,async tx=>{const permission=await tx.permission.findFirstOrThrow({where:{key:"employee_payable:void"}});await tx.rolePermission.create({data:{organizationId:f.org,roleId:f.role.id,permissionId:permission.id}});});const ctx={...provider.ctx,authContext:{...await authContextForAccount(f.org,f.account.id,{db}),personId:f.person.id}},binding=await changeServiceProviderBinding(ctx,provider.command,{db}),admission=await admit({...f,ctx},[{componentKey:"provider",bindingId:binding.bindingId}]);await recognizeServiceAllocation(ctx,command(admission),{db});
  const input={operation:"PROVIDER_HISTORY",sourceId:binding.sourceId,bindingId:binding.bindingId},initial=serviceAllocationProviderHistorySchema.parse(await readServiceAllocationWorkspace(ctx,input,{db}));expect(initial.cost).toEqual({amount:"0.03",currency:"MAD"});expect(initial.outstanding).toEqual({amount:"0.03",currency:"MAD"});expect(initial.payments).toEqual([]);expect(initial.scope).toBe(kind==="SUPPLIER_INVOICE_LINE"?"INVOICE":"EMPLOYEE_CLAIM");const original=await financial(f),bank=await withTenant(db,f.org,tx=>new FinanceRepository(tx,f.org).ensureLedgerAccount({code:"SERVICE_BANK_"+randomUUID().slice(0,8).toUpperCase(),name:"Original provider payment bank",accountType:"ASSET_LOCATION",normalSide:"DEBIT"})),paidAt=(await withTenant(db,f.org,tx=>new FinanceRepository(tx,f.org).clock())).toISOString(),reference="Original source-bound provider payment";
  let paymentId:string;if(initial.reference.kind==="INVOICE"){const invoice=await getSupplierInvoice(ctx,initial.reference.id,{}, {db}),paid=await postSupplierPayment(ctx,{id:initial.reference.id,expectedVersion:invoice.version,amount:"0.01",currency:"MAD",fundingAccountId:bank.id,paidAt,idempotencyKey:randomUUID(),reference,reason:"Pay one actual original cent of the whole provider invoice"},{db});paymentId=paid.paymentId;}else{const paid=await postEmployeeCompensationSettlement(ctx,{id:initial.reference.id,claimId:initial.reference.claimId,kind:"PAYMENT",amount:"0.01",currency:"MAD",fundingAccountId:bank.id,paidAt,idempotencyKey:randomUUID(),reference,reason:"Pay one actual original cent of the whole employee claim",currentPeriod:false},{db});paymentId=paid.paymentId;}
  const paid=serviceAllocationProviderHistorySchema.parse(await readServiceAllocationWorkspace(ctx,input,{db}));expect(paid.outstanding).toEqual({amount:"0.02",currency:"MAD"});expect(paid.cost).toEqual(initial.cost);expect(paid.payments).toEqual([expect.objectContaining({id:paymentId,amount:{amount:"0.01",currency:"MAD"},reference,fundingName:bank.name,reversed:false})]);await originalRows(f,original);const paidHistory=await financial(f);
  if(initial.reference.kind==="INVOICE")await voidSupplierPayment(ctx,{id:initial.reference.id,paymentId,reason:"Append the exact original provider payment opposite"},{db});else await voidEmployeeCompensationSettlement(ctx,{id:initial.reference.id,claimId:initial.reference.claimId,paymentId,reason:"Append the exact original employee payment opposite"},{db});const after=serviceAllocationProviderHistorySchema.parse(await readServiceAllocationWorkspace(ctx,input,{db}));expect(after.outstanding).toEqual(initial.outstanding);expect(after.payments).toEqual([expect.objectContaining({...paid.payments[0],reversed:true})]);await originalRows(f,paidHistory);
  const foreign=await fixture();await expect(readServiceAllocationWorkspace(foreign.ctx,input,{db})).rejects.toBeInstanceOf(ServiceAllocationAccessError);
 });
 it("discards provider payment-history data after independent salary authority is revoked at the native read boundary",async()=>{
  const f=await fixture(),provider=await fixtures.supplierProvider(f),ctx=provider.ctx,binding=await changeServiceProviderBinding(ctx,provider.command,{db}),original=await financial(f),read=supplierPayments.getSupplierSettlement,spy=vi.spyOn(supplierPayments,"getSupplierSettlement").mockImplementation(async(actor,input,options={})=>{const value=await read(actor,input,options);if(!options.db)throw Error("Actual native transaction required");await withTenant(options.db,f.org,tx=>tx.rolePermission.deleteMany({where:{roleId:f.role.id,permission:{key:"staff_compensation:view"}}}));return value;});try{await expect(readServiceAllocationWorkspace(ctx,{operation:"PROVIDER_HISTORY",sourceId:binding.sourceId,bindingId:binding.bindingId},{db})).rejects.toBeInstanceOf(ServiceAllocationAccessError);}finally{spy.mockRestore();}expect(await financial(f)).toEqual(original);
 });
 it("reads the workspace from canonical completed collection, selected configuration and immutable journal history",async()=>{
  const f=await fixture(),list=serviceAllocationCollectionsSchema.parse(await readServiceAllocationWorkspace(f.ctx,{operation:"COLLECTIONS",propertyId:f.property.id},{db}));expect(list.items).toHaveLength(1);expect(list.items[0]).toMatchObject({collectionId:f.receipt.id,sourceId:null,propertyId:f.property.id,amount:{amount:"0.07",currency:"MAD"}});
  const collection=serviceAllocationCollectionSchema.parse(await readServiceAllocationWorkspace(f.ctx,{operation:"COLLECTION",...f.input},{db}));expect(collection.services).toEqual([{key:"actual_service",currency:"MAD",providers:[]}]);expect(JSON.stringify(collection)).not.toContain("taxes");
  const admission=await admit(f),posted=await recognizeServiceAllocation(f.ctx,command(admission),{db}),first=serviceAllocationDetailSchema.parse(await readServiceAllocationWorkspace(f.ctx,{operation:"DETAIL",sourceId:admission.sourceId},{db}));expect(first).toMatchObject({latestAdmissionId:admission.admissionId,latestPostingVersion:1,activePostingId:posted.postingId});expect(first.admissions[0].snapshot.source.amount).toEqual({amount:"0.07",currency:"MAD"});expect(first.postings[0].lines).toHaveLength(3);
  await withTenant(db,f.org,async tx=>{const journal=await new ServiceAllocationPostingRepository(tx,f.org).posting(posted.postingId);expect(journal!.transaction.postings.map(line=>line.id)).toEqual([...journal!.transaction.postings.map(line=>line.id)].sort());});
  await reverseServiceAllocation(f.ctx,{postingId:posted.postingId,expectedPostingVersion:1,idempotencyKey:randomUUID(),reason:"Append actual opposite while preserving all workspace history"},{db});const after=serviceAllocationDetailSchema.parse(await readServiceAllocationWorkspace(f.ctx,{operation:"DETAIL",sourceId:admission.sourceId},{db}));expect(after.activePostingId).toBeNull();expect(after.latestPostingVersion).toBe(2);expect(after.admissions).toEqual(first.admissions);expect(after.postings[1]).toEqual(first.postings[0]);
 });
 it.each(["SUPPLIER_INVOICE_LINE","EMPLOYEE_COST"]as const)("offers actual %s provider candidates and their original binding version in the workspace",async kind=>{
  const f=await fixture(),provider=kind==="SUPPLIER_INVOICE_LINE"?await fixtures.supplierProvider(f):await fixtures.employeeProvider(f),ctx=provider.ctx,candidates=serviceAllocationProvidersSchema.parse(await readServiceAllocationWorkspace(ctx,{operation:"PROVIDERS",kind,...f.input},{db}));expect(candidates.items).toEqual([expect.objectContaining({id:provider.costId,kind,version:0,amount:{amount:"0.03",currency:"MAD"}})]);const bound=await changeServiceProviderBinding(ctx,provider.command,{db});expect(serviceAllocationProvidersSchema.parse(await readServiceAllocationWorkspace(ctx,{operation:"PROVIDERS",kind,...f.input},{db})).items).toHaveLength(0);expect(serviceAllocationDetailSchema.parse(await readServiceAllocationWorkspace(ctx,{operation:"DETAIL",sourceId:bound.sourceId},{db})).bindings).toEqual([expect.objectContaining({id:bound.bindingId,costId:provider.costId,state:"ATTACHED",current:true})]);
 });
 it("denies workspace source and history disclosure after an independent salary grant is revoked",async()=>{
  const f=await fixture(),admission=await admit(f);await withTenant(db,f.org,tx=>tx.rolePermission.deleteMany({where:{roleId:f.role.id,permission:{key:"staff_compensation:view"}}}));for(const input of[{operation:"COLLECTIONS",propertyId:f.property.id},{operation:"COLLECTION",...f.input},{operation:"DETAIL",sourceId:admission.sourceId}])await expect(readServiceAllocationWorkspace(f.ctx,input,{db})).rejects.toBeInstanceOf(ServiceAllocationAccessError);
 });
 it("recovers actual admission, recognition and opposite receipts using only their scoped random nonce",async()=>{
  const f=await fixture(),review=await reviewServiceAllocation(f.ctx,f.reviewInput,{db}),admitInput={operation:"ADMIT",idempotencyKey:randomUUID(),input:{...f.reviewInput,expectedVersion:review.version,reviewFingerprint:review.reviewFingerprint,reason:"Admit original source through the authenticated command boundary"}},admitted=await executeServiceAllocationCommand(f.ctx,admitInput,{db});expect(await recoverServiceAllocationCommand(f.ctx,{key:admitInput.idempotencyKey},{db})).toEqual({request:{...admitted,idempotent:true}});
  const native={sourceId:admitted.sourceId,admissionId:admitted.resultId,expectedPostingVersion:0,reason:"Recognize the actual admitted source through its native journal"},input={operation:"RECOGNIZE",idempotencyKey:randomUUID(),input:native},posted=await executeServiceAllocationCommand(f.ctx,input,{db});expect(await recoverServiceAllocationCommand(f.ctx,{key:input.idempotencyKey},{db})).toEqual({request:{...posted,idempotent:true}});expect(await executeServiceAllocationCommand(f.ctx,input,{db})).toEqual({...posted,idempotent:true});
  const opposite={operation:"REVERSE",idempotencyKey:randomUUID(),input:{postingId:posted.resultId,expectedPostingVersion:posted.version,reason:"Append the exact opposite through the authenticated command boundary"}},reversed=await executeServiceAllocationCommand(f.ctx,opposite,{db});expect(await recoverServiceAllocationCommand(f.ctx,{key:opposite.idempotencyKey},{db})).toEqual({request:{...reversed,idempotent:true}});await withTenant(db,f.org,async tx=>expect(await tx.serviceAllocationPosting.count()).toBe(2));
 });
 it("keeps recovery actor-bound and repeats independent current salary authority without exposing a receipt",async()=>{
  const f=await fixture(),admission=await admit(f),input=command(admission);await recognizeServiceAllocation(f.ctx,input,{db});await expect(recoverServiceAllocationCommand({...f.ctx,actorId:randomUUID()},{key:input.idempotencyKey},{db})).rejects.toBeInstanceOf(ServiceAllocationAccessError);await withTenant(db,f.org,tx=>tx.rolePermission.deleteMany({where:{roleId:f.role.id,permission:{key:"staff_compensation:view"}}}));await expect(recoverServiceAllocationCommand(f.ctx,{key:input.idempotencyKey},{db})).rejects.toBeInstanceOf(ServiceAllocationAccessError);
 });
 it("does not disclose a foreign tenant's committed nonce and returns no fabricated receipt for an absent command",async()=>{
  const f=await fixture(),foreign=await fixture(),admission=await admit(f),input=command(admission);await recognizeServiceAllocation(f.ctx,input,{db});expect(await recoverServiceAllocationCommand(foreign.ctx,{key:input.idempotencyKey},{db})).toEqual({request:null});expect(await recoverServiceAllocationCommand(f.ctx,{key:randomUUID()},{db})).toEqual({request:null});
 });
 it("reports a known command conflict only after rollback and leaves no recoverable success for the rejected nonce",async()=>{
  const f=await fixture(),admission=await admit(f);await recognizeServiceAllocation(f.ctx,command(admission),{db});const before=await financial(f),{idempotencyKey,...input}=command(admission,1),rejected=await requestServiceAllocationCommand(f.ctx,{operation:"RECOGNIZE",idempotencyKey,input},{db});expect(rejected).toMatchObject({state:"CONFLICT",failureCode:"SOURCE_CHANGED",idempotencyKey});expect(await recoverServiceAllocationCommand(f.ctx,{key:idempotencyKey},{db})).toEqual({request:null});expect(await financial(f)).toEqual(before);
 });
 it("recognizes a closed source only through an explicit independently authorized current-period adjustment",async()=>{
  const {f,ctx,admission,closed,at}=await closedSource(),before=await getAccountingPeriod(ctx,closed.id,undefined,{db}),financialBefore=await financial(f),input={...command(admission),currentPeriod:true};
  await expect(recognizeServiceAllocation(ctx,command(admission),{db})).rejects.toThrow();expect(await financial(f)).toEqual(financialBefore);
  const posted=await recognizeServiceAllocation(ctx,input,{db});expect(await recognizeServiceAllocation(ctx,input,{db})).toEqual({...posted,idempotent:true});
  const proof = await withTenant(db,f.org,tx => tx.auditLog.findMany({
    where: { organizationId: f.org, resourceId: admission.sourceId, action: { in: ["finance.period.adjustment_posted","service_allocation.recognized"] } },
    orderBy: { recordingOrder: "asc" }
  }));
  const native = await withTenant(db,f.org,tx => tx.serviceAllocationPosting.findUniqueOrThrow({ where: { id: posted.postingId } }));
  expect(proof.map(row => row.action)).toEqual(["service_allocation.recognized","finance.period.adjustment_posted"]);
  expect(proof[0].occurredAt).toEqual(native.createdAt);
  expect(proof[1].after).toMatchObject({serviceAllocationPostingId:native.id,transactionId:native.transactionId});
  expect(proof[1].recordingOrder?.gt(proof[0].recordingOrder!)).toBe(true);
  expect(proof[1].occurredAt.getTime()).toBeGreaterThanOrEqual(proof[0].occurredAt.getTime());
  expect(proof[1].recordingTransaction).toBe(proof[0].recordingTransaction);
  expect(proof[1].requestId).toBe(proof[0].requestId);
  await withTenant(db,f.org,async tx=>{const row=await new ServiceAllocationPostingRepository(tx,f.org).posting(posted.postingId);expect(row!.periodAdjustment).toMatchObject({serviceAllocationPostingId:posted.postingId,periodId:closed.id,sourceOccurredAt:at,transactionId:posted.transactionId});expect(row!.transaction.occurredAt.getTime()).toBeGreaterThan(at.getTime());expect(row!.transaction.postings.map(p=>p.amount.toFixed(2)).sort()).toEqual(["0.03","0.04","0.07"]);expect(await tx.auditLog.count({where:{resourceType:"service_allocation",resourceId:admission.sourceId,action:"finance.period.adjustment_posted"}})).toBe(1);});
  const after=await getAccountingPeriod(ctx,closed.id,undefined,{db});expect(after.now.getTime()).toBeGreaterThanOrEqual(before.now.getTime());expect({...after,now:before.now}).toEqual(before);await originalRows(f,financialBefore);
 });
 it.each(["service_allocation:override","financial_transaction:override"])("denies a closed-source adjustment after current %s revocation without any journal",async permission=>{
  const {f,ctx,admission}=await closedSource(),before=await financial(f);await withTenant(db,f.org,tx=>tx.rolePermission.deleteMany({where:{roleId:f.role.id,permission:{key:permission}}}));await expect(recognizeServiceAllocation(ctx,{...command(admission),currentPeriod:true},{db})).rejects.toBeInstanceOf(ServiceAllocationAccessError);expect(await financial(f)).toEqual(before);await withTenant(db,f.org,async tx=>{expect(await tx.accountingPeriodAdjustment.count()).toBe(0);expect(await tx.serviceAllocationPosting.count()).toBe(0);});
 });
 it("rejects a current-period override for an open source and preserves ordinary command recovery with an explicit false flag",async()=>{
  const f=await fixture(),admission=await admit(f),before=await financial(f);await expect(recognizeServiceAllocation(f.ctx,{...command(admission),currentPeriod:true},{db})).rejects.toBeInstanceOf(ServiceAllocationSourceChangedError);expect(await financial(f)).toEqual(before);const input=command(admission),posted=await recognizeServiceAllocation(f.ctx,input,{db});expect(await recognizeServiceAllocation(f.ctx,{...input,currentPeriod:false},{db})).toEqual({...posted,idempotent:true});
 });
 it("rolls back the native adjustment and recognition if the private period audit is absent",async()=>{
  const {f,ctx,admission}=await closedSource(),before=await financial(f),write=auditWriter.writeAuditEvent,spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>event.action==="finance.period.adjustment_posted"?undefined:write(tx,event));try{await expect(recognizeServiceAllocation(ctx,{...command(admission),currentPeriod:true},{db})).rejects.toThrow(/complete private atomic source/u);}finally{spy.mockRestore();}expect(await financial(f)).toEqual(before);await withTenant(db,f.org,async tx=>{expect(await tx.accountingPeriodAdjustment.count()).toBe(0);expect(await tx.serviceAllocationPosting.count()).toBe(0);});
 });
 it("rejects a forged period decision in the database before any closed-source journal can commit",async()=>{
  const {f,ctx,admission}=await closedSource(),before=await financial(f),create=Reflect.get<AccountingPeriodAdjustmentRepository,"create">(AccountingPeriodAdjustmentRepository.prototype,"create"),spy=vi.spyOn(AccountingPeriodAdjustmentRepository.prototype,"create").mockImplementation(function(this:AccountingPeriodAdjustmentRepository,input){return create.call(this,{...input,periodEventId:randomUUID()});});try{await expect(recognizeServiceAllocation(ctx,{...command(admission),currentPeriod:true},{db})).rejects.toThrow(/actual closed source period and latest decision/u);}finally{spy.mockRestore();}expect(await financial(f)).toEqual(before);
 });
 it("keeps a closed original month unchanged while appending the service opposite in the current open period",async()=>{
  const initial=await fixture(),current=await withTenant(db,initial.org,tx=>new FinanceRepository(tx,initial.org).clock()),at=new Date(Date.UTC(current.getUTCFullYear(),current.getUTCMonth()-1,15,12)),originalCashClock=Reflect.get<CashCustodyRepository,"clock">(CashCustodyRepository.prototype,"clock");vi.useFakeTimers({toFake:["Date"],now:at});const financialClock=vi.spyOn(FinanceRepository.prototype,"clock").mockResolvedValue(at),cashClock=vi.spyOn(CashCustodyRepository.prototype,"clock").mockImplementation(async function(this:CashCustodyRepository){return{...await originalCashClock.call(this),now:at};});
  let historical:{f:Fixture;admission:Awaited<ReturnType<typeof admit>>;posted:Awaited<ReturnType<typeof recognizeServiceAllocation>>};try{const f=await fixture(),admission=await admit(f),posted=await recognizeServiceAllocation(f.ctx,command(admission),{db});historical={f,admission,posted};}finally{cashClock.mockRestore();financialClock.mockRestore();vi.useRealTimers();}
  const {f,posted}=historical;await withTenant(db,f.org,async tx=>{const permission=await tx.permission.findFirstOrThrow({where:{key:"financial_transaction:configure"}});await tx.rolePermission.create({data:{organizationId:f.org,roleId:f.role.id,permissionId:permission.id}});});const ctx={...f.ctx,authContext:{...await authContextForAccount(f.org,f.account.id,{db}),personId:f.person.id}},closed=await closeAccountingPeriod(ctx,{month:at.toISOString().slice(0,7),expectedVersion:0,idempotencyKey:randomUUID(),reason:"Close the actual original service period with its complete frozen ledger snapshot"},{db}),before=await getAccountingPeriod(ctx,closed.id,undefined,{db}),financialBefore=await financial(f);
  await expect(reverseServiceAllocation(ctx,{postingId:posted.postingId,expectedPostingVersion:1,idempotencyKey:randomUUID(),reason:"Append the original closed service allocation opposite in the current open period"},{db})).resolves.toMatchObject({version:2,idempotent:false});const after=await getAccountingPeriod(ctx,closed.id,undefined,{db});expect(after.now.getTime()).toBeGreaterThanOrEqual(before.now.getTime());expect({...after,now:before.now}).toEqual(before);await originalRows(f,financialBefore);
 });
 it("blocks native earned-cost correction until its actual employee service allocation is reversed",async()=>{
  const f=await fixture(),provider=await fixtures.employeeProvider(f);await withTenant(db,f.org,async tx=>{const permission=await tx.permission.findFirstOrThrow({where:{key:"employee_payable:void"}});await tx.rolePermission.create({data:{organizationId:f.org,roleId:f.role.id,permissionId:permission.id}});});const ctx={...provider.ctx,authContext:{...await authContextForAccount(f.org,f.account.id,{db}),personId:f.person.id}},binding=await changeServiceProviderBinding(ctx,provider.command,{db}),admission=await admit({...f,ctx},[{componentKey:"provider",bindingId:binding.bindingId}]),posted=await recognizeServiceAllocation(ctx,command(admission),{db}),before=await financial(f),original=await withTenant(db,f.org,async tx=>{const cost=await tx.employeeCompensationCost.findUniqueOrThrow({where:{id:provider.costId}}),recognition=await tx.employeeCompensationRecognition.findUniqueOrThrow({where:{organizationId_claimId:{organizationId:f.org,claimId:cost.claimId}}});return{cost,recognition};}),input={id:original.cost.submissionId,claimId:original.cost.claimId,recognitionId:original.recognition.id,idempotencyKey:randomUUID(),reason:"Correct the actual earned cost after releasing its service allocation"};
  await expect(correctEmployeeCompensationClaim(ctx,input,{db})).rejects.toThrow(/active service allocation/u);expect(await financial(f)).toEqual(before);await withTenant(db,f.org,async tx=>expect(await tx.employeeCompensationCorrection.count()).toBe(0));await reverseServiceAllocation(ctx,{postingId:posted.postingId,expectedPostingVersion:1,idempotencyKey:randomUUID(),reason:"Append the service opposite before the original employee cost correction"},{db});await expect(correctEmployeeCompensationClaim(ctx,input,{db})).resolves.toMatchObject({claimId:original.cost.claimId,idempotent:false});await originalRows(f,before);
 });
 it.each(["service_allocation:pay","financial_transaction:create","financial_transaction:pay"])("requires independent current %s before recording any service journal",async permission=>{const f=await fixture(),admission=await admit(f),before=await financial(f);await withTenant(db,f.org,tx=>tx.rolePermission.deleteMany({where:{roleId:f.role.id,permission:{key:permission}}}));await expect(recognizeServiceAllocation(f.ctx,command(admission),{db})).rejects.toBeInstanceOf(ServiceAllocationAccessError);expect(await financial(f)).toEqual(before);await withTenant(db,f.org,async tx=>expect(await tx.serviceAllocationPosting.count()).toBe(0));});
 it("serializes competing distinct commands at the actual source and native accounts without financial retries",async()=>{const f=await fixture(),admission=await admit(f),results=await Promise.allSettled([recognizeServiceAllocation(f.ctx,command(admission),{db}),recognizeServiceAllocation(f.ctx,command(admission),{db})]);expect(results.filter(row=>row.status==="fulfilled")).toHaveLength(1);const rejected=results.find(row=>row.status==="rejected");expect(rejected?.status==="rejected"&&rejected.reason).toBeInstanceOf(ServiceAllocationSourceChangedError);await withTenant(db,f.org,async tx=>expect(await tx.serviceAllocationPosting.count()).toBe(1));});
 it("forces tenant isolation on journal acknowledgements and denies foreign source identities without financial output",async()=>{const f=await fixture(),foreign=await fixture(),admission=await admit(f),posted=await recognizeServiceAllocation(f.ctx,command(admission),{db}),before=await financial(foreign);await expect(recognizeServiceAllocation(foreign.ctx,command(admission),{db})).rejects.toBeInstanceOf(ServiceAllocationAccessError);await withTenant(db,foreign.org,async tx=>{expect(await new ServiceAllocationPostingRepository(tx,foreign.org).posting(posted.postingId)).toBeNull();expect(await tx.serviceAllocationPosting.findUnique({where:{id:posted.postingId}})).toBeNull();});expect(await financial(foreign)).toEqual(before);});
 it("rejects an unacknowledged raw service movement and preserves every original row",async()=>{const f=await fixture(),admission=await admit(f),posted=await recognizeServiceAllocation(f.ctx,command(admission),{db}),before=await financial(f);await expect(withTenant(db,f.org,async tx=>{const original=await new ServiceAllocationPostingRepository(tx,f.org).posting(posted.postingId);await new FinanceRepository(tx,f.org).createFinancialTransaction({reference:"ATTEMPT-UNACKNOWLEDGED-SERVICE:"+randomUUID(),description:"Attempt to bypass the actual reviewed source acknowledgement",occurredAt:original!.transaction.occurredAt,idempotencyKey:randomUUID(),createdBy:f.account.id,postings:original!.transaction.postings.map(posting=>({ledgerAccountId:posting.ledgerAccountId,side:posting.side as "DEBIT"|"CREDIT",amount:Money.of(posting.amount.toFixed(2),posting.currency),bucket:posting.bucket!,dimensions:posting.dimensions as Record<string,unknown>}))});await new ServiceAllocationRepository(tx,f.org).flushGuards();})).rejects.toThrow(/native reviewed source acknowledgement/u);expect(await financial(f)).toEqual(before);});
 it("fences reversal of actual collected cash until the active service allocation has an exact opposite",async()=>{
  const f=await fixture(),admission=await admit(f),posted=await recognizeServiceAllocation(f.ctx,command(admission),{db}),before=await financial(f),reverseCash=()=>withTenant(db,f.org,async tx=>{const collection=await tx.cashCollection.findUniqueOrThrow({where:{id:f.receipt.id},include:{transaction:{include:{postings:true}}}}),finance=new FinanceRepository(tx,f.org),original=collection.transaction,now=await finance.clock(),journal=await finance.createFinancialTransaction({reference:original.reference+":VOID",description:"Actual original collected cash opposite",occurredAt:now,idempotencyKey:original.idempotencyKey+":void",reversesTransactionId:original.id,createdBy:f.account.id,postings:original.postings.map(posting=>({ledgerAccountId:posting.ledgerAccountId,side:posting.side==="DEBIT"?"CREDIT"as const:"DEBIT"as const,amount:Money.of(posting.amount.toFixed(2),posting.currency),bucket:posting.bucket!,dimensions:posting.dimensions as Record<string,unknown>}))});await auditWriter.writeAuditEvent(tx,{organizationId:f.org,actorId:f.account.id,resourceType:"financial_transaction",resourceId:original.id,action:"finance.cash_collection.reversed",after:{originalTransactionIds:[original.id],reversalTransactionIds:[journal.id]},reason:"Append the actual original collected cash opposite with source history",requestId:randomUUID(),occurredAt:now});await new ServiceAllocationRepository(tx,f.org).flushGuards();return journal.id;});
  await expect(reverseCash()).rejects.toThrow(/active service allocation/u);expect(await financial(f)).toEqual(before);await reverseServiceAllocation(f.ctx,{postingId:posted.postingId,expectedPostingVersion:1,idempotencyKey:randomUUID(),reason:"Release service claims before the actual collected cash opposite"},{db});await expect(reverseCash()).resolves.toMatch(/^[a-f0-9-]{36}$/u);await originalRows(f,before);
 });
 it("feeds the existing owner, company and property financial views from actual service postings and their exact opposite",async()=>{
  const f=await fixture();await withTenant(db,f.org,async tx=>{const keys=["property:view","property_finance:view","expense:view","wallet:view"],permissions=await tx.permission.findMany({where:{key:{in:keys}}});expect(permissions).toHaveLength(keys.length);await tx.rolePermission.createMany({data:permissions.map(permission=>({organizationId:f.org,roleId:f.role.id,permissionId:permission.id}))});});const ctx={...f.ctx,authContext:{...await authContextForAccount(f.org,f.account.id,{db}),personId:f.person.id}},admission=await admit({...f,ctx}),posted=await recognizeServiceAllocation(ctx,command(admission),{db}),owner=await withTenant(db,f.org,tx=>tx.propertyOwner.findFirstOrThrow({where:{propertyId:f.property.id}}));
  const ledger=await getOwnerLedger(ctx,{ownerId:owner.ownerId,propertyId:f.property.id,currency:"MAD"},{db}),company=await getCompanyLedger(ctx,{currency:"MAD"},{db}),property=await getPropertyFinance(ctx,{propertyId:f.property.id,currency:"MAD"},{db});expect(ledger.closingBalance).toBe("0.04");expect(ledger.bucketTotals).toEqual([{bucket:"OWNER_SERVICES",credits:"0.04",debits:"0.00",net:"0.04"}]);expect(company.closingBalance).toBe("0.03");expect(property.accounts).toEqual(expect.arrayContaining([expect.objectContaining({accountType:"ASSET_LOCATION",closing:"0.07"}),expect.objectContaining({accountType:"ALVILLAS_OWN",closing:"0.03"})]));expect(property.items.filter(row=>row.transactionId===posted.transactionId)).toHaveLength(3);
  await reverseServiceAllocation(ctx,{postingId:posted.postingId,expectedPostingVersion:1,idempotencyKey:randomUUID(),reason:"Append actual service opposite through every derived financial view"},{db});expect((await getOwnerLedger(ctx,{ownerId:owner.ownerId,propertyId:f.property.id,currency:"MAD"},{db})).closingBalance).toBe("0.00");expect((await getCompanyLedger(ctx,{currency:"MAD"},{db})).closingBalance).toBe("0.00");const after=await getPropertyFinance(ctx,{propertyId:f.property.id,currency:"MAD"},{db});expect(after.accounts).toEqual(expect.arrayContaining([expect.objectContaining({accountType:"ASSET_LOCATION",closing:"0.07"})]));
 });
 it("posts only the independently configured actual tax liability with exact original cent conservation",async()=>{
  const f=await fixture();await withTenant(db,f.org,async tx=>{const rules=new ConfigRuleRepository(tx,f.org);await rules.createVersion({key:"finance.service_allocation",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:f.account.id,value:{...fixtures.policy,services:[{...fixtures.policy.services[0],components:[{key:"tax",beneficiary:"TAX",tax_rule_key:"approved_tax",mode:"FIXED",amount:"0.01"},...fixtures.policy.services[0].components]}]},reason:"Actual independently approved nonzero service tax allocation"});await rules.createVersion({key:"finance.tax",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:f.account.id,value:{taxes:[{key:"approved_tax",currency:"MAD",amount:"0.01",service_assessment:{basis:"ACTUAL_COLLECTED_GROSS",method:"FIXED",rounding:"HALF_UP_AT_LEDGER_PRECISION"}}]},reason:"Actual independently approved nonzero service tax assessment"});});const admission=await admit(f),before=await financial(f),posted=await recognizeServiceAllocation(f.ctx,command(admission),{db});await withTenant(db,f.org,async tx=>{const row=await new ServiceAllocationPostingRepository(tx,f.org).posting(posted.postingId);expect(row!.transaction.postings).toHaveLength(4);expect(row!.transaction.postings.filter(posting=>posting.bucket==="SERVICE_TAX").map(posting=>({amount:posting.amount.toFixed(2),code:posting.ledgerAccount.code}))).toEqual([{amount:"0.01",code:"SERVICE_TAX_PAYABLE"}]);expect(row!.transaction.postings.filter(posting=>posting.bucket==="OWNER_SERVICES")[0].amount.toFixed(2)).toBe("0.03");});await originalRows(f,before);
 });
 it("checks a monthly provider within the service recognition query budget and enforces tenant boundaries",async()=>{
  const f=await fixture(),provider=await fixtures.employeeProvider(f),ctx=provider.ctx;
  const binding=await changeServiceProviderBinding(ctx,provider.command,{db});
  const admission=await admit({...f,ctx},[{componentKey:"provider",bindingId:binding.bindingId}]);
  const id=await withTenant(db,f.org,async tx=>{
   const {submissionId}=await tx.employeeCompensationCost.findFirstOrThrow({where:{organizationId:f.org,id:provider.costId}});
   expect(await new EmployeeCompensationClaimRepository(tx,f.org).inspectionVersion(submissionId)).toBeTruthy();
   return submissionId;
  });
  const other=await fixture();
  await withTenant(db,other.org,async tx=>{
   expect(await new EmployeeCompensationClaimRepository(tx,other.org).inspectionVersion(id)).toBeNull();
   expect(await new ServiceAllocationSourceRepository(tx,other.org).collectionVersion(f.input.collectionId)).toBeNull();
   expect(await new ServiceAllocationRepository(tx,other.org).authority(admission.sourceId)).toBeNull();
  });
  const target=new URL(url!);target.username="alvillas_ops_tests";target.password=target.username;
  const measured=new PrismaClient({datasourceUrl:target.toString(),log:[{level:"query",emit:"event"}]});
  let count=0;
  measured.$on("query",()=>{count++;});
  try{
   const posted=await recognizeServiceAllocation(ctx,command(admission),{db:measured});
   expect(posted.idempotent).toBe(false);
   expect(count).toBeGreaterThan(0);
   expect(count).toBeLessThanOrEqual(225);
  }finally{await measured.$disconnect();}
 });
 it("discards the journal after a same-transaction change to the collection property after deferred guards",async()=>{
  const f=await fixture(),admission=await admit(f),before=await financial(f);
  const flush=Object.getOwnPropertyDescriptor(ServiceAllocationRepository.prototype,"flushGuards")!.value as ServiceAllocationRepository["flushGuards"];
  const spy=vi.spyOn(ServiceAllocationRepository.prototype,"flushGuards").mockImplementation(async function(this:ServiceAllocationRepository){
   await flush.call(this);
   await this.tx.property.update({where:{id:f.property.id},data:{archivedAt:new Date()}});
  });
  try{await expect(recognizeServiceAllocation(f.ctx,command(admission),{db})).rejects.toBeInstanceOf(ServiceAllocationSourceChangedError);}
  finally{spy.mockRestore();}
  expect(await financial(f)).toEqual(before);
  await withTenant(db,f.org,async tx=>{
   expect(await tx.property.findFirst({where:{id:f.property.id},select:{archivedAt:true}})).toEqual({archivedAt:null});
   expect(await tx.serviceAllocationPosting.count()).toBe(0);
   expect(await tx.auditLog.count({where:{action:"service_allocation.recognized"}})).toBe(0);
  });
 });
 it("rechecks salary authority for unchanged monthly tuples after writing the service audit",async()=>{
  const f=await fixture(),provider=await fixtures.employeeProvider(f),ctx=provider.ctx;
  const binding=await changeServiceProviderBinding(ctx,provider.command,{db});
  const admission=await admit({...f,ctx},[{componentKey:"provider",bindingId:binding.bindingId}]);
  const before=await financial(f),original=auditWriter.writeAuditEvent;
  const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{
   await original(tx,event);
   if(event.action==="service_allocation.recognized")await withTenant(db,f.org,other=>other.rolePermission.deleteMany({
    where:{organizationId:f.org,roleId:f.role.id,permission:{key:"staff_compensation:view"}}
   }));
  });
  try{await expect(recognizeServiceAllocation(ctx,command(admission),{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);}
  finally{spy.mockRestore();}
  expect(await financial(f)).toEqual(before);
  await withTenant(db,f.org,async tx=>{
   expect(await tx.serviceAllocationPosting.count()).toBe(0);
   expect(await tx.auditLog.count({where:{action:"service_allocation.recognized"}})).toBe(0);
  });
 });
 it("retains the original employee claim and compensation privacy when recognizing and reversing its service allocation",async()=>{
  const f=await fixture(),provider=await fixtures.employeeProvider(f),ctx=provider.ctx,binding=await changeServiceProviderBinding(ctx,provider.command,{db}),admission=await admit({...f,ctx},[{componentKey:"provider",bindingId:binding.bindingId}]),before=await financial(f),posted=await recognizeServiceAllocation(ctx,command(admission),{db});await withTenant(db,f.org,async tx=>{const row=await new ServiceAllocationPostingRepository(tx,f.org).posting(posted.postingId);expect(row!.transaction.postings.filter(posting=>posting.bucket==="ALVILLAS_SERVICE_REVENUE").map(posting=>posting.amount.toFixed(2))).toEqual(["0.05"]);expect(JSON.stringify(row!.transaction.postings)).not.toContain(provider.costId);expect(JSON.stringify(row!.transaction.postings)).not.toContain(provider.person.id);expect(await tx.employeeCompensationClaim.count()).toBe(1);expect(await tx.employeeCompensationRecognitionLine.count()).toBe(1);});await originalRows(f,before);await reverseServiceAllocation(ctx,{postingId:posted.postingId,expectedPostingVersion:1,idempotencyKey:randomUUID(),reason:"Append actual employee service allocation opposite without rewriting earned cost"},{db});await originalRows(f,before);
 });
 it("releases the original unallocated cash into exact owner and company claims with one durable source acknowledgement",async()=>{
  const f=await fixture(),admission=await admit(f),before=await financial(f),result=await recognizeServiceAllocation(f.ctx,command(admission),{db});expect(result).toMatchObject({sourceId:admission.sourceId,version:1,idempotent:false});
  await withTenant(db,f.org,async tx=>{const row=await new ServiceAllocationPostingRepository(tx,f.org).posting(result.postingId);expect(row?.transaction.sealed).toBe(true);expect(row?.transaction.postings.map(posting=>({code:posting.ledgerAccount.code,side:posting.side,amount:posting.amount.toFixed(2),bucket:posting.bucket}))).toEqual(expect.arrayContaining([{code:"UNALLOCATED_COLLECTIONS",side:"DEBIT",amount:"0.07",bucket:"SERVICE_ALLOCATION"},{code:"OWNER_PAYABLE",side:"CREDIT",amount:"0.04",bucket:"OWNER_SERVICES"},{code:"ALVILLAS_SERVICE_REVENUE",side:"CREDIT",amount:"0.03",bucket:"ALVILLAS_SERVICE_REVENUE"}]));expect(row?.transaction.postings).toHaveLength(3);expect(await tx.auditLog.count({where:{resourceType:"service_allocation",resourceId:admission.sourceId,action:"service_allocation.recognized"}})).toBe(1);});await originalRows(f,before);
  await withTenant(db, f.org, async tx => {
    const report = new PerformanceReportRepository(tx, f.org);
    const now = await new FinanceRepository(tx, f.org).clock();
    const period = now.toISOString().slice(0, 10);
    const range = await report.range(period, period, "UTC");
    const [company, property] = await Promise.all([
      report.companyPostings({ currency: "MAD", ...range }),
      report.propertyPostings({ propertyId: f.property.id, currency: "MAD", ...range })
    ]);
    expect(company).toContainEqual({ key: "companyServiceRevenue", propertyId: f.property.id, amount: "0.03" });
    expect(property).toContainEqual({ key: "ownerServiceRevenue", amount: "0.04" });
    expect(property).toContainEqual({ key: "companyServiceRevenue", amount: "0.03" });
  });
 });
 it("recovers simultaneous duplicate recognition commands once and rejects a second active allocation",async()=>{const f=await fixture(),admission=await admit(f),input=command(admission),results=await Promise.all([recognizeServiceAllocation(f.ctx,input,{db}),recognizeServiceAllocation(f.ctx,input,{db})]);expect(new Set(results.map(row=>row.transactionId)).size).toBe(1);expect(results.map(row=>row.idempotent).sort()).toEqual([false,true]);await expect(recognizeServiceAllocation(f.ctx,{...input,idempotencyKey:randomUUID(),expectedPostingVersion:1},{db})).rejects.toBeInstanceOf(ServiceAllocationSourceChangedError);await withTenant(db,f.org,async tx=>expect(await tx.serviceAllocationPosting.count()).toBe(1));});
 it("appends an exact opposite, preserves original journals and admits a new reviewed allocation only after reversal",async()=>{
  const f=await fixture(),admission=await admit(f),first=await recognizeServiceAllocation(f.ctx,command(admission),{db}),before=await financial(f),input={postingId:first.postingId,expectedPostingVersion:1,idempotencyKey:randomUUID(),reason:"Append the exact opposite of the original service allocation"},opposite=await reverseServiceAllocation(f.ctx,input,{db});expect(await reverseServiceAllocation(f.ctx,input,{db})).toEqual({...opposite,idempotent:true});
  await withTenant(db,f.org,async tx=>{const original=await new ServiceAllocationPostingRepository(tx,f.org).posting(first.postingId),reversed=await new ServiceAllocationPostingRepository(tx,f.org).posting(opposite.postingId);expect(reversed?.transaction.reversesTransactionId).toBe(first.transactionId);expect(reversed?.reversesPostingId).toBe(first.postingId);for(const posting of original!.transaction.postings)expect(reversed!.transaction.postings).toEqual(expect.arrayContaining([expect.objectContaining({ledgerAccountId:posting.ledgerAccountId,side:posting.side==="DEBIT"?"CREDIT":"DEBIT",amount:posting.amount,currency:posting.currency,bucket:posting.bucket,dimensions:posting.dimensions})]));expect(await new ServiceAllocationPostingRepository(tx,f.org).activeRecognition(admission.sourceId)).toBeNull();});await originalRows(f,before);const again=await recognizeServiceAllocation(f.ctx,command(admission,2),{db});expect(again).toMatchObject({version:3,idempotent:false});
 });
 it("retains the admitted original owner and proportions after current ownership and configuration change",async()=>{
  const f=await fixture(),admission=await admit(f),original=await withTenant(db,f.org,tx=>new ServiceAllocationRepository(tx,f.org).admission(admission.admissionId));await withTenant(db,f.org,async tx=>{const owner=await tx.owner.create({data:{organizationId:f.org,displayName:"A later owner must not receive historical service earnings"}});await tx.propertyOwner.updateMany({where:{propertyId:f.property.id},data:{archivedAt:new Date()}});await tx.propertyOwner.create({data:{organizationId:f.org,propertyId:f.property.id,ownerId:owner.id}});await new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.service_allocation",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),value:{...fixtures.policy,services:[{...fixtures.policy.services[0],components:[{...fixtures.policy.services[0].components[0],basis_points:1000},fixtures.policy.services[0].components[1]]}]},createdBy:f.account.id,reason:"Actual later ownership and service policy correction"});});const posted=await recognizeServiceAllocation(f.ctx,command(admission),{db});await withTenant(db,f.org,async tx=>{const row=await new ServiceAllocationPostingRepository(tx,f.org).posting(posted.postingId),ownerPosting=row!.transaction.postings.find(posting=>posting.bucket==="OWNER_SERVICES")!;expect(ownerPosting.amount.toFixed(2)).toBe("0.04");const snapshot=original!.snapshot as {owners:Array<{ownerId:string}>};expect(ownerPosting.dimensions).toMatchObject({owner_id:snapshot.owners[0].ownerId});});
 });
 it("rolls back the actual journal, source acknowledgement and audit after final independent salary-source revocation",async()=>{
  const f=await fixture(),admission=await admit(f),before=await financial(f),original=auditWriter.writeAuditEvent,spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{await original(tx,event);if(event.action==="service_allocation.recognized")await withTenant(db,f.org,other=>other.rolePermission.deleteMany({where:{organizationId:f.org,roleId:f.role.id,permission:{key:"staff_compensation:view"}}}));});try{await expect(recognizeServiceAllocation(f.ctx,command(admission),{db})).rejects.toBeInstanceOf(ServiceAllocationAccessError);}finally{spy.mockRestore();}expect(await financial(f)).toEqual(before);await withTenant(db,f.org,async tx=>{expect(await tx.serviceAllocationPosting.count()).toBe(0);expect(await tx.auditLog.count({where:{action:"service_allocation.recognized"}})).toBe(0);});
 });
 it("binds native provider liability once, combines private provider revenue, and fences native claim reversal until the service opposite exists",async()=>{
  const f=await fixture(),provider=await fixtures.supplierProvider(f),ctx=provider.ctx,binding=await changeServiceProviderBinding(ctx,provider.command,{db}),admission=await admit({...f,ctx},[{componentKey:"provider",bindingId:binding.bindingId}]),before=await financial(f),posted=await recognizeServiceAllocation(ctx,command(admission),{db});
  await withTenant(db,f.org,async tx=>{const row=await new ServiceAllocationPostingRepository(tx,f.org).posting(posted.postingId),company=row!.transaction.postings.filter(posting=>posting.bucket==="ALVILLAS_SERVICE_REVENUE");expect(company).toHaveLength(1);expect(company[0].amount.toFixed(2)).toBe("0.05");expect(JSON.stringify(row!.transaction.postings)).not.toContain(provider.costId);expect(JSON.stringify(row!.transaction.postings)).not.toContain(provider.supplier.id);const all=await tx.posting.findMany({where:{organizationId:f.org},include:{ledgerAccount:true}}),net=all.filter(posting=>posting.ledgerAccount.accountType==="ALVILLAS_OWN").reduce((total,posting)=>posting.side==="CREDIT"?total.add(Money.of(posting.amount.toFixed(2),posting.currency)):total.subtract(Money.of(posting.amount.toFixed(2),posting.currency)),Money.zero("MAD"));expect(net.toJSON()).toEqual({amount:"0.02",currency:"MAD"});});await originalRows(f,before);
  const invoice=await getSupplierInvoice(ctx,provider.invoice.id,{}, {db}),voidInput={id:provider.invoice.id,expectedVersion:invoice.version,idempotencyKey:randomUUID(),reason:"Reverse the original native supplier cost after its service allocation"};await expect(voidSupplierInvoiceClaim(ctx,voidInput,{db})).rejects.toThrow(/active service allocation/u);await expect(changeServiceProviderBinding(ctx,{...provider.command,operation:"RELEASE",expectedVersion:1,idempotencyKey:randomUUID(),reason:"Cannot release an original provider while its service allocation is active"},{db})).rejects.toThrow(/original service allocation/u);await reverseServiceAllocation(ctx,{postingId:posted.postingId,expectedPostingVersion:1,idempotencyKey:randomUUID(),reason:"Reverse service allocation before correcting original provider cost"},{db});await expect(voidSupplierInvoiceClaim(ctx,voidInput,{db})).resolves.toMatchObject({id:provider.invoice.id,idempotent:false});await originalRows(f,before);
 });
});
