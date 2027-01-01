import { PerformanceReportRepository } from "@/modules/finance/infrastructure/performance-report-repository";
import { getEmployeeCompensationPaymentWorkspace } from "@/modules/finance/application/employee-compensation-payment-workspace";
import { prepareAccountantExport } from "@/modules/finance/application/accountant-export-service";
import { accountantExportFixtureAuthority } from "./support/accountant-export";
import { getEmployeeCompensationCostWorkspace } from "@/modules/finance/application/employee-compensation-cost-workspace";
import { postEmployeeCompensationSettlement,voidEmployeeCompensationSettlement,recoverEmployeeCompensationSettlement } from "@/modules/finance/application/employee-compensation-settlement";
import { EmployeePayableRepository } from "@/modules/finance/infrastructure/employee-payable-repository";
import { TeamRepository } from "@/modules/identity/infrastructure/team-repository";
import { linkTeamWallet } from "@/modules/identity/application/team-service";
import { postFinancialTransfer } from "@/modules/finance/application/financial-transfer-service";
import { getEmployeeCompensationClaimWorkspace,getEmployeeCompensationClaimDetail } from "@/modules/finance/application/employee-compensation-claim-workspace";
import { EmployeeCompensationRecognitionRequestRepository } from "@/modules/finance/infrastructure/employee-compensation-recognition-request-repository";
import { recognizeEmployeeCompensation } from "@/modules/finance/application/employee-compensation-recognition";
import { EmployeeCompensationRecognitionRepository } from "@/modules/finance/infrastructure/employee-compensation-recognition-repository";
import { requestEmployeeCompensationRecognition,executeEmployeeCompensationRecognitionReference,getEmployeeCompensationRecognitionRequest,recoverEmployeeCompensationRecognitionRequest,failEmployeeCompensationRecognitionReference,employeeCompensationRecognitionRequested } from "@/modules/finance/application/employee-compensation-recognition-requests";
import { closeAccountingPeriod } from "@/modules/finance/application/accounting-period-service";
import { AccountingPeriodClosedError } from "@/modules/finance/domain/accounting-period";
import { calendarDateStart } from "@/platform/time/calendar";
import { getOwnerLedger } from "@/modules/finance/application/owner-ledger-service";
import { getEmployeeCompensationCostDetail } from "@/modules/finance/application/employee-compensation-cost-detail";
import { recoverEmployeeCompensationSubmissionRequest } from "@/modules/finance/application/employee-compensation-submission-requests";
import { randomUUID } from "node:crypto";
import * as auditWriter from "@/platform/audit/audit-writer";
import { z } from "zod";
import { execFileSync } from "node:child_process";
import { mkdirSync,writeFileSync } from "node:fs";
import { PrismaClient,type Prisma } from "@prisma/client";
import { afterAll,beforeAll,describe,expect,it,vi } from "vitest";
import { withTenant } from "@/platform/db/tenant";
import { Money } from "@/platform/money/money";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { EmployeeCompensationRunRepository } from "@/modules/finance/infrastructure/employee-compensation-run-repository";
import { FinanceRepository } from "@/modules/finance/infrastructure/finance-repository";
import { createEmployeeCompensationRun,getEmployeeCompensationRun,cancelEmployeeCompensationRun } from "@/modules/finance/application/employee-compensation-run-service";
import { EmployeeCompensationRunAccessError,EmployeeCompensationRunConflictError,EmployeeCompensationRunPolicyError } from "@/modules/finance/domain/employee-compensation-run";
import { listAuditHistory } from "@/modules/audit/application/audit-service";
import { writeAuditEvent } from "@/platform/audit/audit-writer";
import { maskedValue } from "@/platform/authz/present";
import { assignTeamRole } from "@/modules/identity/application/team-service";
import { saveTeamCompensation } from "@/modules/identity/application/team-service";
import { offboardTeamMember } from "@/modules/identity/application/team-service";
import { decryptSecret } from "@/platform/auth/secret-encryption";
import { getEmployeeCompensationRunEditor,listEmployeeCompensationWork } from "@/modules/finance/application/employee-compensation-picker";
import { EmployeeCompensationPickerRepository } from "@/modules/finance/infrastructure/employee-compensation-picker-repository";
import { recoverEmployeeCompensationRun } from "@/modules/finance/application/employee-compensation-run-recovery";
import { submitEmployeeCompensation,withdrawEmployeeCompensation,getEmployeeCompensationSubmission } from "@/modules/finance/application/employee-compensation-submission";
import { EmployeeCompensationClaimRepository } from "@/modules/finance/infrastructure/employee-compensation-claim-repository";
import { originalPrototypeMethod } from "./support/original-prototype-method";
import { getApproval,decideApproval } from "@/platform/approvals/approval-service";
import { ApprovalAccessError,ApprovalConflictError } from "@/platform/approvals/approval";
import { authContextForAccount } from "@/platform/authz/account-context";
import { requestEmployeeCompensationSubmission,executeEmployeeCompensationSubmissionReference,getEmployeeCompensationSubmissionRequest,failEmployeeCompensationSubmissionReference,employeeCompensationSubmissionRequested } from "@/modules/finance/application/employee-compensation-submission-requests";
import { provisionIntegrationRole } from "./support/database-role";
import { transactionQueryMeter } from "./support/transaction-query-meter";
import { employeeCompensationFixtures } from "./support/employee-compensation";
import { getEmployeeCompensationRunDetail } from "@/modules/finance/application/employee-compensation-run-detail";
import { listEmployeeCompensationRuns } from "@/modules/finance/application/employee-compensation-run-list";
import { prepareEmployeeCompensationClaimPolicy } from "@/modules/finance/application/employee-compensation-claim-policy";
import { EmployeeCompensationClaimSourceError } from "@/modules/finance/domain/employee-compensation-claim";
import { getEmployeeCompensationNotice } from "@/modules/finance/application/employee-compensation-notice";
import { NotificationRepository } from "@/platform/notifications/notification-repository";
import { ExpensePolicyUnavailableError } from "@/modules/finance/application/expense-submission-policy";
import { ownNotificationContext } from "@/platform/notifications/notification";
import { getNotificationPage,openNotification } from "@/platform/notifications/notification-service";
import { commandVarianceWorkflow, readVarianceWorkflow } from "@/modules/finance/application/variance-workflow-service";
import { authorizeVarianceSource } from "@/platform/reconciliation/variance-source-authority";
import { readVarianceCenter } from "@/modules/finance/application/variance-center-service";

const url=process.env.TEST_DATABASE_URL;let admin:PrismaClient,db:PrismaClient;
const fixtures=employeeCompensationFixtures(()=>db,()=>admin);
async function fixture(method:"SELF"|"OFFLINE_SYNC"|"PROXY"="SELF",noLogin=false){
  const f=await fixtures.completedFixture(method,noLogin);
  const actor=await fixtures.reader(f,{permissions:["employee_payable:view","employee_payable:create","employee_payable:void","employee_payable:export","audit_log:view","audit_log:export"]});
  const policy=await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"staff.compensation_runs",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),
    value:{earning_date:"RECORDED_COMPLETION",timezone:"UTC",max_period_days:31},reason:"Actual configured compensation run calendar"}));
  const task=await withTenant(db,f.org,tx=>tx.operationTask.findUniqueOrThrow({where:{id:f.taskId}})),on=task.completedAt!.toISOString().slice(0,10);
  return{...f,ctx:{...actor.ctx,personId:f.person.id},runGrant:actor.grant,policy,input:{fromOn:on,toOn:on,currency:"MAD",purpose:"Actual completed work compensation run",reason:"Retain original completed work and contractual amounts",
    idempotencyKey:randomUUID(),jobs:[{taskId:f.taskId,assignmentId:f.contract.id,confirmedAssignment:true as const}]}};
}
async function facts(org:string){return withTenant(db,org,async tx=>({runs:await tx.employeeCompensationRun.count(),lines:await tx.employeeCompensationRunLine.count(),cancellations:await tx.employeeCompensationRunCancellation.count(),
  createdAudits:await tx.auditLog.count({where:{action:"finance.employee_compensation_run.created"}}),cancelAudits:await tx.auditLog.count({where:{action:"finance.employee_compensation_run.cancelled"}}),
  outbox:await tx.outboxEvent.count({where:{type:{in:["EmployeeCompensationRunCreated","EmployeeCompensationRunCancelled"]}}}),journals:await tx.financialTransaction.count(),postings:await tx.posting.count()}));}
async function sourceRows(org:string,runId:string){return withTenant(db,org,async tx=>({run:await tx.employeeCompensationRun.findUniqueOrThrow({where:{id:runId}}),
  lines:await tx.employeeCompensationRunLine.findMany({where:{runId},orderBy:{id:"asc"}})}));}
async function claimFixture(method:"SELF"|"OFFLINE_SYNC"|"PROXY"="SELF",noLogin=false){
  const f=await fixture(method,noLogin),run=await createEmployeeCompensationRun(f.ctx,f.input,{db});
  await fixtures.reader(f,{permissions:["employee_payable:edit"]});
  const financial=await fixtures.reader(f,{permissions:["financial_transaction:view","expense:view","expense:approve","expense:reject"]});
  const costOwner=await withTenant(db,f.org,async tx=>{
    const owner=await tx.owner.create({data:{organizationId:f.org,displayName:"Actual completed work property owner"}});
    await tx.propertyOwner.create({data:{organizationId:f.org,propertyId:f.property.id,ownerId:owner.id}});
    const rules=new ConfigRuleRepository(tx,f.org);
    await rules.createVersion({key:"finance.expense_treatment",scopeType:"property",scopeId:f.property.id,effectiveFrom:new Date("2020-01-01"),value:{default_treatment:"ALVILLAS_PAID"},reason:"Explicit configured employer work cost allocation"});
    await rules.createVersion({key:"finance.approval_thresholds",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),value:{thresholds:[]},reason:"Explicit configured initial employee work review"});
    return owner;
  });
  return{...f,run,costOwner,claimActor:financial.ctx,financialGrant:financial.grant,claimInput:{runId:run.id,costOn:run.fromOn,emergency:false,
    costs:run.lines.map(line=>({runLineId:line.id,category:"staff",costCenter:null,note:"Review the original completed work contractual cost"}))}};
}

async function emergencyFixture(){
  const f=await claimFixture(),owners=await withTenant(db,f.org,async tx=>{
    await tx.propertyOwner.updateMany({where:{organizationId:f.org,propertyId:f.property.id},data:{shareBps:5000}});
    const second=await tx.owner.create({data:{organizationId:f.org,displayName:"Independent emergency work cost owner"}});await tx.propertyOwner.create({data:{organizationId:f.org,propertyId:f.property.id,ownerId:second.id,shareBps:5000,isPrimary:false}});
    const rows=[];for(const owner of[f.costOwner,second]){const person=await tx.person.create({data:{organizationId:f.org,displayName:"Actual employee cost notice owner"}}),account=await tx.userAccount.create({data:{organizationId:f.org,personId:person.id,status:"ACTIVE"}});rows.push({owner,person,account});}return rows;
  });
  const readers:Array<(typeof owners)[number]&Awaited<ReturnType<typeof fixtures.reader>>>=[];for(const owner of owners){const reader=await fixtures.reader({...f,person:owner.person,account:owner.account},{scopeType:"owner",scopeId:owner.owner.id,permissions:["expense:view"]});readers.push({...owner,...reader});}
  await withTenant(db,f.org,async tx=>{const rules=new ConfigRuleRepository(tx,f.org);
    await rules.createVersion({key:"finance.expense_treatment",scopeType:"property",scopeId:f.property.id,effectiveFrom:new Date("2020-01-02"),reason:"Explicit actual emergency employee owner allocation",value:{default_treatment:"OWNER_PAID"}});
    await rules.createVersion({key:"finance.approval_thresholds",scopeType:"organization",effectiveFrom:new Date("2020-01-02"),reason:"Explicit actual emergency employee owner notice policy",value:{thresholds:[{key:"actual_employee_emergency_owner",requires_approval_from:["owner"],emergency_bypass_owner:true}],routing:{owner:{people:readers.map(row=>row.person.id),roles:[],assigned:false,channels:["in_app"]}}}});
  });
  return{...f,readers,emergencyInput:{...f.claimInput,emergency:true,idempotencyKey:randomUUID(),reason:"Submit actual emergency completed work with retained owner notice"}};
}

async function recognitionFixture(costOn?:string){
  const f=await claimFixture(),writer=await fixtures.reader(f,{permissions:["employee_payable:pay","financial_transaction:create","financial_transaction:configure","financial_transaction:override"]}),actor=writer.ctx,
    submitted=await submitEmployeeCompensation(actor,{...f.claimInput,...(costOn?{costOn}:{}),idempotencyKey:randomUUID(),reason:"Approve actual completed work for retained earned recognition"},{db}),
    source=await withTenant(db,f.org,tx=>new EmployeeCompensationClaimRepository(tx,f.org).find(submitted.id));if(!source)throw Error("Actual recognition source required");
  return{...f,writer,actor,source,command:{id:source.id,claimId:source.claims[0].id,idempotencyKey:randomUUID(),reason:"Recognize original actual approved employee work costs"}};
}

async function settlementFixture(){
  const f=await recognitionFixture(),writer=await fixtures.reader(f,{permissions:["financial_transaction:pay","financial_transaction:void","wallet:view","wallet:create","wallet:pay","wallet:void"]}),actor={...writer.ctx,personId:f.person.id};
  const recognition=await recognizeEmployeeCompensation(actor,f.command,{db}),funding=await withTenant(db,f.org,tx=>new FinanceRepository(tx,f.org).ensureLedgerAccount({code:"EMPLOYEE_TEST_BANK",name:"Actual employee settlement test bank",accountType:"ASSET_LOCATION",normalSide:"DEBIT"})),paidAt=await withTenant(db,f.org,tx=>new FinanceRepository(tx,f.org).clock());
  return{...f,settlementWriter:writer,actor,recognition,funding,payment:{id:f.source.id,claimId:f.command.claimId,kind:"PAYMENT" as const,fundingAccountId:funding.id,idempotencyKey:randomUUID(),amount:"200.00",currency:"MAD",paidAt:paidAt.toISOString(),reference:"Actual recorded staff payment",currentPeriod:false,reason:"Record actual partial payment against this earned beneficiary claim"}};
}

async function paymentCalendar(f:Awaited<ReturnType<typeof settlementFixture>>,timezone="UTC"){return withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.accounting_periods",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),value:{timezone,allow_early_close:false,max_reopen_seconds:60},reason:"Actual payment workspace configured accounting calendar"}));}

describe("persisted completed-work compensation runs on real PostgreSQL",()=>{
  it("accountant exports distinguish an actual beneficiary wallet offset and its opposite from new cash payment",async()=>{
    const f=await settlementFixture(),actor=await accountantExportFixtureAuthority(db,f,["STAFF_PAYMENTS"]);
    await linkTeamWallet({...f.actor,personId:f.person.id},{personId:f.performer.id,accountName:"Actual accountant export beneficiary wallet",reason:"Link actual beneficiary wallet before original native offset"},{db});
    const wallet=await withTenant(db,f.org,tx=>new TeamRepository(tx,f.org).wallet(f.performer.id));if(!wallet)throw Error("Original beneficiary wallet required");
    await postFinancialTransfer(f.actor,{fromAccountId:f.funding.id,toAccountId:wallet.ledgerAccountId,kind:"ADVANCE",amount:"0.07",currency:"MAD",purpose:"Actual accountant export wallet advance",reason:"Fund actual beneficiary wallet before exact seven-cent offset",idempotencyKey:randomUUID()},{db});
    const paid=await postEmployeeCompensationSettlement(f.actor,{...f.payment,kind:"WALLET_OFFSET",fundingAccountId:wallet.ledgerAccountId,amount:"0.03"},{db});
    await voidEmployeeCompensationSettlement(f.actor,{id:f.source.id,claimId:f.command.claimId,paymentId:paid.paymentId,reason:"Retain exact original and opposite beneficiary wallet offset history"},{db});
    const report=await prepareAccountantExport(actor,{kind:"STAFF_PAYMENTS",format:"CSV",locale:"ar",fromOn:"2020-01-01",toOn:"2040-01-01",currency:"MAD",reason:"Keep actual wallet settlement distinct from new cash payment"},document=>document,{db});
    expect(report.rows).toHaveLength(4);expect(report.rows.filter(row=>row.cells.recordType?.value==="STAFF_WALLET_OFFSET")).toHaveLength(2);expect(report.rows.filter(row=>row.cells.recordType?.value==="STAFF_WALLET_OFFSET_REVERSAL")).toHaveLength(2);
    expect(report.rows.every(row=>row.cells.amount?.value==="0.03")).toBe(true);expect(new Set(report.rows.map(row=>row.cells.accountType?.value))).toEqual(new Set(["STAFF_WALLET","CLAIM_OWNERSHIP"]));
    expect(await withTenant(db,f.org,tx=>new TeamRepository(tx,f.org).wallet(f.performer.id))).toMatchObject({balances:[{amount:"0.07",currency:"MAD"}]});
  });
  it("accountant exports retain original staff payments and their exact opposite without recognizing earned costs again",async()=>{
    const f=await settlementFixture(),actor=await accountantExportFixtureAuthority(db,f,["STAFF_PAYMENTS"]),payment=await postEmployeeCompensationSettlement(f.actor,{...f.payment,amount:"0.07"},{db});
    const input={kind:"STAFF_PAYMENTS",format:"CSV",locale:"fr",fromOn:"2020-01-01",toOn:"2040-01-01",currency:"MAD",reason:"Retain exact actual staff settlement and original earned claim identity"};
    const first=await prepareAccountantExport(actor,input,document=>document,{db});expect(first.rows).toHaveLength(2);expect(first.rows.every(row=>row.cells.counterparty?.value===f.performer.displayName)).toBe(true);
    expect(first.rows.every(row=>row.cells.claimId?.value===f.command.claimId&&row.cells.recognitionId?.value===f.recognition.recognitionId&&row.cells.amount?.value==="0.07"&&row.cells.recordType?.value==="STAFF_PAYMENT")).toBe(true);
    const opposite=await voidEmployeeCompensationSettlement(f.actor,{id:f.source.id,claimId:f.command.claimId,paymentId:payment.paymentId,reason:"Append actual opposite before immutable accountant history export"},{db});
    const before=await withTenant(db,f.org,tx=>tx.$queryRaw`SELECT id::text,xmin::text FROM financial_transaction WHERE organization_id=${f.org}::uuid ORDER BY id`),report=await prepareAccountantExport(actor,input,document=>document,{db});
    expect(report.rows).toHaveLength(4);expect(report.rows.filter(row=>row.cells.recordType?.value==="STAFF_PAYMENT_REVERSAL")).toHaveLength(2);
    expect(report.rows.filter(row=>row.cells.transactionId?.value===opposite.reversalTransactionId).every(row=>row.cells.reversesTransactionId?.value===payment.paymentId&&row.cells.paidAt?.value===f.payment.paidAt)).toBe(true);
    expect(await withTenant(db,f.org,tx=>tx.$queryRaw`SELECT id::text,xmin::text FROM financial_transaction WHERE organization_id=${f.org}::uuid ORDER BY id`)).toEqual(before);
  });
  it("variance center derives the actual original recognized unpaid staff source without another salary or balance row",async()=>{
    const f=await settlementFixture(),page=await readVarianceCenter(f.actor,{provider:"STAFF"},{db,authorizeSource:authorizeVarianceSource});
    expect(page).toMatchObject({next:null,items:[{reference:f.run.purpose,detail:{source:{provider:"STAFF",id:f.command.claimId},facts:{kind:"MONEY",currency:"MAD",expected:"500.25",actual:"0.00",variance:"-500.25"}}}]});
  });
  it("variance workflow derives unpaid earnings and reopens a resolution after an actual partial staff payment",async()=>{
    const f=await settlementFixture();
    const officer=await fixtures.reader(f,{permissions:["employee_payable:reconcile","financial_transaction:reconcile"]}),actor={...officer.ctx,personId:f.person.id};
    const source={provider:"STAFF" as const,id:f.command.claimId},deps={db,authorizeSource:authorizeVarianceSource};
    let current=await readVarianceWorkflow(actor,{source},deps);
    expect(current).toMatchObject({status:"OPEN",facts:{kind:"MONEY",currency:"MAD",expected:"500.25",actual:"0.00",variance:"-500.25"}});
    await commandVarianceWorkflow(actor,{intent:{source,version:current.version,sourceFingerprint:current.sourceFingerprint,operation:"RESOLVE",reason:"Review actual unpaid earned beneficiary liability",action:"Retain unpaid earnings and the authorized collection explanation"},idempotencyKey:randomUUID()},deps);
    expect(await readVarianceWorkflow(actor,{source},deps)).toMatchObject({status:"RESOLVED",version:"1"});
    await postEmployeeCompensationSettlement(f.actor,f.payment,{db});
    current=await readVarianceWorkflow(actor,{source},deps);
    expect(current).toMatchObject({status:"OPEN",version:"1",resolvedBy:null,facts:{expected:"500.25",actual:"200.00",variance:"-300.25"}});
    const denied={...actor,authContext:{...actor.authContext,permissions:new Set([...actor.authContext.permissions].filter(key=>key!=="staff_compensation:view"))}};
    await expect(readVarianceWorkflow(denied,{source},deps)).rejects.toThrow();
    expect(await withTenant(db,f.org,tx=>tx.varianceWorkflowEvent.count())).toBe(1);
  });
  beforeAll(async()=>{
    if(!url||!["localhost","127.0.0.1"].includes(new URL(url).hostname))throw Error("Dedicated local PostgreSQL required");
    execFileSync(process.execPath,["node_modules/prisma/build/index.js","migrate","deploy"],{env:{...process.env,DATABASE_URL:url},stdio:"pipe"});
    admin=new PrismaClient({datasourceUrl:url});await provisionIntegrationRole(admin,"alvillas_ops_tests");
    const scoped=new URL(url);scoped.username="alvillas_ops_tests";scoped.password="alvillas_ops_tests";db=new PrismaClient({datasourceUrl:scoped.toString()});
  });
  afterAll(async()=>{vi.restoreAllMocks();await db?.$disconnect();await admin?.$disconnect();});

  it("retains staff reconciliation for original partial and complete payments and immutable replay history",async()=>{
    const f=await settlementFixture(), sources=await sourceRows(f.org,f.run.id), first=await postEmployeeCompensationSettlement(f.actor,f.payment,{db});
    const retained=()=>withTenant(db,f.org,tx=>tx.$queryRaw<Array<{kind:string;id:string;xmin:string;body:unknown}>>`
      SELECT 'journal' AS kind,id::text,xmin::text,to_jsonb(t) AS body FROM financial_transaction t WHERE organization_id=${f.org}::uuid AND id=${first.paymentId}::uuid
      UNION ALL SELECT 'posting',id::text,xmin::text,to_jsonb(p) FROM posting p WHERE organization_id=${f.org}::uuid AND transaction_id=${first.paymentId}::uuid
      UNION ALL SELECT 'audit',id::text,xmin::text,to_jsonb(a) FROM audit_log a WHERE organization_id=${f.org}::uuid AND resource_id=${first.paymentId}::uuid ORDER BY kind,id`);
    const before=await retained(), second=await postEmployeeCompensationSettlement(f.actor,{...f.payment,idempotencyKey:randomUUID(),amount:"300.25",reason:"Complete the original remaining employee liability without changing its first receipt"},{db});
    expect(await retained()).toEqual(before);expect(await sourceRows(f.org,f.run.id)).toEqual(sources);
    await withTenant(db,f.org,async tx=>{
      const audits=await tx.auditLog.findMany({where:{action:"finance.employee_settlement.reconciled",resourceId:{in:[first.paymentId,second.paymentId]}}});expect(audits).toHaveLength(2);
      expect(audits.find(audit=>audit.resourceId===first.paymentId)?.after).toMatchObject({reconciliation:{provider:"STAFF",sourceType:"EMPLOYEE_CLAIM",sourceId:f.payment.claimId,state:"OPEN_VARIANCE",
        plan:{unit:"MONEY:MAD",expected:"500.25",actual:"200.00",variance:"-300.25",reason:f.payment.reason,varianceAction:`STAFF_SETTLEMENT:${first.paymentId}`}}});
      expect(audits.find(audit=>audit.resourceId===second.paymentId)?.after).toMatchObject({reconciliation:{state:"MATCHED",plan:{expected:"500.25",actual:"500.25",variance:"0.00",varianceAction:null}}});
      expect((await new EmployeePayableRepository(tx,f.org).outstanding({claimId:f.payment.claimId,personId:f.person.id,currency:"MAD"})).toJSON().amount).toBe("0.00");
    });
    expect(await postEmployeeCompensationSettlement(f.actor,f.payment,{db})).toEqual({...first,idempotent:true});expect(await retained()).toEqual(before);
  });
  it("retains both actual opposite staff postings and original receipt audit when a payment is reversed",async()=>{
    const f=await settlementFixture(), first=await postEmployeeCompensationSettlement(f.actor,f.payment,{db});
    const original=await withTenant(db,f.org,tx=>tx.auditLog.findFirstOrThrow({where:{action:"finance.employee_settlement.posted",resourceId:first.paymentId}}));
    const reason="Restore the original employee liability through its exact native opposite", reversed=await voidEmployeeCompensationSettlement(f.actor,{id:f.source.id,claimId:f.payment.claimId,paymentId:first.paymentId,reason},{db});
    await withTenant(db,f.org,async tx=>{
      expect(await tx.auditLog.findUniqueOrThrow({where:{id:original.id}})).toEqual(original);
      const audit=await tx.auditLog.findFirstOrThrow({where:{action:"finance.employee_settlement.reconciled",resourceId:reversed.reversalTransactionId}});
      expect(audit.after).toMatchObject({reconciliation:{provider:"STAFF",sourceId:f.payment.claimId,state:"OPEN_VARIANCE",plan:{expected:"500.25",actual:"0.00",variance:"-500.25",reason,
        varianceAction:`STAFF_SETTLEMENT:${reversed.reversalTransactionId}`,evidence:[]}}});
      const posted=await tx.posting.findMany({where:{transactionId:{in:[first.paymentId,reversed.reversalTransactionId]},ledgerAccount:{code:"EMPLOYEE_PAYABLE"}}});expect(posted).toHaveLength(2);
      expect(z.object({reconciliation:z.object({plan:z.object({allocations:z.object({actual:z.array(z.object({sourceKey:z.string(),original:z.string(),allocatedBefore:z.string(),amount:z.string()}))})})})}).parse(audit.after).reconciliation.plan.allocations.actual)
        .toEqual(expect.arrayContaining(posted.map(posting=>({sourceKey:posting.id,original:posting.side==="DEBIT"?"200.00":"-200.00",allocatedBefore:"0.00",amount:"200.00"}))));
    });
  });
  it("rolls back staff payment, postings and audit when original-source reconciliation disagrees with derived liability",async()=>{
    const f=await settlementFixture(),before=await facts(f.org),sources=await sourceRows(f.org,f.run.id),original=Reflect.get(EmployeePayableRepository.prototype,"outstanding");let calls=0;
    const spy=vi.spyOn(EmployeePayableRepository.prototype,"outstanding").mockImplementation(async function(this:EmployeePayableRepository,input){const value=await original.call(this,input);calls++;return calls===2?value.add(Money.of("0.01",input.currency)):value;});
    try{await expect(postEmployeeCompensationSettlement(f.actor,f.payment,{db})).rejects.toThrow("reconciliation_source_unavailable");expect(calls).toBeGreaterThanOrEqual(2);}finally{spy.mockRestore();}
    expect(await facts(f.org)).toEqual(before);expect(await sourceRows(f.org,f.run.id)).toEqual(sources);
    await withTenant(db,f.org,async tx=>{expect(await tx.auditLog.count({where:{action:"finance.employee_settlement.posted"}})).toBe(0);expect(await tx.financialTransaction.count({where:{idempotencyKey:`employee-settlement:${f.payment.idempotencyKey}`}})).toBe(0);});
  });

  it("rolls back sealed staff journals and original receipts when the linked reconciliation audit fails",async()=>{
    const f=await settlementFixture(),before=await facts(f.org),auditCount=await withTenant(db,f.org,tx=>tx.auditLog.count()),original=Reflect.get(auditWriter,"writeAuditEvent");let intercepted=false;
    const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(...args)=>{if(args[1].action==="finance.employee_settlement.reconciled"){intercepted=true;throw new Error("Actual linked staff reconciliation audit unavailable");}return original(...args);});
    try{await expect(postEmployeeCompensationSettlement(f.actor,f.payment,{db})).rejects.toThrow("Actual linked staff reconciliation audit unavailable");expect(intercepted).toBe(true);}finally{spy.mockRestore();}
    expect(await facts(f.org)).toEqual(before);expect(await withTenant(db,f.org,tx=>tx.auditLog.count())).toBe(auditCount);
    await withTenant(db,f.org,async tx=>{expect(await tx.financialTransaction.count({where:{idempotencyKey:`employee-settlement:${f.payment.idempotencyKey}`}})).toBe(0);expect(await tx.auditLog.count({where:{action:"finance.employee_settlement.reconciled"}})).toBe(0);});
  });

  it("payment workspace derives an unchanged earned liability before showing independently authorized funding",async()=>{
    const f=await settlementFixture();await paymentCalendar(f);const before=await facts(f.org),original=await sourceRows(f.org,f.run.id),read=await getEmployeeCompensationPaymentWorkspace(f.actor,{id:f.source.id,claimId:f.command.claimId,amount:"200.00"},{db});
    expect(read).toMatchObject({earned:{amount:"500.25",currency:"MAD"},outstanding:{amount:"500.25",currency:"MAD"},canPrepare:true,blocked:null,preview:{amount:"200.00",canPay:true,error:null},payments:[]});expect(read.accounts.some(row=>row.id===f.funding.id)).toBe(true);expect(read.personName).toBeNull();expect(await facts(f.org)).toEqual(before);expect(await sourceRows(f.org,f.run.id)).toEqual(original);expect(JSON.stringify(read)).not.toMatch(/authorizationCap|policySnapshot|sourceSnapshot|idempotencyKey/u);
  });

  it("payment workspace retains review without payment authority and denies every missing independent source view",async()=>{
    const f=await settlementFixture();await paymentCalendar(f);const input={id:f.source.id,claimId:f.command.claimId},restricted=(permission:string)=>({...f.actor,authContext:{...f.actor.authContext,permissions:new Set([...f.actor.authContext.permissions].filter(key=>key!==permission))}});
    expect(await getEmployeeCompensationPaymentWorkspace(restricted("employee_payable:pay"),input,{db})).toMatchObject({canPrepare:false,blocked:"posting_forbidden",accounts:[]});
    for(const key of["employee_payable:view","staff_compensation:view","expense:view","financial_transaction:view"])await expect(getEmployeeCompensationPaymentWorkspace(restricted(key),input,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    const foreign=await settlementFixture();await expect(getEmployeeCompensationPaymentWorkspace(foreign.actor,input,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);await expect(getEmployeeCompensationPaymentWorkspace(f.actor,{...input,claimId:foreign.command.claimId},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
  });

  it("payment workspace excludes the beneficiary wallet from payments and requires an actual sufficient advance for offsets",async()=>{
    const f=await settlementFixture();await paymentCalendar(f);await linkTeamWallet(f.actor,{personId:f.performer.id,accountName:"Actual payment workspace beneficiary wallet",reason:"Link real beneficiary wallet before reviewing advance settlement"},{db});const wallet=await withTenant(db,f.org,tx=>new TeamRepository(tx,f.org).wallet(f.performer.id));if(!wallet)throw Error("Actual beneficiary wallet required");const input={id:f.source.id,claimId:f.command.claimId,amount:"100.00"};
    expect((await getEmployeeCompensationPaymentWorkspace(f.actor,input,{db})).accounts.some(row=>row.id===wallet.ledgerAccountId)).toBe(false);expect(await getEmployeeCompensationPaymentWorkspace(f.actor,{...input,kind:"WALLET_OFFSET"},{db})).toMatchObject({accounts:[],walletAvailable:{amount:"0.00"},preview:{canPay:false,error:"wallet_unavailable"}});
    await postFinancialTransfer(f.actor,{fromAccountId:f.funding.id,toAccountId:wallet.ledgerAccountId,kind:"ADVANCE",amount:"150.00",currency:"MAD",purpose:"Actual workspace employee advance",reason:"Record real advance before reviewing employee wallet offset",idempotencyKey:randomUUID()},{db});
    expect(await getEmployeeCompensationPaymentWorkspace(f.actor,{...input,kind:"WALLET_OFFSET"},{db})).toMatchObject({accounts:[{id:wallet.ledgerAccountId}],walletAvailable:{amount:"150.00"},preview:{canPay:true,error:null}});
    const denied={...f.actor,authContext:{...f.actor.authContext,permissions:new Set([...f.actor.authContext.permissions].filter(key=>key!=="wallet:view"))}};expect(await getEmployeeCompensationPaymentWorkspace(denied,{...input,kind:"WALLET_OFFSET"},{db})).toMatchObject({accounts:[],walletAvailable:null,preview:{canPay:false}});
  });

  it("payment workspace shows actual immutable payments and opposite journals with a claim-bound history cursor",async()=>{
    const f=await settlementFixture();await paymentCalendar(f);const paid=await postEmployeeCompensationSettlement(f.actor,f.payment,{db}),input={id:f.source.id,claimId:f.command.claimId};
    expect(await getEmployeeCompensationPaymentWorkspace(f.actor,input,{db})).toMatchObject({outstanding:{amount:"300.25"},payments:[{id:paid.paymentId,kind:"PAYMENT",amount:{amount:"200.00"},reversal:null,canVoid:true}]});expect((await getEmployeeCompensationPaymentWorkspace(f.actor,{...input,before:paid.paymentId},{db})).payments).toEqual([]);await expect(getEmployeeCompensationPaymentWorkspace(f.actor,{...input,before:randomUUID()},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    const reversed=await voidEmployeeCompensationSettlement(f.actor,{...input,paymentId:paid.paymentId,reason:"Reverse actual workspace payment with immutable original history"},{db});expect(await getEmployeeCompensationPaymentWorkspace(f.actor,input,{db})).toMatchObject({outstanding:{amount:"500.25"},payments:[{id:paid.paymentId,canVoid:false,reversal:{id:reversed.reversalTransactionId}}]});
  });

  it("payment workspace validates gaps and repeated local times using the current configured calendar",async()=>{
    const f=await settlementFixture();await paymentCalendar(f,"America/New_York");const input={id:f.source.id,claimId:f.command.claimId,amount:"100.00"};
    expect(await getEmployeeCompensationPaymentWorkspace(f.actor,{...input,paidLocal:"2026-03-08T02:30:00"},{db})).toMatchObject({preview:{canPay:false,error:"clock",paidAt:null}});expect(await getEmployeeCompensationPaymentWorkspace(f.actor,{...input,paidLocal:"2025-11-02T01:30:00"},{db})).toMatchObject({preview:{canPay:false,error:"clock"}});
    const earlier=await getEmployeeCompensationPaymentWorkspace(f.actor,{...input,paidLocal:"2025-11-02T01:30:00",occurrence:"earlier"},{db}),later=await getEmployeeCompensationPaymentWorkspace(f.actor,{...input,paidLocal:"2025-11-02T01:30:00",occurrence:"later"},{db});expect(earlier.preview.paidAt).toBe("2025-11-02T05:30:00.000Z");expect(later.preview.paidAt).toBe("2025-11-02T06:30:00.000Z");
  });

  it("payment workspace rejects a stale calendar before new posting while preserving an exact acknowledged retry",async()=>{
    const f=await settlementFixture(),calendar=await paymentCalendar(f),input={id:f.source.id,claimId:f.command.claimId,amount:"200.00"},read=await getEmployeeCompensationPaymentWorkspace(f.actor,input,{db});const deps={db,calendar:{id:calendar.id,version:calendar.version,local:read.preview.paidLocal!,occurrence:"reject" as const}},command={...f.payment,paidAt:read.preview.paidAt!};
    const paid=await postEmployeeCompensationSettlement(f.actor,command,deps);await paymentCalendar(f,"Africa/Casablanca");const before=await facts(f.org);expect(await postEmployeeCompensationSettlement(f.actor,command,deps)).toEqual({...paid,idempotent:true});await expect(postEmployeeCompensationSettlement(f.actor,{...command,idempotencyKey:randomUUID()},deps)).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);expect(await facts(f.org)).toEqual(before);
  });

  it("payment workspace previews a closed paid date only with current independent adjustment permission",async()=>{
    const f=await settlementFixture();await paymentCalendar(f);const now=new Date(),on=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-1,15)).toISOString().slice(0,10);await closeAccountingPeriod(f.actor,{month:on.slice(0,7),expectedVersion:0,idempotencyKey:randomUUID(),reason:"Close original payment month before actual workspace review"},{db});const input={id:f.source.id,claimId:f.command.claimId,amount:"100.00",paidLocal:on+"T12:00:00"};
    expect(await getEmployeeCompensationPaymentWorkspace(f.actor,input,{db})).toMatchObject({preview:{closed:true,canAdjust:true,canPay:true}});const restricted={...f.actor,authContext:{...f.actor.authContext,permissions:new Set([...f.actor.authContext.permissions].filter(key=>key!=="financial_transaction:override"))}};expect(await getEmployeeCompensationPaymentWorkspace(restricted,input,{db})).toMatchObject({preview:{closed:true,canAdjust:false,canPay:false,error:"forbidden"}});
  });

  it("payment workspace rechecks final stored grants and clears an intervening unauthorized read audit",async()=>{
    const f=await settlementFixture();await paymentCalendar(f);const original=Object.getOwnPropertyDescriptor(EmployeePayableRepository.prototype,"outstanding")!.value as EmployeePayableRepository["outstanding"],before=await facts(f.org),spy=vi.spyOn(EmployeePayableRepository.prototype,"outstanding").mockImplementation(async function(this:EmployeePayableRepository,input){const value=await original.call(this,input);await withTenant(db,f.org,async tx=>tx.roleAssignment.update({where:{id:f.settlementWriter.grant.id},data:{validTo:await new FinanceRepository(tx,f.org).clock()}}));return value;});
    try{await expect(getEmployeeCompensationPaymentWorkspace(f.actor,{id:f.source.id,claimId:f.command.claimId,amount:"200.00"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);}finally{spy.mockRestore();}expect(await facts(f.org)).toEqual(before);
  });

  it("employee settlement records a partial actual payment once and preserves the original earned costs",async()=>{
    const f=await settlementFixture(),before=await facts(f.org),original=await withTenant(db,f.org,tx=>tx.employeeCompensationRecognitionLine.findMany({where:{recognitionId:f.recognition.recognitionId},orderBy:{id:"asc"},include:{transaction:{include:{postings:{orderBy:{id:"asc"}}}}}}));
    expect(await recoverEmployeeCompensationSettlement(f.actor,{id:f.source.id,claimId:f.command.claimId,key:f.payment.idempotencyKey},{db})).toEqual({payment:null});
    const paid=await postEmployeeCompensationSettlement(f.actor,f.payment,{db});expect(paid.idempotent).toBe(false);expect(await postEmployeeCompensationSettlement(f.actor,f.payment,{db})).toEqual({...paid,idempotent:true});
    expect(await recoverEmployeeCompensationSettlement(f.actor,{id:f.source.id,claimId:f.command.claimId,key:f.payment.idempotencyKey},{db})).toEqual({payment:{...paid,idempotent:true}});
    const journal=await withTenant(db,f.org,tx=>tx.financialTransaction.findUniqueOrThrow({where:{id:paid.paymentId},include:{postings:{include:{ledgerAccount:true}}}}));expect(journal.postings.map(row=>[row.side,row.amount.toFixed(2),row.ledgerAccount.code]).sort()).toEqual([["CREDIT","200.00","EMPLOYEE_TEST_BANK"],["DEBIT","200.00","EMPLOYEE_PAYABLE"]]);
    expect((await withTenant(db,f.org,tx=>new EmployeePayableRepository(tx,f.org).outstanding({claimId:f.command.claimId,personId:f.performer.id,currency:"MAD"}))).toJSON().amount).toBe("300.25");
    expect(await withTenant(db,f.org,tx=>tx.employeeCompensationRecognitionLine.findMany({where:{recognitionId:f.recognition.recognitionId},orderBy:{id:"asc"},include:{transaction:{include:{postings:{orderBy:{id:"asc"}}}}}}))).toEqual(original);expect(await facts(f.org)).toMatchObject({journals:before.journals+1,postings:before.postings+2});
    await expect(postEmployeeCompensationSettlement(f.actor,{...f.payment,reason:"Changed original partial staff payment reason"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
  });

  it("employee settlement refuses overpayment, substituted sources and changed currency before writing money",async()=>{
    const f=await settlementFixture(),before=await facts(f.org),foreign=await settlementFixture();
    await expect(postEmployeeCompensationSettlement(f.actor,{...f.payment,amount:"500.26"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
    await expect(postEmployeeCompensationSettlement(f.actor,{...f.payment,currency:"EUR"},{db})).rejects.toBeInstanceOf(ExpensePolicyUnavailableError);
    await expect(postEmployeeCompensationSettlement(f.actor,{...f.payment,claimId:foreign.command.claimId},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    await expect(postEmployeeCompensationSettlement(foreign.actor,f.payment,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);expect(await facts(f.org)).toEqual(before);
  });

  it("employee settlement serializes actual competing payments against one derived outstanding claim",async()=>{
    const f=await settlementFixture(),attempts=await Promise.allSettled([postEmployeeCompensationSettlement(f.actor,{...f.payment,amount:"400.00"},{db}),postEmployeeCompensationSettlement(f.actor,{...f.payment,amount:"400.00",idempotencyKey:randomUUID()},{db})]);
    expect(attempts.filter(value=>value.status==="fulfilled")).toHaveLength(1);expect(attempts.filter(value=>value.status==="rejected")).toHaveLength(1);expect((await withTenant(db,f.org,tx=>new EmployeePayableRepository(tx,f.org).outstanding({claimId:f.command.claimId,personId:f.performer.id,currency:"MAD"}))).toJSON().amount).toBe("100.25");
  });

  it("employee settlement appends an exact attributed reversal and restores the derived liability",async()=>{
    const f=await settlementFixture(),paid=await postEmployeeCompensationSettlement(f.actor,f.payment,{db});
    // PostgreSQL can return the same immutable postings in a different physical order after a reversal.
    const originalPayment=()=>withTenant(db,f.org,tx=>tx.financialTransaction.findUniqueOrThrow({
      where:{id:paid.paymentId},include:{postings:{orderBy:{id:"asc"}}}
    }));
    const before=await originalPayment();
    expect(before.postings).toHaveLength(2);
    const command={id:f.source.id,claimId:f.command.claimId,paymentId:paid.paymentId,reason:"Reverse the actual recorded employee payment with retained history"};
    const reversed=await voidEmployeeCompensationSettlement(f.actor,command,{db});
    expect(reversed.idempotent).toBe(false);
    expect(await voidEmployeeCompensationSettlement(f.actor,command,{db})).toEqual({...reversed,idempotent:true});
    expect(await originalPayment()).toEqual(before);
    expect((await withTenant(db,f.org,tx=>new EmployeePayableRepository(tx,f.org).outstanding({claimId:f.command.claimId,personId:f.performer.id,currency:"MAD"}))).toJSON().amount).toBe("500.25");
    await expect(voidEmployeeCompensationSettlement(f.actor,{...command,reason:"Replace the retained actual reversal reason"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
  });

  it("employee settlement offsets only the beneficiary's actual available wallet after a genuine advance",async()=>{
    const f=await settlementFixture();await linkTeamWallet({...f.actor,personId:f.person.id},{personId:f.performer.id,accountName:"Actual beneficiary advance wallet",reason:"Link actual beneficiary wallet before original advance"},{db});
    const wallet=await withTenant(db,f.org,tx=>new TeamRepository(tx,f.org).wallet(f.performer.id));if(!wallet)throw Error("Actual linked beneficiary wallet required");
    await postFinancialTransfer(f.actor,{fromAccountId:f.funding.id,toAccountId:wallet.ledgerAccountId,kind:"ADVANCE",amount:"150.00",currency:"MAD",purpose:"Actual staff work advance",reason:"Record a genuine advance before explicit employee offset",idempotencyKey:randomUUID()},{db});
    const input={...f.payment,kind:"WALLET_OFFSET",fundingAccountId:wallet.ledgerAccountId,amount:"100.00"},result=await postEmployeeCompensationSettlement(f.actor,input,{db});expect(result.kind).toBe("WALLET_OFFSET");
    expect(await withTenant(db,f.org,tx=>new TeamRepository(tx,f.org).wallet(f.performer.id))).toMatchObject({balances:[{amount:"50.00",currency:"MAD"}]});expect((await withTenant(db,f.org,tx=>new EmployeePayableRepository(tx,f.org).outstanding({claimId:f.command.claimId,personId:f.performer.id,currency:"MAD"}))).toJSON().amount).toBe("400.25");
    await expect(postEmployeeCompensationSettlement(f.actor,{...input,amount:"50.01",idempotencyKey:randomUUID()},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
    await voidEmployeeCompensationSettlement(f.actor,{id:f.source.id,claimId:f.command.claimId,paymentId:result.paymentId,reason:"Reverse actual offset without rewriting wallet or earned history"},{db});expect(await withTenant(db,f.org,tx=>new TeamRepository(tx,f.org).wallet(f.performer.id))).toMatchObject({balances:[{amount:"150.00",currency:"MAD"}]});
  });

  it("employee settlement rejects another person's funded wallet despite otherwise sufficient financial grants",async()=>{
    const f=await settlementFixture();await linkTeamWallet({...f.actor,personId:f.person.id},{personId:f.person.id,accountName:"Actual separate officer wallet",reason:"Link a genuinely different person wallet for isolation checks"},{db});const wallet=await withTenant(db,f.org,tx=>new TeamRepository(tx,f.org).wallet(f.person.id));if(!wallet)throw Error("Actual independent wallet required");
    await postFinancialTransfer(f.actor,{fromAccountId:f.funding.id,toAccountId:wallet.ledgerAccountId,kind:"ADVANCE",amount:"150.00",currency:"MAD",purpose:"Actual other person work advance",reason:"Fund actual separate wallet before rejecting beneficiary substitution",idempotencyKey:randomUUID()},{db});const before=await facts(f.org);
    await expect(postEmployeeCompensationSettlement(f.actor,{...f.payment,kind:"WALLET_OFFSET",fundingAccountId:wallet.ledgerAccountId,amount:"100.00"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);expect(await facts(f.org)).toEqual(before);expect(await withTenant(db,f.org,tx=>new TeamRepository(tx,f.org).wallet(f.person.id))).toMatchObject({balances:[{amount:"150.00",currency:"MAD"}]});
  });

  it("employee settlement serializes different earned claims against the same actual beneficiary wallet",async()=>{
    const f=await settlementFixture(),taskId=await fixtures.completeTask({...f,ctx:{...f.actor,personId:f.person.id}}),run=await createEmployeeCompensationRun(f.actor,{...f.input,idempotencyKey:randomUUID(),jobs:[{taskId,assignmentId:f.contract.id,confirmedAssignment:true}]},{db}),submitted=await submitEmployeeCompensation(f.actor,{...f.claimInput,runId:run.id,idempotencyKey:randomUUID(),reason:"Retain a second independent actual beneficiary claim",costs:run.lines.map(line=>({runLineId:line.id,category:"staff",costCenter:null,note:"Actual second earned claim for shared wallet concurrency"}))},{db}),source=await withTenant(db,f.org,tx=>new EmployeeCompensationClaimRepository(tx,f.org).find(submitted.id));if(!source)throw Error("Actual second earned source required");
    await recognizeEmployeeCompensation(f.actor,{id:source.id,claimId:source.claims[0].id,idempotencyKey:randomUUID(),reason:"Recognize the second actual liability before shared wallet offset"},{db});await linkTeamWallet({...f.actor,personId:f.person.id},{personId:f.performer.id,accountName:"Actual shared beneficiary wallet",reason:"Link one actual wallet for independent earned claims"},{db});const wallet=await withTenant(db,f.org,tx=>new TeamRepository(tx,f.org).wallet(f.performer.id));if(!wallet)throw Error("Actual shared beneficiary wallet required");
    await postFinancialTransfer(f.actor,{fromAccountId:f.funding.id,toAccountId:wallet.ledgerAccountId,kind:"ADVANCE",amount:"150.00",currency:"MAD",purpose:"Actual shared wallet advance",reason:"Fund one real wallet before concurrent different-claim offsets",idempotencyKey:randomUUID()},{db});const offset={...f.payment,kind:"WALLET_OFFSET",fundingAccountId:wallet.ledgerAccountId,amount:"100.00"},attempts=await Promise.allSettled([postEmployeeCompensationSettlement(f.actor,offset,{db}),postEmployeeCompensationSettlement(f.actor,{...offset,id:source.id,claimId:source.claims[0].id,idempotencyKey:randomUUID()},{db})]);
    expect(attempts.filter(result=>result.status==="fulfilled")).toHaveLength(1);expect(attempts.filter(result=>result.status==="rejected")).toHaveLength(1);expect(await withTenant(db,f.org,tx=>new TeamRepository(tx,f.org).wallet(f.performer.id))).toMatchObject({balances:[{amount:"50.00",currency:"MAD"}]});
    const totals=await withTenant(db,f.org,async tx=>{const repository=new EmployeePayableRepository(tx,f.org);return(await repository.outstanding({claimId:f.command.claimId,personId:f.performer.id,currency:"MAD"})).add(await repository.outstanding({claimId:source.claims[0].id,personId:f.performer.id,currency:"MAD"}));});expect(totals.toJSON().amount).toBe("900.50");
  });

  it("employee settlement requires explicit offset mode for the beneficiary's own wallet",async()=>{
    const f=await settlementFixture();await linkTeamWallet({...f.actor,personId:f.person.id},{personId:f.performer.id,accountName:"Actual beneficiary wallet requiring explicit offset",reason:"Link actual beneficiary wallet before payment-kind isolation"},{db});const wallet=await withTenant(db,f.org,tx=>new TeamRepository(tx,f.org).wallet(f.performer.id));if(!wallet)throw Error("Actual beneficiary wallet required");const before=await facts(f.org);
    await expect(postEmployeeCompensationSettlement(f.actor,{...f.payment,kind:"PAYMENT",fundingAccountId:wallet.ledgerAccountId,amount:"100.00"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);expect(await facts(f.org)).toEqual(before);
  });

  it("employee settlement SQL admission rejects own-wallet payment even when the application is bypassed",async()=>{
    const f=await settlementFixture();await linkTeamWallet({...f.actor,personId:f.person.id},{personId:f.performer.id,accountName:"Actual raw-admission beneficiary wallet",reason:"Link an actual beneficiary wallet for SQL mode admission"},{db});const wallet=await withTenant(db,f.org,tx=>new TeamRepository(tx,f.org).wallet(f.performer.id));if(!wallet)throw Error("Actual beneficiary wallet required");const liability=await withTenant(db,f.org,tx=>tx.posting.findFirstOrThrow({where:{transactionId:f.recognition.transactionIds[0],ledgerAccount:{code:"EMPLOYEE_PAYABLE"}}})),before=await facts(f.org),key=randomUUID(),dimensions={employee_person_id:f.performer.id,employee_compensation_claim_id:f.command.claimId,employee_compensation_payment_id:key,source:"EMPLOYEE_PAYMENT"};
    await expect(withTenant(db,f.org,tx=>new FinanceRepository(tx,f.org).createFinancialTransaction({reference:`EMPLOYEE-SETTLEMENT:${key}`,description:"Bypass attempted against actual own-wallet payment admission",occurredAt:new Date(f.payment.paidAt),idempotencyKey:`employee-settlement:${key}`,createdBy:f.actor.actorId,postings:[{ledgerAccountId:liability.ledgerAccountId,side:"DEBIT",amount:Money.of("100.00","MAD"),bucket:"EMPLOYEE_PAYMENT",dimensions},{ledgerAccountId:wallet.ledgerAccountId,side:"CREDIT",amount:Money.of("100.00","MAD"),bucket:"EMPLOYEE_PAYMENT",dimensions}]}))).rejects.toThrow(/explicit offset mode/u);expect(await facts(f.org)).toEqual(before);
  });

  it("employee settlement requires independent current claim, salary, financial and funding authority",async()=>{
    const f=await settlementFixture(),before=await facts(f.org);
    for(const permission of["employee_payable:pay","staff_compensation:view","financial_transaction:pay","financial_transaction:create","financial_transaction:view"]){const actor={...f.actor,authContext:{...f.actor.authContext,permissions:new Set([...f.actor.authContext.permissions].filter(value=>value!==permission))}};await expect(postEmployeeCompensationSettlement(actor,f.payment,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);}
    expect(await facts(f.org)).toEqual(before);
  });

  it("employee settlement retains the actual closed paid instant only through an explicit current-period adjustment",async()=>{
    const f=await settlementFixture(),now=new Date(),on=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-1,15)).toISOString().slice(0,10);
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.accounting_periods",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),value:{timezone:"UTC",allow_early_close:false,max_reopen_seconds:60},reason:"Actual employee settlement accounting calendar"}));const closed=await closeAccountingPeriod(f.actor,{month:on.slice(0,7),expectedVersion:0,idempotencyKey:randomUUID(),reason:"Close actual paid source month before retained adjustment"},{db});
    const input={...f.payment,paidAt:on+"T12:00:00.000Z"};await expect(postEmployeeCompensationSettlement(f.actor,input,{db})).rejects.toBeInstanceOf(AccountingPeriodClosedError);const paid=await postEmployeeCompensationSettlement(f.actor,{...input,currentPeriod:true},{db}),journal=await withTenant(db,f.org,tx=>tx.financialTransaction.findUniqueOrThrow({where:{id:paid.paymentId}}));expect(journal.occurredAt.toISOString().slice(0,7)).toBe(now.toISOString().slice(0,7));
    expect((await withTenant(db,f.org,tx=>new EmployeePayableRepository(tx,f.org).audits([paid.paymentId])))[0].after).toMatchObject({input:{paidAt:input.paidAt,currentPeriod:true},sourcePeriodId:closed.id,sourcePeriodEventId:closed.eventId});
  });

  it("employee settlement rejects a direct journal whose attributed receipt substitutes a null command kind",async()=>{
    const f=await settlementFixture(),paid=await postEmployeeCompensationSettlement(f.actor,f.payment,{db}),original=await withTenant(db,f.org,tx=>tx.financialTransaction.findUniqueOrThrow({where:{id:paid.paymentId},include:{postings:true}})),key=randomUUID(),input={...f.payment,idempotencyKey:key,amount:"10.00",kind:null};
    await expect(withTenant(db,f.org,async tx=>{const finance=new FinanceRepository(tx,f.org),journal=await finance.createFinancialTransaction({reference:`EMPLOYEE-SETTLEMENT:${key}`,description:input.reason,occurredAt:new Date(input.paidAt),idempotencyKey:`employee-settlement:${key}`,createdBy:f.actor.actorId,
      postings:original.postings.map(posting=>({ledgerAccountId:posting.ledgerAccountId,side:z.enum(["DEBIT","CREDIT"]).parse(posting.side),amount:Money.of(input.amount,input.currency),bucket:"EMPLOYEE_PAYMENT",dimensions:{employee_person_id:f.performer.id,employee_compensation_claim_id:f.command.claimId,employee_compensation_payment_id:key,source:"EMPLOYEE_PAYMENT"}}))});
      await writeAuditEvent(tx,{organizationId:f.org,actorId:f.actor.actorId,action:"finance.employee_settlement.posted",resourceType:"financial_transaction",resourceId:journal.id,after:{input,recognitionId:f.recognition.recognitionId,transactionId:journal.id,sourcePeriodId:null,sourcePeriodEventId:null,postedAt:input.paidAt},reason:input.reason,requestId:randomUUID(),occurredAt:await finance.clock()});await new EmployeeCompensationRecognitionRepository(tx,f.org).flushGuards();})).rejects.toThrow();
  });

  it("employee settlement masks actual bank payment audits without independent salary and root authority",async()=>{
    const f=await settlementFixture(),paid=await postEmployeeCompensationSettlement(f.actor,f.payment,{db}),filters={resourceType:"financial_transaction",resourceId:paid.paymentId},visible=await listAuditHistory(f.actor,filters,{db});expect(visible.rows.some(row=>row.action==="finance.employee_settlement.posted"&&row.after!==maskedValue&&row.reason===f.payment.reason)).toBe(true);
    for(const permission of["employee_payable:view","staff_compensation:view","financial_transaction:view"]){const actor={...f.actor,authContext:{...f.actor.authContext,permissions:new Set([...f.actor.authContext.permissions].filter(value=>value!==permission))}},hidden=await listAuditHistory(actor,filters,{db});expect(hidden.rows.filter(row=>row.action==="finance.employee_settlement.posted").every(row=>row.after===maskedValue&&row.reason===maskedValue)).toBe(true);}
  });

  it("employee settlement requires actual wallet view and final stored grants before showing offset audit history",async()=>{
    const f=await settlementFixture();await linkTeamWallet({...f.actor,personId:f.person.id},{personId:f.performer.id,accountName:"Actual audited beneficiary wallet",reason:"Link actual wallet for private offset audit verification"},{db});const wallet=await withTenant(db,f.org,tx=>new TeamRepository(tx,f.org).wallet(f.performer.id));if(!wallet)throw Error("Actual beneficiary wallet required");
    await postFinancialTransfer(f.actor,{fromAccountId:f.funding.id,toAccountId:wallet.ledgerAccountId,kind:"ADVANCE",amount:"150.00",currency:"MAD",purpose:"Actual audited staff advance",reason:"Record actual advance before private offset audit review",idempotencyKey:randomUUID()},{db});
    const paid=await postEmployeeCompensationSettlement(f.actor,{...f.payment,kind:"WALLET_OFFSET",fundingAccountId:wallet.ledgerAccountId,amount:"100.00"},{db}),filters={resourceType:"financial_transaction",resourceId:paid.paymentId};expect((await listAuditHistory(f.actor,filters,{db})).rows.some(row=>row.action==="finance.employee_settlement.posted"&&row.after!==maskedValue)).toBe(true);
    const cap={...f.actor,authContext:{...f.actor.authContext,permissions:new Set([...f.actor.authContext.permissions].filter(value=>value!=="wallet:view"))}};expect((await listAuditHistory(cap,filters,{db})).rows.filter(row=>row.action==="finance.employee_settlement.posted").every(row=>row.after===maskedValue&&row.reason===maskedValue)).toBe(true);
    await withTenant(db,f.org,async tx=>tx.roleAssignment.update({where:{id:f.settlementWriter.grant.id},data:{validTo:await new FinanceRepository(tx,f.org).clock()}}));expect((await listAuditHistory(f.actor,filters,{db})).rows.filter(row=>row.action==="finance.employee_settlement.posted").every(row=>row.after===maskedValue&&row.reason===maskedValue)).toBe(true);
  });

  it("employee settlement rolls back its journal and receipt when actual stored posting grants expire after insertion",async()=>{
    const f=await settlementFixture(),before=await facts(f.org),original=Object.getOwnPropertyDescriptor(FinanceRepository.prototype,"createFinancialTransaction")!.value as FinanceRepository["createFinancialTransaction"],spy=vi.spyOn(FinanceRepository.prototype,"createFinancialTransaction").mockImplementation(async function(this:FinanceRepository,input){const journal=await original.call(this,input);await withTenant(db,f.org,async tx=>tx.roleAssignment.update({where:{id:f.settlementWriter.grant.id},data:{validTo:await new FinanceRepository(tx,f.org).clock()}}));return journal;});
    try{await expect(postEmployeeCompensationSettlement(f.actor,f.payment,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);}finally{spy.mockRestore();}expect(await facts(f.org)).toEqual(before);expect(await withTenant(db,f.org,tx=>tx.auditLog.count({where:{action:"finance.employee_settlement.posted"}}))).toBe(0);
  });

  it("claim workspace reads the original beneficiary amount and work without creating a posting or request",async()=>{
    const f=await recognitionFixture(),before=await facts(f.org),input={id:f.source.id,claimId:f.command.claimId};
    const list=await getEmployeeCompensationClaimWorkspace(f.actor,{id:f.source.id},{db}),detail=await getEmployeeCompensationClaimDetail(f.actor,input,{db});
    expect(list).toMatchObject({claimCount:1,next:null,source:{id:f.source.id,total:{amount:"500.25",currency:"MAD"}},claims:[{id:f.command.claimId,amount:{amount:"500.25",currency:"MAD"},costCount:1,canOpen:true,recognized:false,pending:false}]});
    expect(detail).toMatchObject({canRequest:true,currentPeriod:false,blocked:null,recognition:null,ownPending:null,history:[],nextRequest:null,claim:{amount:{amount:"500.25",currency:"MAD"}}});
    expect(detail.costs).toHaveLength(1);expect(detail.costs[0].note).toBe(f.claimInput.costs[0].note);expect(detail.labels[0].personName).toBeNull();
    expect(JSON.stringify({list,detail})).not.toMatch(/authorizationCap|policySnapshot|sourceSnapshot|requestFingerprint|idempotencyKey/u);
    expect(await facts(f.org)).toMatchObject({journals:before.journals,postings:before.postings});expect(await withTenant(db,f.org,tx=>tx.employeeCompensationRecognitionRequest.count())).toBe(0);
  });

  it("claim workspace retains review access independently of posting authority and requires all actual source views",async()=>{
    const f=await recognitionFixture(),input={id:f.source.id,claimId:f.command.claimId};
    const restricted=(permission:string)=>({...f.actor,authContext:{...f.actor.authContext,permissions:new Set([...f.actor.authContext.permissions].filter(key=>key!==permission))}});
    expect(await getEmployeeCompensationClaimDetail(restricted("employee_payable:pay"),input,{db})).toMatchObject({canRequest:false,blocked:"posting_forbidden"});
    for(const permission of["staff_compensation:view","employee_payable:view","financial_transaction:view"]){await expect(getEmployeeCompensationClaimWorkspace(restricted(permission),{id:f.source.id},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);await expect(getEmployeeCompensationClaimDetail(restricted(permission),input,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);}
    expect((await getEmployeeCompensationClaimWorkspace(restricted("expense:view"),{id:f.source.id},{db})).claims[0].canOpen).toBe(false);
    await expect(getEmployeeCompensationClaimDetail(restricted("expense:view"),input,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    const foreign=await recognitionFixture();await expect(getEmployeeCompensationClaimWorkspace(foreign.actor,{id:f.source.id},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    await expect(getEmployeeCompensationClaimDetail(f.actor,{...input,claimId:foreign.command.claimId},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
  });

  it("claim workspace reveals only the current actor's pending request and private request history",async()=>{
    const f=await recognitionFixture(),queued=await requestEmployeeCompensationRecognition(f.actor,f.command,{db}),input={id:f.source.id,claimId:f.command.claimId};
    expect(await getEmployeeCompensationClaimDetail(f.actor,input,{db})).toMatchObject({canRequest:false,blocked:"request_pending",ownPending:{requestId:queued.requestId},history:[{requestId:queued.requestId,reason:f.command.reason,state:"PENDING"}]});
    const coworker=(await fixtures.reader({...f,person:f.staff,account:f.staffAccount},{permissions:["employee_payable:view","staff_compensation:view","financial_transaction:view","expense:view"]})).ctx;
    const other=await getEmployeeCompensationClaimDetail(coworker,input,{db});expect(other).toMatchObject({blocked:"request_pending",claim:{pending:true},ownPending:null,history:[]});expect(JSON.stringify(other)).not.toContain(queued.requestId);expect(JSON.stringify(other)).not.toContain(f.command.reason);
    await expect(getEmployeeCompensationClaimDetail(coworker,{...input,beforeRequest:queued.requestId},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
  });

  it("claim workspace displays actual immutable recognition links and independent current journal authority",async()=>{
    const f=await recognitionFixture(),queued=await requestEmployeeCompensationRecognition(f.actor,f.command,{db}),event=await withTenant(db,f.org,tx=>tx.outboxEvent.findFirstOrThrow({where:{type:employeeCompensationRecognitionRequested,payload:{path:["requestId"],equals:queued.requestId}}})),finished=await executeEmployeeCompensationRecognitionReference({organizationId:f.org,outboxEventId:event.id},{db});
    const detail=await getEmployeeCompensationClaimDetail(f.actor,{id:f.source.id,claimId:f.command.claimId},{db});expect(detail).toMatchObject({canRequest:false,blocked:"already_recognized",claim:{recognized:true,pending:false},ownPending:null,recognition:{id:finished.recognitionId,reason:f.command.reason,journalCount:1},history:[{requestId:queued.requestId,state:"SUCCEEDED",failureCode:null}]});
    const links=await withTenant(db,f.org,tx=>tx.employeeCompensationRecognitionLine.findMany({where:{recognitionId:finished.recognitionId!},include:{transaction:true}}));expect(detail.recognition!.lines).toEqual(links.map(line=>({costId:line.costId,transactionId:line.transactionId,sourceOccurredAt:line.sourceOccurredAt.toISOString(),postedAt:line.transaction.occurredAt.toISOString()})));
    const cap={...f.actor,authContext:{...f.actor.authContext,permissions:new Set([...f.actor.authContext.permissions].filter(key=>key!=="financial_transaction:view"))}};await expect(getEmployeeCompensationClaimDetail(cap,{id:f.source.id,claimId:f.command.claimId},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    expect((await getEmployeeCompensationSubmission(f.actor,{id:f.source.id},{db})).canWithdraw).toBe(false);
  });

  it("claim workspace keeps withdrawn original work readable without offering recognition",async()=>{
    const f=await recognitionFixture();await withdrawEmployeeCompensation(f.actor,{id:f.source.id,reason:"Retain original beneficiary evidence after source withdrawal"},{db});
    const detail=await getEmployeeCompensationClaimDetail(f.actor,{id:f.source.id,claimId:f.command.claimId},{db});expect(detail).toMatchObject({source:{state:"WITHDRAWN"},canRequest:false,blocked:"withdrawn",recognition:null,claim:{amount:{amount:"500.25",currency:"MAD"}}});expect(detail.costs).toHaveLength(1);
  });

  it("claim workspace previews a closed-period adjustment only with independent current override authority",async()=>{
    const now=new Date(),on=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-1,15)).toISOString().slice(0,10),f=await recognitionFixture(on);
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.accounting_periods",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),value:{timezone:"UTC",allow_early_close:false,max_reopen_seconds:60},reason:"Actual claim workspace accounting calendar"}));
    await closeAccountingPeriod(f.actor,{month:on.slice(0,7),expectedVersion:0,idempotencyKey:randomUUID(),reason:"Close the actual source period before claim workspace review"},{db});
    const input={id:f.source.id,claimId:f.command.claimId};expect(await getEmployeeCompensationClaimDetail(f.actor,input,{db})).toMatchObject({canRequest:true,currentPeriod:true,blocked:null,recognition:null});
    const restricted={...f.actor,authContext:{...f.actor.authContext,permissions:new Set([...f.actor.authContext.permissions].filter(key=>key!=="financial_transaction:override"))}};expect(await getEmployeeCompensationClaimDetail(restricted,input,{db})).toMatchObject({canRequest:false,currentPeriod:true,blocked:"posting_forbidden"});
    expect(await withTenant(db,f.org,tx=>tx.employeeCompensationRecognition.count())).toBe(0);
  });

  it("claim workspace binds source and history cursors to the real beneficiary and actor",async()=>{
    const f=await recognitionFixture(),other=await recognitionFixture(),input={id:f.source.id,claimId:f.command.claimId};
    await expect(getEmployeeCompensationClaimWorkspace(f.actor,{id:f.source.id,after:other.command.claimId},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    await expect(getEmployeeCompensationClaimDetail(f.actor,{...input,after:other.source.costs[0].id},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    const requests=[];for(let index=0;index<12;index++){const queued=await requestEmployeeCompensationRecognition(f.actor,{...f.command,idempotencyKey:randomUUID(),reason:`Retained actual unsuccessful request number ${index}`},{db}),event=await withTenant(db,f.org,tx=>tx.outboxEvent.findFirstOrThrow({where:{type:employeeCompensationRecognitionRequested,payload:{path:["requestId"],equals:queued.requestId}}}));await failEmployeeCompensationRecognitionReference({organizationId:f.org,outboxEventId:event.id},{db});requests.push(queued.requestId);}
    const first=await getEmployeeCompensationClaimDetail(f.actor,input,{db});expect(first.history.map(row=>row.requestId)).toEqual([...requests].reverse().slice(0,10));expect(first.nextRequest).toBe(requests[2]);
    const next=await getEmployeeCompensationClaimDetail(f.actor,{...input,beforeRequest:first.nextRequest!},{db});expect(next.history.map(row=>row.requestId)).toEqual([...requests].reverse().slice(10));expect(next.nextRequest).toBeNull();
    const queued=await requestEmployeeCompensationRecognition(other.actor,other.command,{db});await expect(getEmployeeCompensationClaimDetail(f.actor,{...input,beforeRequest:queued.requestId},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
  });

  it("claim workspace rolls back its read receipt when the stored source grant expires before disclosure",async()=>{
    const f=await recognitionFixture(),before=await withTenant(db,f.org,tx=>tx.auditLog.count({where:{action:"finance.employee_compensation.claim_viewed"}})),original=Object.getOwnPropertyDescriptor(EmployeeCompensationRecognitionRequestRepository.prototype,"history")!.value as EmployeeCompensationRecognitionRequestRepository["history"],spy=vi.spyOn(EmployeeCompensationRecognitionRequestRepository.prototype,"history").mockImplementation(async function(this:EmployeeCompensationRecognitionRequestRepository,...args){const result=await original.apply(this,args);await withTenant(db,f.org,async tx=>tx.roleAssignment.update({where:{id:f.runGrant.id},data:{validTo:await new FinanceRepository(tx,f.org).clock()}}));return result;});
    try{await expect(getEmployeeCompensationClaimDetail(f.actor,{id:f.source.id,claimId:f.command.claimId},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);}finally{spy.mockRestore();}
    expect(await withTenant(db,f.org,tx=>tx.auditLog.count({where:{action:"finance.employee_compensation.claim_viewed"}}))).toBe(before);
  });

  it("claim workspace paginates genuine beneficiaries with complete original amounts and no repeated claims",async()=>{
    const f=await claimFixture(),jobs:typeof f.input.jobs=[];
    for(let index=0;index<12;index++){const person=await withTenant(db,f.org,tx=>tx.person.create({data:{organizationId:f.org,displayName:`Actual beneficiary ${index}`}})),contract=await assignTeamRole({...f.claimActor,personId:f.person.id},{personId:person.id,roleId:f.role.id,scopeType:"property",scopeId:f.property.id,userAccountId:null,validFrom:"2020-01-01",validTo:null,assignedToMe:false,reason:"Actual person-only beneficiary contract for paged claims"},{db});
      await saveTeamCompensation({...f.claimActor,personId:f.person.id},{assignmentId:contract.id,expectedVersion:0,mode:"PER_JOB",amount:"500.25",currency:"MAD",effectiveFrom:"2020-01-01",reason:"Actual original paged beneficiary contractual amount"},{db});const taskId=await fixtures.completeTask({...f,ctx:{...f.claimActor,personId:f.person.id}},"PROXY",person);jobs.push({taskId,assignmentId:contract.id,confirmedAssignment:true});}
    const run=await createEmployeeCompensationRun(f.claimActor,{...f.input,idempotencyKey:randomUUID(),jobs},{db}),source=await submitEmployeeCompensation(f.claimActor,{...f.claimInput,runId:run.id,idempotencyKey:randomUUID(),reason:"Retain twelve actual beneficiaries for paginated review",costs:run.lines.map(line=>({runLineId:line.id,category:"staff",costCenter:null,note:"Actual paged beneficiary work cost"}))},{db}),first=await getEmployeeCompensationClaimWorkspace(f.claimActor,{id:source.id},{db});
    const snapshot = await withTenant(db, f.org, async tx => {
      const repository = new EmployeeCompensationClaimRepository(tx, f.org);
      const saved = await repository.find(source.id);
      if (!saved) throw Error("Missing submitted beneficiary costs");
      const byKey = await repository.byKey(saved.idempotencyKey);
      expect(JSON.stringify(byKey)).toBe(JSON.stringify(saved));
      return saved;
    });
    for (const group of [snapshot.run.lines, snapshot.claims, snapshot.costs]) {
      const ids = group.map(row => row.id);
      expect(ids).toHaveLength(12);
      expect(ids).toEqual([...ids].sort());
    }
    expect(snapshot.costs.every(cost => cost.runLineId === cost.runLine.id && cost.claimId === cost.claim.id)).toBe(true);
    expect(first.claimCount).toBe(12);expect(first.source.total.amount).toBe("6003.00");expect(first.claims).toHaveLength(10);expect(first.next).toBeTruthy();expect(first.claims.every(claim=>claim.amount.amount==="500.25"&&claim.costCount===1&&claim.canOpen)).toBe(true);
    const next=await getEmployeeCompensationClaimWorkspace(f.claimActor,{id:source.id,after:first.next!},{db});expect(next.claims).toHaveLength(2);expect(next.next).toBeNull();expect(new Set([...first.claims,...next.claims].map(claim=>claim.id)).size).toBe(12);
  });

  it("claim workspace retains the whole beneficiary amount while paging fifty original work costs",async()=>{
    const f=await claimFixture(),jobs:typeof f.input.jobs=[...f.input.jobs];for(let index=0;index<50;index++){const taskId=await fixtures.completeTask({...f,ctx:{...f.claimActor,personId:f.person.id}});jobs.push({taskId,assignmentId:f.contract.id,confirmedAssignment:true});}
    const run=await createEmployeeCompensationRun(f.claimActor,{...f.input,idempotencyKey:randomUUID(),jobs},{db}),retained=await withTenant(db,f.org,tx=>new EmployeeCompensationRunRepository(tx,f.org).find(run.id)),source=await submitEmployeeCompensation(f.claimActor,{...f.claimInput,runId:run.id,idempotencyKey:randomUUID(),reason:"Retain complete original beneficiary total across work pages",costs:retained!.lines.map(line=>({runLineId:line.id,category:"staff",costCenter:null,note:"Actual paginated work cost for one beneficiary"}))},{db}),saved=await withTenant(db,f.org,tx=>new EmployeeCompensationClaimRepository(tx,f.org).find(source.id)),first=await getEmployeeCompensationClaimDetail(f.claimActor,{id:source.id,claimId:saved!.claims[0].id},{db});
    expect(first.claim).toMatchObject({amount:{amount:"25512.75",currency:"MAD"},costCount:51});expect(first.costs).toHaveLength(50);expect(first.next).toBeTruthy();const next=await getEmployeeCompensationClaimDetail(f.claimActor,{id:source.id,claimId:first.claim.id,after:first.next!},{db});
    expect(next.claim.amount).toEqual(first.claim.amount);expect(next.costs).toHaveLength(1);expect(next.next).toBeNull();expect(new Set([...first.costs,...next.costs].map(cost=>cost.id)).size).toBe(51);expect(await withTenant(db,f.org,tx=>tx.financialTransaction.count())).toBe(0);
  });

  it("reads native recognized compensation for the actual performer without adding wallet activity", async () => {
    const f = await claimFixture();
    await withTenant(db, f.org, tx => tx.property.update({ where: { id: f.property.id }, data: { timezone: "UTC" } }));
    const actor = (await fixtures.reader(f, { permissions: ["employee_payable:pay", "financial_transaction:create"] })).ctx;
    const submitted = await submitEmployeeCompensation(actor, { ...f.claimInput, idempotencyKey: randomUUID(),
      reason: "Approve actual completed work before the team report reads it" }, { db });
    const source = await withTenant(db, f.org, tx => new EmployeeCompensationClaimRepository(tx, f.org).find(submitted.id));
    const result = await recognizeEmployeeCompensation(actor, { id: submitted.id, claimId: source!.claims[0].id,
      idempotencyKey: randomUUID(), reason: "Recognize original employee compensation for a team report" }, { db });
    await withTenant(db, f.org, async tx => {
      const journal = await tx.financialTransaction.findFirstOrThrow({ where: { organizationId: f.org, id: result.transactionIds[0] } });
      const report = new PerformanceReportRepository(tx, f.org);
      const day = journal.occurredAt.toISOString().slice(0, 10);
      const range = await report.range(day, day, "UTC");
      expect(await report.teamPerformance({ currency: "MAD", timezone: "UTC", fromOn: day, toOn: day, ...range }))
        .toContainEqual(expect.objectContaining({ id: f.performer.id, recognized: "500.25", walletDebits: "0", walletCredits: "0" }));
    });
  });

  it("recognizes an approved employee claim once from its original costs without moving physical money",async()=>{
    const f=await claimFixture(),actor=(await fixtures.reader(f,{permissions:["employee_payable:pay","financial_transaction:create"]})).ctx,
      submitted=await submitEmployeeCompensation(actor,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Approve original completed work before earned recognition"},{db}),
      source=await withTenant(db,f.org,tx=>new EmployeeCompensationClaimRepository(tx,f.org).find(submitted.id));expect(source).toBeTruthy();
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.expense_treatment",scopeType:"property",scopeId:f.property.id,effectiveFrom:new Date("2020-01-02"),value:{default_treatment:"OWNER_PAID"},reason:"Changed live allocation must not reprice approved employee work"}));
    const input={id:submitted.id,claimId:source!.claims[0].id,idempotencyKey:randomUUID(),reason:"Recognize this actual approved employee earned claim"},before=await facts(f.org),result=await recognizeEmployeeCompensation(actor,input,{db});
    expect(result.idempotent).toBe(false);expect(result.transactionIds).toHaveLength(1);expect(await recognizeEmployeeCompensation(actor,input,{db})).toEqual({...result,idempotent:true});
    const journal=await withTenant(db,f.org,tx=>tx.financialTransaction.findFirstOrThrow({where:{id:result.transactionIds[0]},include:{postings:{include:{ledgerAccount:true}}}}));
    expect(journal.postings.map(posting=>[posting.side,posting.amount.toFixed(2),posting.bucket,posting.ledgerAccount.code]).sort()).toEqual([["CREDIT","500.25","EMPLOYEE_COMPENSATION","EMPLOYEE_PAYABLE"],["DEBIT","500.25","ALVILLAS_EXPENSE","ALVILLAS_EXPENSE"]]);
    expect(journal.description).toBe(f.claimInput.costs[0].note);expect(journal.description).not.toBe(f.run.purpose);
    expect(journal.postings.every(posting=>(posting.dimensions as Record<string,unknown>).employee_person_id===f.performer.id&&(posting.dimensions as Record<string,unknown>).employee_compensation_claim_id===input.claimId)).toBe(true);
    expect(await facts(f.org)).toMatchObject({journals:before.journals+1,postings:before.postings+2});
    expect((await getEmployeeCompensationSubmission(actor,{id:submitted.id},{db})).canWithdraw).toBe(false);
    await expect(withdrawEmployeeCompensation(actor,{id:submitted.id,reason:"Recognized source cannot be released without correction"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
    await expect(recognizeEmployeeCompensation(actor,{...input,idempotencyKey:randomUUID()},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
    await expect(withTenant(db,f.org,tx=>tx.employeeCompensationWithdrawal.create({data:{organizationId:f.org,submissionId:submitted.id,withdrawnBy:actor.actorId,reason:"Direct source release must fail after recognition"}}))).rejects.toThrow();
    await expect(withTenant(db,f.org,tx=>tx.employeeCompensationRecognition.update({where:{id:result.recognitionId},data:{reason:"Overwrite actual financial recognition history"}}))).rejects.toThrow();
    await expect(withTenant(db,f.org,tx=>tx.employeeCompensationRecognitionLine.deleteMany({where:{recognitionId:result.recognitionId}}))).rejects.toThrow();
  });

  it("denies employee recognition without independent salary, source finance and posting authority",async()=>{
    const f=await claimFixture(),submitted=await submitEmployeeCompensation(f.claimActor,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Retain actual source for recognition authorization checks"},{db}),
      source=await withTenant(db,f.org,tx=>new EmployeeCompensationClaimRepository(tx,f.org).find(submitted.id)),input={id:submitted.id,claimId:source!.claims[0].id,idempotencyKey:randomUUID(),reason:"Require current independent earned claim posting authority"},before=await facts(f.org);
    await expect(recognizeEmployeeCompensation(f.claimActor,input,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    const actor=(await fixtures.reader(f,{permissions:["employee_payable:pay","financial_transaction:create"]})).ctx;
    for(const permission of["staff_compensation:view","financial_transaction:view","employee_payable:pay","financial_transaction:create"]){const authContext={...actor.authContext,permissions:new Set([...actor.authContext.permissions].filter(key=>key!==permission))};
      await expect(recognizeEmployeeCompensation({...actor,authContext},input,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);}
    expect(await facts(f.org)).toMatchObject({journals:before.journals,postings:before.postings});
  });

  it("rolls back employee recognition when stored posting authority expires after its deferred guards",async()=>{
    const f=await claimFixture(),writer=await fixtures.reader(f,{permissions:["employee_payable:pay","financial_transaction:create"]}),actor=writer.ctx,
      submitted=await submitEmployeeCompensation(actor,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Retain actual source before late posting grant expiry"},{db}),source=await withTenant(db,f.org,tx=>new EmployeeCompensationClaimRepository(tx,f.org).find(submitted.id)),before=await facts(f.org);
    const original=Object.getOwnPropertyDescriptor(EmployeeCompensationRecognitionRepository.prototype,"flushGuards")!.value as EmployeeCompensationRecognitionRepository["flushGuards"],spy=vi.spyOn(EmployeeCompensationRecognitionRepository.prototype,"flushGuards").mockImplementation(async function(this:EmployeeCompensationRecognitionRepository){await original.call(this);await withTenant(db,f.org,async tx=>tx.roleAssignment.update({where:{id:writer.grant.id},data:{validTo:await new FinanceRepository(tx,f.org).clock()}}));});
    try{await expect(recognizeEmployeeCompensation(actor,{id:submitted.id,claimId:source!.claims[0].id,idempotencyKey:randomUUID(),reason:"Late stored posting expiry rolls back all financial writes"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);}finally{spy.mockRestore();}
    expect(await facts(f.org)).toMatchObject({journals:before.journals,postings:before.postings});expect(await withTenant(db,f.org,tx=>tx.employeeCompensationRecognition.count())).toBe(0);
  });

  it("queues and recovers an exact employee recognition intent and replays its actual worker without duplicate money",async()=>{
    const f=await recognitionFixture(),before=await facts(f.org);
    expect(await recoverEmployeeCompensationRecognitionRequest(f.actor,{id:f.source.id,claimId:f.command.claimId,key:f.command.idempotencyKey},{db})).toEqual({request:null});
    const queued=await requestEmployeeCompensationRecognition(f.actor,f.command,{db});expect(queued).toMatchObject({state:"PENDING",claimId:f.command.claimId,recognitionId:null});expect(await facts(f.org)).toMatchObject({journals:before.journals,postings:before.postings});
    expect(await requestEmployeeCompensationRecognition(f.actor,f.command,{db})).toEqual({...queued,idempotent:true});
    expect(await recoverEmployeeCompensationRecognitionRequest(f.actor,{id:f.source.id,claimId:f.command.claimId,key:f.command.idempotencyKey},{db})).toEqual({request:{...queued,idempotent:true}});
    await expect(requestEmployeeCompensationRecognition(f.actor,{...f.command,reason:"Changed original earned recognition reason"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
    const event=await withTenant(db,f.org,tx=>tx.outboxEvent.findFirstOrThrow({where:{type:employeeCompensationRecognitionRequested,payload:{path:["requestId"],equals:queued.requestId}}})),reference={organizationId:f.org,outboxEventId:event.id},executed=await executeEmployeeCompensationRecognitionReference(reference,{db});
    expect(executed).toMatchObject({state:"SUCCEEDED",idempotent:false});expect(executed.recognitionId).toBeTruthy();
    const after=await facts(f.org);expect(after).toMatchObject({journals:before.journals+1,postings:before.postings+2});
    expect(await executeEmployeeCompensationRecognitionReference(reference,{db})).toEqual({...executed,idempotent:true});expect(await failEmployeeCompensationRecognitionReference(reference,{db})).toEqual({...executed,idempotent:true});
    expect(await getEmployeeCompensationRecognitionRequest(f.actor,{id:queued.requestId},{db})).toEqual({...executed,idempotent:true});expect(await facts(f.org)).toEqual(after);
    expect(JSON.stringify(executed)).not.toMatch(/authorizationCap|input|requestFingerprint|personId|amount|policy/u);
  });

  it("retains queued caller restrictions and current grants before employee recognition execution",async()=>{
    const f=await recognitionFixture(),queued=await requestEmployeeCompensationRecognition(f.actor,f.command,{db}),before=await facts(f.org),event=await withTenant(db,f.org,tx=>tx.outboxEvent.findFirstOrThrow({where:{type:employeeCompensationRecognitionRequested,payload:{path:["requestId"],equals:queued.requestId}}}));
    await withTenant(db,f.org,async tx=>tx.roleAssignment.update({where:{id:f.writer.grant.id},data:{validTo:await new FinanceRepository(tx,f.org).clock()}}));
    const result=await executeEmployeeCompensationRecognitionReference({organizationId:f.org,outboxEventId:event.id},{db});expect(result).toMatchObject({state:"DENIED",failureCode:"ACCESS_DENIED",recognitionId:null});
    expect(await facts(f.org)).toMatchObject({journals:before.journals,postings:before.postings});expect(await requestEmployeeCompensationRecognition(f.actor,f.command,{db})).toEqual({...result,idempotent:true});
    await fixtures.reader(f,{permissions:["employee_payable:pay","financial_transaction:create"]});expect(await executeEmployeeCompensationRecognitionReference({organizationId:f.org,outboxEventId:event.id},{db})).toEqual({...result,idempotent:true});
    await expect(withTenant(db,f.org,tx=>tx.employeeCompensationRecognitionOutcome.updateMany({where:{requestId:queued.requestId},data:{state:"SUCCEEDED"}}))).rejects.toThrow();
  });

  it("isolates employee recognition sources, private requests and immutable worker envelopes by tenant and actor",async()=>{
    const f=await recognitionFixture(),other=await recognitionFixture(),queued=await requestEmployeeCompensationRecognition(f.actor,f.command,{db}),event=await withTenant(db,f.org,tx=>tx.outboxEvent.findFirstOrThrow({where:{type:employeeCompensationRecognitionRequested,payload:{path:["requestId"],equals:queued.requestId}}}));
    await expect(recognizeEmployeeCompensation(other.actor,f.command,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    await expect(getEmployeeCompensationRecognitionRequest(other.actor,{id:queued.requestId},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    await expect(recoverEmployeeCompensationRecognitionRequest(f.actor,{id:f.source.id,claimId:randomUUID(),key:f.command.idempotencyKey},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    const coworker=(await fixtures.reader({...f,person:f.staff,account:f.staffAccount},{permissions:["employee_payable:view","staff_compensation:view","financial_transaction:view"]})).ctx;
    await expect(getEmployeeCompensationRecognitionRequest(coworker,{id:queued.requestId},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    expect(await withTenant(db,other.org,tx=>tx.employeeCompensationRecognitionRequest.findMany({where:{organizationId:f.org}}))).toEqual([]);
    for(const data of[{payload:{requestId:randomUUID()}},{idempotencyKey:"fabricated-recognition-reference"},{occurredAt:new Date(0)}])await expect(withTenant(db,f.org,tx=>tx.outboxEvent.update({where:{id:event.id},data}))).rejects.toThrow();
    await expect(withTenant(db,f.org,tx=>tx.outboxEvent.delete({where:{id:event.id}}))).rejects.toThrow();
    await expect(withTenant(db,f.org,tx=>tx.employeeCompensationRecognition.create({data:{organizationId:f.org,submissionId:f.source.id,claimId:f.command.claimId,idempotencyKey:randomUUID(),requestFingerprint:"f".repeat(64),reason:"Omit the actual complete financial posting source",createdBy:f.actor.actorId}}))).rejects.toThrow();
  });

  it("posts a closed original employee source only through its authorized current-period adjustment",async()=>{
    const now=new Date(),on=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-1,15)).toISOString().slice(0,10),f=await recognitionFixture(on);
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.accounting_periods",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),value:{timezone:"UTC",allow_early_close:false,max_reopen_seconds:60},reason:"Explicit actual employee recognition accounting calendar"}));
    await closeAccountingPeriod(f.actor,{month:on.slice(0,7),expectedVersion:0,idempotencyKey:randomUUID(),reason:"Close the actual original employee work cost month"},{db});
    await expect(recognizeEmployeeCompensation(f.actor,f.command,{db})).rejects.toBeInstanceOf(AccountingPeriodClosedError);
    expect(await withTenant(db,f.org,tx=>tx.employeeCompensationRecognition.count())).toBe(0);
    const command={...f.command,currentPeriod:true},result=await recognizeEmployeeCompensation(f.actor,command,{db}),links=await withTenant(db,f.org,tx=>tx.employeeCompensationRecognitionLine.findMany({where:{recognitionId:result.recognitionId},include:{transaction:true,periodAdjustment:true}}));
    expect(links).toHaveLength(1);expect(links[0].sourceOccurredAt).toEqual(calendarDateStart(on,f.source.costs[0].timezone));
    expect(links[0].periodAdjustment).toMatchObject({employeeRecognitionLineId:links[0].id,expenseId:null,invoiceRecognitionLineId:null,sourceOccurredAt:links[0].sourceOccurredAt});
    expect(links[0].transaction.occurredAt.toISOString().slice(0,7)).toBe(now.toISOString().slice(0,7));expect(await recognizeEmployeeCompensation(f.actor,command,{db})).toEqual({...result,idempotent:true});
    const open=await recognitionFixture();await expect(recognizeEmployeeCompensation(open.actor,{...open.command,currentPeriod:true},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
  });

  it("rejects employee recognition before any financial writes when database calendar data disagrees",async()=>{
    const f=await recognitionFixture(),before=await facts(f.org),spy=vi.spyOn(FinanceRepository.prototype,"financialCalendarMatches").mockResolvedValue(false);
    try{await expect(recognizeEmployeeCompensation(f.actor,f.command,{db})).rejects.toBeInstanceOf(ExpensePolicyUnavailableError);}finally{spy.mockRestore();}
    expect(await facts(f.org)).toEqual(before);expect(await withTenant(db,f.org,tx=>tx.employeeCompensationRecognition.count())).toBe(0);
  });

  it("retains the original two-owner employee cost rounding when live allocation rules change",async()=>{
    const f=await emergencyFixture(),actor=(await fixtures.reader(f,{permissions:["employee_payable:pay","financial_transaction:create"]})).ctx,submitted=await submitEmployeeCompensation(actor,f.emergencyInput,{db}),source=await withTenant(db,f.org,tx=>new EmployeeCompensationClaimRepository(tx,f.org).find(submitted.id));
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.expense_treatment",scopeType:"property",scopeId:f.property.id,effectiveFrom:new Date("2020-01-03"),value:{default_treatment:"ALVILLAS_PAID"},reason:"Live company cost treatment cannot replace approved owner terms"}));
    const result=await recognizeEmployeeCompensation(actor,{id:submitted.id,claimId:source!.claims[0].id,idempotencyKey:randomUUID(),reason:"Recognize the exact original owner employee work allocation"},{db}),postings=await withTenant(db,f.org,tx=>tx.posting.findMany({where:{transactionId:{in:result.transactionIds}}}));
    expect(postings.filter(row=>row.bucket==="OWNER_EXPENSE").map(row=>row.amount.toFixed(2)).sort()).toEqual(["250.12","250.13"]);
    expect(postings.find(row=>row.bucket==="EMPLOYEE_COMPENSATION")?.amount.toFixed(2)).toBe("500.25");expect(postings.some(row=>row.bucket==="ALVILLAS_EXPENSE")).toBe(false);
    expect(new Set(postings.filter(row=>row.bucket==="OWNER_EXPENSE").map(row=>(row.dimensions as Record<string,unknown>).owner_id))).toEqual(new Set(f.readers.map(row=>row.owner.id)));
    for(const owner of f.readers){const reader=await fixtures.reader({...f,person:owner.person,account:owner.account},{scopeType:"owner",scopeId:owner.owner.id,permissions:["owner_statement:view"]}),statement=await getOwnerLedger(reader.ctx,{ownerId:owner.owner.id,fromOn:f.emergencyInput.costOn,toOn:f.emergencyInput.costOn,currency:"MAD",timezone:"UTC"},{db});
      expect(reader.ctx.authContext.permissions.has("staff_compensation:view")).toBe(false);expect(statement.lines).toHaveLength(1);expect(statement.lines[0].description).toBe(f.emergencyInput.costs[0].note);
      expect(JSON.stringify(statement)).not.toContain(f.run.purpose);expect(JSON.stringify(statement)).not.toContain(f.performer.id);expect(JSON.stringify(statement)).not.toContain("500.25");}
  });

  it("masks actual employee claim and adjustment audits without salary or original source authority and rechecks stored revocation",async()=>{
    const now=new Date(),on=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-1,15)).toISOString().slice(0,10),f=await recognitionFixture(on);
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.accounting_periods",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),value:{timezone:"UTC",allow_early_close:false,max_reopen_seconds:60},reason:"Actual employee adjustment audit privacy calendar"}));
    await closeAccountingPeriod(f.actor,{month:on.slice(0,7),expectedVersion:0,idempotencyKey:randomUUID(),reason:"Close original work month for private adjustment audit"},{db});
    const posted=await recognizeEmployeeCompensation(f.actor,{...f.command,currentPeriod:true},{db}),claimFilters={resourceType:"employee_compensation_claim",resourceId:f.command.claimId},journalFilters={resourceType:"financial_transaction",resourceId:posted.transactionIds[0]},full={...f.actor,personId:f.person.id};
    const claims=await listAuditHistory(full,claimFilters,{db}),journals=await listAuditHistory(full,journalFilters,{db});expect(claims.rows.some(row=>row.action==="finance.employee_compensation.recognized"&&row.after!==maskedValue)).toBe(true);expect(journals.rows.some(row=>row.action==="finance.period.adjustment_posted"&&row.after!==maskedValue)).toBe(true);
    for(const permission of["staff_compensation:view","financial_transaction:view","employee_payable:view"]){const caller={...full,authContext:{...full.authContext,permissions:new Set([...full.authContext.permissions].filter(key=>key!==permission))}};
      for(const filters of[claimFilters,journalFilters]){const result=await listAuditHistory(caller,filters,{db});expect(result.rows.length).toBeGreaterThan(0);expect(result.rows.every(row=>row.after===maskedValue&&row.reason===maskedValue)).toBe(true);}}
    const salaryGrants=await withTenant(db,f.org,tx=>tx.roleAssignment.findMany({where:{userAccountId:f.account.id,role:{rolePermissions:{some:{permission:{key:"staff_compensation:view"}}}}},select:{id:true}}));expect(salaryGrants.length).toBeGreaterThan(0);
    await withTenant(db,f.org,async tx=>tx.roleAssignment.updateMany({where:{id:{in:salaryGrants.map(row=>row.id)}},data:{validTo:await new FinanceRepository(tx,f.org).clock()}}));
    expect((await listAuditHistory(full,claimFilters,{db})).rows.every(row=>row.after===maskedValue&&row.reason===maskedValue)).toBe(true);expect((await listAuditHistory(full,journalFilters,{db})).rows.every(row=>row.after===maskedValue&&row.reason===maskedValue)).toBe(true);
  });

  it("rejects substituted and unbound employee journals at the database boundary",async()=>{
    const f=await recognitionFixture(),before=await facts(f.org),original=Object.getOwnPropertyDescriptor(FinanceRepository.prototype,"createFinancialTransactions")!.value as FinanceRepository["createFinancialTransactions"],spy=vi.spyOn(FinanceRepository.prototype,"createFinancialTransactions").mockImplementation(async function(this:FinanceRepository,inputs,recheck){
      const other=randomUUID();return original.call(this,inputs.map(input=>({...input,postings:input.postings.map(posting=>({...posting,dimensions:{...posting.dimensions,employee_person_id:other}}))})),recheck);
    });
    try{await expect(recognizeEmployeeCompensation(f.actor,f.command,{db})).rejects.toThrow(/actual beneficiary|source dimensions/u);}finally{spy.mockRestore();}
    await expect(withTenant(db,f.org,async tx=>{
      const finance=new FinanceRepository(tx,f.org),liability=await finance.ensureLedgerAccount({code:"EMPLOYEE_PAYABLE",name:"Actual employee liability",accountType:"CLAIM_OWNERSHIP",normalSide:"CREDIT"}),company=await finance.ensureLedgerAccount({code:"ALVILLAS_EXPENSE",name:"Actual company cost",accountType:"ALVILLAS_OWN",normalSide:"DEBIT"});
      return tx.financialTransaction.create({data:{organizationId:f.org,reference:randomUUID(),occurredAt:new Date(),createdBy:f.actor.actorId,postings:{create:[{organizationId:f.org,ledgerAccountId:liability.id,side:"CREDIT",amount:"1.00",currency:"MAD"},{organizationId:f.org,ledgerAccountId:company.id,side:"DEBIT",amount:"1.00",currency:"MAD"}]}}});
    })).rejects.toThrow(/actual atomic source/u);
    expect(await facts(f.org)).toEqual(before);expect(await withTenant(db,f.org,tx=>tx.employeeCompensationRecognition.count())).toBe(0);
  });

  it("denies pending and withdrawn employee review sources before earned recognition",async()=>{
    const f=await emergencyFixture();for(const owner of f.readers)await fixtures.reader({...f,person:owner.person,account:owner.account},{scopeType:"owner",scopeId:owner.owner.id,permissions:["expense:view","expense:approve","expense:reject"]});
    const actor=(await fixtures.reader(f,{permissions:["employee_payable:pay","financial_transaction:create"]})).ctx,
      submitted=await submitEmployeeCompensation(actor,{...f.emergencyInput,emergency:false,idempotencyKey:randomUUID(),reason:"Require configured actual owner review before employee recognition"},{db});expect(submitted.state).toBe("PENDING_APPROVAL");
    const source=await withTenant(db,f.org,tx=>new EmployeeCompensationClaimRepository(tx,f.org).find(submitted.id)),input={id:submitted.id,claimId:source!.claims[0].id,idempotencyKey:randomUUID(),reason:"Pending work costs cannot create an earned financial claim"},before=await facts(f.org);
    await expect(recognizeEmployeeCompensation(actor,input,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
    await withdrawEmployeeCompensation(actor,{id:submitted.id,reason:"Withdraw the original unrecognized pending work cost source"},{db});
    await expect(recognizeEmployeeCompensation(actor,input,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);expect(await facts(f.org)).toMatchObject({journals:before.journals,postings:before.postings});
    const notices=await withTenant(db,f.org,tx=>tx.notification.findMany({where:{kind:"approval_requested",targetId:submitted.approvalId!}}));expect(notices.length).toBeGreaterThan(0);expect(notices.every(row=>row.resolution==="CANCELLED"&&row.resolvedAt&&row.readAt)).toBe(true);
    await expect(withTenant(db,f.org,tx=>tx.notification.update({where:{id:notices[0].id},data:{resolution:"APPROVED"}}))).rejects.toThrow();
    await expect(withTenant(db,f.org,tx=>tx.notification.create({data:{organizationId:f.org,eventId:notices[0].eventId,kind:"approval_requested",recipientId:actor.actorId,targetId:submitted.approvalId!,resolution:"CANCELLED",resolvedAt:new Date()}}))).rejects.toThrow(/existing actual receipt/u);
  });

  it("retains an approved earned claim for the actual archived beneficiary after real offboarding",async()=>{
    const f=await claimFixture("PROXY",true),actor=(await fixtures.reader(f,{permissions:["employee_payable:pay","financial_transaction:create","identity:edit","wallet:view"]})).ctx,
      submitted=await submitEmployeeCompensation(actor,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Approve actual employee earnings before completed offboarding"},{db}),source=await withTenant(db,f.org,tx=>new EmployeeCompensationClaimRepository(tx,f.org).find(submitted.id));
    await offboardTeamMember({...actor,personId:f.person.id},{personId:f.performer.id,reason:"Offboard the actual person after completed work and clear wallet"},{db});
    expect(await withTenant(db,f.org,tx=>tx.person.findUniqueOrThrow({where:{id:f.performer.id},select:{archivedAt:true}}).then(row=>Boolean(row.archivedAt)))).toBe(true);
    const result=await recognizeEmployeeCompensation(actor,{id:submitted.id,claimId:source!.claims[0].id,idempotencyKey:randomUUID(),reason:"Recognize retained actual earnings after beneficiary offboarding"},{db}),postings=await withTenant(db,f.org,tx=>tx.posting.findMany({where:{transactionId:{in:result.transactionIds},bucket:"EMPLOYEE_COMPENSATION"}}));
    expect(postings).toHaveLength(1);expect(postings[0].amount.toFixed(2)).toBe("500.25");expect((postings[0].dimensions as Record<string,unknown>).employee_person_id).toBe(f.performer.id);
  });

  it("shows authorized cost workspace eligibility and retained proposal history without financial movement",async()=>{
    const f=await claimFixture(),before=await facts(f.org),empty=await getEmployeeCompensationCostWorkspace(f.claimActor,{runId:f.run.id},{db});
    expect(empty).toMatchObject({canPrepare:true,blocked:null,positiveLineIds:[f.run.lines[0].id],proposals:[],next:null});
    const created=await submitEmployeeCompensation(f.claimActor,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Submit actual workspace work costs for review"},{db});
    const active=await getEmployeeCompensationCostWorkspace(f.claimActor,{runId:f.run.id},{db});expect(active).toMatchObject({canPrepare:false,blocked:"active_source",proposals:[{id:created.id,state:"APPROVED",total:{amount:"500.25",currency:"MAD"},costCount:1,claimCount:1}]});
    expect((await getEmployeeCompensationRunDetail(f.claimActor,{id:f.run.id},{db})).canCancel).toBe(false);
    const detail=await getEmployeeCompensationCostDetail(f.claimActor,{id:created.id},{db});expect(detail.labels).toHaveLength(1);expect(detail.labels[0].lineId).toBe(f.run.lines[0].id);expect(detail.canOpenApproval).toBe(false);
    expect(detail.costs[0].allocation).toEqual({owner:{amount:"0.00",currency:"MAD"},alvillas:{amount:"500.25",currency:"MAD"},guest:{amount:"0.00",currency:"MAD"}});
    expect(JSON.stringify(detail)).not.toMatch(/authorizationCap|policySnapshot|sourceSnapshot|requestFingerprint|idempotencyKey/u);
    await withdrawEmployeeCompensation(f.claimActor,{id:created.id,reason:"Withdraw the retained workspace cost proposal"},{db});
    expect(await getEmployeeCompensationCostWorkspace(f.claimActor,{runId:f.run.id},{db})).toMatchObject({canPrepare:true,blocked:null,proposals:[{id:created.id,state:"WITHDRAWN"}]});
    expect((await getEmployeeCompensationCostDetail(f.claimActor,{id:created.id},{db})).history.map(row=>row.action)).toEqual(["SUBMITTED","WITHDRAWN"]);
    expect(await facts(f.org)).toMatchObject({journals:before.journals,postings:before.postings});
  });

it("denies private cost workspace and source labels without both salary and financial source authority",async()=>{
    const f=await claimFixture(),created=await submitEmployeeCompensation(f.claimActor,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Retain source facts for private workspace checks"},{db}),foreign=await claimFixture();
    for(const ctx of[f.ctx,foreign.claimActor]){
      await expect(getEmployeeCompensationCostWorkspace(ctx,{runId:f.run.id},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
      await expect(getEmployeeCompensationCostDetail(ctx,{id:created.id},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
      await expect(recoverEmployeeCompensationSubmissionRequest(ctx,{runId:f.run.id,key:randomUUID()},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    }
    const authContext={...f.claimActor.authContext,permissions:new Set([...f.claimActor.authContext.permissions].filter(key=>key!=="staff_compensation:view"))};
    await expect(getEmployeeCompensationCostWorkspace({...f.claimActor,authContext},{runId:f.run.id},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    await expect(getEmployeeCompensationCostDetail({...f.claimActor,authContext},{id:created.id},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
  });

  it("rechecks the full run and original proxy work from the same ordered claim lines", async () => {
    const f = await claimFixture("PROXY");
    await withTenant(db, f.org, async tx => {
      const runs = new EmployeeCompensationRunRepository(tx, f.org);
      const run = await runs.find(f.run.id);
      const sources = await runs.claimSources(f.run.id);
      expect(sources[0].completionEvent?.id).toBe(run!.lines[0].completionEventId);
      expect(await runs.currentClaimReview(f.run.id)).toStrictEqual({ run, sources });
      expect(await new EmployeeCompensationRunRepository(tx, randomUUID()).currentClaimReview(f.run.id)).toBeNull();
    });
  });

  it("rolls back the original employee submission if an inserted line cannot be bound to its claim", async () => {
    const f = await claimFixture();
    const repository = EmployeeCompensationClaimRepository.prototype;
    const create = originalPrototypeMethod(repository, "createCosts");
    const spy = vi.spyOn(repository, "createCosts").mockImplementationOnce(async function(this: EmployeeCompensationClaimRepository, costs) {
      const inserted = await create.call(this, costs);
      return inserted.map(row => ({ ...row, claimId: randomUUID() }));
    });
    try {
      await expect(submitEmployeeCompensation(f.claimActor, {
        ...f.claimInput, idempotencyKey: randomUUID(), reason: "Check the original employee claim binding"
      }, { db })).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
      expect(spy).toHaveBeenCalledOnce();
    } finally { spy.mockRestore(); }
    await withTenant(db, f.org, async tx => {
      expect(await tx.employeeCompensationSubmission.count({where:{runId:f.run.id}})).toBe(0);
      expect(await tx.employeeCompensationClaim.count({where:{submission:{runId:f.run.id}}})).toBe(0);
      expect(await tx.employeeCompensationCost.count({where:{submission:{runId:f.run.id}}})).toBe(0);
    });
  });

it("recovers the exact cost request by an actor and run scoped nonce before and after actual worker execution",async()=>{
    const f=await claimFixture(),key=randomUUID();expect(await recoverEmployeeCompensationSubmissionRequest(f.claimActor,{runId:f.run.id,key},{db})).toEqual({request:null});
    const queued=await requestEmployeeCompensationSubmission(f.claimActor,{...f.claimInput,idempotencyKey:key,reason:"Recover this exact actual employee cost request"},{db});
    expect(await recoverEmployeeCompensationSubmissionRequest(f.claimActor,{runId:f.run.id,key},{db})).toMatchObject({request:{requestId:queued.requestId,state:"PENDING",idempotent:true}});
    const otherRun=await createEmployeeCompensationRun(f.ctx,{...f.input,idempotencyKey:randomUUID()},{db});
    await expect(recoverEmployeeCompensationSubmissionRequest(f.claimActor,{runId:otherRun.id,key},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    const event=await withTenant(db,f.org,tx=>tx.outboxEvent.findFirstOrThrow({where:{type:employeeCompensationSubmissionRequested,payload:{path:["requestId"],equals:queued.requestId}}}));
    const fullReads = vi.spyOn(EmployeeCompensationClaimRepository.prototype, "find");
    const executed = await executeEmployeeCompensationSubmissionReference({organizationId:f.org,outboxEventId:event.id},{db})
      .then(result => {
        // The submission and the enclosing worker must each verify the final claim once.
        expect(fullReads.mock.calls).toEqual([[result.submissionId], [result.submissionId]]);
        return result;
      }).finally(() => fullReads.mockRestore());
    expect(executed.state).toBe("SUCCEEDED");
    expect(await recoverEmployeeCompensationSubmissionRequest(f.claimActor,{runId:f.run.id,key},{db})).toEqual({request:{...executed,idempotent:true}});
    await withdrawEmployeeCompensation(f.claimActor,{id:executed.submissionId!,reason:"Retain recoverable proposal history after withdrawal"},{db});
    expect(await recoverEmployeeCompensationSubmissionRequest(f.claimActor,{runId:f.run.id,key},{db})).toMatchObject({request:{state:"SUCCEEDED",submissionId:executed.submissionId}});
    expect(await withTenant(db,f.org,tx=>tx.employeeCompensationSubmissionRequest.count({where:{runId:f.run.id}}))).toBe(1);
  });

it("paginates cost workspace history with an encrypted actor and run bound cursor",async()=>{
    const f=await claimFixture();for(let index=0;index<11;index++){
      const created=await submitEmployeeCompensation(f.claimActor,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Retain paginated actual cost proposal history "+index},{db});
      await withdrawEmployeeCompensation(f.claimActor,{id:created.id,reason:"Retain each original proposal before preparing another"},{db});
    }
    const first=await getEmployeeCompensationCostWorkspace(f.claimActor,{runId:f.run.id},{db});expect(first.proposals).toHaveLength(10);expect(first.next).toBeTruthy();
    const second=await getEmployeeCompensationCostWorkspace(f.claimActor,{runId:f.run.id,after:first.next!},{db});expect(second.proposals).toHaveLength(1);expect(second.next).toBeNull();expect(new Set([...first.proposals,...second.proposals].map(row=>row.id)).size).toBe(11);
    expect(first.next).not.toContain(f.org);expect(first.next).not.toContain(first.proposals[0].id);
    const other=await createEmployeeCompensationRun(f.ctx,{...f.input,idempotencyKey:randomUUID()},{db});
    await expect(getEmployeeCompensationCostWorkspace(f.claimActor,{runId:other.id,after:first.next!},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    const otherActor={organizationId:f.org,actorId:f.staffAccount.id,authContext:await authContextForAccount(f.org,f.staffAccount.id,{db})};
    await expect(getEmployeeCompensationCostWorkspace(otherActor,{runId:f.run.id,after:first.next!},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
  });

it("rolls back cost workspace disclosure when stored financial authority expires after the actual read",async()=>{
    const f=await claimFixture();await submitEmployeeCompensation(f.claimActor,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Retain actual cost proposal for late authority checks"},{db});
    const auditCount=()=>withTenant(db,f.org,tx=>tx.auditLog.count({where:{action:"finance.employee_compensation.costs_listed"}})),before=await auditCount();
    const original=Object.getOwnPropertyDescriptor(EmployeeCompensationClaimRepository.prototype,"workspaceStates")!.value as EmployeeCompensationClaimRepository["workspaceStates"],spy=vi.spyOn(EmployeeCompensationClaimRepository.prototype,"workspaceStates").mockImplementation(async function(this:EmployeeCompensationClaimRepository,...args){
      const result=await original.apply(this,args);await withTenant(db,f.org,async tx=>tx.roleAssignment.update({where:{id:f.financialGrant.id},data:{validTo:await new FinanceRepository(tx,f.org).clock()}}));return result;
    });
    try{await expect(getEmployeeCompensationCostWorkspace(f.claimActor,{runId:f.run.id},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);}finally{spy.mockRestore();}
    expect(await auditCount()).toBe(before);
    await expect(recoverEmployeeCompensationSubmissionRequest(f.claimActor,{runId:f.run.id,key:randomUUID()},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
  });

it("retains actual emergency employee owner notices as separate authorized slices without salary disclosure",async()=>{
    const f=await emergencyFixture();await withTenant(db,f.org,tx=>new NotificationRepository(tx,f.org).savePreferences(f.readers[0].account.id,{in_app:{enabled:false,account:true,operations:false,security:true},email:{security:true}}));
    const created=await submitEmployeeCompensation(f.claimActor,f.emergencyInput,{db});expect(created).toMatchObject({state:"APPROVED",approvalId:null});
    const notices=await withTenant(db,f.org,tx=>tx.notification.findMany({where:{kind:"employee_cost_emergency"},orderBy:{recipientId:"asc"}}));expect(notices).toHaveLength(2);
    const amounts=[];for(const reader of f.readers){const own=notices.find(row=>row.recipientId===reader.account.id)!,other=notices.find(row=>row.recipientId!==reader.account.id)!;
      expect(reader.ctx.authContext.permissions.has("staff_compensation:view")).toBe(false);const view=await getEmployeeCompensationNotice(reader.ctx,own.targetId,{db});amounts.push(view.amount);
      expect(view).toMatchObject({propertyName:null,purpose:f.claimInput.costs[0].note,currency:"MAD",ownerAmount:view.amount});
      for(const hidden of[f.run.id,f.run.purpose,f.performer.id,f.performer.displayName,f.property.name,other.recipientId,"500.25"])expect(JSON.stringify(view)).not.toContain(hidden);
      await expect(getEmployeeCompensationNotice(reader.ctx,other.targetId,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
      await expect(getEmployeeCompensationSubmission(reader.ctx,{id:created.id},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    }
    expect(amounts.sort()).toEqual(["250.12","250.13"]);expect(await submitEmployeeCompensation(f.claimActor,f.emergencyInput,{db})).toMatchObject({id:created.id,idempotent:true});
    expect(await withTenant(db,f.org,async tx=>({notices:await tx.notification.count({where:{kind:"employee_cost_emergency"}}),audits:await tx.auditLog.count({where:{action:"finance.employee_compensation.emergency_owner_notified",resourceId:created.id}})}))).toEqual({notices:2,audits:1});
    await withdrawEmployeeCompensation(f.claimActor,{id:created.id,reason:"Retain actual owner emergency notices after withdrawal"},{db});
    expect((await getEmployeeCompensationNotice(f.readers[0].ctx,notices.find(row=>row.recipientId===f.readers[0].account.id)!.targetId,{db})).purpose).toBe(f.claimInput.costs[0].note);
    expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("rolls back emergency employee submission when a configured owner has no delivered inbox receipt",async()=>{
    const f=await emergencyFixture(),spy=vi.spyOn(NotificationRepository.prototype,"publishMany").mockResolvedValue(undefined);
    try{await expect(submitEmployeeCompensation(f.claimActor,f.emergencyInput,{db})).rejects.toBeInstanceOf(ExpensePolicyUnavailableError);}finally{spy.mockRestore();}
    expect(await withTenant(db,f.org,async tx=>({sources:await tx.employeeCompensationSubmission.count(),costs:await tx.employeeCompensationCost.count(),notices:await tx.notification.count({where:{kind:"employee_cost_emergency"}}),events:await tx.outboxEvent.count({where:{payload:{path:["kind"],equals:"employee_cost_emergency"}}})}))).toEqual({sources:0,costs:0,notices:0,events:0});
    expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("rejects a fabricated employee emergency notice receipt at the actual deferred SQL boundary",async()=>{
    const f=await emergencyFixture(),spy=vi.spyOn(NotificationRepository.prototype,"publishEmployeeCostEmergencyNotices").mockResolvedValue({count:2});
    try{await expect(submitEmployeeCompensation(f.claimActor,f.emergencyInput,{db})).rejects.toThrow(/actual source inbox receipt/u);}finally{spy.mockRestore();}
    expect(await withTenant(db,f.org,tx=>tx.employeeCompensationSubmission.count())).toBe(0);expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("rolls back emergency work and delivered notices when an actual owner grant expires after deferred guards",async()=>{
    const f=await emergencyFixture(),original=Object.getOwnPropertyDescriptor(EmployeeCompensationClaimRepository.prototype,"flushGuards")!.value as EmployeeCompensationClaimRepository["flushGuards"];
    const spy=vi.spyOn(EmployeeCompensationClaimRepository.prototype,"flushGuards").mockImplementation(async function(this:EmployeeCompensationClaimRepository){await original.call(this);await withTenant(db,f.org,async tx=>tx.roleAssignment.update({where:{id:f.readers[0].grant.id},data:{validTo:await new FinanceRepository(tx,f.org).clock()}}));});
    try{await expect(submitEmployeeCompensation(f.claimActor,f.emergencyInput,{db})).rejects.toBeInstanceOf(ExpensePolicyUnavailableError);}finally{spy.mockRestore();}
    expect(await withTenant(db,f.org,async tx=>({sources:await tx.employeeCompensationSubmission.count(),notices:await tx.notification.count({where:{kind:"employee_cost_emergency"}})}))).toEqual({sources:0,notices:0});expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("preserves employee emergency source and inbox identity at the real SQL boundary",async()=>{
    const f=await emergencyFixture();await submitEmployeeCompensation(f.claimActor,f.emergencyInput,{db});
    const before=await withTenant(db,f.org,async tx=>({notice:await tx.notification.findFirstOrThrow({where:{kind:"employee_cost_emergency"}}),event:await tx.outboxEvent.findFirstOrThrow({where:{payload:{path:["kind"],equals:"employee_cost_emergency"}}})}));
    await expect(withTenant(db,f.org,tx=>tx.notification.deleteMany({where:{id:before.notice.id}}))).rejects.toThrow(/append-only/u);
    await expect(withTenant(db,f.org,tx=>tx.outboxEvent.deleteMany({where:{id:before.event.id}}))).rejects.toThrow(/append-only/u);
    await expect(withTenant(db,f.org,tx=>tx.notification.update({where:{id:before.notice.id},data:{recipientId:f.account.id}}))).rejects.toThrow(/identity is immutable/u);
    await expect(withTenant(db,f.org,tx=>tx.outboxEvent.update({where:{id:before.event.id},data:{payload:{kind:"employee_cost_emergency",recipientId:f.account.id,targetId:before.event.id,employeeNotice:{submissionId:randomUUID(),costId:randomUUID(),ownerId:f.costOwner.id}}}}))).rejects.toThrow(/identity is immutable/u);
    const unbound=randomUUID();await expect(withTenant(db,f.org,tx=>tx.outboxEvent.create({data:{id:unbound,organizationId:f.org,type:"notification.requested",idempotencyKey:"invalid-employee-cost:"+unbound,
      payload:{kind:"employee_cost_emergency",recipientId:f.account.id,targetId:unbound}}}))).rejects.toThrow(/actual source and frozen owner recipient/u);
    expect(await withTenant(db,f.org,async tx=>({notice:await tx.notification.findUniqueOrThrow({where:{id:before.notice.id}}),event:await tx.outboxEvent.findUniqueOrThrow({where:{id:before.event.id}})}))).toEqual(before);
  });

  it("denies an owner notice after actual owner authority expires without exposing the retained source",async()=>{
    const f=await emergencyFixture();await submitEmployeeCompensation(f.claimActor,f.emergencyInput,{db});const reader=f.readers[0],notice=await withTenant(db,f.org,tx=>tx.notification.findFirstOrThrow({where:{kind:"employee_cost_emergency",recipientId:reader.account.id}}));
    expect((await getEmployeeCompensationNotice(reader.ctx,notice.targetId,{db})).withdrawn).toBe(false);
    const capped={...reader.ctx,authContext:{...reader.ctx.authContext,assignments:reader.ctx.authContext.assignments!.map(assignment=>({...assignment,conditions:{maxAmount:"250.00"}}))}};
    await expect(getEmployeeCompensationNotice(capped,notice.targetId,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    await withTenant(db,f.org,async tx=>tx.roleAssignment.update({where:{id:reader.grant.id},data:{validTo:await new FinanceRepository(tx,f.org).clock()}}));
    await expect(getEmployeeCompensationNotice(reader.ctx,notice.targetId,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
  });

  it("opens the actual retained employee notice through the shared inbox with independently scoped owner access",async()=>{
    const f=await emergencyFixture();await submitEmployeeCompensation(f.claimActor,f.emergencyInput,{db});
    for(const reader of f.readers){const notice=await withTenant(db,f.org,tx=>tx.notification.findFirstOrThrow({where:{recipientId:reader.account.id,kind:"employee_cost_emergency"}})),actor={organizationId:f.org,accountId:reader.account.id,authContext:ownNotificationContext(reader.ctx.authContext,reader.account.id)};
      const page=await getNotificationPage(actor,{},{db});expect(page.items).toHaveLength(1);expect(page.items[0]).toMatchObject({id:notice.id,kind:"employee_cost_emergency",available:true});
      expect(await openNotification(actor,notice.id,"en",{db})).toBe(`/en/app/finance/employee-cost-notices/${notice.targetId}`);
    }
  });

  it.each([["SELF",false],["OFFLINE_SYNC",false],["PROXY",false],["PROXY",true]] as const)("retains actual %s work, person-only=%s, through exact create/read/cancel replays",async(method,noLogin)=>{
    const f=await fixture(method,noLogin),created=await createEmployeeCompensationRun(f.ctx,f.input,{db}),before=await sourceRows(f.org,created.id);
    expect(created).toMatchObject({kind:"COMPLETED_WORK_DRAFT",state:"DRAFT",total:{amount:"500.25",currency:"MAD"},lineCount:1,idempotent:false});
    expect(created.lines[0]).toMatchObject({taskId:f.taskId,personId:f.performer.id,assignmentId:f.contract.id,amount:{amount:"500.25",currency:"MAD"}});
    expect(await getEmployeeCompensationRun(f.ctx,{id:created.id},{db})).toMatchObject({id:created.id,total:created.total});
    expect(await createEmployeeCompensationRun(f.ctx,f.input,{db})).toMatchObject({id:created.id,idempotent:true});
    const input={id:created.id,reason:"Cancel this draft while retaining every original source"};
    expect(await cancelEmployeeCompensationRun(f.ctx,input,{db})).toMatchObject({idempotent:false});
    expect(await cancelEmployeeCompensationRun(f.ctx,input,{db})).toMatchObject({idempotent:true});
    const final=await getEmployeeCompensationRun(f.ctx,{id:created.id},{db});expect(final.state).toBe("CANCELLED");expect(final.history).toHaveLength(2);
    expect(await sourceRows(f.org,created.id)).toEqual(before);
    expect(JSON.stringify(final)).not.toMatch(/requestFingerprint|idempotencyKey|sourceSnapshot|policySnapshot|Private staff|Private address|validation_reason/u);
    expect(await facts(f.org)).toEqual({runs:1,lines:1,cancellations:1,createdAudits:1,cancelAudits:1,outbox:2,journals:0,postings:0});
  });

  it("serializes concurrent exact create and cancellation attempts without duplicated source, audit or outbox",async()=>{
    const f=await fixture(),created=await Promise.all(Array.from({length:3},()=>createEmployeeCompensationRun(f.ctx,f.input,{db})));
    expect(new Set(created.map(row=>row.id)).size).toBe(1);expect(created.filter(row=>!row.idempotent)).toHaveLength(1);
    const command={id:created[0].id,reason:"Serialize exact cancellation attempts without rewriting history"};
    const cancelled=await Promise.all(Array.from({length:3},()=>cancelEmployeeCompensationRun(f.ctx,command,{db})));
    expect(cancelled.filter(row=>!row.idempotent)).toHaveLength(1);expect(await facts(f.org)).toMatchObject({runs:1,lines:1,cancellations:1,createdAudits:1,cancelAudits:1,outbox:2,journals:0,postings:0});
  });

  it("prepares actual employee work costs through the canonical property allocation engine without posting or changing the original run",async()=>{
    const f=await claimFixture(),before=await sourceRows(f.org,f.run.id);
    const plan=await withTenant(db,f.org,async tx=>{const prepared=await prepareEmployeeCompensationClaimPolicy(f.claimActor,f.claimInput,tx);await prepared.recheck();return prepared;});
    expect(plan.total).toEqual({amount:"500.25",currency:"MAD"});expect(plan.costs).toHaveLength(1);expect(plan.stages).toEqual([]);
    expect(plan.costs[0]).toMatchObject({runLineId:f.run.lines[0].id,personId:f.performer.id,propertyId:f.property.id,completionEventId:f.run.lines[0].completionEventId,
      amount:{amount:"500.25",currency:"MAD"},policy:{sourceKind:"employee_compensation_run_line",allocation:{owner:{amount:"0.00",currency:"MAD"},alvillas:{amount:"500.25",currency:"MAD"},guest:{amount:"0.00",currency:"MAD"}}}});
    expect(await sourceRows(f.org,f.run.id)).toEqual(before);expect(await facts(f.org)).toMatchObject({runs:1,lines:1,journals:0,postings:0});
  });

  it("submits original positive work costs once under concurrent retries without recognizing or paying them",async()=>{
    const f=await claimFixture(),before=await sourceRows(f.org,f.run.id),input={...f.claimInput,idempotencyKey:randomUUID(),reason:"Submit the actual completed-work contractual costs"};
    const results=await Promise.all(Array.from({length:3},()=>submitEmployeeCompensation(f.claimActor,input,{db})));
    expect(new Set(results.map(result=>result.id)).size).toBe(1);expect(results.filter(result=>!result.idempotent)).toHaveLength(1);
    expect(results[0]).toMatchObject({runId:f.run.id,state:"APPROVED",claimCount:1,costCount:1,approvalId:null});
    await withTenant(db,f.org,async tx=>{const saved=await new EmployeeCompensationClaimRepository(tx,f.org).find(results[0].id);expect(saved?.costs[0]).toMatchObject({runLineId:f.run.lines[0].id,completionEventId:f.run.lines[0].completionEventId,currency:"MAD",claim:{personId:f.performer.id}});
      expect(saved?.costs[0].amount.toFixed(2)).toBe("500.25");expect(await tx.employeeCompensationSubmission.count()).toBe(1);expect(await tx.employeeCompensationClaim.count()).toBe(1);
      expect(await tx.auditLog.count({where:{action:"finance.employee_compensation.submitted"}})).toBe(1);expect(await tx.outboxEvent.count({where:{type:"EmployeeCompensationSubmitted"}})).toBe(1);});
    await expect(submitEmployeeCompensation(f.claimActor,{...input,reason:"Changed original proposal reason"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
    await expect(submitEmployeeCompensation(f.claimActor,{...input,amount:"1.00"},{db})).rejects.toBeInstanceOf(z.ZodError);
    expect(await sourceRows(f.org,f.run.id)).toEqual(before);expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it.each([["SELF",false],["OFFLINE_SYNC",false],["PROXY",false],["PROXY",true]] as const)("binds employee claims to the actual %s performer, including person-only=%s",async(method,noLogin)=>{
    const f=await claimFixture(method,noLogin),created=await submitEmployeeCompensation(f.claimActor,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Retain the actual completed-work beneficiary independently from validation"},{db}),detail=await getEmployeeCompensationSubmission(f.claimActor,{id:created.id},{db});
    expect(detail.costs[0]).toMatchObject({personId:f.performer.id,completionEventId:f.run.lines[0].completionEventId,amount:{amount:"500.25",currency:"MAD"}});
    expect(await withTenant(db,f.org,tx=>tx.employeeCompensationClaim.findUniqueOrThrow({where:{id:detail.costs[0].claimId}}))).toMatchObject({personId:f.performer.id});
    if(method==="PROXY")expect(f.performer.id).not.toBe(f.person.id);if(noLogin)expect(await withTenant(db,f.org,tx=>tx.userAccount.count({where:{personId:f.performer.id}}))).toBe(0);
    expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("uses the same actual run financial-record scope for employee proposal detail and audit disclosure",async()=>{
    const f=await claimFixture(),created=await submitEmployeeCompensation(f.claimActor,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Bind employee source and audit to this actual run authority"},{db});
    const scoped={...f.claimActor,authContext:{...f.claimActor.authContext,assignments:f.claimActor.authContext.assignments!.flatMap(assignment=>assignment.permissions.has("employee_payable:view")?
      [{...assignment,permissions:new Set([...assignment.permissions].filter(key=>key!=="employee_payable:view"))},{...assignment,permissions:new Set(["employee_payable:view"]),scope:{organizationId:f.org,scopeType:"financial_record" as const,scopeId:f.run.id}}]:[assignment])}};
    expect((await getEmployeeCompensationSubmission(scoped,{id:created.id},{db})).total.amount).toBe("500.25");
    const allowed=await listAuditHistory({...scoped,personId:f.person.id},{resourceType:"employee_compensation_submission",resourceId:created.id},{db});
    expect(allowed.rows.find(row=>row.action==="finance.employee_compensation.submitted")?.after).toMatchObject({submissionId:created.id,total:{amount:"500.25",currency:"MAD"}});
    const denied={...scoped,authContext:{...scoped.authContext,assignments:scoped.authContext.assignments.map(assignment=>assignment.scope.scopeType==="financial_record"?{...assignment,scope:{...assignment.scope,scopeId:randomUUID()}}:assignment)}};
    await expect(getEmployeeCompensationSubmission(denied,{id:created.id},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    const masked=await listAuditHistory({...denied,personId:f.person.id},{resourceType:"employee_compensation_submission",resourceId:created.id},{db});expect(masked.rows.find(row=>row.action==="finance.employee_compensation.submitted")?.after).toBe(maskedValue);
  });

  it("retains the actual run creator when financial source access is restricted to assigned records",async()=>{
    const f=await claimFixture(),caller={...f.claimActor,authContext:{...f.claimActor.authContext,assignments:f.claimActor.authContext.assignments!.flatMap(assignment=>assignment.permissions.has("financial_transaction:view")?
      [{...assignment,permissions:new Set([...assignment.permissions].filter(key=>key!=="financial_transaction:view"))},{...assignment,permissions:new Set(["financial_transaction:view"]),conditions:{...assignment.conditions,assignedToMe:true}}]:[assignment])}};
    const queued=await requestEmployeeCompensationSubmission(caller,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Retain original assigned financial source facts during queued work"},{db});expect(queued.state).toBe("PENDING");
    const event=await withTenant(db,f.org,tx=>tx.outboxEvent.findFirstOrThrow({where:{type:employeeCompensationSubmissionRequested,payload:{path:["requestId"],equals:queued.requestId}}}));
    const result=await executeEmployeeCompensationSubmissionReference({organizationId:f.org,outboxEventId:event.id},{db});expect(result.state).toBe("SUCCEEDED");expect(result.submissionId).toBeTruthy();
    expect((await getEmployeeCompensationSubmission(caller,{id:result.submissionId!},{db})).total.amount).toBe("500.25");expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
    const other=await withTenant(db,f.org,async tx=>{const person=await tx.person.create({data:{organizationId:f.org,displayName:"Different assigned-record financial reviewer"}});return{person,account:await tx.userAccount.create({data:{organizationId:f.org,personId:person.id}})};});
    await fixtures.reader({...f,...other},{permissions:["employee_payable:view","employee_payable:edit","staff_compensation:view"]});
    const restricted=await fixtures.reader({...f,...other},{permissions:["financial_transaction:view"],conditions:{assignedToMe:true}});
    await expect(getEmployeeCompensationSubmission(restricted.ctx,{id:result.submissionId!},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
  });

  it("queues immutable employee submission intent and commits one source with one success outcome across worker redeliveries",async()=>{
    const f=await claimFixture(),input={...f.claimInput,idempotencyKey:randomUUID(),reason:"Queue the actual completed-work cost review intent"},before=await sourceRows(f.org,f.run.id);
    const attempts=await Promise.all(Array.from({length:3},()=>requestEmployeeCompensationSubmission(f.claimActor,input,{db})));expect(new Set(attempts.map(result=>result.requestId)).size).toBe(1);expect(attempts.filter(result=>!result.idempotent)).toHaveLength(1);
    expect(attempts[0]).toMatchObject({state:"PENDING",submissionId:null,failureCode:null});expect(JSON.stringify(attempts)).not.toMatch(/authorizationCap|costs|500\.25|requestFingerprint/u);
    expect(await withTenant(db,f.org,tx=>tx.employeeCompensationSubmission.count())).toBe(0);
    const event=await withTenant(db,f.org,tx=>tx.outboxEvent.findFirstOrThrow({where:{type:employeeCompensationSubmissionRequested,payload:{path:["requestId"],equals:attempts[0].requestId}}}));
    expect(event.payload).toEqual({requestId:attempts[0].requestId});const reference={organizationId:f.org,outboxEventId:event.id};
    const results=await Promise.all(Array.from({length:2},()=>executeEmployeeCompensationSubmissionReference(reference,{db})));expect(new Set(results.map(result=>result.submissionId)).size).toBe(1);expect(results.filter(result=>!result.idempotent)).toHaveLength(1);
    expect(results[0]).toMatchObject({state:"SUCCEEDED",failureCode:null});expect(await getEmployeeCompensationSubmissionRequest(f.claimActor,{id:attempts[0].requestId},{db})).toMatchObject({state:"SUCCEEDED",submissionId:results[0].submissionId});
    const detail=await getEmployeeCompensationSubmission(f.claimActor,{id:results[0].submissionId!},{db});expect(detail).toMatchObject({state:"APPROVED",total:{amount:"500.25",currency:"MAD"},canWithdraw:true,costCount:1,claimCount:1});
    expect(detail.costs[0]).toMatchObject({personId:f.performer.id,runLineId:f.run.lines[0].id,amount:{amount:"500.25",currency:"MAD"},allocation:{alvillas:{amount:"500.25",currency:"MAD"}}});
    expect(JSON.stringify(detail)).not.toMatch(/policySnapshot|authorizationCap|requestFingerprint|idempotencyKey|sourceSnapshot|contractRule/u);
    await withTenant(db,f.org,async tx=>{expect(await tx.employeeCompensationSubmission.count()).toBe(1);expect(await tx.employeeCompensationSubmissionRequest.count()).toBe(1);expect(await tx.employeeCompensationSubmissionOutcome.count()).toBe(1);
      expect(await tx.auditLog.count({where:{action:"finance.employee_compensation.submission_completed"}})).toBe(1);});
    await expect(withTenant(db,f.org,tx=>tx.outboxEvent.update({where:{id:event.id},data:{payload:{requestId:randomUUID()}}}))).rejects.toThrow(/immutable/u);
    await expect(withTenant(db,f.org,tx=>tx.employeeCompensationSubmissionRequest.update({where:{id:attempts[0].requestId},data:{authorizationCap:{}}}))).rejects.toThrow();
    await withdrawEmployeeCompensation(f.claimActor,{id:results[0].submissionId!,reason:"Retain historical work and request after withdrawal"},{db});
    await cancelEmployeeCompensationRun(f.claimActor,{id:f.run.id,reason:"Cancel the original run after its proposal withdrawal"},{db});
    expect(await getEmployeeCompensationSubmissionRequest(f.claimActor,{id:attempts[0].requestId},{db})).toMatchObject({state:"SUCCEEDED",submissionId:results[0].submissionId});
    const history=await getEmployeeCompensationSubmission(f.claimActor,{id:results[0].submissionId!},{db});expect(history.state).toBe("WITHDRAWN");expect(history.history.map(event=>event.action)).toEqual(["SUBMITTED","WITHDRAWN"]);
    expect(await sourceRows(f.org,f.run.id)).toEqual(before);expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("rechecks queued caller restrictions and current stored financial authority before creating employee claims",async()=>{
    const f=await claimFixture(),input={...f.claimInput,idempotencyKey:randomUUID(),reason:"Require current authority for deferred employee review"},queued=await requestEmployeeCompensationSubmission(f.claimActor,input,{db});
    const event=await withTenant(db,f.org,tx=>tx.outboxEvent.findFirstOrThrow({where:{type:employeeCompensationSubmissionRequested,payload:{path:["requestId"],equals:queued.requestId}}}));
    await withTenant(db,f.org,tx=>tx.roleAssignment.update({where:{id:f.financialGrant.id},data:{validTo:new Date("2020-01-02")}}));
    const reference={organizationId:f.org,outboxEventId:event.id};expect(await executeEmployeeCompensationSubmissionReference(reference,{db})).toMatchObject({state:"DENIED",failureCode:"ACCESS_DENIED",submissionId:null,idempotent:false});
    expect(await executeEmployeeCompensationSubmissionReference(reference,{db})).toMatchObject({state:"DENIED",idempotent:true});
    await expect(getEmployeeCompensationSubmissionRequest(f.claimActor,{id:queued.requestId},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    expect(await withTenant(db,f.org,tx=>tx.employeeCompensationSubmission.count())).toBe(0);expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("retains terminal worker failure and rejects forged or foreign employee submission references",async()=>{
    const f=await claimFixture(),other=await claimFixture(),queued=await requestEmployeeCompensationSubmission(f.claimActor,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Keep an attributed exhausted employee submission outcome"},{db});
    const event=await withTenant(db,f.org,tx=>tx.outboxEvent.findFirstOrThrow({where:{type:employeeCompensationSubmissionRequested,payload:{path:["requestId"],equals:queued.requestId}}}));
    await expect(executeEmployeeCompensationSubmissionReference({organizationId:other.org,outboxEventId:event.id},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    await expect(executeEmployeeCompensationSubmissionReference({organizationId:f.org,outboxEventId:event.id},{db,eventType:"SupplierInvoiceRecognitionRequested"})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    await expect(getEmployeeCompensationSubmissionRequest(other.claimActor,{id:queued.requestId},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    const reference={organizationId:f.org,outboxEventId:event.id};expect(await failEmployeeCompensationSubmissionReference(reference,{db})).toMatchObject({state:"FAILED",failureCode:"EXECUTION_UNAVAILABLE",idempotent:false});
    expect(await executeEmployeeCompensationSubmissionReference(reference,{db})).toMatchObject({state:"FAILED",idempotent:true});expect(await withTenant(db,f.org,tx=>tx.employeeCompensationSubmission.count())).toBe(0);
    expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("retains the captured caller expiry despite wider stored employee submission authority",async()=>{
    const f=await claimFixture(),now=await withTenant(db,f.org,tx=>new FinanceRepository(tx,f.org).clock()),expires=new Date(now.getTime()+5000),caller={...f.claimActor,authContext:{...f.claimActor.authContext,
      assignments:f.claimActor.authContext.assignments!.map(assignment=>({...assignment,validTo:expires}))}};
    const queued=await requestEmployeeCompensationSubmission(caller,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Retain original restricted caller validity through deferred work"},{db});
    await withTenant(db,f.org,tx=>tx.$executeRaw`SELECT pg_sleep(5.1)`);
    const event=await withTenant(db,f.org,tx=>tx.outboxEvent.findFirstOrThrow({where:{type:employeeCompensationSubmissionRequested,payload:{path:["requestId"],equals:queued.requestId}}}));
    expect(await executeEmployeeCompensationSubmissionReference({organizationId:f.org,outboxEventId:event.id},{db})).toMatchObject({state:"DENIED",failureCode:"ACCESS_DENIED"});
    expect((await authContextForAccount(f.org,f.account.id,{db})).permissions.has("employee_payable:edit")).toBe(true);
    expect(await withTenant(db,f.org,tx=>tx.employeeCompensationSubmission.count())).toBe(0);expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("returns a durable source conflict when the actual earning contract changes before queued submission",async()=>{
    const f=await claimFixture(),queued=await requestEmployeeCompensationSubmission(f.claimActor,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Queue only this saved completed-work earning expectation"},{db});
    await saveTeamCompensation(f.ctx,{assignmentId:f.contract.id,expectedVersion:1,mode:"PER_JOB",amount:"750.00",currency:"MAD",effectiveFrom:"2020-01-02",reason:"Actual changed earning terms require a fresh expectation"},{db});
    const event=await withTenant(db,f.org,tx=>tx.outboxEvent.findFirstOrThrow({where:{type:employeeCompensationSubmissionRequested,payload:{path:["requestId"],equals:queued.requestId}}}));
    expect(await executeEmployeeCompensationSubmissionReference({organizationId:f.org,outboxEventId:event.id},{db})).toMatchObject({state:"CONFLICT",failureCode:"SOURCE_CHANGED",submissionId:null});
    expect(await withTenant(db,f.org,tx=>tx.employeeCompensationSubmission.count())).toBe(0);expect((await getEmployeeCompensationRun(f.ctx,{id:f.run.id},{db})).total.amount).toBe("500.25");
    expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("reserves completed work across separate drafts and releases it only through an attributed withdrawal",async()=>{
    const f=await claimFixture(),input={...f.claimInput,idempotencyKey:randomUUID(),reason:"Reserve this original work for employee cost review"},first=await submitEmployeeCompensation(f.claimActor,input,{db});
    const second=await createEmployeeCompensationRun(f.ctx,{...f.input,idempotencyKey:randomUUID()},{db}),retry={...input,runId:second.id,idempotencyKey:randomUUID(),costs:second.lines.map(line=>({...input.costs[0],runLineId:line.id}))};
    await expect(submitEmployeeCompensation(f.claimActor,retry,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
    await expect(cancelEmployeeCompensationRun(f.claimActor,{id:f.run.id,reason:"Must retain work while its employee claim is active"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
    const withdrawal={id:first.id,reason:"Withdraw the cost proposal before replacement review"};expect(await withdrawEmployeeCompensation(f.claimActor,withdrawal,{db})).toMatchObject({state:"WITHDRAWN",idempotent:false});
    expect(await withdrawEmployeeCompensation(f.claimActor,withdrawal,{db})).toMatchObject({id:first.id,idempotent:true});
    await expect(withdrawEmployeeCompensation(f.claimActor,{...withdrawal,reason:"Different withdrawal intent"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
    expect(await submitEmployeeCompensation(f.claimActor,retry,{db})).toMatchObject({runId:second.id,state:"APPROVED",idempotent:false});
    expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("protects employee claims and cost sources against raw rewrites, late append and incomplete submissions",async()=>{
    const f=await claimFixture(),created=await submitEmployeeCompensation(f.claimActor,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Persist actual immutable employee cost sources"},{db});
    const saved=await withTenant(db,f.org,tx=>new EmployeeCompensationClaimRepository(tx,f.org).find(created.id));expect(saved).toBeTruthy();const cost=saved!.costs[0];
    await expect(withTenant(db,f.org,tx=>tx.employeeCompensationCost.update({where:{id:cost.id},data:{amount:"1"}}))).rejects.toThrow();
    await expect(withTenant(db,f.org,tx=>tx.employeeCompensationClaim.deleteMany({where:{submissionId:created.id}}))).rejects.toThrow();
    await expect(withTenant(db,f.org,tx=>tx.employeeCompensationCost.create({data:{organizationId:f.org,submissionId:created.id,claimId:cost.claimId,runLineId:cost.runLineId,
      completionEventId:cost.completionEventId,propertyId:cost.propertyId,reservationId:cost.reservationId,amount:cost.amount,currency:cost.currency,category:cost.category,costCenter:cost.costCenter,note:cost.note,timezone:cost.timezone,policySnapshot:cost.policySnapshot as Prisma.InputJsonObject}}))).rejects.toThrow(/original submission/u);
    await expect(withTenant(db,f.org,tx=>tx.employeeCompensationSubmission.create({data:{organizationId:f.org,runId:f.run.id,submittedBy:f.account.id,idempotencyKey:randomUUID(),requestFingerprint:"0".repeat(64),costOn:saved!.costOn,
      emergency:false,reason:"Incomplete submission must never be admitted",snapshot:saved!.snapshot as Prisma.InputJsonObject}}))).rejects.toThrow(/every original positive source/u);
    expect(await withTenant(db,f.org,tx=>tx.employeeCompensationSubmission.count())).toBe(1);expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("rolls back the complete employee submission when financial authority expires after deferred source guards",async()=>{
    const f=await claimFixture(),original=Object.getOwnPropertyDescriptor(EmployeeCompensationClaimRepository.prototype,"flushGuards")!.value as EmployeeCompensationClaimRepository["flushGuards"];
    const spy=vi.spyOn(EmployeeCompensationClaimRepository.prototype,"flushGuards").mockImplementation(async function(this:EmployeeCompensationClaimRepository){await original.call(this);
      await withTenant(db,f.org,tx=>tx.roleAssignment.update({where:{id:f.financialGrant.id},data:{validTo:new Date("2020-01-02")}}));});
    try{await expect(submitEmployeeCompensation(f.claimActor,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Require final current employee cost financial authority"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);}finally{spy.mockRestore();}
    await withTenant(db,f.org,async tx=>{expect(await tx.employeeCompensationSubmission.count()).toBe(0);expect(await tx.employeeCompensationClaim.count()).toBe(0);expect(await tx.employeeCompensationCost.count()).toBe(0);expect(await tx.auditLog.count({where:{action:"finance.employee_compensation.submitted"}})).toBe(0);expect(await tx.outboxEvent.count({where:{type:"EmployeeCompensationSubmitted"}})).toBe(0);});
    expect(await facts(f.org)).toMatchObject({runs:1,lines:1,journals:0,postings:0});
  });

  it("requires actual salary and independent financial-source view before resolving employee work cost configuration",async()=>{
    const f=await claimFixture(),spy=vi.spyOn(ConfigRuleRepository.prototype,"scopedSnapshot");
    try{for(const key of["staff_compensation:view","financial_transaction:view"]){
      const denied={...f.claimActor,authContext:{...f.claimActor.authContext,permissions:new Set([...f.claimActor.authContext.permissions].filter(permission=>permission!==key))}};
      await expect(withTenant(db,f.org,tx=>prepareEmployeeCompensationClaimPolicy(denied,f.claimInput,tx))).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    }expect(spy).not.toHaveBeenCalled();}finally{spy.mockRestore();}
    expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("requires a fresh expected run when its original earning contract has changed before claim submission",async()=>{
    const f=await claimFixture(),before=await sourceRows(f.org,f.run.id);
    await saveTeamCompensation({...f.ctx,personId:f.person.id},{assignmentId:f.contract.id,expectedVersion:1,mode:"PER_JOB",amount:"750.00",currency:"MAD",effectiveFrom:"2020-01-02",reason:"Actual revised earning terms before proposing a claim"},{db});
    await expect(withTenant(db,f.org,tx=>prepareEmployeeCompensationClaimPolicy(f.claimActor,f.claimInput,tx))).rejects.toBeInstanceOf(EmployeeCompensationClaimSourceError);
    expect(await sourceRows(f.org,f.run.id)).toEqual(before);expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("checks the complete employee claim amount against financial-source caps before reading cost rules",async()=>{
    const f=await claimFixture(),taskId=await fixtures.completeTask(f),run=await createEmployeeCompensationRun(f.ctx,{...f.input,idempotencyKey:randomUUID(),jobs:[...f.input.jobs,{taskId,assignmentId:f.contract.id,confirmedAssignment:true}]},{db});
    const capped={...f.claimActor,authContext:{...f.claimActor.authContext,assignments:f.claimActor.authContext.assignments!.map(assignment=>assignment.permissions.has("financial_transaction:view")?{...assignment,conditions:{maxAmount:"750.00"}}:assignment)}};
    const input={...f.claimInput,runId:run.id,costs:run.lines.map(line=>({...f.claimInput.costs[0],runLineId:line.id}))},spy=vi.spyOn(ConfigRuleRepository.prototype,"scopedSnapshot");
    try{await expect(withTenant(db,f.org,tx=>prepareEmployeeCompensationClaimPolicy(capped,input,tx))).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);expect(spy).not.toHaveBeenCalled();}finally{spy.mockRestore();}
    expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("rejects a changed allocation policy or revoked financial grant during the retained employee claim recheck",async()=>{
    const f=await claimFixture();
    await expect(withTenant(db,f.org,async tx=>{
      const plan=await prepareEmployeeCompensationClaimPolicy(f.claimActor,f.claimInput,tx);
      await withTenant(db,f.org,other=>new ConfigRuleRepository(other,f.org).createVersion({key:"finance.expense_treatment",scopeType:"property",scopeId:f.property.id,
        effectiveFrom:new Date("2020-01-02"),value:{default_treatment:"OWNER_PAID"},reason:"Actual cost allocation change after original work plan"}));
      await plan.recheck();
    })).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    await expect(withTenant(db,f.org,async tx=>{
      const plan=await prepareEmployeeCompensationClaimPolicy(f.claimActor,f.claimInput,tx);
      await withTenant(db,f.org,other=>other.roleAssignment.update({where:{id:f.financialGrant.id},data:{validTo:new Date()}}));await plan.recheck();
    })).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("evaluates configured employee review thresholds against the complete run instead of separately smaller jobs",async()=>{
    const f=await claimFixture(),taskId=await fixtures.completeTask(f),run=await createEmployeeCompensationRun(f.ctx,{...f.input,idempotencyKey:randomUUID(),jobs:[...f.input.jobs,{taskId,assignmentId:f.contract.id,confirmedAssignment:true}]},{db});
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.approval_thresholds",scopeType:"organization",effectiveFrom:new Date("2020-01-02"),reason:"Explicit whole-run employee cost approval threshold",
      value:{thresholds:[{key:"whole_employee_cost",amount:"750.00",currency:"MAD",requires_approval_from:["finance"]}],routing:{finance:{people:[f.person.id],roles:[],assigned:false,channels:["in_app"]}}}}));
    const input={...f.claimInput,runId:run.id,costs:run.lines.map(line=>({...f.claimInput.costs[0],runLineId:line.id}))};
    const plan=await withTenant(db,f.org,tx=>prepareEmployeeCompensationClaimPolicy(f.claimActor,input,tx));
    expect(plan.total.amount).toBe("1000.50");expect(plan.stages).toHaveLength(2);
    expect(plan.stages.every(stage=>stage.kind==="finance"&&stage.amount==="500.25"&&stage.recipients.length===1&&stage.recipients[0]===f.account.id)).toBe(true);
    expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("routes configured owner cost review by actual ownership scope without granting access to employee salaries",async()=>{
    const f=await claimFixture();
    const source=await withTenant(db,f.org,async tx=>{
      await tx.propertyOwner.updateMany({where:{organizationId:f.org,propertyId:f.property.id},data:{shareBps:5000}});
      const second=await tx.owner.create({data:{organizationId:f.org,displayName:"Other actual employee work cost owner"}});
      await tx.propertyOwner.create({data:{organizationId:f.org,propertyId:f.property.id,ownerId:second.id,shareBps:5000,isPrimary:false}});
      const reviewers=[];for(const owner of[f.costOwner,second]){
        const person=await tx.person.create({data:{organizationId:f.org,displayName:"Actual scoped cost reviewer"}}),account=await tx.userAccount.create({data:{organizationId:f.org,personId:person.id,status:"ACTIVE"}});reviewers.push({owner,person,account});
      }return reviewers;
    });
    for(const reviewer of source){const actor=await fixtures.reader({...f,person:reviewer.person,account:reviewer.account},{scopeType:"owner",scopeId:reviewer.owner.id,permissions:["expense:view","expense:approve","expense:reject"]});expect(actor.ctx.authContext.permissions.has("staff_compensation:view")).toBe(false);}
    await withTenant(db,f.org,async tx=>{
      const rules=new ConfigRuleRepository(tx,f.org);
      await rules.createVersion({key:"finance.expense_treatment",scopeType:"property",scopeId:f.property.id,effectiveFrom:new Date("2020-01-02"),reason:"Actual configured owner funding for completed work",value:{default_treatment:"OWNER_PAID"}});
      await rules.createVersion({key:"finance.approval_thresholds",scopeType:"organization",effectiveFrom:new Date("2020-01-02"),reason:"Explicit independent owner cost review",value:{thresholds:[{key:"actual_owner_cost_review",requires_approval_from:["owner"]}],routing:{owner:{people:source.map(row=>row.person.id),roles:[],assigned:false,channels:["in_app"]}}}});
    });
    const plan=await withTenant(db,f.org,tx=>prepareEmployeeCompensationClaimPolicy(f.claimActor,f.claimInput,tx));
    expect(plan.stages).toHaveLength(2);expect(plan.stages.map(stage=>stage.amount).sort()).toEqual(["250.12","250.13"]);
    for(const stage of plan.stages)expect(stage.recipients).toEqual([source.find(row=>row.owner.id===stage.ownerId)!.account.id]);
    const submitted=await submitEmployeeCompensation(f.claimActor,{...f.claimInput,idempotencyKey:randomUUID(),reason:"Submit the two independently scoped actual owner cost slices"},{db});
    expect(submitted).toMatchObject({state:"PENDING_APPROVAL",claimCount:1,costCount:1});expect(submitted.approvalId).toBeTruthy();
    const actors=await Promise.all(source.map(async reviewer=>({organizationId:f.org,accountId:reviewer.account.id,authContext:await authContextForAccount(f.org,reviewer.account.id,{db})})));
    const stages=await withTenant(db,f.org,tx=>tx.approvalStage.findMany({where:{approvalId:submitted.approvalId!},orderBy:{position:"asc"},include:{recipients:true}}));
    for(const [index,actor]of actors.entries()){
      const visible=await getApproval(actor,submitted.approvalId!,{db});expect(visible.financial?.amount).toBe(stages.find(stage=>stage.ownerId===source[index].owner.id)!.amount.toFixed(2));
      await expect(getEmployeeCompensationSubmission({organizationId:f.org,actorId:actor.accountId,authContext:actor.authContext},{id:submitted.id},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
      expect(visible.history).toHaveLength(1);expect(visible.title).toBe(f.claimInput.costs[0].note);expect(actor.authContext.permissions.has("staff_compensation:view")).toBe(false);
      for(const privateValue of["500.25",f.run.purpose,f.performer.id,source[1-index].owner.id,source[1-index].account.id])expect(JSON.stringify(visible)).not.toContain(privateValue);
      await expect(getApproval(actor,submitted.approvalId!,{db,stageId:stages.find(stage=>stage.ownerId!==source[index].owner.id)!.id})).rejects.toBeInstanceOf(ApprovalAccessError);
    }
    const firstActor=actors.find(actor=>stages[0].recipients.some(recipient=>recipient.userAccountId===actor.accountId))!,lastActor=actors.find(actor=>actor.accountId!==firstActor.accountId)!;
    await expect(decideApproval(lastActor,{id:submitted.approvalId!,stageId:stages[0].id,decision:"APPROVED",reason:"Another owner cannot decide this cost slice"},{db})).rejects.toBeInstanceOf(ApprovalAccessError);
    await expect(decideApproval(lastActor,{id:submitted.approvalId!,stageId:stages[1].id,decision:"APPROVED",reason:"Require the actual configured review sequence"},{db})).rejects.toBeInstanceOf(ApprovalConflictError);
    const decision={id:submitted.approvalId!,stageId:stages[0].id,decision:"APPROVED",reason:"Approve only my original attributed work cost slice"};
    await decideApproval(firstActor,decision,{db});await decideApproval(firstActor,decision,{db});
    expect((await getApproval(lastActor,submitted.approvalId!,{db})).canApprove).toBe(true);
    await decideApproval(lastActor,{...decision,stageId:stages[1].id},{db});
    expect(await withTenant(db,f.org,tx=>tx.approvalRequest.findUniqueOrThrow({where:{id:submitted.approvalId!}}))).toMatchObject({state:"APPROVED"});
    const auditOnly=await fixtures.reader(f,{permissions:["audit_log:view"]}),withoutSalary={...auditOnly.ctx.authContext,permissions:new Set(["audit_log:view"]),assignments:[]};
    const denied=await listAuditHistory({...auditOnly.ctx,authContext:withoutSalary,personId:f.person.id},{resourceType:"employee_compensation_submission"},{db});
    expect(denied.rows.filter(row=>row.resourceId===submitted.id).every(row=>row.after===maskedValue)).toBe(true);
    expect(await facts(f.org)).toMatchObject({journals:0,postings:0});
  });

  it("recovers a real committed creation using only its original actor's nonce and current source authority",async()=>{
    const f=await fixture();expect(await recoverEmployeeCompensationRun(f.ctx,{key:f.input.idempotencyKey},{db})).toEqual({run:null});
    const created=await createEmployeeCompensationRun(f.ctx,f.input,{db}),before=await sourceRows(f.org,created.id);
    expect(await recoverEmployeeCompensationRun(f.ctx,{key:f.input.idempotencyKey},{db})).toMatchObject({run:{id:created.id,total:created.total}});
    const another=await withTenant(db,f.org,async tx=>{const person=await tx.person.create({data:{organizationId:f.org,displayName:"Other recovery reader"}});return{person,account:await tx.userAccount.create({data:{organizationId:f.org,personId:person.id}})};});
    const other=await fixtures.reader({...f,...another},{permissions:["employee_payable:view","employee_payable:create","staff_compensation:view"]});
    await expect(recoverEmployeeCompensationRun(other.ctx,{key:f.input.idempotencyKey},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    const denied={...f.ctx,authContext:{...f.ctx.authContext,permissions:new Set<string>()}};
    await expect(recoverEmployeeCompensationRun(denied,{key:f.input.idempotencyKey},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    await expect(recoverEmployeeCompensationRun(denied,{key:randomUUID()},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    expect(await sourceRows(f.org,created.id)).toEqual(before);expect(await facts(f.org)).toMatchObject({runs:1,lines:1,createdAudits:1,cancellations:0,journals:0,postings:0});
  });

  it("offers genuine completed work with every eligible overlapping contract and independent source labels",async()=>{
    const f=await fixture("PROXY",true),editor=await getEmployeeCompensationRunEditor(f.ctx,{db});
    expect(editor).toMatchObject({baseCurrency:"MAD",timezone:"UTC",maxPeriodDays:31});expect(editor.currencies).toContain("MAD");
    const alternate=await assignTeamRole({...f.ctx,personId:f.person.id},{personId:f.performer.id,roleId:f.role.id,scopeType:"organization",scopeId:null,userAccountId:null,
      validFrom:"2020-01-01",validTo:null,assignedToMe:false,reason:"Explicit overlapping contract choice for completed work"},{db});
    await saveTeamCompensation({...f.ctx,personId:f.person.id},{assignmentId:alternate.id,expectedVersion:0,mode:"PER_JOB",amount:"750.00",currency:"MAD",effectiveFrom:"2020-01-01",
      reason:"Canonical alternative organization-wide work contract"},{db});
    const options=await listEmployeeCompensationWork(f.ctx,{fromOn:f.input.fromOn,toOn:f.input.toOn,currency:"MAD"},{db});
    expect(options.items).toHaveLength(1);expect(options.items[0].taskId).toBe(f.taskId);
    expect(new Set(options.items[0].choices.map(row=>row.assignmentId))).toEqual(new Set([f.contract.id,alternate.id]));
    expect(options.items[0].choices.map(row=>row.rate.amount).sort()).toEqual(["500.25","750.00"]);
    for(const choice of options.items[0].choices)expect(choice).toMatchObject({personName:null,propertyName:null,completionMethod:"PROXY",validatorName:"Compensation administrator",contractVersion:1});
    expect(JSON.stringify(options)).not.toMatch(/Performer without login|Contract property|Private address|validation_reason|requestFingerprint|policySnapshot|sourceSnapshot/u);
    const picked=options.items[0].choices.find(row=>row.assignmentId===alternate.id)!;
    const created=await createEmployeeCompensationRun(f.ctx,{...f.input,jobs:[{taskId:f.taskId,assignmentId:picked.assignmentId,confirmedAssignment:true}]},{db});
    expect(created.total).toEqual({amount:"750.00",currency:"MAD"});expect(created.lines[0].assignmentId).toBe(alternate.id);
  });

  it("requires independent real salary access before resolving private rate configuration for selectable work",async()=>{
    const f=await fixture(),denied={...f.ctx,authContext:{...f.ctx.authContext,permissions:new Set([...f.ctx.authContext.permissions].filter(key=>key!=="staff_compensation:view"))}};
    const spy=vi.spyOn(ConfigRuleRepository.prototype,"resolveDatedScopeGroups");
    try{expect((await listEmployeeCompensationWork(denied,{fromOn:f.input.fromOn,toOn:f.input.toOn,currency:"MAD"},{db})).items).toEqual([]);expect(spy).not.toHaveBeenCalled();}finally{spy.mockRestore();}
    const capped={...f.ctx,authContext:{...f.ctx.authContext,assignments:f.ctx.authContext.assignments!.map(assignment=>assignment.permissions.has("staff_compensation:view")?{...assignment,conditions:{maxAmount:"400.00"}}:assignment)}};
    expect((await listEmployeeCompensationWork(capped,{fromOn:f.input.fromOn,toOn:f.input.toOn,currency:"MAD"},{db})).items).toEqual([]);
    expect(await facts(f.org)).toMatchObject({runs:0,lines:0,journals:0,postings:0});
  });

  it("paginates actual completed work with original PostgreSQL microseconds and binds the cursor to actor and earning filters",async()=>{
    const f=await fixture(),ids=[f.taskId];for(let index=0;index<27;index++)ids.push(await fixtures.completeTask(f));
    const input={fromOn:f.input.fromOn,toOn:f.input.toOn,currency:"MAD"},first=await listEmployeeCompensationWork(f.ctx,input,{db});
    expect(first.items).toHaveLength(25);expect(first.next).toBeTruthy();
    const cursor=z.object({at:z.string(),id:z.string()}).passthrough().parse(JSON.parse(decryptSecret(first.next!)));expect(cursor.at).toMatch(/\.\d{6}Z$/u);
    const actual=await withTenant(db,f.org,tx=>tx.$queryRaw<Array<{at:string}>>`SELECT to_char(completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM operation_task WHERE organization_id=${f.org}::uuid AND id=${cursor.id}::uuid`);
    expect(cursor.at).toBe(actual[0].at);
    const second=await listEmployeeCompensationWork(f.ctx,{...input,after:first.next},{db});expect(second.items).toHaveLength(3);expect(second.next).toBeNull();
    expect(new Set([...first.items,...second.items].map(row=>row.taskId))).toEqual(new Set(ids));
    await expect(listEmployeeCompensationWork(f.ctx,{...input,currency:"EUR",after:first.next},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    const other=await fixture();await expect(listEmployeeCompensationWork(other.ctx,{...input,after:first.next},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
  });

  it("denies a late source grant change after selectable labels and rate rules have been loaded",async()=>{
    const f=await fixture(),original=Object.getOwnPropertyDescriptor(EmployeeCompensationPickerRepository.prototype,"display")!.value as EmployeeCompensationPickerRepository["display"];
    const spy=vi.spyOn(EmployeeCompensationPickerRepository.prototype,"display").mockImplementation(async function(this:EmployeeCompensationPickerRepository,entries:Parameters<EmployeeCompensationPickerRepository["display"]>[0]){
      const rows=await original.call(this,entries);await withTenant(db,f.org,tx=>tx.roleAssignment.update({where:{id:f.runGrant.id},data:{validTo:new Date()}}));return rows;
    });
    try{await expect(listEmployeeCompensationWork(f.ctx,{fromOn:f.input.fromOn,toOn:f.input.toOn,currency:"MAD"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);}finally{spy.mockRestore();}
    expect(await withTenant(db,f.org,tx=>tx.auditLog.count({where:{action:"finance.employee_compensation_work.listed"}}))).toBe(0);
  });

  it("protects source names independently while retaining actual completed-work and contract evidence",async()=>{
    const f=await fixture("PROXY",true),created=await createEmployeeCompensationRun(f.ctx,f.input,{db});
    const hidden=await getEmployeeCompensationRunDetail(f.ctx,{id:created.id},{db});
    expect(hidden.labels).toEqual([expect.objectContaining({personName:null,propertyName:null,validatorName:"Compensation administrator",roleName:"Contracted pool work",contractVersion:1,
      completionMethod:"PROXY",sourceTitle:{en:"Perform contracted work",fr:"Réaliser le travail contractuel"},canViewTask:true})]);
    expect(JSON.stringify(hidden)).not.toMatch(/Performer without login|Contract property|Private address|validation_reason|sourceSnapshot|policySnapshot/u);
    const identity=await fixtures.reader(f,{permissions:["identity:view","property:view"],scopeType:"property",scopeId:f.property.id});
    const visible=await getEmployeeCompensationRunDetail(identity.ctx,{id:created.id},{db});
    expect(visible.labels[0]).toMatchObject({personName:"Performer without login",propertyName:"Contract property",validatorName:"Compensation administrator"});
    expect(visible.lines).toEqual(hidden.lines);expect(visible.total).toEqual(hidden.total);
    const operationallyRestricted={...identity.ctx,authContext:{...identity.ctx.authContext,permissions:new Set([...identity.ctx.authContext.permissions].filter(key=>key!=="task:view"))}};
    expect((await getEmployeeCompensationRunDetail(operationallyRestricted,{id:created.id},{db})).labels[0]).toMatchObject({sourceTitle:null,canViewTask:false,personName:"Performer without login"});
  });

  it("allows an actual performer to see their own name without granting unrelated identity or property details",async()=>{
    const f=await fixture(),created=await createEmployeeCompensationRun(f.ctx,f.input,{db});
    const worker=await fixtures.reader({...f,person:f.staff,account:f.staffAccount},{permissions:["employee_payable:view","staff_compensation:view"]});
    const detail=await getEmployeeCompensationRunDetail(worker.ctx,{id:created.id},{db});
    expect(detail.labels[0]).toMatchObject({personName:"Private staff member",propertyName:null,validatorName:null});expect(detail.canCancel).toBe(false);
  });

  it("rechecks independent identity authority immediately before returning source labels",async()=>{
    const f=await fixture(),created=await createEmployeeCompensationRun(f.ctx,f.input,{db}),grant=await fixtures.reader(f,{permissions:["identity:view","property:view"]});
    const before=await withTenant(db,f.org,tx=>tx.auditLog.count({where:{action:"finance.employee_compensation_run.viewed"}}));
    const original=Object.getOwnPropertyDescriptor(EmployeeCompensationRunRepository.prototype,"find")!.value as EmployeeCompensationRunRepository["find"];let reads=0;
    const spy=vi.spyOn(EmployeeCompensationRunRepository.prototype,"find").mockImplementation(async function(this:EmployeeCompensationRunRepository,id:string){
      const result=await original.call(this,id);if(++reads===3)await withTenant(db,f.org,tx=>tx.roleAssignment.update({where:{id:grant.grant.id},data:{validTo:new Date()}}));return result;
    });
    try{await expect(getEmployeeCompensationRunDetail(grant.ctx,{id:created.id},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);}finally{spy.mockRestore();}
    expect(await withTenant(db,f.org,tx=>tx.auditLog.count({where:{action:"finance.employee_compensation_run.viewed"}}))).toBe(before);
  });

  it("lists only independently authorized run totals and beneficiary aggregates with encrypted actor-bound cursors",async()=>{
    const f=await fixture();
    const created=[];for(let index=0;index<12;index++)created.push(await createEmployeeCompensationRun(f.ctx,{...f.input,idempotencyKey:randomUUID(),purpose:"Saved completed work run "+index},{db}));
    const first=await listEmployeeCompensationRuns(f.ctx,{query:"Saved completed",state:"draft"},{db});
    expect(first.runs).toHaveLength(10);expect(first.next).toBeTruthy();expect(first.canCreate).toBe(true);
    expect(first.next).not.toContain(created[0].id);expect(JSON.stringify(first)).not.toMatch(/Private staff|Contract property|idempotencyKey|sourceSnapshot|requestFingerprint/u);
    const second=await listEmployeeCompensationRuns(f.ctx,{query:"Saved completed",state:"draft",after:first.next},{db});expect(second.runs).toHaveLength(2);expect(second.next).toBeNull();
    expect(new Set([...first.runs,...second.runs].map(row=>row.id)).size).toBe(12);
    await expect(listEmployeeCompensationRuns(f.ctx,{query:"Changed filter",state:"draft",after:first.next},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    const foreign=await fixture();await expect(listEmployeeCompensationRuns(foreign.ctx,{query:"Saved completed",state:"draft",after:first.next},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    const extra=await fixtures.completeTask(f),large=await createEmployeeCompensationRun(f.ctx,{...f.input,idempotencyKey:randomUUID(),purpose:"Aggregate salary visibility cap",
      jobs:[...f.input.jobs,{taskId:extra,assignmentId:f.contract.id,confirmedAssignment:true}]},{db});
    const capped={...f.ctx,authContext:{...f.ctx.authContext,assignments:f.ctx.authContext.assignments!.map(assignment=>assignment.permissions.has("staff_compensation:view")?{...assignment,conditions:{maxAmount:"750.00"}}:assignment)}};
    expect((await listEmployeeCompensationRuns(capped,{query:"Aggregate salary"},{db})).runs).toEqual([]);
    await cancelEmployeeCompensationRun(f.ctx,{id:large.id,reason:"Retain original completed work during list filtering"},{db});
    expect((await listEmployeeCompensationRuns(f.ctx,{state:"cancelled"},{db})).runs.map(row=>row.id)).toEqual([large.id]);
    const denied={...f.ctx,authContext:{...f.ctx.authContext,permissions:new Set<string>()}};
    expect(await listEmployeeCompensationRuns(denied,{}, {db})).toMatchObject({runs:[],next:null,canCreate:false});
  });

  it("rolls back the list receipt when run authority expires after loading actual sources",async()=>{
    const f=await fixture(),created=await createEmployeeCompensationRun(f.ctx,f.input,{db});
    const before=await withTenant(db,f.org,tx=>tx.auditLog.count({where:{action:"finance.employee_compensation_run.listed"}}));
    const original=Object.getOwnPropertyDescriptor(EmployeeCompensationRunRepository.prototype,"findMany")!.value as EmployeeCompensationRunRepository["findMany"];
    const spy=vi.spyOn(EmployeeCompensationRunRepository.prototype,"findMany").mockImplementation(async function(this:EmployeeCompensationRunRepository,ids:readonly string[]){
      const rows=await original.call(this,ids);expect(ids).toContain(created.id);await withTenant(db,f.org,tx=>tx.roleAssignment.update({where:{id:f.runGrant.id},data:{validTo:new Date()}}));return rows;
    });
    try{await expect(listEmployeeCompensationRuns(f.ctx,{}, {db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);}finally{spy.mockRestore();}
    expect(await withTenant(db,f.org,tx=>tx.auditLog.count({where:{action:"finance.employee_compensation_run.listed"}}))).toBe(before);
  });

  it("binds the original creation and cancellation intent to their actual actor and reason",async()=>{
    const f=await fixture(),created=await createEmployeeCompensationRun(f.ctx,f.input,{db}),before=await facts(f.org);
    await expect(createEmployeeCompensationRun(f.ctx,{...f.input,purpose:"A different immutable intent"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
    const colleague=await withTenant(db,f.org,async tx=>{
      const person=await tx.person.create({data:{organizationId:f.org,displayName:"Other explicitly authorized finance colleague"}}),account=await tx.userAccount.create({data:{organizationId:f.org,personId:person.id}});
      return {person,account};
    });
    const other=await fixtures.reader({...f,...colleague},{permissions:["employee_payable:view","employee_payable:create","employee_payable:void","staff_compensation:view"]});
    await expect(createEmployeeCompensationRun(other.ctx,f.input,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
    expect(await facts(f.org)).toEqual(before);
    const command={id:created.id,reason:"Retain the original attributed cancellation reason"};await cancelEmployeeCompensationRun(f.ctx,command,{db});
    await expect(cancelEmployeeCompensationRun(f.ctx,{...command,reason:"Replace the attributed cancellation reason"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunConflictError);
    expect(await facts(f.org)).toMatchObject({cancellations:1,cancelAudits:1});
  });

  it("does not assemble a run salary total from individual jobs that merely fit a caller cap",async()=>{
    const f=await fixture(),taskId=await fixtures.completeTask(f),input={...f.input,jobs:[...f.input.jobs,{taskId,assignmentId:f.contract.id,confirmedAssignment:true as const}]};
    const authContext={...f.ctx.authContext,assignments:f.ctx.authContext.assignments!.map(assignment=>assignment.permissions.has("staff_compensation:view")?{...assignment,conditions:{maxAmount:"750.00"}}:assignment)};
    const original=Object.getOwnPropertyDescriptor(ConfigRuleRepository.prototype,"resolveDatedScopeGroups")!.value as ConfigRuleRepository["resolveDatedScopeGroups"],spy=vi.spyOn(ConfigRuleRepository.prototype,"resolveDatedScopeGroups");
    try{await expect(createEmployeeCompensationRun({...f.ctx,authContext},input,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);expect(spy).not.toHaveBeenCalled();}
    finally{spy.mockRestore();}
    expect(Object.getOwnPropertyDescriptor(ConfigRuleRepository.prototype,"resolveDatedScopeGroups")!.value as ConfigRuleRepository["resolveDatedScopeGroups"]).toBe(original);expect(await facts(f.org)).toMatchObject({runs:0,lines:0,createdAudits:0,outbox:0});
    const created=await createEmployeeCompensationRun(f.ctx,input,{db});expect(created.total.amount).toBe("1000.50");
    expect(await createEmployeeCompensationRun(f.ctx,{...input,jobs:[...input.jobs].reverse()},{db})).toMatchObject({id:created.id,idempotent:true});
  });

  it("retains conditional organization salary access for the actual beneficiary",async()=>{
    const f=await fixture(),self=await fixtures.reader({...f,person:f.staff,account:f.staffAccount},{permissions:["employee_payable:view","employee_payable:create","staff_compensation:view"],conditions:{assignedToMe:true,maxAmount:"500.25"}});
    const root=await fixtures.reader({...f,person:f.staff,account:f.staffAccount},{permissions:["employee_payable:view","employee_payable:create"]});
    const created=await createEmployeeCompensationRun(root.ctx,f.input,{db});expect(created.total.amount).toBe("500.25");
    expect(self.ctx.authContext.personId).toBe(f.staff.id);expect(await getEmployeeCompensationRun(root.ctx,{id:created.id},{db})).toMatchObject({id:created.id});
  });

  it("requires independent salary view before reading private run configuration",async()=>{
    const f=await fixture(),authContext={...f.ctx.authContext,permissions:new Set([...f.ctx.authContext.permissions].filter(key=>key!=="staff_compensation:view"))};
    const spy=vi.spyOn(ConfigRuleRepository.prototype,"resolveDatedScopeGroups");
    try{await expect(createEmployeeCompensationRun({...f.ctx,authContext},f.input,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);expect(spy).not.toHaveBeenCalled();}finally{spy.mockRestore();}
    expect(await facts(f.org)).toMatchObject({runs:0,lines:0,createdAudits:0,outbox:0});
  });

  it("rolls back every stored source and receipt when actual run authority expires after deferred guards",async()=>{
    const f=await fixture(),original=Object.getOwnPropertyDescriptor(EmployeeCompensationRunRepository.prototype,"flushGuards")!.value as EmployeeCompensationRunRepository["flushGuards"];
    const spy=vi.spyOn(EmployeeCompensationRunRepository.prototype,"flushGuards").mockImplementation(async function(this:EmployeeCompensationRunRepository){await original.call(this);
      await withTenant(db,f.org,tx=>tx.$executeRaw`UPDATE role_assignment SET valid_to=clock_timestamp() WHERE organization_id=${f.org}::uuid AND id=${f.runGrant.id}::uuid`);});
    try{await expect(createEmployeeCompensationRun(f.ctx,f.input,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);}finally{spy.mockRestore();}
    expect(await facts(f.org)).toMatchObject({runs:0,lines:0,cancellations:0,createdAudits:0,outbox:0,journals:0,postings:0});
  });

  it("rejects a run period outside its actual configured earning window",async()=>{
    const f=await fixture();await expect(createEmployeeCompensationRun(f.ctx,{...f.input,fromOn:"2020-01-01",toOn:"2020-01-01"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunPolicyError);
    expect(await facts(f.org)).toMatchObject({runs:0,lines:0,createdAudits:0,outbox:0});
  });

  it("isolates source, read, cancellation and raw cross-tenant access",async()=>{
    const a=await fixture(),b=await fixture(),created=await createEmployeeCompensationRun(a.ctx,a.input,{db});
    await expect(getEmployeeCompensationRun(b.ctx,{id:created.id},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    await expect(cancelEmployeeCompensationRun(b.ctx,{id:created.id,reason:"Foreign tenant must never cancel this run"},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    await expect(createEmployeeCompensationRun(b.ctx,{...b.input,jobs:a.input.jobs},{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);
    expect(await withTenant(db,b.org,tx=>tx.employeeCompensationRun.findMany({where:{id:created.id}}))).toEqual([]);
    expect(await facts(b.org)).toMatchObject({runs:0,lines:0,cancellations:0,createdAudits:0,outbox:0});
  });

  it("protects immutable run and source history at the actual SQL boundary",async()=>{
    const f=await fixture(),created=await createEmployeeCompensationRun(f.ctx,f.input,{db}),before=await sourceRows(f.org,created.id);
    await expect(withTenant(db,f.org,tx=>tx.employeeCompensationRun.update({where:{id:created.id},data:{purpose:"Rewrite original compensation intent"}}))).rejects.toThrow();
    await expect(withTenant(db,f.org,tx=>tx.employeeCompensationRunLine.deleteMany({where:{runId:created.id}}))).rejects.toThrow();
    expect(await sourceRows(f.org,created.id)).toEqual(before);
    await expect(withTenant(db,f.org,tx=>tx.employeeCompensationRun.create({data:{organizationId:f.org,createdBy:f.ctx.actorId,idempotencyKey:randomUUID(),requestFingerprint:"0".repeat(64),
      fromOn:before.run.fromOn,toOn:before.run.toOn,timezone:before.run.timezone,currency:before.run.currency,purpose:"Incomplete raw run",reason:"Incomplete raw run must never persist",
      policyRuleId:before.run.policyRuleId,policySnapshot:before.run.policySnapshot as Prisma.InputJsonObject}}))).rejects.toThrow(/compensation run requires/u);
    expect(await facts(f.org)).toMatchObject({runs:1,lines:1,createdAudits:1,outbox:1});
  });

  it("denies source append and a duplicate creation audit without rewriting the original run",async()=>{
    const f=await fixture(),first=await createEmployeeCompensationRun(f.ctx,f.input,{db}),taskId=await fixtures.completeTask(f);
    const second=await createEmployeeCompensationRun(f.ctx,{...f.input,idempotencyKey:randomUUID(),jobs:[{taskId,assignmentId:f.contract.id,confirmedAssignment:true}]},{db});
    const before=await sourceRows(f.org,first.id),other=(await sourceRows(f.org,second.id)).lines[0];
    await expect(withTenant(db,f.org,async tx=>{
      await tx.employeeCompensationRunLine.create({data:{...other,id:undefined,runId:first.id,sourceSnapshot:other.sourceSnapshot as Prisma.InputJsonObject}});
      await writeAuditEvent(tx,{organizationId:f.org,actorId:f.ctx.actorId,action:"finance.employee_compensation_run.created",resourceType:"employee_compensation_run",resourceId:first.id,
        after:{runId:first.id,kind:"COMPLETED_WORK_DRAFT",lineCount:2,total:{amount:"1000.50",currency:"MAD"}},reason:before.run.reason,requestId:randomUUID(),occurredAt:await new FinanceRepository(tx,f.org).clock()});
    })).rejects.toThrow(/compensation run requires/u);
    expect(await sourceRows(f.org,first.id)).toEqual(before);expect(await facts(f.org)).toMatchObject({runs:2,lines:2,createdAudits:2,outbox:2});
  });

  it("uses actual run and beneficiary authority when presenting financial audit history",async()=>{
    const f=await fixture(),created=await createEmployeeCompensationRun(f.ctx,f.input,{db});
    const allowed=await listAuditHistory({...f.ctx,personId:f.person.id},{resourceType:"employee_compensation_run"},{db});
    expect(allowed.rows.some(row=>row.resourceId===created.id&&JSON.stringify(row.after).includes("500.25"))).toBe(true);
    const auditOnly=await fixtures.reader(f,{permissions:["audit_log:view"]});
    const authContext={...auditOnly.ctx.authContext,permissions:new Set(["audit_log:view"]),assignments:auditOnly.ctx.authContext.assignments!.filter(assignment=>assignment.roleKey===undefined||!assignment.permissions.has("employee_payable:view")&&!assignment.permissions.has("staff_compensation:view"))};
    const denied=await listAuditHistory({...auditOnly.ctx,authContext,personId:f.person.id},{resourceType:"employee_compensation_run"},{db});
    expect(denied.rows.find(row=>row.resourceId===created.id)?.after).toBe(maskedValue);expect(JSON.stringify(denied.rows)).not.toContain("500.25");
  });

  it("rolls back stored evidence when the actual earning policy changes after deferred guards",async()=>{
    const f=await fixture(),original=Object.getOwnPropertyDescriptor(EmployeeCompensationRunRepository.prototype,"flushGuards")!.value as EmployeeCompensationRunRepository["flushGuards"];
    const spy=vi.spyOn(EmployeeCompensationRunRepository.prototype,"flushGuards").mockImplementation(async function(this:EmployeeCompensationRunRepository){
      await original.call(this);await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"staff.compensation_runs",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),
        value:{earning_date:"RECORDED_COMPLETION",timezone:"UTC",max_period_days:30},reason:"Actual concurrent replacement earning policy"}));
    });
    try{await expect(createEmployeeCompensationRun(f.ctx,f.input,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunPolicyError);}finally{spy.mockRestore();}
    expect(await facts(f.org)).toMatchObject({runs:0,lines:0,createdAudits:0,outbox:0,journals:0,postings:0});
  });

  it("rejects a property source that moves city after its actual private configuration read",async()=>{
    const f=await fixture(),replacement=await withTenant(db,f.org,tx=>tx.city.create({data:{organizationId:f.org,regionId:f.region.id,name:"Actual changed salary source city"}}));
    const original=Object.getOwnPropertyDescriptor(ConfigRuleRepository.prototype,"resolveDatedScopeGroups")!.value as ConfigRuleRepository["resolveDatedScopeGroups"];let changed=false;
    const spy=vi.spyOn(ConfigRuleRepository.prototype,"resolveDatedScopeGroups").mockImplementation(async function(this:ConfigRuleRepository,...args){
      const result=await original.apply(this,args);if(!changed&&args[0]==="staff.compensation"){changed=true;await withTenant(db,f.org,tx=>tx.property.update({where:{id:f.property.id},data:{cityId:replacement.id}}));}return result;
    });
    try{await expect(createEmployeeCompensationRun(f.ctx,f.input,{db})).rejects.toBeInstanceOf(EmployeeCompensationRunAccessError);expect(changed).toBe(true);}finally{spy.mockRestore();}
    expect(await facts(f.org)).toMatchObject({runs:0,lines:0,createdAudits:0,outbox:0});
  });

  describe("500-property completed-work acceptance",()=>{
    // Native Operations setup is separate from the 120-second Finance command budget.
    const prepareNativeSources=async()=>{
    const f=await fixture(),contract=await assignTeamRole(f.ctx,{personId:f.staff.id,roleId:f.role.id,scopeType:"organization",scopeId:null,validFrom:"2020-01-01",validTo:null,
      assignedToMe:false,reason:"Actual portfolio-wide per-job contract"},{db});
    await fixtures.rate(f,"PER_JOB","500.25",0,"2020-01-01",contract.id);
    const properties=await withTenant(db,f.org,tx=>tx.property.createManyAndReturn({data:Array.from({length:500},(_,index)=>({organizationId:f.org,name:`Actual run capacity villa ${index}`,
      addressLine1:"Dedicated local capacity fixture",city:f.city.name,cityId:f.city.id,regionId:f.region.id,timezone:"UTC",propertyType:"VILLA",bedrooms:1,bathrooms:1,maxGuests:2,amenities:[],photoUrls:[]}))}));
    const jobs:typeof f.input.jobs=[];
    for(const property of properties){const taskId=await fixtures.completeTask({...f,property});jobs.push({taskId,assignmentId:contract.id,confirmedAssignment:true});}
      return{f,contract,properties,jobs};
    };
    let nativeSources:Awaited<ReturnType<typeof prepareNativeSources>>;
    beforeAll(async()=>{nativeSources=await prepareNativeSources();},120000);
  it("persists actual completed work across 500 properties with constant source query count and paginated reads",async()=>{
    const{f,contract,properties,jobs}=nativeSources;
    const scoped=new URL(url!);scoped.username="alvillas_ops_tests";scoped.password="alvillas_ops_tests";
    const measured=new PrismaClient({datasourceUrl:scoped.toString(),log:[{emit:"event",level:"query"}]});
    const sample=transactionQueryMeter(listener=>measured.$on("query",listener));
    try{
      await measured.$connect();
      // Wait for the native COMMIT log before starting the next measurement.
      const measure=(selected:typeof jobs)=>sample(()=>createEmployeeCompensationRun(
        f.ctx,{...f.input,idempotencyKey:randomUUID(),jobs:selected},{db:measured}
      ));
      const one=await measure([{taskId:f.taskId,assignmentId:contract.id,confirmedAssignment:true}]),many=await measure(jobs);
      expect(one.result.total.amount).toBe("500.25");expect(many.result.total.amount).toBe("250125.00");expect(many.result.lineCount).toBe(500);
      expect(many.queries).toBe(one.queries);
      const first=await getEmployeeCompensationRun(f.ctx,{id:many.result.id},{db});expect(first.lines).toHaveLength(50);expect(first.nextCursor).toBeTruthy();
      const next=await getEmployeeCompensationRun(f.ctx,{id:many.result.id,after:first.nextCursor!},{db});expect(next.lines).toHaveLength(50);
      expect(new Set([...first.lines,...next.lines].map(line=>line.id)).size).toBe(100);expect(next.total.amount).toBe("250125.00");
      await fixtures.reader(f,{permissions:["employee_payable:edit"]});
      const costActor=await fixtures.reader(f,{permissions:["financial_transaction:view","expense:view","expense:approve","expense:reject"]});
      await withTenant(db,f.org,async tx=>{
        const owner=await tx.owner.create({data:{organizationId:f.org,displayName:"Actual portfolio work cost owner"}});
        await tx.propertyOwner.createMany({data:[f.property,...properties].map(property=>({organizationId:f.org,propertyId:property.id,ownerId:owner.id}))});
        const rules=new ConfigRuleRepository(tx,f.org);
        await rules.createVersion({key:"finance.expense_treatment",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),value:{default_treatment:"ALVILLAS_PAID"},reason:"Explicit portfolio completed-work cost allocation"});
        await rules.createVersion({key:"finance.approval_thresholds",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),value:{thresholds:[]},reason:"Explicit portfolio completed-work review policy"});
      });
      const portfolio=await withTenant(db,f.org,tx=>new EmployeeCompensationRunRepository(tx,f.org).find(many.result.id));expect(portfolio).toBeTruthy();
      const policy=await sample(()=>withTenant(measured,f.org,tx=>prepareEmployeeCompensationClaimPolicy(costActor.ctx,{runId:many.result.id,costOn:f.input.fromOn,emergency:false,
        costs:portfolio!.lines.map(line=>({runLineId:line.id,category:"staff",costCenter:null,note:"Review actual completed work across the property portfolio"}))},tx),{timeout:120000}));
      const costs=policy.result;
      expect(costs.total.amount).toBe("250125.00");expect(costs.costs).toHaveLength(500);
      const costMeasurement={actualCompletedProperties:500,actualSourceCosts:costs.costs.length,queries:policy.queries,connectionProbes:policy.connectionProbes,durationMs:Math.round(policy.elapsedMs),noFinancialMovements:true};
      if(process.env.AUT_RECORD_RUN_CAPACITY==="1")writeFileSync(".tmp/employee-claim-policy-capacity-500.json",JSON.stringify(costMeasurement,null,2),{flag:"wx"});
      console.info(JSON.stringify(costMeasurement));
      const command={runId:many.result.id,costOn:f.input.fromOn,emergency:false,idempotencyKey:randomUUID(),reason:"Submit the complete actual portfolio work through durable execution",
        costs:portfolio!.lines.map(line=>({runLineId:line.id,category:"staff",costCenter:null,note:"Review actual completed work across the property portfolio"}))};
      const requestStarted=performance.now(),queued=await requestEmployeeCompensationSubmission(costActor.ctx,command,{db:measured}),requestMs=Math.round(performance.now()-requestStarted);expect(queued.state).toBe("PENDING");
      const event=await withTenant(db,f.org,tx=>tx.outboxEvent.findFirstOrThrow({where:{type:employeeCompensationSubmissionRequested,payload:{path:["requestId"],equals:queued.requestId}}}));
      const workerStarted=performance.now(),finished=await executeEmployeeCompensationSubmissionReference({organizationId:f.org,outboxEventId:event.id},{db:measured}),workerMs=Math.round(performance.now()-workerStarted);
      expect(finished.state).toBe("SUCCEEDED");expect(finished.submissionId).toBeTruthy();
      const readStarted=performance.now(),submitted=await getEmployeeCompensationSubmission(costActor.ctx,{id:finished.submissionId!},{db}),detailMs=Math.round(performance.now()-readStarted);
      expect(submitted.total.amount).toBe("250125.00");expect(submitted.costCount).toBe(500);expect(submitted.claimCount).toBe(1);expect(submitted.costs).toHaveLength(50);expect(submitted.nextCursor).toBeTruthy();
      const following=await getEmployeeCompensationSubmission(costActor.ctx,{id:finished.submissionId!,after:submitted.nextCursor!},{db});expect(following.costs).toHaveLength(50);expect(new Set([...submitted.costs,...following.costs].map(cost=>cost.id)).size).toBe(100);
      const durableMeasurement={actualCompletedProperties:500,actualSourceCosts:500,requestMs,workerMs,detailMs,actualClaimCount:1,claimedAmount:submitted.total,noFinancialMovements:true};
      if(process.env.AUT_RECORD_EMPLOYEE_CLAIM_CAPACITY==="1")writeFileSync(".tmp/employee-submission-capacity-500.json",JSON.stringify(durableMeasurement,null,2),{flag:"wx"});
      console.info(JSON.stringify(durableMeasurement));
      expect(await facts(f.org)).toMatchObject({runs:2,lines:501,createdAudits:2,outbox:2,journals:0,postings:0});
      const measurement={actualCompletedProperties:500,sourceQueriesOne:one.queries,sourceQueries500:many.queries,
        connectionProbesOne:one.connectionProbes,connectionProbes500:many.connectionProbes,
        singleMs:Math.round(one.elapsedMs),portfolioMs:Math.round(many.elapsedMs),noFinancialMovements:true};
      if(process.env.AUT_RECORD_RUN_CAPACITY==="1"){mkdirSync(".tmp",{recursive:true});writeFileSync(".tmp/employee-run-capacity-500.json",JSON.stringify(measurement,null,2),{flag:"wx"});}
      console.info(JSON.stringify(measurement));
    }finally{await measured.$disconnect();}
  });
  });
});
