import { randomUUID } from "node:crypto";
import { listPaymentAccountChoices } from "@/modules/finance/application/payment-account-choices";
import { PaymentAccountChoiceAccessError } from "@/modules/finance/domain/payment-account-choices";
import { searchIdentityAccounts } from "@/modules/identity/application/identity-service";
import { IdentityAuthorizationError } from "@/modules/identity/application/identity-access";
import { execFileSync } from "node:child_process";
import { PrismaClient, type Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { provisionIntegrationRole } from "./support/database-role";
import { withTenant, type TenantTransactionRunner } from "@/platform/db/tenant";
import { authContextForAccount } from "@/platform/authz/account-context";
import { ensureStandardIdentitySetup } from "@/modules/identity/application/identity-service";
import { createExpenseDraft,createExpenseCorrectionDraft, updateExpenseDraft, submitExpense,getExpense,getExpenseDraftEditor,getExpenseEditor, ExpenseAccessError, ExpenseConflictError,ExpenseConfigurationError } from "@/modules/finance/application/expense-service";
import { getApproval, decideApproval } from "@/platform/approvals/approval-service";
import { ApprovalAccessError, ApprovalConflictError } from "@/platform/approvals/approval";
import { captureReservationCommissionSnapshots } from "@/platform/reservations/finance";
import type { ExpenseDraftInput } from "@/modules/finance/domain/expense";
import { saveAutomationRule, enqueueAutomationEvent, executeAutomationRun, previewAutomation } from "@/platform/automation/service";
import { AutomationRepository } from "@/platform/automation/repository";
import { FinanceRepository } from "@/modules/finance/infrastructure/finance-repository";
import { Money } from "@/platform/money/money";
import { NotificationRepository } from "@/platform/notifications/notification-repository";
import { resolveNotificationChannel } from "@/platform/notifications/notification-channel-service";
import { defaultNotificationPreferences } from "@/platform/notifications/notification-preferences";
import { ownNotificationContext } from "@/platform/notifications/notification";
import { getNotificationPage,openNotification,NotificationAccessError } from "@/platform/notifications/notification-service";
import { authorize } from "@/platform/authz/authorize";
import { ExpenseRepository } from "@/modules/finance/infrastructure/expense-repository";
import { presentAuditHistoryRow } from "@/modules/audit/application/audit-service";
import { AuditRepository } from "@/modules/audit/infrastructure/audit-repository";
import { maskedValue } from "@/platform/authz/present";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { evaluateExpensePolicy } from "@/modules/finance/application/finance-config-service";
import { postExpense,voidExpense } from "@/modules/finance/application/expense-posting-service";
import { writeAuditEvent } from "@/platform/audit/audit-writer";
import { closeAccountingPeriod, getAccountingPeriod, reopenAccountingPeriod } from "@/modules/finance/application/accounting-period-service";
import { AccountingPeriodRepository } from "@/modules/finance/infrastructure/accounting-period-repository";
import { AccountingPeriodClosedError } from "@/modules/finance/domain/accounting-period";
import { ApprovalRepository } from "@/platform/approvals/approval-repository";

const url = process.env.TEST_DATABASE_URL;
let admin: PrismaClient, db: PrismaClient;
async function fixture() {
  const org = randomUUID(); await admin.organization.create({ data: { id: org, name: "Dedicated native expense integration", baseCurrency: "MAD" } });
  await ensureStandardIdentitySetup(org, { db });
  return withTenant(db, org, async tx => {
    await tx.currency.upsert({ where: { code: "MAD" }, update: {}, create: { code: "MAD", name: "Dirham", minorUnit: 2 } });
    const person = await tx.person.create({ data: { organizationId: org, displayName: "Dedicated expense operator" } });
    const account = await tx.userAccount.create({ data: { organizationId: org, personId: person.id } });
    const property = await tx.property.create({ data: { organizationId: org, name: "Dedicated expense villa", addressLine1: "Local integration",
      city: "Marrakech", propertyType: "VILLA", bedrooms: 1, bathrooms: 1, maxGuests: 2, amenities: [], photoUrls: [] } });
    const bank = await tx.ledgerAccount.create({ data: { organizationId: org, code: "DEDICATED_EXPENSE_BANK", name: "Dedicated local bank", accountType: "ASSET_LOCATION", normalSide: "DEBIT" } });
    const role = await tx.role.create({ data: { organizationId: org, key: "expense_operator", name: "Dedicated expense author" } });
    const auditRole = await tx.role.create({ data: { organizationId: org, key: "expense_auditor", name: "Independent audit access" } });
    for (const [subject, keys] of [[role, ["expense:create", "expense:view", "expense:edit", "financial_transaction:view"]], [auditRole, ["audit_log:view", "audit_log:export"]]] as const) {
      const permissions = await tx.permission.findMany({ where: { key: { in: [...keys] } } }); expect(permissions).toHaveLength(keys.length);
      await tx.rolePermission.createMany({ data: permissions.map(permission => ({ organizationId: org, roleId: subject.id, permissionId: permission.id })) });
    }
    const grant = await tx.roleAssignment.create({ data: { organizationId: org, roleId: role.id, userAccountId: account.id, personId: person.id,
      scopeType: "property", scopeId: property.id, validFrom: new Date("2020-01-01") } });
    await tx.roleAssignment.create({ data: { organizationId: org, roleId: auditRole.id, userAccountId: account.id, personId: person.id,
      scopeType: "organization", validFrom: new Date("2020-01-01") } });
    const input = { propertyId: property.id, amount: "500.25", currency: "MAD", category: "maintenance", purpose: "Dedicated fictional repair",
      occurredOn: "2026-10-26", fundingAccountId: bank.id, emergency: false, idempotencyKey: randomUUID(), reason: "Dedicated native expense draft" };
    return { org, account, person, property, bank, grant, input };
  });
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function actor(f: Fixture) { return { organizationId: f.org, actorId: f.account.id,
  authContext: { ...await authContextForAccount(f.org, f.account.id, { db }), personId: f.person.id } }; }
const create = async (f: Fixture, input: ExpenseDraftInput = f.input) => createExpenseDraft(await actor(f), input, { db });
async function policy(f: Fixture, approval: Prisma.InputJsonObject = { thresholds: [] }) {
  return withTenant(db, f.org, async tx => {
    const owner = await tx.owner.create({ data: { organizationId: f.org, displayName: "Dedicated expense owner" } });
    await tx.propertyOwner.create({ data: { organizationId: f.org, propertyId: f.property.id, ownerId: owner.id } });
    const rules = new ConfigRuleRepository(tx, f.org);
    const allocation = await rules.createVersion({ key: "finance.expense_treatment", scopeType: "property", scopeId: f.property.id,
      effectiveFrom: new Date("2020-01-01"), reason: "Dedicated expense treatment", value: { default_treatment: "OWNER_PAID" } });
    await rules.createVersion({ key: "finance.approval_thresholds", scopeType: "property", scopeId: f.property.id,
      effectiveFrom: new Date("2020-01-01"), reason: "Dedicated explicit approval policy", value: approval });
    return { owner, allocation };
  });
}
async function approver(f: Fixture, scopeType: "property" | "owner", scopeId: string, financial:boolean|"view" = true) {
  const identity = await withTenant(db, f.org, async tx => {
    const person = await tx.person.create({ data: { organizationId: f.org, displayName: "Dedicated approval reviewer" } });
    const account = await tx.userAccount.create({ data: { organizationId: f.org, personId: person.id, email: `reviewer-${randomUUID()}@example.test` } });
    const role = await tx.role.create({ data: { organizationId: f.org, key: `dedicated_approval_${randomUUID()}`, name: "Dedicated scoped reviewer" } });
    const keys = financial==="view"?["expense:view"]:financial ? ["expense:view", "expense:approve", "expense:reject"] : ["property:view", "property:approve", "property:reject"];
    const permissions = await tx.permission.findMany({ where: { key: { in: keys } } }); expect(permissions).toHaveLength(keys.length);
    await tx.rolePermission.createMany({ data: permissions.map(permission => ({ organizationId: f.org, roleId: role.id, permissionId: permission.id })) });
    const grant = await tx.roleAssignment.create({ data: { organizationId: f.org, roleId: role.id, userAccountId: account.id, personId: person.id,
      scopeType, scopeId, validFrom: new Date("2020-01-01") } });
    return { person, account, grant };
  });
  return { ...identity, actor: { organizationId: f.org, accountId: identity.account.id, authContext: await authContextForAccount(f.org, identity.account.id, { db }) } };
}
async function pendingFinancialApproval() {
  const f = await fixture(), configured = await policy(f), reviewer = await approver(f, "owner", configured.owner.id);
  await withTenant(db, f.org, tx => new ConfigRuleRepository(tx, f.org).createVersion({ key: "finance.approval_thresholds", scopeType: "property", scopeId: f.property.id,
    effectiveFrom: new Date("2020-01-02"), reason: "Dedicated authority regression approval policy", value: {
      thresholds: [{ key: "required_owner", requires_approval_from: ["owner"] }],
      routing: { owner: { people: [reviewer.person.id], roles: [], assigned: false, channels: ["in_app"] } } } }));
  const draft = await create(f), submitted = await submitExpense(await actor(f), { id: draft.id, expectedVersion: 1, reason: "Dedicated authority regression submission" }, { db });
  const approval = await getApproval(reviewer.actor, submitted.approvalId!, { db });
  return { f, reviewer, draft, approval };
}
async function emergencyFixture(){
  const f=await fixture(),configured=await policy(f),receiver=await approver(f,"owner",configured.owner.id,"view");
  await withTenant(db,f.org,async tx=>{
    await new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.approval_thresholds",scopeType:"property",scopeId:f.property.id,
      effectiveFrom:new Date("2020-01-02"),reason:"Dedicated configured emergency exception",value:{thresholds:[{key:"emergency_owner",requires_approval_from:["owner"],emergency_bypass_owner:true}],
        routing:{owner:{people:[receiver.person.id],roles:[],assigned:false,channels:["in_app"]}}}});
    const defaults=defaultNotificationPreferences();await new NotificationRepository(tx,f.org).savePreferences(receiver.account.id,{...defaults,in_app:{...defaults.in_app,enabled:false,operations:false}});
  });
  const draft=await create(f,{...f.input,emergency:true});return{f,configured,receiver,draft,input:{id:draft.id,expectedVersion:1,reason:"Dedicated emergency owner notice"}};
}
async function postingGrant(f:Fixture,voiding=false){
  await withTenant(db,f.org,async tx=>{
    const keys=["expense:pay","financial_transaction:create",...(voiding?["expense:void","financial_transaction:void"]:[])];
    const permissions=await tx.permission.findMany({where:{key:{in:keys}}});expect(permissions).toHaveLength(keys.length);
    await tx.rolePermission.createMany({data:permissions.map(permission=>({organizationId:f.org,roleId:f.grant.roleId,permissionId:permission.id}))});
  });
}

async function accountingGrant(f:Fixture,keys:string[],scope:"organization"|"property"="organization"){
  return withTenant(db,f.org,async tx=>{
    const role=await tx.role.create({data:{organizationId:f.org,key:`period_${randomUUID()}`,name:"Dedicated accounting authority"}});
    const permissions=await tx.permission.findMany({where:{organizationId:f.org,key:{in:keys}}});expect(permissions).toHaveLength(keys.length);
    await tx.rolePermission.createMany({data:permissions.map(permission=>({organizationId:f.org,roleId:role.id,permissionId:permission.id}))});
    return tx.roleAssignment.create({data:{organizationId:f.org,roleId:role.id,userAccountId:f.account.id,personId:f.person.id,
      scopeType:scope,scopeId:scope==="organization"?null:f.property.id,validFrom:new Date("2020-01-01")}});
  });
}

async function accountingPolicy(f:Fixture){
  return withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.accounting_periods",scopeType:"organization",scopeId:null,
    effectiveFrom:new Date("2020-01-01"),reason:"Dedicated explicit accounting calendar",value:{timezone:"Europe/Paris",allow_early_close:false,max_reopen_seconds:60}}));
}
async function correctionFixture(){
  const f=await fixture();await policy(f);await postingGrant(f,true);
  const override=await accountingGrant(f,["financial_transaction:override"],"property"),draft=await create(f);
  const submission=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated original correction source"},{db});
  const posted=await postExpense(await actor(f),{id:draft.id,expectedVersion:submission.version,reason:"Dedicated original correction payment"},{db});
  const original=await getExpense(await actor(f),draft.id,{db});
  const revised=await createExpenseCorrectionDraft(await actor(f),{id:original.id,expectedVersion:original.version,amount:"600.25",idempotencyKey:randomUUID(),reason:"Dedicated revised invoice preparation"},{db});
  const approved=await submitExpense(await actor(f),{id:revised.id,expectedVersion:1,reason:"Dedicated separate corrected invoice policy"},{db});
  return{f,override,original,posted,command:{id:revised.id,expectedVersion:approved.version,currentPeriod:true,reason:"Dedicated atomic invoice correction payment"}};
}

async function postedExpenseForReversal(){
  const f=await fixture();
  await policy(f);
  await postingGrant(f);
  const draft=await create(f);
  const submitted=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated reversal authority source"},{db});
  const posted=await postExpense(await actor(f),{id:draft.id,expectedVersion:submitted.version,reason:"Dedicated original reversal authority payment"},{db});
  const input={id:draft.id,expectedVersion:posted.version,reason:"Dedicated original reversal authority reason"};
  return {f,posted,input};
}

const reversalHooks:{
  [Method in "lifecycleAudit"|"transition"]: (...args:Parameters<ExpenseRepository[Method]>)=>Promise<Awaited<ReturnType<ExpenseRepository[Method]>>>;
}=ExpenseRepository.prototype;

describe("native expenses on real PostgreSQL", () => {
  it("pages all actual funding accounts beyond the old 100-row cap and searches visible metadata without changing financial history",async()=>{
    const f=await fixture(),ctx=await actor(f);
    const added=await withTenant(db,f.org,async tx=>{
      const rows=Array.from({length:151},(_,index)=>({id:randomUUID(),organizationId:f.org,code:`PAGED_BANK_${index}`,name:`Actual paged funding ${index}`,accountType:"ASSET_LOCATION",normalSide:"DEBIT"}));
      await tx.ledgerAccount.createMany({data:rows});return rows;
    });
    const seen=new Set<string>();let after:string|undefined;
    for(let page=0;page<10;page++){
      const result=await listPaymentAccountChoices(ctx,{source:{kind:"expense",propertyId:f.property.id},query:"",after},{db});
      expect(result.accounts.length).toBeLessThanOrEqual(50);for(const row of result.accounts){expect(seen.has(row.id)).toBe(false);seen.add(row.id);expect(Object.keys(row).sort()).toEqual(["code","id","name"]);}
      if(!result.next)break;after=result.next;
    }
    expect(seen).toEqual(new Set([f.bank.id,...added.map(row=>row.id)]));
    const target=added[150],matches:string[]=[];after=undefined;
    for(let page=0;page<10;page++){
      const result=await listPaymentAccountChoices(ctx,{source:{kind:"expense",propertyId:f.property.id},query:target.name,after},{db});matches.push(...result.accounts.map(row=>row.id));if(!result.next)break;after=result.next;
    }
    expect(matches).toEqual([target.id]);
    const pinned=await listPaymentAccountChoices(ctx,{source:{kind:"expense",propertyId:f.property.id},query:"does not match",selectedId:target.id},{db});
    expect(pinned.selected).toEqual({id:target.id,name:target.name,code:target.code});
    await withTenant(db,f.org,async tx=>{expect(await tx.financialTransaction.count()).toBe(0);expect(await tx.posting.count()).toBe(0);expect(await tx.expense.count()).toBe(0);expect(await tx.auditLog.count({where:{action:"finance.payment_accounts.viewed"}})).toBeGreaterThan(0);});
  });
  it("requires both held and fresh property authority and does not disclose a foreign tenant's funding account",async()=>{
    const f=await fixture(),foreign=await fixture(),ctx=await actor(f),input={source:{kind:"expense",propertyId:f.property.id},query:"",selectedId:foreign.bank.id},privateName=`Actual foreign private bank ${randomUUID()}`;
    await withTenant(db,foreign.org,tx=>tx.ledgerAccount.update({where:{id:foreign.bank.id},data:{name:privateName}}));
    const result=await listPaymentAccountChoices(ctx,input,{db});expect(result.selected).toBeNull();expect(JSON.stringify(result)).not.toContain(privateName);expect(JSON.stringify(result)).not.toContain(foreign.bank.id);
    await expect(listPaymentAccountChoices({...ctx,authContext:{...ctx.authContext,permissions:new Set(),assignments:[]}},input,{db})).rejects.toBeInstanceOf(PaymentAccountChoiceAccessError);
    await expect(listPaymentAccountChoices(ctx,{...input,source:{kind:"expense",propertyId:foreign.property.id}},{db})).rejects.toBeInstanceOf(ExpenseAccessError);
    await withTenant(db,f.org,tx=>tx.roleAssignment.update({where:{id:f.grant.id},data:{archivedAt:new Date()}}));
    await expect(listPaymentAccountChoices(ctx,input,{db})).rejects.toBeInstanceOf(PaymentAccountChoiceAccessError);
  });
  it("binds opaque funding pagination to its tenant, actor, source and search without releasing hidden record IDs",async()=>{
    const f=await fixture(),other=await fixture(),ctx=await actor(f);
    await withTenant(db,f.org,tx=>tx.ledgerAccount.createMany({data:Array.from({length:51},(_,index)=>({organizationId:f.org,code:`CURSOR_BANK_${index}`,name:`Actual cursor funding ${index}`,accountType:"ASSET_LOCATION",normalSide:"DEBIT"}))}));
    const source={kind:"expense",propertyId:f.property.id},first=await listPaymentAccountChoices(ctx,{source,query:""},{db});expect(first.next).toBeTruthy();
    expect(first.accounts.every(row=>!first.next!.includes(row.id))).toBe(true);
    for(const input of[{source,query:"changed search",after:first.next},{source,query:"",after:first.next!.slice(0,-3)+"xyz"},{source:{kind:"revenue"},query:"",after:first.next}])await expect(listPaymentAccountChoices(ctx,input,{db})).rejects.toBeInstanceOf(PaymentAccountChoiceAccessError);
    await expect(listPaymentAccountChoices(await actor(other),{source:{kind:"expense",propertyId:other.property.id},query:"",after:first.next},{db})).rejects.toBeInstanceOf(PaymentAccountChoiceAccessError);
    expect((await listPaymentAccountChoices(ctx,{source,query:"",after:first.next},{db})).accounts).toHaveLength(2);
  });
  it("keeps a linked staff wallet pinned only with independent wallet view authority",async()=>{
    const f=await fixture(),wallet=await withTenant(db,f.org,async tx=>{
      const account=await tx.ledgerAccount.create({data:{organizationId:f.org,code:`STAFF_WALLET_${f.person.id.replaceAll("-","").toUpperCase()}`,name:"Actual private funding wallet",accountType:"STAFF_WALLET",normalSide:"DEBIT"}});
      await tx.teamWallet.create({data:{organizationId:f.org,personId:f.person.id,ledgerAccountId:account.id,createdBy:f.account.id}});return account;
    });
    const input={source:{kind:"expense",propertyId:f.property.id},query:wallet.id,selectedId:wallet.id};
    expect((await listPaymentAccountChoices(await actor(f),input,{db})).selected).toBeNull();
    const grant=await accountingGrant(f,["wallet:view"]);
    expect((await listPaymentAccountChoices(await actor(f),input,{db})).selected?.id).toBe(wallet.id);
    const held=await actor(f);await withTenant(db,f.org,tx=>tx.roleAssignment.update({where:{id:grant.id},data:{archivedAt:new Date()}}));
    expect((await listPaymentAccountChoices(held,input,{db})).selected).toBeNull();
  });
  it("rejects changed funding metadata after reading it and rolls back the private read audit",async()=>{
    const f=await fixture(),ctx=await actor(f),original=Object.getOwnPropertyDescriptor(FinanceRepository.prototype,"paymentAccountChoicePage")!.value as (this:FinanceRepository,input:Parameters<FinanceRepository["paymentAccountChoicePage"]>[0])=>ReturnType<FinanceRepository["paymentAccountChoicePage"]>;let changed=false;
    const spy=vi.spyOn(FinanceRepository.prototype,"paymentAccountChoicePage").mockImplementation(async function(this:FinanceRepository,input){
      const result=await original.call(this,input);
      if(!changed){changed=true;await withTenant(db,f.org,tx=>tx.ledgerAccount.update({where:{id:f.bank.id},data:{name:"Changed after the actual read"}}));}
      return result;
    });
    try{await expect(listPaymentAccountChoices(ctx,{source:{kind:"expense",propertyId:f.property.id},query:"Dedicated"},{db})).rejects.toBeInstanceOf(PaymentAccountChoiceAccessError);}finally{spy.mockRestore();}
    await withTenant(db,f.org,async tx=>expect(await tx.auditLog.count({where:{action:"finance.payment_accounts.viewed"}})).toBe(0));
  });
  it("keeps revenue funding separate from property expense authority and searches the authorized chart by exact account identity",async()=>{
    const f=await fixture(),input={source:{kind:"revenue"},query:f.bank.id};
    await expect(listPaymentAccountChoices(await actor(f),input,{db})).rejects.toBeInstanceOf(PaymentAccountChoiceAccessError);
    await accountingGrant(f,["financial_transaction:create","financial_transaction:view"]);
    expect((await listPaymentAccountChoices(await actor(f),input,{db})).accounts.map(row=>row.id)).toEqual([f.bank.id]);
  });
  it("searches and pages identity accounts beyond 100 users while retaining tenant isolation and current authorization",async()=>{
    const f=await fixture(),foreign=await fixture();await accountingGrant(f,["identity:view"]);
    await withTenant(db,f.org,async tx=>{
      for(let index=0;index<101;index++){
        const person=await tx.person.create({data:{organizationId:f.org,displayName:`Actual searchable user ${index}`}});
        await tx.userAccount.create({data:{organizationId:f.org,personId:person.id,email:`actual-search-${index}@example.test`}});
      }
    });
    const actorContext={...await actor(f),personId:f.person.id},first=await searchIdentityAccounts(actorContext,{query:""},{db});
    expect(first.accounts).toHaveLength(100);expect(first.next).not.toBeNull();
    const second=await searchIdentityAccounts(actorContext,{query:"",after:first.next!},{db});expect(second.accounts).toHaveLength(2);expect(second.next).toBeNull();
    expect(new Set([...first.accounts,...second.accounts].map(row=>row.id)).size).toBe(102);
    expect((await searchIdentityAccounts(actorContext,{query:f.person.displayName},{db})).accounts.map(row=>row.id)).toEqual([f.account.id]);
    expect((await searchIdentityAccounts(actorContext,{query:"actual-search-100@example.test"},{db})).accounts).toHaveLength(1);
    expect((await searchIdentityAccounts(actorContext,{query:"",after:foreign.account.id},{db})).accounts).toEqual([]);
    await expect(searchIdentityAccounts({...actorContext,authContext:{...actorContext.authContext,permissions:new Set(),assignments:[]}},{query:""},{db})).rejects.toBeInstanceOf(IdentityAuthorizationError);
    await withTenant(db,f.org,tx=>tx.roleAssignment.updateMany({where:{userAccountId:f.account.id},data:{archivedAt:new Date()}}));
    await expect(searchIdentityAccounts(actorContext,{query:"actual-search"},{db})).rejects.toBeInstanceOf(IdentityAuthorizationError);
  });
  it.each(["view", "approve", "reject", "scope", "condition"] as const)("preserves caller financial approval restrictions for %s", async restriction => {
    const { f, reviewer, draft, approval } = await pendingFinancialApproval(), original = reviewer.actor.authContext;
    const authContext = restriction === "scope" ? { ...original, assignments: original.assignments?.map(assignment => ({ ...assignment,
      scope: { organizationId: f.org, scopeType: "property" as const, scopeId: randomUUID() } })) } : restriction === "condition" ?
      { ...original, assignments: original.assignments?.map(assignment => ({ ...assignment, conditions: { maxAmount: "1.00" } })) } :
      { ...original, permissions: new Set([...original.permissions].filter(permission => permission !== `expense:${restriction}`)) };
    const caller = { ...reviewer.actor, authContext };
    if (["view", "scope", "condition"].includes(restriction)) await expect(getApproval(caller, approval.id, { db })).rejects.toBeInstanceOf(ApprovalAccessError);
    else expect((await getApproval(caller, approval.id, { db }))[restriction === "approve" ? "canApprove" : "canReject"]).toBe(false);
    await expect(decideApproval(caller, { id: approval.id, stageId: approval.stageId, decision: restriction === "reject" ? "REJECTED" : "APPROVED",
      reason: "A restricted caller cannot decide financial work" }, { db })).rejects.toBeInstanceOf(ApprovalAccessError);
    await withTenant(db, f.org, async tx => {
      expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).state).toBe("PENDING");
      expect((await tx.expense.findUniqueOrThrow({ where: { id: draft.id } })).state).toBe("PENDING_APPROVAL");
      expect(await tx.auditLog.count({ where: { action: "expense.approval_stage_decided" } })).toBe(0);
    });
  });
  it.each([["APPROVED", "stage"], ["REJECTED", "stage"], ["APPROVED", "expense"], ["REJECTED", "expense"]] as const)("rolls back %s when financial authority expires during the actual %s row wait", async (decision, source) => {
    const { f, reviewer, draft, approval } = await pendingFinancialApproval();
    let acquired!: (pid: number) => void, release!: () => void;
    const ready = new Promise<number>(resolve => { acquired = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    const blocker = withTenant(db, f.org, async tx => {
      if (source === "stage") await tx.$queryRaw`SELECT id FROM approval_stage WHERE organization_id=${f.org}::uuid AND id=${approval.stageId}::uuid FOR UPDATE`;
      else await tx.$queryRaw`SELECT id FROM expense WHERE organization_id=${f.org}::uuid AND id=${draft.id}::uuid FOR UPDATE`;
      const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`; acquired(row.pid); await gate;
    });
    const pid = await ready, observe = source === "stage" ? vi.spyOn(ApprovalRepository.prototype, "decideStage") : vi.spyOn(ExpenseRepository.prototype, "transition");
    const attempt = decideApproval(reviewer.actor, { id: approval.id, stageId: approval.stageId, decision,
      reason: "A decision waiting on its actual source row" }, { db }).then(value => ({ value, error: null }), (error: unknown) => ({ value: null, error }));
    try {
      await Promise.race([expect.poll(() => observe.mock.calls.length, { timeout: 10000 }).toBe(1),
        attempt.then(result => { throw Error("Decision settled before its source row wait", { cause: result.error }); })]);
      await expect.poll(() => withTenant(db, f.org, async tx => {
        const [row] = await tx.$queryRaw<Array<{ waiting: boolean }>>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND ${pid}::int=ANY(pg_blocking_pids(pid))) AS waiting`;
        return row.waiting;
      })).toBe(true);
      await withTenant(db, f.org, tx => tx.$executeRaw`UPDATE role_assignment SET valid_to=clock_timestamp() WHERE organization_id=${f.org}::uuid AND id=${reviewer.grant.id}::uuid`);
    } finally { release(); await blocker; observe.mockRestore(); }
    expect((await attempt).error).toBeInstanceOf(ApprovalAccessError);
    await withTenant(db, f.org, async tx => {
      expect((await tx.approvalStage.findUniqueOrThrow({ where: { id: approval.stageId } })).state).toBe("PENDING");
      expect((await tx.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).state).toBe("PENDING");
      expect((await tx.expense.findUniqueOrThrow({ where: { id: draft.id } })).state).toBe("PENDING_APPROVAL");
      expect(await tx.auditLog.count({ where: { action: { in: ["expense.approval_stage_decided", "expense.approved", "expense.rejected"] } } })).toBe(0);
      expect(await tx.outboxEvent.count({ where: { type: "ApprovalDecided" } })).toBe(0);
    });
  });
  it("posts an approved expense from a linked staff wallet through the existing expense ledger",async()=>{
    const f=await fixture();await policy(f);await postingGrant(f);
    await accountingGrant(f,["wallet:view","wallet:pay"]);
    const wallet=await withTenant(db,f.org,async tx=>{
      const account=await tx.ledgerAccount.create({data:{organizationId:f.org,code:`STAFF_WALLET_${f.person.id.replaceAll("-","").toUpperCase()}`,name:"Dedicated linked employee wallet",accountType:"STAFF_WALLET",normalSide:"DEBIT"}});
      await tx.teamWallet.create({data:{organizationId:f.org,personId:f.person.id,ledgerAccountId:account.id,createdBy:f.account.id}});return account;
    });
    const input={...f.input,fundingAccountId:wallet.id};
    const editor=await getExpenseEditor(await actor(f),f.property.id,{db},wallet.id);
    expect(editor.accounts.some(account=>account.id===wallet.id)).toBe(true);
    const draft=await create(f,input),submitted=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated wallet expense approval"},{db});
    const posted=await postExpense(await actor(f),{id:draft.id,expectedVersion:submitted.version,reason:"Dedicated approved wallet payment"},{db});
    await withTenant(db,f.org,async tx=>{
      const lines=await tx.posting.findMany({where:{transactionId:posted.transactionId}});
      expect(lines).toHaveLength(2);expect(lines.find(line=>line.ledgerAccountId===wallet.id)).toMatchObject({side:"CREDIT",currency:"MAD"});
      expect(lines.find(line=>line.ledgerAccountId===wallet.id)?.amount.toString()).toBe("500.25");
      expect(await tx.expenseSubmission.count({where:{expenseId:draft.id}})).toBe(1);
      expect(await tx.auditLog.count({where:{resourceId:draft.id,action:"expense.posted"}})).toBe(1);
    });
  });
  it("requires independent wallet spending and reversal authority beyond property finance access",async()=>{
    const f=await fixture();await policy(f);await postingGrant(f,true);
    const wallet=await withTenant(db,f.org,async tx=>{
      const account=await tx.ledgerAccount.create({data:{organizationId:f.org,code:`STAFF_WALLET_${f.person.id.replaceAll("-","").toUpperCase()}`,name:"Dedicated protected employee wallet",accountType:"STAFF_WALLET",normalSide:"DEBIT"}});
      const link=await tx.teamWallet.create({data:{organizationId:f.org,personId:f.person.id,ledgerAccountId:account.id,createdBy:f.account.id}});return{account,link};
    });
    const input={...f.input,fundingAccountId:wallet.account.id};
    await expect(create(f,input)).rejects.toBeInstanceOf(ExpenseAccessError);
    await accountingGrant(f,["wallet:view"]);
    const draft=await create(f,input),submitted=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated wallet authorization approval"},{db});
    const command={id:draft.id,expectedVersion:submitted.version,reason:"Dedicated protected wallet payment"};
    expect((await getExpense(await actor(f),draft.id,{db})).canPost).toBe(false);
    await expect(postExpense(await actor(f),command,{db})).rejects.toBeInstanceOf(ExpenseAccessError);
    const pay=await accountingGrant(f,["wallet:pay"]);
    await withTenant(db,f.org,tx=>tx.roleAssignment.update({where:{id:pay.id},data:{scopeType:"wallet",scopeId:randomUUID()}}));
    await expect(postExpense(await actor(f),command,{db})).rejects.toBeInstanceOf(ExpenseAccessError);
    await withTenant(db,f.org,tx=>tx.roleAssignment.update({where:{id:pay.id},data:{scopeId:wallet.link.id,conditions:{maxAmount:"100"}}}));
    await expect(postExpense(await actor(f),command,{db})).rejects.toBeInstanceOf(ExpenseAccessError);
    await withTenant(db,f.org,async tx=>{
      expect(await tx.financialTransaction.count()).toBe(0);expect(await tx.auditLog.count({where:{action:"expense.posted"}})).toBe(0);
      await tx.roleAssignment.update({where:{id:pay.id},data:{conditions:{}}});
    });
    const paid=await postExpense(await actor(f),command,{db}),undo={id:draft.id,expectedVersion:paid.version,reason:"Dedicated wallet payment reversal"};
    expect((await getExpense(await actor(f),draft.id,{db})).canVoid).toBe(false);
    await expect(voidExpense(await actor(f),undo,{db})).rejects.toBeInstanceOf(ExpenseAccessError);
    await accountingGrant(f,["wallet:void"]);
    const reversed=await voidExpense(await actor(f),undo,{db});
    await withTenant(db,f.org,async tx=>{
      const lines=await tx.posting.findMany({where:{ledgerAccountId:wallet.account.id},orderBy:{createdAt:"asc"}});
      expect(lines.map(line=>({side:line.side,amount:line.amount.toString()}))).toEqual([{side:"CREDIT",amount:"500.25"},{side:"DEBIT",amount:"500.25"}]);
      expect((await tx.financialTransaction.findUniqueOrThrow({where:{id:reversed.reversalTransactionId}})).reversesTransactionId).toBe(paid.transactionId);
    });
  });
  it("rechecks independent wallet spending after waiting for the accounting-period lock",async()=>{
    const f=await fixture();await policy(f);await postingGrant(f);const grant=await accountingGrant(f,["wallet:view","wallet:pay"]);
    const wallet=await withTenant(db,f.org,async tx=>{
      const account=await tx.ledgerAccount.create({data:{organizationId:f.org,code:`STAFF_WALLET_${f.person.id.replaceAll("-","").toUpperCase()}`,name:"Dedicated wait-protected wallet",accountType:"STAFF_WALLET",normalSide:"DEBIT"}});
      await tx.teamWallet.create({data:{organizationId:f.org,personId:f.person.id,ledgerAccountId:account.id,createdBy:f.account.id}});return account;
    });
    const draft=await create(f,{...f.input,fundingAccountId:wallet.id}),submitted=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated wallet period-wait approval"},{db});
    const ctx=await actor(f);let release!:()=>void,acquired!:(pid:number)=>void;
    const gate=new Promise<void>(resolve=>{release=resolve}),ready=new Promise<number>(resolve=>{acquired=resolve});
    const blocker=withTenant(db,f.org,async tx=>{
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${f.org+":accounting-period"},0))::text`;
      const [row]=await tx.$queryRaw<Array<{pid:number}>>`SELECT pg_backend_pid() AS pid`;acquired(row.pid);await gate;
    });
    const pid=await ready,observe=vi.spyOn(AccountingPeriodRepository.prototype,"assertPostingOpen");
    const attempt=postExpense(ctx,{id:draft.id,expectedVersion:submitted.version,reason:"Dedicated wallet pending authorization"},{db})
      .then(value=>({value,error:null}),(error:unknown)=>({value:null,error}));
    try{
      await Promise.race([expect.poll(()=>observe.mock.calls.length,{timeout:10000}).toBe(1),attempt.then(outcome=>{throw Error("Posting settled before the held period lock",{cause:outcome.error})})]);
      await expect.poll(()=>withTenant(db,f.org,async tx=>{
        const [row]=await tx.$queryRaw<Array<{waiting:boolean}>>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND ${pid}::int=ANY(pg_blocking_pids(pid))) AS waiting`;return row.waiting;
      })).toBe(true);
      await withTenant(db,f.org,tx=>tx.$executeRaw`UPDATE role_assignment SET valid_to=clock_timestamp() WHERE organization_id=${f.org}::uuid AND id=${grant.id}::uuid`);
    }finally{release();await blocker;observe.mockRestore()}
    expect((await attempt).error).toBeInstanceOf(ExpenseAccessError);
    await withTenant(db,f.org,async tx=>{expect(await tx.financialTransaction.count()).toBe(0);expect(await tx.auditLog.count({where:{action:"expense.posted"}})).toBe(0);expect((await tx.expense.findUniqueOrThrow({where:{id:draft.id}})).state).toBe("APPROVED")});
  });
  beforeAll(async () => {
    if (!url || !["localhost", "127.0.0.1"].includes(new URL(url).hostname)) throw new Error("Local PostgreSQL is required");
    execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
    admin = new PrismaClient({ datasourceUrl: url }); await provisionIntegrationRole(admin, "alvillas_ops_tests");
    const scoped = new URL(url); scoped.username = "alvillas_ops_tests"; scoped.password = "alvillas_ops_tests"; db = new PrismaClient({ datasourceUrl: scoped.toString() });
  });
  afterAll(async () => { await db?.$disconnect(); await admin?.$disconnect(); });
  it("rejects a backdated correction even when its journal is inserted before the revised expense draft",async()=>{
    const {f,original,posted}=await correctionFixture(),ctx=await actor(f),reason="Dedicated insertion-order correction integrity";
    for(const direction of[-1,1])await expect(withTenant(db,f.org,async tx=>{
      const expenses=new ExpenseRepository(tx,f.org),clock=await expenses.clock(),amount=Money.of("600.25","MAD");
      const source=await tx.financialTransaction.findUniqueOrThrow({where:{id:posted.transactionId},include:{postings:true}});
      const wrongDate=new Date(clock.now);wrongDate.setUTCMonth(wrongDate.getUTCMonth()+direction*2,1);
      const journal=await new FinanceRepository(tx,f.org).createFinancialTransaction({reference:`EXPENSE:${clock.id}`,occurredAt:wrongDate,
        description:f.input.purpose,idempotencyKey:`expense:${clock.id}:posted`,createdBy:f.account.id,
        postings:source.postings.map(line=>({ledgerAccountId:line.ledgerAccountId,side:z.enum(["DEBIT","CREDIT"]).parse(line.side),
          amount,bucket:line.bucket,dimensions:{...z.record(z.string(),z.unknown()).parse(line.dimensions),expense_id:clock.id}}))});
      const revised=await expenses.create(clock.id,{...f.input,amount:"600.25",idempotencyKey:randomUUID(),reason},f.account.id,
        {correctsExpenseId:original.id,correctsExpenseVersion:original.version});
      await writeAuditEvent(tx,{organizationId:f.org,actorId:f.account.id,action:"expense.created",resourceType:"expense",resourceId:revised.id,
        propertyScopeId:f.property.id,after:{id:revised.id,correctsExpenseId:original.id,correctsExpenseVersion:original.version},reason,requestId:randomUUID(),occurredAt:clock.now});
      await writeAuditEvent(tx,{organizationId:f.org,actorId:f.account.id,action:"finance.expense.correction_requested",resourceType:"financial_transaction",resourceId:source.id,
        propertyScopeId:f.property.id,after:{originalExpenseId:original.id,originalExpenseVersion:original.version,correctionExpenseId:revised.id,amount:amount.toJSON()},reason,requestId:randomUUID(),occurredAt:clock.now});
      const runner:TenantTransactionRunner={$transaction:work=>work(tx)};
      const submitted=await submitExpense(ctx,{id:revised.id,expectedVersion:1,reason},{db:runner});expect(submitted.state).toBe("APPROVED");
      const reversed=await voidExpense(ctx,{id:original.id,expectedVersion:original.version,reason},{db:runner});
      const row=await expenses.find(revised.id);expect(row?.submission).not.toBeNull();
      expect((await expenses.transition(revised.id,submitted.version,"APPROVED","POSTED",f.account.id,journal.id)).count).toBe(1);
      await writeAuditEvent(tx,{organizationId:f.org,actorId:f.account.id,action:"expense.posted",resourceType:"expense",resourceId:revised.id,
        propertyScopeId:f.property.id,before:{state:"APPROVED",version:submitted.version},
        after:{state:"POSTED",version:submitted.version+1,transactionId:journal.id,submissionId:row!.submission!.id,amount:amount.toJSON(),postingDateMode:"CURRENT_OPEN_PERIOD"},reason,requestId:randomUUID(),occurredAt:clock.now});
      await writeAuditEvent(tx,{organizationId:f.org,actorId:f.account.id,action:"finance.expense.correction_posted",resourceType:"financial_transaction",resourceId:journal.id,
        propertyScopeId:f.property.id,after:{originalExpenseId:original.id,originalExpenseVersion:original.version,originalTransactionId:source.id,
          reversalTransactionId:reversed.reversalTransactionId,correctionExpenseId:revised.id,transactionId:journal.id,submissionId:row!.submission!.id,
          originalAmount:Money.of(original.amount,original.currency).toJSON(),correctedAmount:amount.toJSON()},reason,requestId:randomUUID(),occurredAt:clock.now});
      await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE");
      throw new Error("Roll back an unexpectedly permitted backdated correction");
    })).rejects.toThrow("expense correction must create a new journal in the current open period");
    await withTenant(db,f.org,async tx=>{
      expect(await tx.financialTransaction.count()).toBe(1);expect((await tx.expense.findUniqueOrThrow({where:{id:original.id}})).state).toBe("POSTED");
      expect(await tx.auditLog.count({where:{action:"finance.expense.correction_posted"}})).toBe(0);
    });
  });
  it("rolls back both journals when correction override is revoked during a real period-lock wait",async()=>{
    const {f,override,original,posted,command}=await correctionFixture(),ctx=await actor(f);
    let announce!:()=>void,release!:()=>void;
    const acquired=new Promise<void>(resolve=>{announce=resolve}),gate=new Promise<void>(resolve=>{release=resolve});
    const holder=admin.$transaction(async tx=>{await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${f.org+":accounting-period"},0))::text`;announce();await gate;},{timeout:30000});
    await acquired;const pending=postExpense(ctx,command,{db}).then(value=>({ok:true as const,value}),error=>({ok:false as const,error: error as unknown}));
    try{
      await vi.waitFor(async()=>{
        const waiting=await admin.$queryRaw<Array<{count:bigint}>>`SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory' AND query LIKE '%app_financial_period_is_open%'`;
        expect(Number(waiting[0].count)).toBeGreaterThan(0);
      },{timeout:5000});
      await withTenant(db,f.org,tx=>tx.roleAssignment.update({where:{id:override.id},data:{archivedAt:new Date()}}));
    }finally{release();await holder;}
    const result=await pending;expect(result.ok).toBe(false);if(!result.ok)expect(result.error).toBeInstanceOf(ExpenseAccessError);
    await withTenant(db,f.org,async tx=>{
      expect(await tx.financialTransaction.count()).toBe(1);expect(await tx.financialTransaction.count({where:{reversesTransactionId:posted.transactionId}})).toBe(0);
      expect(await tx.auditLog.count({where:{action:{in:["expense.voided","finance.expense.correction_posted"]}}})).toBe(0);
      expect((await tx.expense.findUniqueOrThrow({where:{id:original.id}})).state).toBe("POSTED");
      expect((await tx.expense.findUniqueOrThrow({where:{id:command.id}})).state).toBe("APPROVED");
    });
  });
  it("rejects an otherwise balanced correction without its linked financial audit and retains the original payment",async()=>{
    const {f,original,command}=await correctionFixture();
    const fault:TenantTransactionRunner={$transaction:(work,options)=>db.$transaction(async tx=>{
      const audit=new Proxy(tx.auditLog,{get(target,key){
        if(key==="create")return(args:Prisma.AuditLogCreateArgs)=>tx.auditLog.create({...args,data:args.data.action==="finance.expense.correction_posted"?
          {...args.data,action:"integration.intentionally_missing_correction_audit"}:args.data});
        return Reflect.get(target,key) as unknown;
      }});
      return work(new Proxy(tx,{get(target,key){return key==="auditLog"?audit:Reflect.get(target,key) as unknown;}}));
    },options)};
    await expect(postExpense(await actor(f),command,{db:fault})).rejects.toThrow("expense correction requires one atomic exact reversal, approved replacement and reasoned audit");
    await withTenant(db,f.org,async tx=>{
      expect(await tx.financialTransaction.count()).toBe(1);expect(await tx.auditLog.count({where:{action:{in:["expense.voided","integration.intentionally_missing_correction_audit"]}}})).toBe(0);
      expect((await tx.expense.findUniqueOrThrow({where:{id:original.id}})).state).toBe("POSTED");
      expect((await tx.expense.findUniqueOrThrow({where:{id:command.id}})).state).toBe("APPROVED");
    });
  });
  it("allows only one separately approved correction of the same posted source and supports an open source period",async()=>{
    const {f,original,posted,command}=await correctionFixture();
    const alternative=await createExpenseCorrectionDraft(await actor(f),{id:original.id,expectedVersion:original.version,amount:"700.25",idempotencyKey:randomUUID(),reason:"Dedicated alternative invoice correction"},{db});
    const approved=await submitExpense(await actor(f),{id:alternative.id,expectedVersion:1,reason:"Dedicated alternative corrected invoice review"},{db});
    const visible=await getExpense(await actor(f),command.id,{db});expect(visible.sourcePeriodClosed).toBe(false);expect(visible.canPostOriginalDate).toBe(false);expect(visible.canPostInCurrentPeriod).toBe(true);
    const ctx=await actor(f),results=await Promise.allSettled([postExpense(ctx,command,{db}),postExpense(ctx,{...command,id:alternative.id,expectedVersion:approved.version},{db})]);
    expect(results.filter(row=>row.status==="fulfilled")).toHaveLength(1);
    const failed=results.find(row=>row.status==="rejected");expect(failed?.status==="rejected"&&failed.reason instanceof ExpenseConflictError).toBe(true);
    const winner=results.find(row=>row.status==="fulfilled");if(winner?.status!=="fulfilled")throw new Error("One correction must be committed");
    const replay=await postExpense(ctx,{...command,id:winner.value.id,expectedVersion:winner.value.id===command.id?command.expectedVersion:approved.version},{db});
    expect(replay).toMatchObject({id:winner.value.id,transactionId:winner.value.transactionId,idempotent:true});
    await withTenant(db,f.org,async tx=>{
      expect(await tx.financialTransaction.count()).toBe(3);expect(await tx.financialTransaction.count({where:{reversesTransactionId:posted.transactionId}})).toBe(1);
      expect(await tx.auditLog.count({where:{action:"finance.expense.correction_posted"}})).toBe(1);expect(await tx.accountingPeriodAdjustment.count()).toBe(0);
      const chain=await tx.auditLog.findMany({where:{organizationId:f.org,OR:[
        {action:"expense.voided",resourceId:original.id},
        {action:"expense.posted",resourceId:winner.value.id},
        {action:"finance.expense.correction_posted",resourceId:winner.value.transactionId}
      ]},orderBy:{recordingOrder:"asc"}});
      expect(chain.map(row=>row.action)).toEqual(["expense.voided","expense.posted","finance.expense.correction_posted"]);
      expect(chain[1].occurredAt.getTime()).toBeGreaterThanOrEqual(chain[0].occurredAt.getTime());
      expect(chain[2].occurredAt.getTime()).toBeGreaterThanOrEqual(chain[1].occurredAt.getTime());
      expect(new Set(chain.map(row=>row.requestId)).size).toBe(1);
      expect(await tx.expense.count({where:{correctsExpenseId:original.id,state:"POSTED"}})).toBe(1);
      expect(await tx.expense.count({where:{correctsExpenseId:original.id,state:"APPROVED",transactionId:null}})).toBe(1);
    });
    const losing=await withTenant(db,f.org,tx=>tx.expense.findFirstOrThrow({where:{correctsExpenseId:original.id,state:"APPROVED"}}));
    expect((await getExpense(ctx,losing.id,{db})).canPost).toBe(false);
  });
  it("corrects a posted historical amount only after fresh owner approval with an atomic exact reversal and frozen agreement",async()=>{
    const f=await fixture(),configured=await policy(f);await postingGrant(f,true);
    const owner=await approver(f,"owner",configured.owner.id);
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.approval_thresholds",scopeType:"property",scopeId:f.property.id,
      effectiveFrom:new Date("2020-01-02"),reason:"Dedicated mandatory invoice approval",value:{thresholds:[{key:"required_owner",amount:"100",currency:"MAD",requires_approval_from:["owner"]}],
        routing:{owner:{people:[owner.person.id],roles:[],assigned:false,channels:["in_app"]}}}}));
    const original=await create(f,{...f.input,occurredOn:"2024-10-15"});
    const requested=await submitExpense(await actor(f),{id:original.id,expectedVersion:1,reason:"Dedicated original invoice review"},{db});
    const firstApproval=await getApproval(owner.actor,requested.approvalId!,{db});
    await decideApproval(owner.actor,{id:requested.approvalId!,stageId:firstApproval.stageId,decision:"APPROVED",reason:"Owner approves the original invoice"},{db});
    const approved=await getExpense(await actor(f),original.id,{db});
    const payment=await postExpense(await actor(f),{id:original.id,expectedVersion:approved.version,reason:"Dedicated original approved payment"},{db});
    const source=await withTenant(db,f.org,async tx=>({expense:await tx.expense.findUniqueOrThrow({where:{id:original.id}}),
      submission:await tx.expenseSubmission.findUniqueOrThrow({where:{organizationId_expenseId:{organizationId:f.org,expenseId:original.id}}}),
      journal:await tx.financialTransaction.findUniqueOrThrow({where:{id:payment.transactionId},include:{postings:{orderBy:{id:"asc"}}}})}));
    await accountingGrant(f,["financial_transaction:view","financial_transaction:configure"]);await accountingPolicy(f);
    const closed=await closeAccountingPeriod(await actor(f),{month:"2024-10",expectedVersion:0,reason:"Dedicated reconciled original invoice month",idempotencyKey:randomUUID()},{db});
    const snapshot=(await getAccountingPeriod(await actor(f),closed.id,undefined,{db})).snapshot;
    const prepare={id:original.id,expectedVersion:source.expense.version,amount:"600.25",idempotencyKey:randomUUID(),reason:"Dedicated corrected supplier invoice total"};
    await expect(createExpenseCorrectionDraft(await actor(f),prepare,{db})).rejects.toBeInstanceOf(ExpenseAccessError);
    expect((await getExpense(await actor(f),original.id,{db})).canCorrect).toBe(false);
    await accountingGrant(f,["financial_transaction:override"],"property");
    expect((await getExpense(await actor(f),original.id,{db})).canCorrect).toBe(true);
    const copies=await Promise.all(Array.from({length:4},async(_,index)=>createExpenseCorrectionDraft(await actor(f),{...prepare,
      id:index?prepare.id:prepare.id.toUpperCase(),idempotencyKey:index?prepare.idempotencyKey:prepare.idempotencyKey.toUpperCase()},{db})));
    expect(copies.filter(row=>!row.idempotent)).toHaveLength(1);expect(new Set(copies.map(row=>row.id)).size).toBe(1);
    const replacementId=copies[0].id;
    await expect(createExpenseDraft(await actor(f),{...f.input,occurredOn:"2024-10-15",amount:"600.25",idempotencyKey:prepare.idempotencyKey},{db})).rejects.toBeInstanceOf(ExpenseConflictError);
    await expect(withTenant(db,f.org,async tx=>{
      await tx.expense.update({where:{id:replacementId},data:{correctsExpenseVersion:source.expense.version+1}});
      throw new Error("Roll back an unexpectedly permitted source rewrite");
    })).rejects.toThrow("expense correction source is immutable");
    await withTenant(db,f.org,async tx=>{
      expect((await tx.expense.findUniqueOrThrow({where:{id:original.id}})).state).toBe("POSTED");
      expect(await tx.financialTransaction.count()).toBe(1);
      await tx.property.update({where:{id:f.property.id},data:{timezone:"Asia/Tokyo"}});
      const rules=new ConfigRuleRepository(tx,f.org);
      await rules.createVersion({key:"finance.expense_treatment",scopeType:"property",scopeId:f.property.id,effectiveFrom:new Date("2020-01-03"),
        reason:"Later treatment cannot replace original correction agreement",value:{default_treatment:"ALVILLAS_PAID"}});
      await rules.createVersion({key:"finance.approval_thresholds",scopeType:"property",scopeId:f.property.id,effectiveFrom:new Date("2020-01-03"),
        reason:"Later approval waiver cannot bypass original invoice approval",value:{thresholds:[]}});
    });
    const editor=await getExpenseDraftEditor(await actor(f),replacementId,{db});
    await updateExpenseDraft(await actor(f),{id:replacementId,expectedVersion:1,draft:{...f.input,idempotencyKey:prepare.idempotencyKey,
      occurredOn:"2024-10-15",amount:"650.25",reason:"Dedicated revised correction draft"}},{db});
    expect(editor.draft.correctsExpenseId).toBe(original.id);
    const submitted=await submitExpense(await actor(f),{id:replacementId,expectedVersion:2,reason:"Dedicated independent corrected invoice review"},{db});
    expect(submitted.state).toBe("PENDING_APPROVAL");expect(submitted.approvalId).not.toBe(requested.approvalId);
    await expect(postExpense(await actor(f),{id:replacementId,expectedVersion:submitted.version,currentPeriod:true,reason:"Owner decision still required for corrected total"},{db})).rejects.toBeInstanceOf(ExpenseConflictError);
    await withTenant(db,f.org,async tx=>{expect(await tx.financialTransaction.count()).toBe(1);expect((await tx.expense.findUniqueOrThrow({where:{id:original.id}})).state).toBe("POSTED");});
    const secondApproval=await getApproval(owner.actor,submitted.approvalId!,{db});
    await decideApproval(owner.actor,{id:submitted.approvalId!,stageId:secondApproval.stageId,decision:"APPROVED",reason:"Owner explicitly approves revised invoice total"},{db});
    const replacement=await getExpense(await actor(f),replacementId,{db});expect(replacement.canPostOriginalDate).toBe(false);expect(replacement.canPostInCurrentPeriod).toBe(true);
    const ctx=await actor(f),command={id:replacementId,expectedVersion:replacement.version,currentPeriod:true,reason:"Dedicated accepted invoice amount correction"};
    vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(new Date("1990-01-01T00:00:00Z"));
    let results:Awaited<ReturnType<typeof postExpense>>[];
    try{results=await Promise.all(Array.from({length:4},(_,index)=>postExpense(ctx,{...command,id:index?replacementId:replacementId.toUpperCase()},{db})));}
    finally{vi.useRealTimers();}
    expect(results.filter(row=>!row.idempotent)).toHaveLength(1);expect(new Set(results.map(row=>row.transactionId)).size).toBe(1);
    await expect(postExpense(ctx,{...command,currentPeriod:false},{db})).rejects.toBeInstanceOf(ExpenseConflictError);
    await expect(postExpense(ctx,{...command,reason:"Different correction intent must be rejected"},{db})).rejects.toBeInstanceOf(ExpenseConflictError);
    await withTenant(db,f.org,async tx=>{
      expect(await tx.financialTransaction.count()).toBe(3);
      expect(await tx.financialTransaction.findUniqueOrThrow({where:{id:source.journal.id},include:{postings:{orderBy:{id:"asc"}}}})).toEqual(source.journal);
      expect(await tx.expenseSubmission.findUniqueOrThrow({where:{id:source.submission.id}})).toEqual(source.submission);
      const old=await tx.expense.findUniqueOrThrow({where:{id:original.id}}),corrected=await tx.expense.findUniqueOrThrow({where:{id:replacementId}});
      expect(old).toMatchObject({state:"VOIDED",version:source.expense.version+1,amount:source.expense.amount,transactionId:source.journal.id});
      expect(corrected).toMatchObject({state:"POSTED",correctsExpenseId:original.id,correctsExpenseVersion:source.expense.version});
      const journal=await tx.financialTransaction.findUniqueOrThrow({where:{id:corrected.transactionId!},include:{postings:true}});
      expect(journal.postings.map(row=>row.amount.toFixed(2))).toEqual(["650.25","650.25"]);
      expect(journal.postings.find(row=>row.side==="DEBIT")?.dimensions).toMatchObject({owner_id:configured.owner.id});
      expect(journal.occurredAt.getUTCFullYear()).toBeGreaterThan(2024);
      const bank=await tx.posting.findMany({where:{ledgerAccountId:f.bank.id}});
      expect(bank.reduce((sum,row)=>row.side==="DEBIT"?sum.add(Money.of(row.amount.toString(),row.currency)):sum.subtract(Money.of(row.amount.toString(),row.currency)),Money.zero("MAD")).toJSON().amount).toBe("-650.25");
      expect(await tx.auditLog.count({where:{action:"finance.expense.correction_posted"}})).toBe(1);
      expect(await tx.auditLog.count({where:{action:"expense.voided",resourceId:original.id,reason:command.reason}})).toBe(1);
      expect(await tx.accountingPeriodAdjustment.count({where:{expenseId:replacementId}})).toBe(1);
    });
    expect((await getAccountingPeriod(await actor(f),closed.id,undefined,{db})).snapshot).toEqual(snapshot);
    const foreign=await fixture();await expect(createExpenseCorrectionDraft(await actor(foreign),prepare,{db})).rejects.toBeInstanceOf(ExpenseAccessError);
    const after=await getExpense(await actor(f),replacementId,{db});
    await voidExpense(await actor(f),{id:replacementId,expectedVersion:after.version,reason:"Dedicated later approved correction cancellation"},{db});
    expect((await getAccountingPeriod(await actor(f),closed.id,undefined,{db})).snapshot).toEqual(snapshot);
  });
  it("posts an approved historic expense in the current open period without changing its closed source or agreement",async()=>{
    const f=await fixture(),configured=await policy(f);await postingGrant(f,true);
    await accountingGrant(f,["financial_transaction:view","financial_transaction:configure"]);await accountingPolicy(f);
    const draft=await create(f,{...f.input,occurredOn:"2024-10-15"});
    const submitted=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated original historical approval"},{db});
    const source=await withTenant(db,f.org,async tx=>({expense:await tx.expense.findUniqueOrThrow({where:{id:draft.id}}),submission:await tx.expenseSubmission.findFirstOrThrow()}));
    const closed=await closeAccountingPeriod(await actor(f),{month:"2024-10",expectedVersion:0,reason:"Dedicated closed historical source",idempotencyKey:randomUUID()},{db});
    const previous=(await getAccountingPeriod(await actor(f),closed.id,undefined,{db})).snapshot;
    const input={id:draft.id,expectedVersion:submitted.version,reason:"Dedicated approved current-period payment"};
    await expect(postExpense(await actor(f),input,{db})).rejects.toBeInstanceOf(AccountingPeriodClosedError);
    await expect(postExpense(await actor(f),{...input,currentPeriod:true},{db})).rejects.toBeInstanceOf(ExpenseAccessError);
    await accountingGrant(f,["financial_transaction:override"],"property");
    await withTenant(db,f.org,async tx=>{
      await tx.property.update({where:{id:f.property.id},data:{timezone:"Asia/Tokyo"}});
      await new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.expense_treatment",scopeType:"property",scopeId:f.property.id,
        effectiveFrom:new Date("2020-01-02"),reason:"Later company treatment cannot alter the approved historical allocation",value:{default_treatment:"ALVILLAS_PAID"}});
    });
    const ctx=await actor(f),before=await withTenant(db,f.org,tx=>new FinanceRepository(tx,f.org).clock());
    vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(new Date("1990-01-01T00:00:00Z"));
    let results:Awaited<ReturnType<typeof postExpense>>[];
    try{results=await Promise.all(Array.from({length:4},(_,index)=>postExpense(ctx,{...input,id:index?input.id:input.id.toUpperCase(),currentPeriod:true},{db})));}
    finally{vi.useRealTimers();}
    expect(results.filter(row=>!row.idempotent)).toHaveLength(1);expect(new Set(results.map(row=>row.transactionId)).size).toBe(1);
    await expect(postExpense(ctx,input,{db})).rejects.toBeInstanceOf(ExpenseConflictError);
    await expect(postExpense(ctx,{...input,currentPeriod:true,reason:"Different current-period intent"},{db})).rejects.toBeInstanceOf(ExpenseConflictError);
    const saved=await withTenant(db,f.org,async tx=>{
      const adjustment=await tx.accountingPeriodAdjustment.findFirstOrThrow(),expense=await tx.expense.findUniqueOrThrow({where:{id:draft.id}});
      const journal=await tx.financialTransaction.findUniqueOrThrow({where:{id:expense.transactionId!},include:{postings:true}});
      expect(await tx.accountingPeriodAdjustment.count()).toBe(1);expect(await tx.financialTransaction.count()).toBe(1);
      expect(await tx.auditLog.count({where:{action:"expense.posted"}})).toBe(1);expect(await tx.auditLog.count({where:{action:"finance.period.adjustment_posted"}})).toBe(1);
      expect(expense.occurredOn).toEqual(source.expense.occurredOn);expect((await tx.expenseSubmission.findFirstOrThrow()).snapshot).toEqual(source.submission.snapshot);
      expect(journal.occurredAt.getTime()).toBeGreaterThanOrEqual(before.getTime());expect(journal.occurredAt.getUTCFullYear()).toBe(before.getUTCFullYear());
      expect(journal.postings.find(row=>row.side==="DEBIT")?.dimensions).toMatchObject({owner_id:configured.owner.id});
      expect(journal.postings.map(row=>row.amount.toFixed(2))).toEqual(["500.25","500.25"]);
      const frozenTimezone=z.object({timezone:z.string()}).parse(source.submission.snapshot).timezone;
      expect(adjustment.sourceOccurredAt).toEqual(await new AccountingPeriodRepository(tx,f.org).sourceInstant(source.expense.occurredOn,frozenTimezone));
      expect(adjustment).toMatchObject({periodId:closed.id,periodEventId:closed.eventId,createdBy:f.account.id,reason:input.reason});
      return{adjustment,expense,journal};
    });
    expect((await getAccountingPeriod(await actor(f),closed.id,undefined,{db})).snapshot).toEqual(previous);
    expect((await getExpense(ctx,draft.id,{db})).postingAdjustment?.sourcePeriodId).toBe(closed.id);
    const reader=await approver(f,"property",f.property.id,"view");
    const readerContext={organizationId:f.org,actorId:reader.account.id,authContext:{...await authContextForAccount(f.org,reader.account.id,{db}),personId:reader.person.id}};
    expect((await getExpense(readerContext,draft.id,{db})).postingAdjustment).toBeNull();
    const foreign=await fixture();expect(await withTenant(db,foreign.org,tx=>tx.accountingPeriodAdjustment.count())).toBe(0);
    for(const action of["update","delete"] as const)await expect(withTenant(db,f.org,async tx=>{
      if(action==="update")await tx.accountingPeriodAdjustment.update({where:{id:saved.adjustment.id},data:{reason:"Forbidden evidence rewrite"}});
      else await tx.accountingPeriodAdjustment.delete({where:{id:saved.adjustment.id}});
      throw new Error("Roll back an unexpectedly permitted evidence mutation");
    })).rejects.toThrow("ledger rows are append-only");
    await accountingGrant(f,["financial_transaction:override"]);
    await reopenAccountingPeriod(await actor(f),{periodId:closed.id,expectedVersion:1,durationSeconds:30,reason:"Dedicated later period review",idempotencyKey:randomUUID()},{db});
    await voidExpense(ctx,{id:draft.id,expectedVersion:saved.expense.version,reason:"Dedicated later exact void of the current-period payment"},{db});
    expect((await getAccountingPeriod(await actor(f),closed.id,undefined,{db})).snapshot).toEqual(previous);
    expect(await withTenant(db,f.org,tx=>tx.accountingPeriodAdjustment.count())).toBe(1);
  });
  it("cannot use a period override to bypass the expense owner's required approval",async()=>{
    const f=await fixture(),configured=await policy(f);await postingGrant(f);
    await accountingGrant(f,["financial_transaction:view","financial_transaction:configure","financial_transaction:override"]);await accountingPolicy(f);
    const owner=await approver(f,"owner",configured.owner.id);
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.approval_thresholds",scopeType:"property",scopeId:f.property.id,
      effectiveFrom:new Date("2020-01-02"),reason:"Dedicated required owner decision",value:{thresholds:[{key:"owner_required",amount:"100.00",currency:"MAD",requires_approval_from:["owner"]}],
        routing:{owner:{people:[owner.person.id],roles:[],assigned:false,channels:["in_app"]}}}}));
    const draft=await create(f,{...f.input,occurredOn:"2024-10-15"}),submitted=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated historical owner request"},{db});
    expect(submitted.state).toBe("PENDING_APPROVAL");
    await closeAccountingPeriod(await actor(f),{month:"2024-10",expectedVersion:0,reason:"Dedicated closed owner-approval source",idempotencyKey:randomUUID()},{db});
    const command={id:draft.id,expectedVersion:submitted.version,reason:"Dedicated authorized current-period attempt",currentPeriod:true};
    await expect(postExpense(await actor(f),command,{db})).rejects.toBeInstanceOf(ExpenseConflictError);
    expect((await getExpense(await actor(f),draft.id,{db})).canPost).toBe(false);
    await withTenant(db,f.org,async tx=>{expect(await tx.financialTransaction.count()).toBe(0);expect(await tx.accountingPeriodAdjustment.count()).toBe(0);
      expect((await tx.approvalRequest.findUniqueOrThrow({where:{id:submitted.approvalId!}})).state).toBe("PENDING");});
    const request=await getApproval(owner.actor,submitted.approvalId!,{db});
    await decideApproval(owner.actor,{id:submitted.approvalId!,stageId:request.stageId,decision:"APPROVED",reason:"Dedicated actual owner authorization"},{db});
    const approved=await getExpense(await actor(f),draft.id,{db});expect(approved.canPostOriginalDate).toBe(false);expect(approved.canPostInCurrentPeriod).toBe(true);
    await postExpense(await actor(f),{...command,expectedVersion:approved.version},{db});
    expect(await withTenant(db,f.org,tx=>tx.accountingPeriodAdjustment.count())).toBe(1);
  });
  it("denies a current-period override revoked during the source period-lock wait",async()=>{
    const f=await fixture();await policy(f);await postingGrant(f);
    await accountingGrant(f,["financial_transaction:view","financial_transaction:configure"]);await accountingPolicy(f);
    const override=await accountingGrant(f,["financial_transaction:override"],"property");
    const draft=await create(f,{...f.input,occurredOn:"2024-10-15"}),submitted=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated scoped override source"},{db});
    await closeAccountingPeriod(await actor(f),{month:"2024-10",expectedVersion:0,reason:"Dedicated closed override source",idempotencyKey:randomUUID()},{db});
    const ctx=await actor(f);let release!:()=>void,acquired!:(pid:number)=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;}),ready=new Promise<number>(resolve=>{acquired=resolve;});
    const blocker=withTenant(db,f.org,async tx=>{
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${f.org+":accounting-period"},0))::text`;
      const[row]=await tx.$queryRaw<Array<{pid:number}>>`SELECT pg_backend_pid() AS pid`;acquired(row.pid);await gate;
    });
    const pid=await ready,attempt=postExpense(ctx,{id:draft.id,expectedVersion:submitted.version,reason:"Dedicated waiting override",currentPeriod:true},{db})
      .then(value=>({value,error:null}),(error:unknown)=>({value:null,error}));
    try{
      await expect.poll(()=>withTenant(db,f.org,async tx=>{
        const[row]=await tx.$queryRaw<Array<{waiting:boolean}>>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND ${pid}::int=ANY(pg_blocking_pids(pid))) AS waiting`;
        return row.waiting;
      })).toBe(true);
      await withTenant(db,f.org,tx=>tx.$executeRaw`UPDATE role_assignment SET valid_to=clock_timestamp() WHERE organization_id=${f.org}::uuid AND id=${override.id}::uuid`);
    }finally{release();await blocker;}
    expect((await attempt).error).toBeInstanceOf(ExpenseAccessError);
    await withTenant(db,f.org,async tx=>{expect(await tx.financialTransaction.count()).toBe(0);expect(await tx.accountingPeriodAdjustment.count()).toBe(0);
      expect((await tx.expense.findUniqueOrThrow({where:{id:draft.id}})).state).toBe("APPROVED");});
  });
  it("rejects an otherwise complete current-period posting when its financial adjustment audit is missing",async()=>{
    const f=await fixture(),configured=await policy(f);await postingGrant(f);
    await accountingGrant(f,["financial_transaction:view","financial_transaction:configure","financial_transaction:override"]);await accountingPolicy(f);
    const draft=await create(f,{...f.input,occurredOn:"2024-10-15"}),submitted=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated atomic accounting source"},{db});
    const closed=await closeAccountingPeriod(await actor(f),{month:"2024-10",expectedVersion:0,reason:"Dedicated closed atomic source",idempotencyKey:randomUUID()},{db});
    await expect(withTenant(db,f.org,async tx=>{
      const finance=new FinanceRepository(tx,f.org),expenses=new ExpenseRepository(tx,f.org),now=await finance.clock();
      const source=await expenses.find(draft.id),timezone=z.object({timezone:z.string()}).parse(source!.submission!.snapshot).timezone;
      const sourceAt=await new AccountingPeriodRepository(tx,f.org).sourceInstant(source!.occurredOn,timezone);
      const payable=await finance.ensureLedgerAccount({code:"OWNER_PAYABLE",name:"Owner payable",accountType:"CLAIM_OWNERSHIP",normalSide:"CREDIT"});
      const dimensions={expense_id:draft.id,property_id:f.property.id,category:f.input.category,source:"EXPENSE"};
      const journal=await finance.createFinancialTransaction({reference:`EXPENSE:${draft.id}`,description:f.input.purpose,occurredAt:now,idempotencyKey:`expense:${draft.id}:posted`,createdBy:f.account.id,
        postings:[{ledgerAccountId:payable.id,side:"DEBIT",amount:Money.of(f.input.amount,"MAD"),bucket:"OWNER_EXPENSE",dimensions:{...dimensions,owner_id:configured.owner.id}},
          {ledgerAccountId:f.bank.id,side:"CREDIT",amount:Money.of(f.input.amount,"MAD"),bucket:"EXPENSE_PAYMENT",dimensions}]});
      const adjustment=await tx.accountingPeriodAdjustment.create({data:{organizationId:f.org,expenseId:draft.id,transactionId:journal.id,periodId:closed.id,
        periodEventId:closed.eventId,sourceOccurredAt:sourceAt,createdBy:f.account.id,reason:"Dedicated missing financial audit"}});
      await expenses.transition(draft.id,submitted.version,"APPROVED","POSTED",f.account.id,journal.id);
      await writeAuditEvent(tx,{organizationId:f.org,actorId:f.account.id,action:"expense.posted",resourceType:"expense",resourceId:draft.id,
        before:{state:"APPROVED",version:submitted.version},after:{state:"POSTED",version:submitted.version+1,transactionId:journal.id,submissionId:source!.submission!.id,
          amount:Money.of(f.input.amount,"MAD").toJSON(),postingDateMode:"CURRENT_OPEN_PERIOD",accountingPeriodAdjustmentId:adjustment.id},
        reason:"Dedicated missing financial audit",requestId:randomUUID(),occurredAt:now});
    })).rejects.toThrow("period adjustment requires its complete atomic source and reasoned audits");
    await withTenant(db,f.org,async tx=>{expect(await tx.financialTransaction.count()).toBe(0);expect(await tx.accountingPeriodAdjustment.count()).toBe(0);
      expect((await tx.expense.findUniqueOrThrow({where:{id:draft.id}})).state).toBe("APPROVED");});
  });
  it("rechecks financial grants after waiting for the accounting-period writer lock", async () => {
    const f = await fixture(); await policy(f); await postingGrant(f);
    const draft = await create(f), submitted = await submitExpense(await actor(f), { id: draft.id, expectedVersion: 1, reason: "Dedicated period wait source" }, { db });
    const ctx = await actor(f); let release!: () => void, acquired!: (pid: number) => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<number>(resolve => { acquired = resolve; });
    const blocker = withTenant(db, f.org, async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${f.org + ":accounting-period"},0))::text`;
      const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`; acquired(row.pid); await gate;
    });
    const pid = await ready;
    const attempt = postExpense(ctx, { id: draft.id, expectedVersion: submitted.version, reason: "Dedicated pending financial authorization" }, { db })
      .then(value => ({ value, error: null }), (error: unknown) => ({ value: null, error }));
    try {
      await expect.poll(() => withTenant(db, f.org, async tx => {
        const [row] = await tx.$queryRaw<Array<{ waiting: boolean }>>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND ${pid}::int=ANY(pg_blocking_pids(pid))) AS waiting`;
        return row.waiting;
      })).toBe(true);
      await withTenant(db, f.org, tx => tx.$executeRaw`UPDATE role_assignment SET valid_to=clock_timestamp() WHERE organization_id=${f.org}::uuid AND id=${f.grant.id}::uuid`);
    } finally { release(); await blocker; }
    const outcome = await attempt;
    expect(await withTenant(db, f.org, async tx => ({ denied: outcome.error instanceof ExpenseAccessError,
      journals: await tx.financialTransaction.count(), postedAudits: await tx.auditLog.count({ where: { action: "expense.posted" } }) })))
      .toEqual({ denied: true, journals: 0, postedAudits: 0 });
  });
  it("posts the approved retained owner allocation exactly once across concurrent retries",async()=>{
    const f=await fixture(),configured=await policy(f);await postingGrant(f);
    const draft=await create(f),submitted=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated posting approval"},{db});
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.expense_treatment",scopeType:"property",scopeId:f.property.id,
      effectiveFrom:new Date("2020-01-02"),reason:"Later company policy cannot change approved owner charges",value:{default_treatment:"ALVILLAS_PAID"}}));
    const input={id:draft.id,expectedVersion:submitted.version,reason:"Dedicated authorized owner expense payment"},ctx=await actor(f);
    const results=await Promise.all([postExpense(ctx,input,{db}),postExpense(ctx,input,{db})]);expect(results.map(row=>row.idempotent).sort()).toEqual([false,true]);
    expect(results[0].transactionId).toBe(results[1].transactionId);
    await withTenant(db,f.org,async tx=>{
      const journal=await tx.financialTransaction.findFirstOrThrow({include:{postings:{include:{ledgerAccount:true}}}});
      expect(journal.postings).toHaveLength(2);expect(journal.createdBy).toBe(f.account.id);
      expect(journal.postings.map(posting=>({side:posting.side,amount:posting.amount.toString(),code:posting.ledgerAccount.code}))).toEqual(expect.arrayContaining([
        {side:"DEBIT",amount:"500.25",code:"OWNER_PAYABLE"},{side:"CREDIT",amount:"500.25",code:"DEDICATED_EXPENSE_BANK"}]));
      expect(journal.postings.find(posting=>posting.side==="DEBIT")?.dimensions).toMatchObject({expense_id:draft.id,owner_id:configured.owner.id,property_id:f.property.id});
      expect(await tx.financialTransaction.count()).toBe(1);expect(await tx.expense.findUniqueOrThrow({where:{id:draft.id}})).toMatchObject({state:"POSTED",transactionId:journal.id});
      expect(await tx.auditLog.count({where:{action:"expense.posted",resourceId:draft.id}})).toBe(1);
    });
    await expect(postExpense(ctx,{...input,reason:"Different intent is not an exact payment retry"},{db})).rejects.toBeInstanceOf(ExpenseConflictError);
  });
  it("rejects linking an approved expense to an unrelated balanced journal without its source audit",async()=>{
    const f=await fixture();await policy(f);const draft=await create(f),submitted=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated raw posting guard source"},{db});
    await expect(withTenant(db,f.org,async tx=>{
      const journal=await new FinanceRepository(tx,f.org).createFinancialTransaction({reference:"Dedicated unrelated journal",description:"Dedicated unrelated balanced movement",
        occurredAt:new Date("2026-10-26"),idempotencyKey:"unrelated-expense-journal",createdBy:f.account.id,postings:[
          {ledgerAccountId:f.bank.id,side:"DEBIT",amount:Money.of("500.25","MAD"),bucket:"TEST",dimensions:{property_id:f.property.id}},
          {ledgerAccountId:f.bank.id,side:"CREDIT",amount:Money.of("500.25","MAD"),bucket:"TEST",dimensions:{property_id:f.property.id}}]});
      await new ExpenseRepository(tx,f.org).transition(draft.id,submitted.version,"APPROVED","POSTED",f.account.id,journal.id);
    })).rejects.toThrow("expense posting must retain");
  });
  it("requires independent posting permission and a final financial approval before changing money",async()=>{
    const f=await fixture(),configured=await policy(f),reviewer=await approver(f,"owner",configured.owner.id);
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.approval_thresholds",scopeType:"property",scopeId:f.property.id,
      effectiveFrom:new Date("2020-01-02"),reason:"Dedicated final owner payment gate",value:{thresholds:[{key:"owner_gate",requires_approval_from:["owner"]}],routing:{owner:{roles:[],people:[reviewer.person.id],assigned:false,channels:["in_app"]}}}}));
    const draft=await create(f),submitted=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated pending owner submission"},{db});
    const input={id:draft.id,expectedVersion:submitted.version,reason:"Dedicated final approval payment"};
    await expect(postExpense(await actor(f),input,{db})).rejects.toBeInstanceOf(ExpenseAccessError);
    await postingGrant(f);await expect(postExpense(await actor(f),input,{db})).rejects.toBeInstanceOf(ExpenseConflictError);
    const approval=await getApproval(reviewer.actor,submitted.approvalId!,{db});
    await decideApproval(reviewer.actor,{id:approval.id,stageId:approval.stageId,decision:"APPROVED",reason:"Dedicated owner decision before payment"},{db});
    await expect(postExpense({organizationId:f.org,actorId:reviewer.account.id,authContext:reviewer.actor.authContext},{...input,expectedVersion:submitted.version+1},{db})).rejects.toBeInstanceOf(ExpenseAccessError);
    expect(await withTenant(db,f.org,tx=>tx.financialTransaction.count())).toBe(0);
    expect(await postExpense(await actor(f),{...input,expectedVersion:submitted.version+1},{db})).toMatchObject({id:draft.id,idempotent:false});
    const other=await fixture();await postingGrant(other);await expect(postExpense(await actor(other),input,{db})).rejects.toBeInstanceOf(ExpenseAccessError);
  });
  it.each([
    {treatment:"ALVILLAS_PAID",amount:"500.25",expected:{ALVILLAS_EXPENSE:"500.25"}},
    {treatment:"INCLUDED_IN_COMMISSION",amount:"500.25",expected:{ALVILLAS_EXPENSE:"500.25"}},
    {treatment:"GUEST_PAID",amount:"500.25",expected:{GUEST_EXPENSE:"500.25"}},
    {treatment:"SHARED",amount:"500.25",expected:{OWNER_EXPENSE:"250.13",ALVILLAS_EXPENSE:"250.12"}},
    {treatment:"SHARED",amount:"0.01",expected:{OWNER_EXPENSE:"0.01"}}
  ])("posts configured $treatment expense $amount without losing money or charging an excluded party",async({treatment,amount,expected})=>{
    const f=await fixture();await policy(f);await postingGrant(f);
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.expense_treatment",scopeType:"property",scopeId:f.property.id,
      effectiveFrom:new Date("2020-01-02"),reason:"Dedicated configured expense treatment",value:{default_treatment:treatment,
        ...(treatment==="SHARED"?{categories:{maintenance:{treatment,owner_share_bps:5000,alvillas_share_bps:5000}}}:{})}}));
    const draft=await create(f,{...f.input,amount}),submitted=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated allocation submission"},{db});
    const posted=await postExpense(await actor(f),{id:draft.id,expectedVersion:submitted.version,reason:"Dedicated configured payment"},{db});
    await withTenant(db,f.org,async tx=>{
      const lines=await tx.posting.findMany({where:{transactionId:posted.transactionId}});
      expect(Object.fromEntries(lines.filter(line=>line.side==="DEBIT").map(line=>[line.bucket,line.amount.toString()]))).toEqual(expected);
      expect(lines.filter(line=>line.side==="CREDIT")).toHaveLength(1);
      expect(lines.find(line=>line.side==="CREDIT")?.amount.toString()).toBe(amount);
    });
  });
  it("voids a posted expense once with exact opposite movements and retains the immutable original",async()=>{
    const f=await fixture();await policy(f);await postingGrant(f,true);const draft=await create(f);
    const submitted=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated reversible expense submission"},{db});
    const posted=await postExpense(await actor(f),{id:draft.id,expectedVersion:submitted.version,reason:"Dedicated original expense payment"},{db});
    const before=await withTenant(db,f.org,tx=>tx.posting.findMany({where:{transactionId:posted.transactionId},orderBy:{id:"asc"}}));
    const input={id:draft.id,expectedVersion:posted.version,reason:"Dedicated correction reverses the original payment"},ctx=await actor(f);
    const results=await Promise.all([voidExpense(ctx,input,{db}),voidExpense(ctx,input,{db})]);expect(results.map(row=>row.idempotent).sort()).toEqual([false,true]);
    expect(results[0].reversalTransactionId).toBe(results[1].reversalTransactionId);
    await withTenant(db,f.org,async tx=>{
      expect(await tx.posting.findMany({where:{transactionId:posted.transactionId},orderBy:{id:"asc"}})).toEqual(before);
      const reverse=await tx.financialTransaction.findUniqueOrThrow({where:{id:results[0].reversalTransactionId},include:{postings:true}});
      expect(reverse.reversesTransactionId).toBe(posted.transactionId);
      expect(reverse.postings.map(line=>({account:line.ledgerAccountId,side:line.side,amount:line.amount.toString(),bucket:line.bucket,dimensions:line.dimensions}))).toEqual(expect.arrayContaining(
        before.map(line=>({account:line.ledgerAccountId,side:line.side==="DEBIT"?"CREDIT":"DEBIT",amount:line.amount.toString(),bucket:line.bucket,dimensions:line.dimensions}))));
      expect(await tx.financialTransaction.count()).toBe(2);expect(await tx.auditLog.count({where:{action:"expense.voided",resourceId:draft.id}})).toBe(1);
      expect(await tx.expense.findUniqueOrThrow({where:{id:draft.id}})).toMatchObject({state:"VOIDED",transactionId:posted.transactionId});
    });
    await withTenant(db,f.org,tx=>tx.roleAssignment.update({where:{id:f.grant.id},data:{validTo:new Date()}}));
    await expect(voidExpense(ctx,input,{db})).rejects.toBeInstanceOf(ExpenseAccessError);
  });
  it("rejects a void state without an attributed mirror journal and denies payment-only users reversal access",async()=>{
    const f=await fixture();await policy(f);await postingGrant(f);const draft=await create(f);
    const submitted=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated guarded reversal source"},{db});
    const posted=await postExpense(await actor(f),{id:draft.id,expectedVersion:submitted.version,reason:"Dedicated payment only grant"},{db});
    await expect(voidExpense(await actor(f),{id:draft.id,expectedVersion:posted.version,reason:"Payment grants do not authorize reversals"},{db})).rejects.toBeInstanceOf(ExpenseAccessError);
    await expect(withTenant(db,f.org,tx=>new ExpenseRepository(tx,f.org).transition(draft.id,posted.version,"POSTED","VOIDED",f.account.id))).rejects.toThrow("expense void requires");
  });
  it("requires captured void authority before disclosing a saved reversal receipt",async()=>{
    const {f,input}=await postedExpenseForReversal();
    const paymentOnly=await actor(f);
    await accountingGrant(f,["expense:void","financial_transaction:void"],"property");
    const authorized=await actor(f);
    const receipt=await voidExpense(authorized,input,{db});
    await expect(voidExpense(paymentOnly,input,{db})).rejects.toBeInstanceOf(ExpenseAccessError);
    expect(await voidExpense(authorized,input,{db})).toEqual({...receipt,idempotent:true});
  });
  it("denies authority revoked during the reversal receipt lookup",async()=>{
    const {f,input}=await postedExpenseForReversal();
    const grant=await accountingGrant(f,["expense:void","financial_transaction:void"],"property");
    const ctx=await actor(f);
    await voidExpense(ctx,input,{db});
    const readAudit=Object.getOwnPropertyDescriptor(ExpenseRepository.prototype,"lifecycleAudit")!.value as ExpenseRepository["lifecycleAudit"];
    const lookup=vi.spyOn(reversalHooks,"lifecycleAudit").mockImplementation(async function(this:ExpenseRepository,...args){
      const saved=await readAudit.apply(this,args);
      await withTenant(db,f.org,tx=>tx.roleAssignment.update({where:{id:grant.id},data:{archivedAt:new Date()}}));
      return saved;
    });
    try {
      await expect(voidExpense(ctx,input,{db})).rejects.toBeInstanceOf(ExpenseAccessError);
      expect(lookup).toHaveBeenCalledWith(input.id,"expense.voided");
    } finally {
      lookup.mockRestore();
    }
    await withTenant(db,f.org,async tx=>{
      expect(await tx.financialTransaction.count()).toBe(2);
      expect(await tx.auditLog.count({where:{action:"expense.voided",resourceId:input.id}})).toBe(1);
    });
  });
  it("rolls back when void authority is revoked during the reversal write",async()=>{
    const {f,posted,input}=await postedExpenseForReversal();
    const grant=await accountingGrant(f,["expense:void","financial_transaction:void"],"property");
    const ctx=await actor(f);
    const readPostings=()=>withTenant(db,f.org,tx=>tx.posting.findMany({orderBy:{id:"asc"}}));
    const original=await readPostings();
    const transition=Object.getOwnPropertyDescriptor(ExpenseRepository.prototype,"transition")!.value as ExpenseRepository["transition"];
    const write=vi.spyOn(reversalHooks,"transition").mockImplementation(async function(this:ExpenseRepository,...args){
      const saved=await transition.apply(this,args);
      await withTenant(db,f.org,tx=>tx.roleAssignment.update({where:{id:grant.id},data:{archivedAt:new Date()}}));
      return saved;
    });
    try {
      await expect(voidExpense(ctx,input,{db})).rejects.toBeInstanceOf(ExpenseAccessError);
      expect(write).toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
    expect(await readPostings()).toEqual(original);
    await withTenant(db,f.org,async tx=>{
      expect(await tx.financialTransaction.count()).toBe(1);
      expect(await tx.auditLog.count({where:{action:"expense.voided",resourceId:input.id}})).toBe(0);
      expect(await tx.expense.findUniqueOrThrow({where:{id:input.id}})).toMatchObject({state:"POSTED",transactionId:posted.transactionId,version:posted.version});
    });
  });
  it("rejects an attributed balanced reversal that changes even one original amount",async()=>{
    const f=await fixture();await policy(f);await postingGrant(f,true);const draft=await create(f);
    const submitted=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated exact reversal source"},{db});
    const posted=await postExpense(await actor(f),{id:draft.id,expectedVersion:submitted.version,reason:"Dedicated original bank payment"},{db});
    await expect(withTenant(db,f.org,async tx=>{
      const lines=await tx.posting.findMany({where:{transactionId:posted.transactionId}});
      const reverse=await new FinanceRepository(tx,f.org).createFinancialTransaction({reference:`EXPENSE:${draft.id}:VOID`,description:"Dedicated invalid partial reversal",occurredAt:new Date(),
        idempotencyKey:`expense:${draft.id}:voided`,createdBy:f.account.id,reversesTransactionId:posted.transactionId,postings:lines.map(line=>({ledgerAccountId:line.ledgerAccountId,
          side:line.side==="DEBIT"?"CREDIT":"DEBIT",amount:Money.of("500.24","MAD"),bucket:z.string().parse(line.bucket),dimensions:z.record(z.string(),z.unknown()).parse(line.dimensions)}))});
      await new ExpenseRepository(tx,f.org).transition(draft.id,posted.version,"POSTED","VOIDED",f.account.id);
      await writeAuditEvent(tx,{organizationId:f.org,actorId:f.account.id,action:"expense.voided",resourceType:"expense",resourceId:draft.id,
        after:{transactionId:posted.transactionId,reversalTransactionId:reverse.id},reason:"Dedicated raw partial reversal rejection",requestId:randomUUID(),occurredAt:new Date()});
    })).rejects.toThrow("mirror every original posting exactly");
    expect(await withTenant(db,f.org,tx=>tx.financialTransaction.count())).toBe(1);
  });
  it("posts a custom owner, company and guest split from the retained submitted configuration",async()=>{
    const f=await fixture();await policy(f);await postingGrant(f);
    const config=await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.expense_treatment",scopeType:"property",scopeId:f.property.id,
      effectiveFrom:new Date("2020-01-02"),reason:"Dedicated custom allocation agreement",value:{default_treatment:"OWNER_PAID",categories:{maintenance:{treatment:"CUSTOM",owner_share_bps:2500,alvillas_share_bps:2500,guest_share_bps:5000}}}}));
    const draft=await create(f,{...f.input,amount:"100.01"}),submitted=await submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Dedicated custom allocation submission"},{db});
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.expense_treatment",scopeType:"property",scopeId:f.property.id,
      effectiveFrom:new Date("2020-01-03"),reason:"Later custom agreement must not change the submitted split",value:{default_treatment:"OWNER_PAID",categories:{maintenance:{treatment:"CUSTOM",owner_share_bps:7500,alvillas_share_bps:0,guest_share_bps:2500}}}}));
    const result=await postExpense(await actor(f),{id:draft.id,expectedVersion:submitted.version,reason:"Dedicated retained custom split payment"},{db});
    await withTenant(db,f.org,async tx=>{
      const lines=await tx.posting.findMany({where:{transactionId:result.transactionId}});expect(lines).toHaveLength(4);
      expect(Object.fromEntries(lines.filter(line=>line.side==="DEBIT").map(line=>[line.bucket,line.amount.toString()]))).toEqual({OWNER_EXPENSE:"25",ALVILLAS_EXPENSE:"25",GUEST_EXPENSE:"50.01"});
      expect(lines.find(line=>line.side==="CREDIT")?.amount.toString()).toBe("100.01");
      expect((await tx.expenseSubmission.findUniqueOrThrow({where:{organizationId_expenseId:{organizationId:f.org,expenseId:draft.id}}})).snapshot).toMatchObject({policies:[{allocationRule:{configRuleId:config.id,version:config.version}}]});
    });
  });
  it("keeps an expense editable and unposted when its custom percentages are incomplete",async()=>{
    const f=await fixture();await policy(f);await postingGrant(f);
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.expense_treatment",scopeType:"property",scopeId:f.property.id,
      effectiveFrom:new Date("2020-01-02"),reason:"Dedicated incomplete custom rule rejection",value:{default_treatment:"OWNER_PAID",categories:{maintenance:{treatment:"CUSTOM",owner_share_bps:2500,alvillas_share_bps:2500}}}}));
    const draft=await create(f);await expect(submitExpense(await actor(f),{id:draft.id,expectedVersion:1,reason:"Reject incomplete custom financial configuration"},{db})).rejects.toBeInstanceOf(ExpenseConfigurationError);
    await withTenant(db,f.org,async tx=>{expect(await tx.expense.findUniqueOrThrow({where:{id:draft.id}})).toMatchObject({state:"DRAFT",version:1});
      expect(await tx.financialTransaction.count()).toBe(0);expect(await tx.expenseSubmission.count()).toBe(0);expect(await tx.outboxEvent.count({where:{type:"ExpenseSubmitted"}})).toBe(0);});
  });
  it("loads the authorized draft editor without granting create rights and rejects read-only or submitted edits",async()=>{
    const f=await fixture();await policy(f);const draft=await create(f);
    await withTenant(db,f.org,async tx=>{
      const permission=await tx.permission.findFirstOrThrow({where:{key:"expense:create"}});
      await tx.rolePermission.deleteMany({where:{organizationId:f.org,roleId:f.grant.roleId,permissionId:permission.id}});
    });
    const ctx=await actor(f),editor=await getExpenseDraftEditor(ctx,draft.id,{db});expect(ctx.authContext.permissions.has("expense:create")).toBe(false);
    expect(editor.draft).toMatchObject({id:draft.id,version:1,amount:"500.25",fundingAccountId:f.bank.id,idempotencyKey:f.input.idempotencyKey});
    expect(editor.editor.accounts.map(account=>account.id)).toContain(f.bank.id);
    const reader=await approver(f,"property",f.property.id,"view");
    await expect(getExpenseDraftEditor({organizationId:f.org,actorId:reader.account.id,authContext:reader.actor.authContext},draft.id,{db})).rejects.toBeInstanceOf(ExpenseAccessError);
    await updateExpenseDraft(ctx,{id:draft.id,expectedVersion:1,draft:{...f.input,amount:"100.01",reason:"Dedicated audited draft correction"}},{db});
    await submitExpense(ctx,{id:draft.id,expectedVersion:2,reason:"Dedicated corrected draft submission"},{db});
    await expect(getExpenseDraftEditor(ctx,draft.id,{db})).rejects.toBeInstanceOf(ExpenseConflictError);
  });
  it("retains an older linked reservation beyond the choice page without exposing unauthorized booking references",async()=>{
    const f=await fixture(),linkedId=randomUUID();
    await withTenant(db,f.org,async tx=>{
      const permission=await tx.permission.findFirstOrThrow({where:{key:"reservation:view"}});
      await tx.rolePermission.create({data:{organizationId:f.org,roleId:f.grant.roleId,permissionId:permission.id}});
      await tx.reservation.createMany({data:Array.from({length:101},(_,index)=>({id:index===0?linkedId:randomUUID(),organizationId:f.org,propertyId:f.property.id,reference:randomUUID(),source:"DIRECT",status:"IMPORTED",
        guestName:"Dedicated draft editor booking",checkIn:new Date(Date.UTC(2025,0,index*3+1)),checkOut:new Date(Date.UTC(2025,0,index*3+3)),nights:2,idempotencyKey:randomUUID()}))});
    });
    const draft=await create(f,{...f.input,reservationId:linkedId}),ctx=await actor(f),visible=await getExpenseDraftEditor(ctx,draft.id,{db});
    expect(visible.editor.reservations).toHaveLength(101);expect(visible.editor.reservations.some(row=>row.id===linkedId)).toBe(true);
    await withTenant(db,f.org,async tx=>{const permission=await tx.permission.findFirstOrThrow({where:{key:"reservation:view"}});
      await tx.rolePermission.deleteMany({where:{organizationId:f.org,roleId:f.grant.roleId,permissionId:permission.id}});});
    const financialOnly=await getExpenseDraftEditor(ctx,draft.id,{db});expect(financialOnly.editor.reservations).toHaveLength(0);expect(financialOnly.draft.reservationId).toBe(linkedId);
    await updateExpenseDraft(ctx,{id:draft.id,expectedVersion:1,draft:{...f.input,reservationId:linkedId,amount:"100.01",reason:"Retain the original financial booking link"}},{db});
    expect(await withTenant(db,f.org,tx=>tx.expense.findUniqueOrThrow({where:{id:draft.id}}))).toMatchObject({reservationId:linkedId,version:2});
  });
  it("retains one configured emergency owner notice and audit without inventing an owner decision",async()=>{
    const {f,configured,receiver,draft,input}=await emergencyFixture(),ctx=await actor(f);
    expect(await submitExpense(ctx,input,{db})).toMatchObject({state:"APPROVED",approvalId:null,idempotent:false});
    expect(await submitExpense(ctx,input,{db})).toMatchObject({state:"APPROVED",approvalId:null,idempotent:true});
    const event=await withTenant(db,f.org,async tx=>{
      const notices=await tx.notification.findMany({where:{kind:"expense_emergency",targetId:draft.id}});expect(notices).toHaveLength(1);expect(notices[0].recipientId).toBe(receiver.account.id);
      expect(await tx.approvalRequest.count()).toBe(0);expect(await tx.financialTransaction.count()).toBe(0);
      expect(await tx.auditLog.count({where:{resourceId:draft.id,action:"expense.emergency_owner_notified"}})).toBe(1);
      const event=await tx.outboxEvent.findUniqueOrThrow({where:{organizationId_idempotencyKey:{organizationId:f.org,idempotencyKey:`expense:${draft.id}:emergency:${configured.owner.id}:${receiver.account.id}`}}});
      await new NotificationRepository(tx,f.org).deliver({...event,status:"PENDING"});expect(await tx.notification.count({where:{kind:"expense_emergency",targetId:draft.id}})).toBe(1);return event;
    });
    const owner={organizationId:f.org,actorId:receiver.account.id,authContext:await authContextForAccount(f.org,receiver.account.id,{db})};
    expect(await getExpense(owner,draft.id,{db})).toMatchObject({state:"APPROVED",emergencyException:true,canSubmit:false});
    expect(owner.authContext.permissions.has("expense:approve")).toBe(false);
    const inbox={organizationId:f.org,accountId:receiver.account.id,authContext:ownNotificationContext(owner.authContext,receiver.account.id)};
    const notice=(await getNotificationPage(inbox,{}, {db})).items.find(item=>item.kind==="expense_emergency")!;
    expect(notice.available).toBe(true);expect(await openNotification(inbox,notice.id,"fr",{db})).toBe(`/fr/app/expenses/${draft.id}`);
    const operations=await approver(f,"property",f.property.id,false);
    await expect(withTenant(db,f.org,tx=>tx.notification.create({data:{organizationId:f.org,recipientId:operations.account.id,eventId:event.id,targetId:draft.id,kind:"expense_emergency"}}))).rejects.toThrow("retained owner source");
    const other=await fixture();
    await expect(withTenant(db,other.org,tx=>tx.notification.create({data:{organizationId:other.org,recipientId:other.account.id,eventId:event.id,targetId:draft.id,kind:"expense_emergency"}}))).rejects.toThrow("retained owner source");
    await withTenant(db,f.org,tx=>tx.roleAssignment.update({where:{id:receiver.grant.id},data:{validTo:new Date()}}));
    await expect(getExpense(owner,draft.id,{db})).rejects.toBeInstanceOf(ExpenseAccessError);
    expect((await getNotificationPage(inbox,{}, {db})).items.find(item=>item.id===notice.id)).toMatchObject({available:false});
    await expect(openNotification(inbox,notice.id,"fr",{db})).rejects.toBeInstanceOf(NotificationAccessError);
    expect(await withTenant(db,f.org,tx=>tx.notification.count({where:{kind:"expense_emergency",targetId:draft.id}}))).toBe(1);
  });
  it("rolls back an emergency exception if the mandatory notice has no durable receipt and safely retries",async()=>{
    const {f,draft,input}=await emergencyFixture();
    const fault=vi.spyOn(NotificationRepository.prototype,"publishExpenseEmergencyNotices").mockResolvedValueOnce({count:1});
    try{await expect(submitExpense(await actor(f),input,{db})).rejects.toThrow("delivered atomically");}finally{fault.mockRestore();}
    await withTenant(db,f.org,async tx=>{
      expect(await tx.expense.findFirstOrThrow()).toMatchObject({state:"DRAFT",version:1});expect(await tx.expenseSubmission.count()).toBe(0);
      expect(await tx.outboxEvent.count({where:{type:"ExpenseSubmitted"}})).toBe(0);expect(await tx.auditLog.count({where:{action:"expense.emergency_owner_notified"}})).toBe(0);
    });
    expect(await submitExpense(await actor(f),input,{db})).toMatchObject({id:draft.id,state:"APPROVED",idempotent:false});
    expect(await withTenant(db,f.org,tx=>tx.notification.count({where:{targetId:draft.id,kind:"expense_emergency"}}))).toBe(1);
  });
  it("does not disclose an emergency expense to a future owner grant when the process clock is ahead",async()=>{
    const {f,receiver,input}=await emergencyFixture();
    const at=await withTenant(db,f.org,async tx=>{const at=(await tx.$queryRaw<Array<{at:Date}>>`SELECT clock_timestamp() AS at`)[0].at;
      await tx.roleAssignment.update({where:{id:receiver.grant.id},data:{validFrom:new Date(at.getTime()+60_000)}});return at;});
    vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(new Date(at.getTime()+600_000));
    try{await expect(submitExpense(await actor(f),input,{db})).rejects.toThrow("authorized owner notice recipient");}finally{vi.useRealTimers();}
    await withTenant(db,f.org,async tx=>{expect(await tx.expenseSubmission.count()).toBe(0);expect(await tx.notification.count({where:{kind:"expense_emergency"}})).toBe(0);});
  });
  it("retains an authorized draft funding account beyond the first hundred choices", async () => {
    const f = await fixture(), draft = await create(f);
    await withTenant(db, f.org, tx => tx.ledgerAccount.createMany({ data: Array.from({ length: 101 }, (_, index) => ({ organizationId: f.org,
      code: `EARLIER_FUNDING_${index}`, name: `A earlier funding ${index}`, accountType: "ASSET_LOCATION", normalSide: "DEBIT" })) }));
    const result = await getExpenseDraftEditor(await actor(f), draft.id, { db });
    expect(result.editor.accounts.some(account => account.id === f.bank.id)).toBe(true);
    expect(result.draft.fundingAccountId).toBe(f.bank.id);
    const selected = await getExpenseEditor(await actor(f), f.property.id, { db }, f.bank.id);
    expect(selected.accounts.some(account => account.id === f.bank.id)).toBe(true);
    const other = await fixture();
    await expect(getExpenseEditor(await actor(f), f.property.id, { db }, other.bank.id)).rejects.toBeInstanceOf(ExpenseAccessError);
    await withTenant(db, f.org, tx => tx.ledgerAccount.update({ where: { id: f.bank.id }, data: { archivedAt: new Date() } }));
    expect((await getExpenseDraftEditor(await actor(f), draft.id, { db })).editor.accounts.some(account => account.id === f.bank.id)).toBe(false);
    await expect(getExpenseEditor(await actor(f), f.property.id, { db }, f.bank.id)).rejects.toBeInstanceOf(ExpenseAccessError);
  });
  it.each(["behind","ahead"] as const)("uses PostgreSQL grant validity when the application clock is %s", async direction => {
    const f = await fixture();
    const at = await withTenant(db, f.org, async tx => {
      const clock = (await tx.$queryRaw<Array<{ at: Date }>>`SELECT clock_timestamp() AS at`)[0].at;
      await tx.roleAssignment.update({ where: { id: f.grant.id }, data: { validFrom: new Date(clock.getTime()-60_000) } });
      const role = await tx.role.create({ data: { organizationId: f.org, key: "future_expense_approver", name: "Future approval grant" } });
      const permission = await tx.permission.findFirstOrThrow({ where: { key: "expense:approve" } });
      await tx.rolePermission.create({ data: { organizationId: f.org, roleId: role.id, permissionId: permission.id } });
      await tx.roleAssignment.create({ data: { organizationId: f.org, roleId: role.id, userAccountId: f.account.id, personId: f.person.id,
        scopeType: "property", scopeId: f.property.id, validFrom: new Date(clock.getTime()+60_000) } });
      return clock;
    });
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(at.getTime()+(direction === "behind" ? -600_000 : 600_000)));
    try {
      const ctx = await authContextForAccount(f.org,f.account.id,{ db });
      expect(ctx.permissions.has("expense:edit")).toBe(true); expect(ctx.permissions.has("expense:approve")).toBe(false);
      expect(authorize(ctx,"edit",{ type:"expense",organizationId:f.org,propertyId:f.property.id,amount:f.input.amount },at)).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  it("creates an audited unposted draft once across concurrent original-key retries", async () => {
    const f = await fixture(), results = await Promise.all([create(f), create(f)]);
    expect(results.map(result => result.idempotent).sort()).toEqual([false,true]); expect(results[0].id).toBe(results[1].id);
    await withTenant(db, f.org, async tx => {
      expect(await tx.expense.count()).toBe(1); expect(await tx.auditLog.count({ where: { action: "expense.created" } })).toBe(1);
      expect(await tx.financialTransaction.count()).toBe(0); expect(await tx.outboxEvent.count({ where: { type: "ExpenseSubmitted" } })).toBe(0);
      expect(await tx.expense.findFirstOrThrow()).toMatchObject({ state: "DRAFT", version: 1, transactionId: null });
    });
    await expect(create(f, { ...f.input, amount: "600" })).rejects.toBeInstanceOf(ExpenseConflictError);
  });
  it("submits one immutable native event and policy snapshot across concurrent retries without posting money", async () => {
    const f = await fixture(), configured = await policy(f), draft = await create(f), ctx = await actor(f);
    const input = { id: draft.id, expectedVersion: draft.version, reason: "Dedicated original native submission" };
    const submitted = await Promise.all([submitExpense(ctx, input, { db }), submitExpense(ctx, input, { db })]);
    expect(submitted.map(row => row.idempotent).sort()).toEqual([false,true]); expect(submitted[0]).toMatchObject({ state: "APPROVED", version: 3, approvalId: null });
    await expect(submitExpense(ctx, { ...input, reason: "Changed submission retry reason" }, { db })).rejects.toBeInstanceOf(ExpenseConflictError);
    await withTenant(db, f.org, async tx => {
      expect(await tx.expenseSubmission.count()).toBe(1); expect(await tx.outboxEvent.count({ where: { type: "ExpenseSubmitted" } })).toBe(1);
      expect(await tx.outboxEvent.count({ where: { type: "ExpenseOverThreshold" } })).toBe(0); expect(await tx.financialTransaction.count()).toBe(0);
      expect(await tx.auditLog.count({ where: { action: "expense.submitted" } })).toBe(1);
      const snapshot = await tx.expenseSubmission.findFirstOrThrow();
      expect(snapshot.snapshot).toMatchObject({ sourceExpenseVersion: 1, amount: { amount: "500.25", currency: "MAD" },
        policies: [{ ownerId: configured.owner.id, allocationRule: { configRuleId: configured.allocation.id, version: 1 } }], stages: [] });
    });
  });
  it("fails closed on unconfigured financial routing without creating submission, approval or event rows", async () => {
    const f = await fixture(); await policy(f, { thresholds: [{ key: "requires_owner", requires_approval_from: ["owner"] }] });
    const draft = await create(f); await expect(submitExpense(await actor(f), { id: draft.id, expectedVersion: 1, reason: "Dedicated missing routing rejection" }, { db })).rejects.toThrow();
    await withTenant(db, f.org, async tx => {
      expect(await tx.expenseSubmission.count()).toBe(0); expect(await tx.approvalRequest.count()).toBe(0);
      expect(await tx.outboxEvent.count({ where: { type: "ExpenseSubmitted" } })).toBe(0); expect(await tx.expense.findFirstOrThrow()).toMatchObject({ state: "DRAFT", version: 1 });
    });
  });
  it("uses actual owner period revenue without cancelling it against the receipt's bank debit", async () => {
    const f = await fixture(); await policy(f); const reviewer = await approver(f, "property", f.property.id);
    await withTenant(db, f.org, async tx => {
      const finance = new FinanceRepository(tx, f.org), payable = await finance.ensureLedgerAccount({ code: "OWNER_PAYABLE", name: "Owner payable", accountType: "CLAIM_OWNERSHIP", normalSide: "CREDIT" });
      await finance.createFinancialTransaction({ reference: "Dedicated source revenue", occurredAt: new Date("2026-10-15T12:00:00Z"), description: "Dedicated period revenue receipt", idempotencyKey: randomUUID(), createdBy: f.account.id,
        postings: [{ ledgerAccountId: f.bank.id, side: "DEBIT", amount: Money.of("1000","MAD"), bucket: "OWNER_REVENUE", dimensions: { property_id: f.property.id } },
          { ledgerAccountId: payable.id, side: "CREDIT", amount: Money.of("1000","MAD"), bucket: "OWNER_REVENUE", dimensions: { property_id: f.property.id } }] });
      await new ConfigRuleRepository(tx, f.org).createVersion({ key: "finance.approval_thresholds", scopeType: "property", scopeId: f.property.id,
        effectiveFrom: new Date("2020-01-02"), reason: "Dedicated revenue percentage approval", value: { revenue_period: { unit: "MONTH" },
          thresholds: [{ key: "revenue_percentage", percentage_of_revenue_bps: 6000, requires_approval_from: ["manager"] }],
          routing: { manager: { people: [reviewer.person.id], roles: [], assigned: false, channels: ["in_app"] } } } });
    });
    const below = await create(f), low = await submitExpense(await actor(f), { id: below.id, expectedVersion: 1, reason: "Dedicated below revenue threshold" }, { db });
    expect(low.state).toBe("APPROVED"); expect(low.approvalId).toBeNull();
    const above = await create(f, { ...f.input, amount: "800", idempotencyKey: randomUUID() });
    expect((await submitExpense(await actor(f), { id: above.id, expectedVersion: 1, reason: "Dedicated above revenue threshold" }, { db })).state).toBe("PENDING_APPROVAL");
    await withTenant(db, f.org, async tx => {
      const snapshot = await tx.expenseSubmission.findUniqueOrThrow({ where: { organizationId_expenseId: { organizationId: f.org, expenseId: below.id } } });
      expect(snapshot.snapshot).toMatchObject({ policies: [{ revenueEvidence: { amount: { amount: "1000.00", currency: "MAD" } } }] });
    });
  });
  it("orders manager then owner decisions and rechecks financial grants independently from operational approval access", async () => {
    const f = await fixture(), configured = await policy(f), manager = await approver(f, "property", f.property.id), owner = await approver(f, "owner", configured.owner.id), operations = await approver(f, "property", f.property.id, false);
    const routing = (people: string[]) => ({ people, roles: [], assigned: false, channels: ["in_app"] });
    await withTenant(db, f.org, tx => new ConfigRuleRepository(tx, f.org).createVersion({ key: "finance.approval_thresholds", scopeType: "property", scopeId: f.property.id,
      effectiveFrom: new Date("2020-01-02"), reason: "Dedicated ordered financial approval", value: { thresholds: [{ key: "expense_amount", amount: "100", currency: "MAD", requires_approval_from: ["manager_owner"] }],
        routing: { manager: routing([manager.person.id, operations.person.id]), owner: routing([owner.person.id]) } } }));
    const draft = await create(f), submitted = await submitExpense(await actor(f), { id: draft.id, expectedVersion: 1, reason: "Dedicated ordered native submission" }, { db });
    expect(submitted.state).toBe("PENDING_APPROVAL"); expect(submitted.approvalId).toBeTruthy();
    const requestId = submitted.approvalId!, stages = await withTenant(db, f.org, tx => tx.approvalStage.findMany({ where: { approvalId: requestId }, orderBy: { position: "asc" } }));
    expect(stages.map(stage => stage.kind)).toEqual(["manager","owner"]);
    const originalNotice = await withTenant(db, f.org, async tx => {
      const notifications = new NotificationRepository(tx, f.org), defaults = defaultNotificationPreferences();
      await notifications.savePreferences(manager.account.id, { ...defaults, email: { ...defaults.email, enabled: true, operations: true } });
      const event = await tx.outboxEvent.findUniqueOrThrow({ where: { organizationId_idempotencyKey: { organizationId: f.org, idempotencyKey: `approval:${requestId}:stage:${stages[0].id}:requested` } } });
      expect((await resolveNotificationChannel(notifications, { kind: "approval_requested", channel: "email", recipientId: manager.account.id, targetId: requestId, sourceEventId: event.id })).allowed).toBe(true);
      return event.id;
    });
    await expect(withTenant(db, f.org, tx => tx.approvalStage.update({ where: { id: stages[1].id }, data: { state: "APPROVED", decidedBy: owner.account.id,
      decidedAt: new Date(), decisionReason: "Dedicated raw unordered decision" } }))).rejects.toThrow("ordered recipient");
    await expect(withTenant(db, f.org, tx => tx.approvalRecipient.create({ data: { organizationId: f.org, approvalId: requestId, userAccountId: operations.account.id } }))).rejects.toThrow("audience must match");
    expect((await getApproval(manager.actor, requestId, { db })).canApprove).toBe(true); expect((await getApproval(owner.actor, requestId, { db })).canApprove).toBe(false);
    await expect(getApproval(operations.actor, requestId, { db })).rejects.toBeInstanceOf(ApprovalAccessError);
    await expect(decideApproval(owner.actor, { id: requestId, stageId: stages[1].id, decision: "APPROVED", reason: "Dedicated premature owner decision" }, { db })).rejects.toBeInstanceOf(ApprovalConflictError);
    await expect(decideApproval(manager.actor, { id: requestId, decision: "APPROVED", reason: "Dedicated omitted stage identifier" }, { db })).rejects.toBeInstanceOf(ApprovalAccessError);
    const decision = { id: requestId, stageId: stages[0].id, decision: "APPROVED", reason: "Dedicated manager review accepted" };
    await Promise.all([decideApproval(manager.actor, decision, { db }), decideApproval(manager.actor, decision, { db })]);
    await withTenant(db, f.org, async tx => {
      expect((await resolveNotificationChannel(new NotificationRepository(tx, f.org), { kind: "approval_requested", channel: "email", recipientId: manager.account.id, targetId: requestId, sourceEventId: originalNotice })).allowed).toBe(false);
    });
    expect((await getApproval(owner.actor, requestId, { db })).canApprove).toBe(true);
    await withTenant(db, f.org, tx => tx.roleAssignment.update({ where: { id: owner.grant.id }, data: { validTo: new Date() } }));
    await expect(decideApproval(owner.actor, { id: requestId, stageId: stages[1].id, decision: "APPROVED", reason: "Dedicated stale grant must be denied" }, { db })).rejects.toBeInstanceOf(ApprovalAccessError);
    await withTenant(db, f.org, tx => tx.roleAssignment.update({ where: { id: owner.grant.id }, data: { validTo: null } }));
    await decideApproval(owner.actor, { id: requestId, stageId: stages[1].id, decision: "APPROVED", reason: "Dedicated owner review accepted" }, { db });
    await withTenant(db, f.org, async tx => {
      expect(await tx.expense.findFirstOrThrow()).toMatchObject({ state: "APPROVED", version: 3, transactionId: null });
      expect(await tx.auditLog.count({ where: { action: "expense.approval_stage_decided" } })).toBe(2);
      const decisions = await tx.auditLog.findMany({where:{organizationId:f.org,actorId:owner.account.id,
        action:{in:["expense.approval_stage_decided","expense.approved"]}},orderBy:{recordingOrder:"asc"}});
      expect(decisions.map(row=>row.action)).toEqual(["expense.approval_stage_decided","expense.approved"]);
      expect(decisions[0].requestId).toBe(decisions[1].requestId);
      expect(decisions[0].recordingTransaction).toBe(decisions[1].recordingTransaction);
      expect(decisions[0].recordingOrder!.lt(decisions[1].recordingOrder!)).toBe(true);
      expect(decisions[0].occurredAt.getTime()).toBeLessThanOrEqual(decisions[1].occurredAt.getTime());
      expect(await tx.outboxEvent.count({ where: { type: "ExpenseOverThreshold" } })).toBe(1); expect(await tx.outboxEvent.count({ where: { type: "ApprovalDecided" } })).toBe(1);
      expect(await tx.notification.count({ where: { recipientId: operations.account.id } })).toBe(0); expect(await tx.financialTransaction.count()).toBe(0);
      const notice = await tx.notification.findFirstOrThrow({ where: { recipientId: owner.account.id, targetId: requestId } });
      expect(notice.resolution).toBe("APPROVED");
      const target = (await new NotificationRepository(tx, f.org).targets([notice], owner.account.id)).get(requestId);
      expect(target?.ownerId).toBe(configured.owner.id); expect(authorize(owner.actor.authContext, "view", target!)).toBe(true);
    });
  });
  it("uses original reservation agreement treatments after ownership and configuration change", async () => {
    const f = await fixture(), configured = await policy(f);
    const reservation = await withTenant(db, f.org, async tx => {
      await new ConfigRuleRepository(tx, f.org).createVersion({ key: "finance.commission", scopeType: "property", scopeId: f.property.id,
        effectiveFrom: new Date("2020-01-01"), reason: "Dedicated original reservation agreement", value: { rate_bps: 2000, basis: "GROSS_ACCOMMODATION", accrual_event: "ON_RECEIPT",
          expense_treatments: { default_treatment: "ALVILLAS_PAID" }, approval_thresholds: { thresholds: [] } } });
      const reservation = await tx.reservation.create({ data: { organizationId: f.org, propertyId: f.property.id, reference: randomUUID(), source: "DIRECT", status: "CONFIRMED",
        guestName: "Dedicated historical expense guest", checkIn: new Date("2026-10-26"), checkOut: new Date("2026-10-28"), nights: 2, idempotencyKey: randomUUID(), confirmedAt: new Date("2026-10-20") } });
      await captureReservationCommissionSnapshots(tx, f.org, reservation.id, f.account.id);
      await tx.propertyOwner.updateMany({ where: { propertyId: f.property.id }, data: { archivedAt: new Date() } });
      const newOwner = await tx.owner.create({ data: { organizationId: f.org, displayName: "Dedicated subsequent owner" } });
      await tx.propertyOwner.create({ data: { organizationId: f.org, propertyId: f.property.id, ownerId: newOwner.id } });
      await new ConfigRuleRepository(tx, f.org).createVersion({ key: "finance.commission", scopeType: "property", scopeId: f.property.id,
        effectiveFrom: new Date("2026-10-21"), reason: "Dedicated changed reservation agreement", value: { rate_bps: 2500, basis: "GROSS_ACCOMMODATION", accrual_event: "ON_RECEIPT",
          expense_treatments: { default_treatment: "OWNER_PAID" }, approval_thresholds: { thresholds: [] } } });
      return reservation;
    });
    const draft = await create(f, { ...f.input, reservationId: reservation.id }); await submitExpense(await actor(f), { id: draft.id, expectedVersion: 1, reason: "Dedicated historical native submission" }, { db });
    const snapshot = await withTenant(db, f.org, tx => tx.expenseSubmission.findFirstOrThrow());
    expect(snapshot.snapshot).toMatchObject({ policies: [{ ownerId: configured.owner.id, allocationRule: { version: 1 }, allocation: { treatment: "ALVILLAS_PAID" } }],
      allocation: { owner: { amount: "0.00", currency: "MAD" }, alvillas: { amount: "500.25", currency: "MAD" } } });
  });
  it("captures separate owner policies and condition references at confirmation without substituting later versions", async () => {
    const f = await fixture(), configured = await policy(f);
    const original = await withTenant(db, f.org, async tx => {
      const rules = new ConfigRuleRepository(tx, f.org);
      await rules.createVersion({ key: "finance.commission", scopeType: "property", scopeId: f.property.id, effectiveFrom: new Date("2020-01-01"),
        reason: "Dedicated ordinary commission configuration", value: { rate_bps: 2000, basis: "GROSS_ACCOMMODATION", accrual_event: "ON_RECEIPT" } });
      const treatment = await rules.createVersion({ key: "finance.expense_treatment", scopeType: "owner", scopeId: configured.owner.id, effectiveFrom: new Date("2020-01-01"),
        reason: "Dedicated original owner expense configuration", value: { default_treatment: "ALVILLAS_PAID" } });
      // A property policy outranks the owner fallback; retain its exact version.
      const propertyTreatment = await rules.createVersion({ key: "finance.expense_treatment", scopeType: "property", scopeId: f.property.id, effectiveFrom: new Date("2020-01-02"),
        reason: "Dedicated original property expense configuration", value: { default_treatment: "ALVILLAS_PAID" } });
      const reference = await rules.createVersion({ key: "finance.payout_schedule", scopeType: "property", scopeId: f.property.id, effectiveFrom: new Date("2020-01-01"),
        reason: "Dedicated original approval reference", value: { cadence: "MONTHLY", holdback_amount: "600", holdback_currency: "MAD" } });
      await rules.createVersion({ key: "finance.approval_thresholds", scopeType: "property", scopeId: f.property.id, effectiveFrom: new Date("2020-01-02"),
        reason: "Dedicated original condition policy", value: { thresholds: [{ key: "saved_reference", conditions: { path: "expense.amount", op: ">", value: { config: "finance.payout_schedule", path: "holdback_amount" } }, requires_approval_from: ["owner"] }] } });
      const reservation = await tx.reservation.create({ data: { organizationId: f.org, propertyId: f.property.id, reference: randomUUID(), source: "DIRECT", status: "CONFIRMED",
        guestName: "Dedicated original policy guest", checkIn: new Date("2026-10-26"), checkOut: new Date("2026-10-28"), nights: 2, idempotencyKey: randomUUID(), confirmedAt: new Date("2026-10-20") } });
      await captureReservationCommissionSnapshots(tx, f.org, reservation.id, f.account.id);
      const before = await tx.commissionSnapshot.findFirstOrThrow({ where: { reservationId: reservation.id } });
      await rules.createVersion({ key: "finance.payout_schedule", scopeType: "property", scopeId: f.property.id, effectiveFrom: new Date("2026-10-21"),
        reason: "Dedicated changed reference after confirmation", value: { cadence: "MONTHLY", holdback_amount: "100", holdback_currency: "MAD" } });
      await rules.createVersion({ key: "finance.expense_treatment", scopeType: "property", scopeId: f.property.id, effectiveFrom: new Date("2026-10-21"),
        reason: "Dedicated changed treatment after confirmation", value: { default_treatment: "OWNER_PAID" } });
      return { reservation, before, reference, treatment, propertyTreatment };
    });
    const draft = await create(f, { ...f.input, reservationId: original.reservation.id });
    expect((await submitExpense(await actor(f), { id: draft.id, expectedVersion: 1, reason: "Dedicated frozen reference submission" }, { db })).state).toBe("APPROVED");
    await withTenant(db, f.org, async tx => {
      const snapshot = await tx.expenseSubmission.findFirstOrThrow();
      expect(snapshot.snapshot).toMatchObject({ policies: [{ allocationRule: { configRuleId: original.propertyTreatment.id, version: original.propertyTreatment.version },
        configReferences: [{ configRuleId: original.reference.id, version: 1 }] }], allocation: { alvillas: { amount: "500.25", currency: "MAD" }, owner: { amount: "0.00", currency: "MAD" } } });
      expect((await tx.commissionSnapshot.findUniqueOrThrow({ where: { id: original.before.id } })).snapshotValue).toEqual(original.before.snapshotValue);
    });
  });
  it("combines agreement approval terms with the explicit property route and retains both sources", async () => {
    const f = await fixture(), configured = await policy(f), owner = await approver(f, "owner", configured.owner.id);
    const scope = { scopeType: "property", scopeId: f.property.id, effectiveFrom: new Date("2020-02-01") };
    const terms = await withTenant(db, f.org, async tx => {
      const agreement = await tx.managementAgreement.create({ data: { organizationId: f.org, propertyId: f.property.id,
        reference: "Approval terms with independent routing", status: "ACTIVE", effectiveFrom: scope.effectiveFrom } });
      return new ConfigRuleRepository(tx, f.org).createVersion({ ...scope, scopeType: "agreement", scopeId: agreement.id,
        key: "finance.approval_thresholds", reason: "Retain the approved agreement threshold", value: { thresholds: [
          { key: "owner_required", amount: "100.00", currency: "MAD", requires_approval_from: ["owner"] }
        ] } });
    });
    const operator = await actor(f), expense = await create(f);
    const submission = { id: expense.id, expectedVersion: expense.version, reason: "Request the owner's decision for an expense above the agreement threshold" };
    await expect(submitExpense(operator, submission, { db })).rejects.toBeInstanceOf(ExpenseConfigurationError);
    const route = await withTenant(db, f.org, tx => new ConfigRuleRepository(tx, f.org).createVersion({ ...scope,
      key: "finance.approval_thresholds", reason: "Configure the authorized property owner inbox", value: { thresholds: [],
        routing: { owner: { people: [owner.person.id], roles: [], assigned: false, channels: ["in_app"] } } } }));
    const submitted = await submitExpense(operator, submission, { db });
    expect(submitted.state).toBe("PENDING_APPROVAL");
    const approval = await getApproval(owner.actor, submitted.approvalId!, { db });
    await decideApproval(owner.actor, { id: submitted.approvalId!, stageId: approval.stageId, decision: "APPROVED",
      reason: "The scoped owner confirmed the original expense" }, { db });
    await withTenant(db, f.org, async tx => {
      const expense = await tx.expense.findUniqueOrThrow({ where: { id: submitted.id }, include: { submission: true } });
      expect(expense.state).toBe("APPROVED");
      expect(expense.transactionId).toBeNull();
      expect(expense.submission?.snapshot).toMatchObject({ policies: [{ approvalRule: { configRuleId: terms.id },
        approvalRoutingRule: { configRuleId: route.id }, approval: { matchedThresholdKey: "owner_required" } }] });
      expect(await tx.expenseSubmission.count({ where: { expenseId: submitted.id } })).toBe(1);
    });
  });
  it("does not bypass an owner approval without configured durable owner notice routing", async () => {
    const f = await fixture(); await policy(f, { thresholds: [{ key: "emergency", emergency_bypass_owner: true, requires_approval_from: ["owner"] }] });
    const draft = await create(f, { ...f.input, emergency: true });
    await expect(submitExpense(await actor(f), { id: draft.id, expectedVersion: 1, reason: "Dedicated emergency notification dependency" }, { db })).rejects.toBeInstanceOf(ExpenseConfigurationError);
    await withTenant(db, f.org, async tx => {
      expect(await tx.expense.findFirstOrThrow()).toMatchObject({ state: "DRAFT", version: 1 }); expect(await tx.expenseSubmission.count()).toBe(0);
      expect(await tx.outboxEvent.count({ where: { type: "ExpenseSubmitted" } })).toBe(0); expect(await tx.financialTransaction.count()).toBe(0);
    });
  });
  it("evaluates requester roles by current resource scope independently of the separate expense author permission", async () => {
    const f = await fixture(); await policy(f); const reviewer = await approver(f, "property", f.property.id);
    const trait = await withTenant(db, f.org, async tx => {
      const role = await tx.role.create({ data: { organizationId: f.org, key: "dedicated_requester_role", name: "Dedicated scoped requester role" } });
      const permission = await tx.permission.findFirstOrThrow({ where: { key: "property:view" } });
      await tx.rolePermission.create({ data: { organizationId: f.org, roleId: role.id, permissionId: permission.id } });
      const assignment = await tx.roleAssignment.create({ data: { organizationId: f.org, roleId: role.id, userAccountId: f.account.id, personId: f.person.id,
        scopeType: "property", scopeId: f.property.id, validFrom: new Date("2020-01-01") } });
      await new ConfigRuleRepository(tx, f.org).createVersion({ key: "finance.approval_thresholds", scopeType: "property", scopeId: f.property.id,
        effectiveFrom: new Date("2020-01-02"), reason: "Dedicated scoped requester condition", value: { thresholds: [{ key: "requester_role", conditions: { path: "actor.roles", op: "contains", value: role.key }, requires_approval_from: ["manager"] }],
          routing: { manager: { people: [reviewer.person.id], roles: [], assigned: false, channels: ["in_app"] } } } });
      return assignment;
    });
    const first = await create(f); expect((await submitExpense(await actor(f), { id: first.id, expectedVersion: 1, reason: "Dedicated matching requester scope" }, { db })).state).toBe("PENDING_APPROVAL");
    await withTenant(db, f.org, tx => tx.roleAssignment.update({ where: { id: trait.id }, data: { scopeId: randomUUID() } }));
    const second = await create(f, { ...f.input, idempotencyKey: randomUUID() });
    expect((await submitExpense(await actor(f), { id: second.id, expectedVersion: 1, reason: "Dedicated unrelated requester scope" }, { db })).state).toBe("APPROVED");
  });
  it("drives configured actions from native expense events once and binds the canonical financial approval", async () => {
    const f = await fixture(); await policy(f); const reviewer = await approver(f, "property", f.property.id);
    await withTenant(db, f.org, async tx => {
      await new ConfigRuleRepository(tx, f.org).createVersion({ key: "finance.approval_thresholds", scopeType: "property", scopeId: f.property.id,
        effectiveFrom: new Date("2020-01-02"), reason: "Dedicated native automation approval", value: { thresholds: [{ key: "native_threshold", amount: "100", currency: "MAD", requires_approval_from: ["manager"] }],
          routing: { manager: { people: [reviewer.person.id], roles: [], assigned: false, channels: ["in_app"] } } } });
      const role = await tx.role.create({ data: { organizationId: f.org, key: "dedicated_expense_automator", name: "Dedicated expense automation author" } });
      const permissions = await tx.permission.findMany({ where: { key: { in: ["config_rule:view", "config_rule:create", "config_rule:configure", "property:view"] } } }); expect(permissions).toHaveLength(4);
      await tx.rolePermission.createMany({ data: permissions.map(permission => ({ organizationId: f.org, roleId: role.id, permissionId: permission.id })) });
      await tx.roleAssignment.create({ data: { organizationId: f.org, roleId: role.id, userAccountId: f.account.id, personId: f.person.id, scopeType: "property", scopeId: f.property.id, validFrom: new Date("2020-01-01") } });
    });
    const ctx = { ...await actor(f), personId: f.person.id }, sources = [];
    for (const event of ["ExpenseSubmitted", "ExpenseOverThreshold"] as const) sources.push(await saveAutomationRule(ctx, { key: `native_${event.toLowerCase()}`, propertyId: f.property.id,
      lifecycle: "ACTIVE", effectiveFrom: new Date("2020-01-01"), reason: "Dedicated native expense action configuration", rule: {
        name: { en: "Review submitted expense", fr: "Valider la dépense soumise" }, enabled: true, event, conditions: { path: "expense.amount", op: ">", value: "100.00" },
        idempotency_key: "{{expense.id}}", retry: { max_attempts: 2, delay_seconds: 1 }, actions: [{ key: "approval", type: "create_approval_request",
          title: { en: "Review submitted expense", fr: "Valider la dépense soumise" }, details: { en: "Review the configured financial request", fr: "Valider la demande financière configurée" } }] } }, { db }));
    const draft = await create(f), submitted = await submitExpense(ctx, { id: draft.id, expectedVersion: 1, reason: "Dedicated native expense automation submission" }, { db });
    const events = await withTenant(db, f.org, tx => tx.outboxEvent.findMany({ where: { type: { in: ["ExpenseSubmitted","ExpenseOverThreshold"] } } })); expect(events).toHaveLength(2);
    for (const event of events) {
      const ids = await Promise.all([enqueueAutomationEvent(f.org, event.id, { db }), enqueueAutomationEvent(f.org, event.id, { db })]); expect(ids[0]).toEqual(ids[1]); expect(ids[0]).toHaveLength(1);
      expect(await Promise.all([executeAutomationRun(f.org, ids[0][0], { db }), executeAutomationRun(f.org, ids[0][0], { db })])).toEqual(["SUCCEEDED","SUCCEEDED"]);
    }
    await withTenant(db, f.org, async tx => {
      expect(await tx.approvalRequest.count()).toBe(1); expect(await tx.automationRun.count()).toBe(2);
      const runs = await tx.automationRun.findMany();
      for (const run of runs) {
        expect(run.attemptCount).toBe(1); expect(run.status).toBe("SUCCEEDED");
        expect(z.array(z.object({ producedIds: z.array(z.uuid()) })).parse(run.outputs)).toEqual([expect.objectContaining({ producedIds: [submitted.approvalId] })]);
      }
      expect(await tx.financialTransaction.count()).toBe(0);
    });
    await withTenant(db, f.org, tx => tx.roleAssignment.update({ where: { id: f.grant.id }, data: { conditions: { maxAmount: "400" } } }));
    await expect(previewAutomation({ ...await actor(f), personId: f.person.id }, { ruleId: sources[0].id, eventId: events.find(event => event.type === "ExpenseSubmitted")!.id }, { db })).rejects.toThrow("automation_forbidden");
    const other = await fixture();
    await withTenant(db, other.org, async tx => {
      const forged = await tx.outboxEvent.create({ data: { organizationId: other.org, type: "ExpenseSubmitted", idempotencyKey: `expense:${draft.id}:ExpenseSubmitted`,
        payload: { propertyId: other.property.id, expenseId: draft.id } } });
      await expect(new AutomationRepository(tx, other.org).context(forged.id)).rejects.toThrow("automation_source_missing");
    });
  });
  it("retains one winning version and both audit facts when edits compete", async () => {
    const f = await fixture(), row = await create(f), ctx = await actor(f);
    const edits = await Promise.allSettled(["25.00","75.25"].map(amount => updateExpenseDraft(ctx, { id: row.id, expectedVersion: 1, draft: { ...f.input, amount } }, { db })));
    expect(edits.filter(value => value.status === "fulfilled")).toHaveLength(1);
    const rejected = edits.find(value => value.status === "rejected"); expect(rejected?.status).toBe("rejected");
    if (rejected?.status === "rejected") expect(rejected.reason).toBeInstanceOf(ExpenseConflictError);
    await withTenant(db, f.org, async tx => {
      expect(await tx.expense.findFirstOrThrow()).toMatchObject({ version: 2 });
      const edit = await tx.auditLog.findFirstOrThrow({ where: { action: "expense.updated" } });
      expect(edit.before).toMatchObject({ amount: "500.25", version: 1 }); expect(edit.after).toMatchObject({ version: 2 });
    });
  });
  it("denies expired financial grants and foreign property/account references without creating drafts", async () => {
    const f = await fixture(), other = await fixture();
    await expect(create(f, { ...f.input, propertyId: other.property.id })).rejects.toBeInstanceOf(ExpenseAccessError);
    await expect(create(f, { ...f.input, fundingAccountId: other.bank.id })).rejects.toThrow();
    const stale = await actor(f);
    await withTenant(db, f.org, async tx => {
      // The application clock can lead PostgreSQL within the same millisecond.
      const point = await new ExpenseRepository(tx, f.org).clock();
      await tx.roleAssignment.update({ where: { id: f.grant.id }, data: { validTo: point.now } });
      const [state] = await tx.$queryRaw<Array<{ expired: boolean }>>`SELECT valid_to<=clock_timestamp() AS expired
        FROM role_assignment WHERE organization_id=${f.org}::uuid AND id=${f.grant.id}::uuid`;
      expect(state.expired).toBe(true);
    });
    await expect(createExpenseDraft(stale, f.input, { db })).rejects.toBeInstanceOf(ExpenseAccessError);
    expect(await withTenant(db, f.org, tx => tx.expense.count())).toBe(0);
  });
  it("clears an optional reservation link while preserving its prior value in the audit", async () => {
    const f = await fixture();
    const reservation = await withTenant(db, f.org, tx => tx.reservation.create({ data: { organizationId: f.org, propertyId: f.property.id,
      reference: randomUUID(), source: "DIRECT", guestName: "Dedicated fictional expense guest", checkIn: new Date("2027-04-01"), checkOut: new Date("2027-04-03"), nights: 2, idempotencyKey: randomUUID() } }));
    const row = await createExpenseDraft(await actor(f), { ...f.input, reservationId: reservation.id }, { db });
    await updateExpenseDraft(await actor(f), { id: row.id, expectedVersion: 1, draft: f.input }, { db });
    await withTenant(db, f.org, async tx => {
      expect((await tx.expense.findUniqueOrThrow({ where: { id: row.id } })).reservationId).toBeNull();
      expect((await tx.auditLog.findFirstOrThrow({ where: { action: "expense.updated" } })).before).toMatchObject({ reservationId: reservation.id });
    });
  });
  it("masks historical large amounts when a later smaller draft falls inside the current grant", async () => {
    const f = await fixture(), row = await create(f);
    await updateExpenseDraft(await actor(f), { id: row.id, expectedVersion: 1, draft: { ...f.input, amount: "25" } }, { db });
    await withTenant(db, f.org, tx => tx.roleAssignment.update({ where: { id: f.grant.id }, data: { conditions: { maxAmount: "100" } } }));
    const ctx = { ...await actor(f), personId: f.person.id };
    await withTenant(db, f.org, async tx => {
      const audit = await tx.auditLog.findFirstOrThrow({ where: { action: "expense.updated" } });
      const resource = (await new AuditRepository(tx, f.org).expenseResources([row.id])).get(row.id)!;
      expect(resource.amount).toBe("25"); expect(presentAuditHistoryRow(ctx, audit, "view", resource).before).toBe(maskedValue);
      const created = await tx.auditLog.findFirstOrThrow({ where: { action: "expense.created" } });
      expect(presentAuditHistoryRow(ctx, created, "export", resource).after).toBe(maskedValue);
    });
  });
  it("keeps submitted facts and submission snapshots immutable under tenant RLS", async () => {
    const f = await fixture(), other = await fixture(), row = await create(f);
    await policy(f); await submitExpense(await actor(f), { id: row.id, expectedVersion: 1, reason: "Dedicated native immutable source" }, { db });
    await expect(withTenant(db, f.org, tx => tx.expense.update({ where: { id: row.id }, data: { amount: "1", version: { increment: 1 } } }))).rejects.toThrow("immutable");
    await expect(withTenant(db, f.org, tx => tx.expenseSubmission.updateMany({ data: { snapshot: {} } }))).rejects.toThrow("append-only");
    expect(await withTenant(db, other.org, tx => tx.expense.findMany({ where: { id: row.id } }))).toEqual([]);
    expect(await withTenant(db, f.org, tx => tx.expense.findUniqueOrThrow({ where: { id: row.id } }))).toMatchObject({ state: "APPROVED", version: 3 });
  });
  it("rejects raw submission and state changes without the complete atomic source, event and audit", async () => {
    const f = await fixture(), row = await create(f);
    await expect(withTenant(db, f.org, tx => new ExpenseRepository(tx, f.org).transition(row.id, 1, "DRAFT", "PENDING_APPROVAL", f.account.id))).rejects.toThrow("original financial facts");
    await expect(withTenant(db, f.org, tx => new ExpenseRepository(tx, f.org).submit(row.id, f.account.id, { schemaVersion: 1 }, new Date()))).rejects.toThrow("drafts cannot contain");
    expect(await withTenant(db, f.org, tx => tx.expense.findFirstOrThrow())).toMatchObject({ state: "DRAFT", version: 1 });
  });
  it("resolves agreement scope and versioned condition references through the existing policy consumer", async () => {
    const f = await fixture();
    const source = await withTenant(db, f.org, async tx => {
      const role = await tx.role.create({ data: { organizationId: f.org, key: "expense_policy_configurer", name: "Dedicated policy configuration" } });
      const permissions = await tx.permission.findMany({ where: { organizationId: f.org, key: { in: ["financial_transaction:configure", "financial_transaction:view"] } } });
      expect(permissions).toHaveLength(2);
      await tx.rolePermission.createMany({ data: permissions.map(permission => ({ organizationId: f.org, roleId: role.id, permissionId: permission.id })) });
      await tx.roleAssignment.create({ data: { organizationId: f.org, userAccountId: f.account.id, personId: f.person.id, roleId: role.id,
        scopeType: "organization", validFrom: new Date("2020-01-01") } });
      const agreement = await tx.managementAgreement.create({ data: { organizationId: f.org, propertyId: f.property.id, reference: "Dedicated expense agreement",
        effectiveFrom: new Date("2026-01-01"), status: "ACTIVE" } });
      const rules = new ConfigRuleRepository(tx, f.org);
      await tx.configRule.create({ data: { organizationId: f.org, key: "legacy.unrecognized", scopeType: "property", scopeId: f.property.id,
        effectiveFrom: new Date("2020-01-01"), version: 1, lifecycle: "ACTIVE", reason: "Dedicated preserved legacy metadata", value: { preserved: true } } });
      await rules.createVersion({ key: "finance.expense_allocation", scopeType: "property", scopeId: f.property.id,
        effectiveFrom: new Date("2020-01-01"), reason: "Dedicated property fallback", value: { default_treatment: "OWNER_PAID" } });
      const allocation = await rules.createVersion({ key: "finance.expense_allocation", scopeType: "agreement", scopeId: agreement.id,
        effectiveFrom: new Date("2026-01-01"), reason: "Dedicated effective agreement policy", value: { default_treatment: "ALVILLAS_PAID" } });
      const reference = await rules.createVersion({ key: "finance.payout_schedule", scopeType: "property", scopeId: f.property.id,
        effectiveFrom: new Date("2026-01-01"), reason: "Dedicated referenced configured amount", value: { cadence: "MONTHLY", holdback_amount: "600", holdback_currency: "MAD" } });
      await rules.createVersion({ key: "finance.approval_thresholds", scopeType: "agreement", scopeId: agreement.id,
        effectiveFrom: new Date("2026-01-01"), reason: "Dedicated configured approval condition", value: { thresholds: [{ key: "configured_reference",
          conditions: { path: "expense.amount", op: ">", value: { config: "finance.payout_schedule", path: "holdback_amount" } }, requires_approval_from: ["manager_owner"] }] } });
      return { allocation, reference };
    });
    const input = { propertyId: f.property.id, category: "maintenance", amount: "1000", currency: "MAD", asOf: new Date("2026-10-26T00:00:00Z") };
    const first = await evaluateExpensePolicy(await actor(f), input, { db });
    expect(first.allocationRule.configRuleId).toBe(source.allocation.id); expect(first.allocation.alvillasAmount.toJSON().amount).toBe("1000.00");
    expect(first.approval.requiredSteps).toEqual(["manager_owner"]); expect(first.configReferences[0].configRuleId).toBe(source.reference.id);
    await withTenant(db, f.org, tx => new ConfigRuleRepository(tx, f.org).createVersion({ key: "finance.payout_schedule", scopeType: "property", scopeId: f.property.id,
      effectiveFrom: new Date("2026-10-27"), reason: "Dedicated future policy version", value: { cadence: "MONTHLY", holdback_amount: "1200", holdback_currency: "MAD" } }));
    expect((await evaluateExpensePolicy(await actor(f), input, { db })).configReferences[0].configRuleId).toBe(source.reference.id);
    expect((await evaluateExpensePolicy(await actor(f), { ...input, asOf: new Date("2026-10-28") }, { db })).approval.requiredSteps).toEqual([]);
    expect(first.configReferences[0].version).toBe(1);
    expect(await withTenant(db, f.org, tx => tx.configRule.findFirstOrThrow({ where: { key: "legacy.unrecognized" } }))).toMatchObject({ value: { preserved: true } });
  });
});
