import {captureConfirmation} from "@/modules/reservations/application/reservation-history";
import {completeAssignedFieldTask} from "@/modules/reservations/application/reservation-service";
import {recordFieldCashInTransaction} from "@/platform/ledger/field-cash-service";
import {cashCollectionRevision} from "@/modules/finance/domain/cash-custody";
import {readServiceAllocationSnapshot} from "@/modules/finance/domain/service-allocation-snapshot";
import {serviceAllocationFixtures} from "./support/service-allocation-admission-fixture";
import type {buildServiceAllocationSnapshot} from "@/modules/finance/domain/service-allocation-snapshot";
import {randomUUID} from "node:crypto";
import {execFileSync} from "node:child_process";
import {PrismaClient} from "@prisma/client";
import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";
import {withTenant} from "@/platform/db/tenant";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {ServiceAllocationRepository} from "@/modules/finance/infrastructure/service-allocation-repository";
import {reviewServiceAllocation,admitServiceAllocation} from "@/modules/finance/application/service-allocation-admission";
import {ServiceAllocationAccessError,ServiceAllocationSourceChangedError} from "@/modules/finance/domain/service-allocation";
import * as auditWriter from "@/platform/audit/audit-writer";
import {listAuditHistory,exportAuditHistoryCsv} from "@/modules/audit/application/audit-service";
import {maskedValue} from "@/platform/authz/present";
import {authContextForAccount as auditContextForAccount} from "@/platform/authz/account-context";
import {changeServiceProviderBinding} from "@/modules/finance/application/service-allocation-provider-binding";
import {provisionIntegrationRole} from "./support/database-role";

const url=process.env.TEST_DATABASE_URL;let admin:PrismaClient,db:PrismaClient;
beforeAll(async()=>{const target=url?new URL(url):null;if(!target||!["127.0.0.1","localhost"].includes(target.hostname)||!(target.pathname.startsWith("/alvillas_automation_")||process.env.GITHUB_ACTIONS==="true"&&target.pathname==="/alvillas_os"))throw Error("Dedicated service admission acceptance database required");execFileSync(process.execPath,["node_modules/prisma/build/index.js","migrate","deploy"],{env:{...process.env,DATABASE_URL:url},stdio:"pipe"});admin=new PrismaClient({datasourceUrl:url});await provisionIntegrationRole(admin,"alvillas_ops_tests");const scoped=new URL(url!);scoped.username="alvillas_ops_tests";scoped.password="alvillas_ops_tests";db=new PrismaClient({datasourceUrl:scoped.toString()});});
afterAll(async()=>{await db?.$disconnect();await admin?.$disconnect();});
const {fixture,supplierProvider,employeeProvider,policy}=serviceAllocationFixtures(()=>db,()=>admin);

type Fixture=Awaited<ReturnType<typeof fixture>>;
async function command(f:Fixture){const review=await reviewServiceAllocation(f.ctx,f.reviewInput,{db});return{...f.reviewInput,expectedVersion:review.version,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID(),reason:"Admit the actual reviewed completed service"};}
const financial=(f:Fixture)=>withTenant(db,f.org,tx=>tx.$queryRaw<Array<{kind:string;id:string;xmin:string;body:unknown}>>`SELECT 'journal' AS kind,id::text,xmin::text,to_jsonb(t) AS body FROM financial_transaction t WHERE organization_id=${f.org}::uuid UNION ALL SELECT 'posting',id::text,xmin::text,to_jsonb(p) FROM posting p WHERE organization_id=${f.org}::uuid ORDER BY kind,id`);


describe("durable actual service allocation admissions",()=>{
 it("admits the original owner's share from a confirmed booking without copying commission terms", async () => {
  const f = await fixture();
  const organizationId = f.org;
  const { task, check, confirmation } = await withTenant(db, organizationId, async tx => {
   const rules = new ConfigRuleRepository(tx, organizationId);
   const terms = { scopeType: "property" as const, scopeId: f.property.id, createdBy: f.account.id,
    effectiveFrom: new Date("2021-01-01"), reason: "Use the confirmed owner for this service" };
   await rules.createVersion({ ...terms, key: "finance.commission",
    value: { rate_bps: 1250, basis: "GROSS_ACCOMMODATION", accrual_event: "ON_RECEIPT" } });
   await rules.createVersion({ ...terms, key: "finance.service_allocation",
    value: { ...policy, ownership_basis: "RESERVATION_SNAPSHOT" } });
   const guest = await tx.guestRecord.create({ data: { organizationId, displayName: "Booked service guest" } });
   const now = new Date();
   const booking = await tx.reservation.create({ data: { organizationId, propertyId: f.property.id,
    guestId: guest.id, guestName: "Booked service guest", reference: randomUUID(), source: "DIRECT",
    status: "CONFIRMED", confirmedAt: now, checkIn: now, checkOut: new Date(now.getTime() + 86400000),
    nights: 1, idempotencyKey: randomUUID() } });
   const confirmation = await captureConfirmation(tx, f.ctx, booking.id, null, 1);
   const task = await tx.operationTask.create({ data: { organizationId, propertyId: f.property.id,
    reservationId: booking.id, assignedToUserAccountId: f.account.id, assignedToPersonId: f.person.id,
    type: "TRANSFER", state: "ASSIGNED", dueDate: now, titleTranslations: { en: "Booked ride", fr: "Trajet réservé" },
    idempotencyKey: randomUUID(), createdBy: f.account.id } });
   const check = await tx.operationTaskChecklistItem.create({ data: { organizationId, taskId: task.id,
    key: "completed", labelTranslations: { en: "Confirm ride", fr: "Confirmer le trajet" }, sortOrder: 0 } });
   return { task, check, confirmation };
  });
  expect(confirmation.rules).toMatchObject({ owners: [{ commissionRateBps: 1250, configurationMissing: false }] });
  const receipt = await withTenant(db, organizationId, tx => recordFieldCashInTransaction(f.ctx, {
   taskId: task.id, amount: "0.07", currency: "MAD", payer: "Booked guest", purpose: "Transfer for confirmed stay",
   expectedRevision: cashCollectionRevision(task.id, task.version, 0n)
  }, { deviceId: randomUUID(), clientOpId: randomUUID(), clientCreatedAt: null }, tx, { requestId: randomUUID(), ipAddress: null }));
  await completeAssignedFieldTask(f.ctx, { taskId: task.id, checklistItemIds: [check.id], idempotencyKey: randomUUID(),
   note: "Finish the confirmed transfer" }, { db, requestId: randomUUID() });
  const original = () => withTenant(db, organizationId, tx => tx.cashCollection.findFirstOrThrow({
   where: { organizationId, id: receipt.id }, select: { provenance: true, transactionId: true, amount: true } }));
  const before = await original();
  const owner = await withTenant(db, organizationId, async tx => {
   const originalOwner = await tx.owner.findFirstOrThrow({ where: { organizationId, displayName: "Actual service owner" } });
   await tx.owner.update({ where: { id: originalOwner.id }, data: { displayName: "Changed after confirmation" } });
   return originalOwner;
  });
  const completion = await withTenant(db, organizationId, tx => tx.operationTaskEvent.findFirstOrThrow({
   where: { organizationId, taskId: task.id, kind: "CHANGED", after: { path: ["state"], equals: "COMPLETED" } }
  }));
  const reviewInput = { ...f.reviewInput, collectionId: receipt.id, completionEventId: completion.id };
  const input = await command({ ...f, reviewInput });
  const admission = await admitServiceAllocation(f.ctx, input, { db });
  const row = await withTenant(db, organizationId, tx => new ServiceAllocationRepository(tx, organizationId).admission(admission.admissionId));
  const retained = readServiceAllocationSnapshot(row?.snapshot);
  expect(retained.gross.toJSON()).toEqual({ amount: "0.07", currency: "MAD" });
  expect(retained.owners).toEqual([
   { ownerId: owner.id, ownerName: owner.displayName, shareBps: 10000 }
  ]);
  await expect(withTenant(db, organizationId, async tx => {
   const source = await tx.serviceAllocationAdmission.findUniqueOrThrow({ where: { id: admission.admissionId } });
   const snapshot = structuredClone(retained.snapshot);
   snapshot.owners[0].ownerName = "Changed after confirmation";
   await new ServiceAllocationRepository(tx, organizationId).appendAdmission({
    sourceId: source.sourceId, version: 2, previousAdmissionId: source.id, idempotencyKey: randomUUID(),
    requestHash: source.requestHash, reviewFingerprint: source.reviewFingerprint,
    allocationRuleId: source.allocationRuleId, taxRuleId: source.taxRuleId, serviceKey: source.serviceKey,
    snapshot, reason: "Attempt to replace the original confirmed name", createdBy: f.account.id, createdAt: new Date()
   });
  })).rejects.toThrow(/cannot substitute recipients or ownership shares/u);
  expect(await original()).toEqual(before);
  const after = await withTenant(db, organizationId, tx => tx.reservationFinancialSnapshot.findFirstOrThrow({
   where: { organizationId, id: confirmation.id } }));
  expect(after).toEqual(confirmation);
 });
 it("forces each explicit tenant policy over actual source, admission, provider binding and provider part rows",async()=>{
  const f=await fixture(),provider=await supplierProvider(f),binding=await changeServiceProviderBinding(provider.ctx,provider.command,{db}),input={...f.reviewInput,providers:[{componentKey:"provider",bindingId:binding.bindingId}]},review=await reviewServiceAllocation(provider.ctx,input,{db}),admitted=await admitServiceAllocation(provider.ctx,{...input,expectedVersion:review.version,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID(),reason:"Retain all four actual service rows for forced tenant isolation acceptance"},{db}),part=await withTenant(db,f.org,tx=>tx.serviceAllocationProviderPart.findFirstOrThrow({where:{admissionId:admitted.admissionId}})),foreign=await fixture(),tables=["service_financial_source","service_allocation_admission","service_allocation_provider_binding","service_allocation_provider_part"],policies=await admin.$queryRaw<Array<{table:string;enabled:boolean;forced:boolean;policy:string}>>`SELECT c.relname AS table,c.relrowsecurity AS enabled,c.relforcerowsecurity AS forced,p.polname AS policy FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_policy p ON p.polrelid=c.oid WHERE n.nspname='public' AND c.relname IN('service_financial_source','service_allocation_admission','service_allocation_provider_binding','service_allocation_provider_part') ORDER BY c.relname`;
  expect(policies).toHaveLength(4);for(const table of tables)expect(policies).toEqual(expect.arrayContaining([{table,enabled:true,forced:true,policy:table+"_tenant_isolation"}]));await withTenant(db,foreign.org,async tx=>{expect(await tx.serviceFinancialSource.findUnique({where:{id:admitted.sourceId}})).toBeNull();expect(await tx.serviceAllocationAdmission.findUnique({where:{id:admitted.admissionId}})).toBeNull();expect(await tx.serviceAllocationProviderBinding.findUnique({where:{id:binding.bindingId}})).toBeNull();expect(await tx.serviceAllocationProviderPart.findUnique({where:{id:part.id}})).toBeNull();});
 });
 it("resolves actual source metadata inside audit boundaries and masks retained decisions after independent salary authority is revoked",async()=>{
  const f=await fixture();await withTenant(db,f.org,async tx=>{const permissions=await tx.permission.findMany({where:{key:{in:["audit_log:view","audit_log:export"]}}});expect(permissions).toHaveLength(2);await tx.rolePermission.createMany({data:permissions.map(permission=>({organizationId:f.org,roleId:f.role.id,permissionId:permission.id}))});});const ctx={...f.ctx,authContext:{...await auditContextForAccount(f.org,f.account.id,{db}),personId:f.person.id}},input={...await command(f),reason:"Actual private salary source review 7123.45 retained for audit"},admitted=await admitServiceAllocation(ctx,input,{db}),filter={resourceType:"service_allocation",resourceId:admitted.sourceId},shown=await listAuditHistory(ctx,filter,{db});expect(shown.rows).toHaveLength(2);expect(JSON.stringify(shown)).toContain("7123.45");
  await withTenant(db,f.org,tx=>tx.rolePermission.deleteMany({where:{roleId:f.role.id,permission:{key:"staff_compensation:view"}}}));const hidden=await listAuditHistory(ctx,filter,{db});expect(hidden.rows).toHaveLength(2);for(const row of hidden.rows){expect(row.after).toBe(maskedValue);expect(row.reason).toBe(maskedValue);}expect(JSON.stringify(hidden)).not.toContain("7123.45");expect(await exportAuditHistoryCsv(ctx,filter,{db})).not.toContain("7123.45");
 });
 it("requires current independent service view authority as well as creation authority at admission",async()=>{const f=await fixture(),input=await command(f);await withTenant(db,f.org,tx=>tx.rolePermission.deleteMany({where:{organizationId:f.org,roleId:f.role.id,permission:{key:"service_allocation:view"}}}));await expect(admitServiceAllocation(f.ctx,input,{db})).rejects.toBeInstanceOf(ServiceAllocationAccessError);await withTenant(db,f.org,async tx=>expect(await tx.serviceAllocationAdmission.count()).toBe(0));});
 it("commits the exact reviewed source, selected policies and atomic audit without changing original cash or journal rows",async()=>{
  const f=await fixture(),before=await financial(f),input=await command(f),result=await admitServiceAllocation(f.ctx,input,{db});expect(result).toMatchObject({version:1,idempotent:false});
  await withTenant(db,f.org,async tx=>{const row=await new ServiceAllocationRepository(tx,f.org).admission(result.admissionId);expect(row?.reviewFingerprint).toBe(input.reviewFingerprint);expect(row?.snapshot).toMatchObject({schemaVersion:1,source:{collectionId:f.receipt.id,completionEventId:f.input.completionEventId,amount:{amount:"0.07",currency:"MAD"}},parts:[{amount:{amount:"0.04",currency:"MAD"}},{amount:{amount:"0.03",currency:"MAD"}}],providerCosts:[]});expect(await tx.auditLog.count({where:{organizationId:f.org,resourceType:"service_allocation",resourceId:result.sourceId}})).toBe(2);});expect(await financial(f)).toEqual(before);
 });
 it("recovers the original committed result after a lost response and rejects reuse with changed command data",async()=>{const f=await fixture(),input=await command(f),first=await admitServiceAllocation(f.ctx,input,{db}),again=await admitServiceAllocation(f.ctx,input,{db});expect(again).toEqual({...first,idempotent:true});await expect(admitServiceAllocation(f.ctx,{...input,reason:"A different attempted allocation decision"},{db})).rejects.toBeInstanceOf(ServiceAllocationSourceChangedError);await withTenant(db,f.org,async tx=>{expect(await tx.serviceAllocationAdmission.count({where:{sourceId:first.sourceId}})).toBe(1);expect(await tx.auditLog.count({where:{organizationId:f.org,resourceType:"service_allocation",resourceId:first.sourceId}})).toBe(2);});});
 it("serializes simultaneous duplicate commands without retries or duplicate decisions",async()=>{const f=await fixture(),input=await command(f),results=await Promise.all([admitServiceAllocation(f.ctx,input,{db}),admitServiceAllocation(f.ctx,input,{db})]);expect(new Set(results.map(row=>row.admissionId)).size).toBe(1);expect(results.map(row=>row.idempotent).sort()).toEqual([false,true]);});
 it("accepts only one of two different decisions reviewed at the same expected version",async()=>{const f=await fixture(),input=await command(f),results=await Promise.allSettled([admitServiceAllocation(f.ctx,input,{db}),admitServiceAllocation(f.ctx,{...input,idempotencyKey:randomUUID()},{db})]);expect(results.filter(row=>row.status==="fulfilled")).toHaveLength(1);const rejected=results.find(row=>row.status==="rejected");expect(rejected?.status==="rejected"&&rejected.reason).toBeInstanceOf(ServiceAllocationSourceChangedError);await withTenant(db,f.org,async tx=>expect(await tx.serviceAllocationAdmission.count()).toBe(1));});
 it("rejects stale policy review and leaves no partial source, admission or audit",async()=>{const f=await fixture(),input=await command(f),before=await financial(f);await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:"finance.service_allocation",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:f.account.id,value:{...policy,services:[{...policy.services[0],components:[{...policy.services[0].components[0],basis_points:4000},policy.services[0].components[1]]}]},reason:"Actual revised owner approved service proportions"}));await expect(admitServiceAllocation(f.ctx,input,{db})).rejects.toBeInstanceOf(ServiceAllocationSourceChangedError);await withTenant(db,f.org,async tx=>{expect(await tx.serviceFinancialSource.count()).toBe(0);expect(await tx.serviceAllocationAdmission.count()).toBe(0);expect(await tx.auditLog.count({where:{resourceType:"service_allocation"}})).toBe(0);});expect(await financial(f)).toEqual(before);});
 it("rolls back every admission write and audit when an independent salary source is revoked at the final boundary",async()=>{
  const f=await fixture(),input=await command(f),before=await financial(f),original=auditWriter.writeAuditEvent,spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{await original(tx,event);if(event.action==="service_allocation.admitted")await withTenant(db,f.org,other=>other.rolePermission.deleteMany({where:{organizationId:f.org,roleId:f.role.id,permission:{key:"staff_compensation:view"}}}));});
  try{await expect(admitServiceAllocation(f.ctx,input,{db})).rejects.toBeInstanceOf(ServiceAllocationAccessError);}finally{spy.mockRestore();}await withTenant(db,f.org,async tx=>{expect(await tx.serviceFinancialSource.count()).toBe(0);expect(await tx.serviceAllocationAdmission.count()).toBe(0);expect(await tx.auditLog.count({where:{resourceType:"service_allocation"}})).toBe(0);});expect(await financial(f)).toEqual(before);
 });
 it("preserves append-only admission history and the original reviewed snapshot across a subsequent decision",async()=>{const f=await fixture(),first=await admitServiceAllocation(f.ctx,await command(f),{db}),old=await withTenant(db,f.org,tx=>tx.serviceAllocationAdmission.findUniqueOrThrow({where:{id:first.admissionId}})),second=await admitServiceAllocation(f.ctx,await command(f),{db});expect(second.version).toBe(2);await withTenant(db,f.org,async tx=>{const rows=await new ServiceAllocationRepository(tx,f.org).admissionHistory(first.sourceId);expect(rows.map(row=>row.version)).toEqual([2,1]);expect(rows[0].previousAdmissionId).toBe(first.admissionId);expect(rows[1].snapshot).toEqual(old.snapshot);});await expect(withTenant(db,f.org,tx=>tx.serviceAllocationAdmission.update({where:{id:first.admissionId},data:{reason:"Attempt to rewrite original financial decision"}}))).rejects.toThrow();await expect(withTenant(db,f.org,tx=>tx.serviceFinancialSource.delete({where:{id:first.sourceId}}))).rejects.toThrow();});
 it("denies a foreign tenant through both the application and forced RLS without revealing the retained financial source",async()=>{const f=await fixture(),foreign=await fixture(),result=await admitServiceAllocation(f.ctx,await command(f),{db});await withTenant(db,foreign.org,async tx=>{expect(await new ServiceAllocationRepository(tx,foreign.org).admission(result.admissionId)).toBeNull();expect(await tx.serviceFinancialSource.findUnique({where:{id:result.sourceId}})).toBeNull();});await expect(reviewServiceAllocation(foreign.ctx,f.reviewInput,{db})).rejects.toBeInstanceOf(ServiceAllocationAccessError);});
 it("rejects a forged exact-money snapshot at the database guard even with valid original source and policy references",async()=>{const f=await fixture(),result=await admitServiceAllocation(f.ctx,await command(f),{db});await expect(withTenant(db,f.org,async tx=>{const row=await tx.serviceAllocationAdmission.findUniqueOrThrow({where:{id:result.admissionId}}),snapshot=structuredClone(row.snapshot) as ReturnType<typeof buildServiceAllocationSnapshot>["snapshot"];snapshot.parts[0].amount.amount="0.05";await tx.serviceAllocationAdmission.create({data:{organizationId:f.org,sourceId:result.sourceId,version:2,previousAdmissionId:row.id,idempotencyKey:randomUUID(),requestHash:row.requestHash,reviewFingerprint:row.reviewFingerprint,allocationRuleId:row.allocationRuleId,taxRuleId:row.taxRuleId,serviceKey:row.serviceKey,snapshot,reason:"Attempt to substitute an unreviewed owner amount",createdBy:f.account.id,createdAt:new Date()}});})).rejects.toThrow(/conserve exact configured original Money/u);});
 it("binds and admits the actual native supplier cost once, preserving its original payable and every financial row",async()=>{
  const f=await fixture(),provider=await supplierProvider(f),before=await financial(f),results=await Promise.all([changeServiceProviderBinding(provider.ctx,provider.command,{db}),changeServiceProviderBinding(provider.ctx,provider.command,{db})]);expect(new Set(results.map(row=>row.bindingId)).size).toBe(1);expect(results.map(row=>row.idempotent).sort()).toEqual([false,true]);
  const input={...f.reviewInput,providers:[{componentKey:"provider",bindingId:results[0].bindingId}]},review=await reviewServiceAllocation(provider.ctx,input,{db}),admitted=await admitServiceAllocation(provider.ctx,{...input,expectedVersion:review.version,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID(),reason:"Admit the exact native recognized supplier cost"},{db});
  expect(review.snapshot.parts.map(part=>part.amount.amount)).toEqual(["0.03","0.02","0.02"]);expect(review.snapshot.providerCosts[0]).toMatchObject({costId:provider.costId,partyId:provider.supplier.id,sourceKind:"SUPPLIER_INVOICE_LINE",amount:{amount:"0.03",currency:"MAD"}});await withTenant(db,f.org,async tx=>{expect(await tx.serviceAllocationProviderPart.count({where:{admissionId:admitted.admissionId}})).toBe(1);const native=await tx.supplierInvoiceRecognitionLine.findUniqueOrThrow({where:{organizationId_invoiceLineId:{organizationId:f.org,invoiceLineId:provider.costId}}});expect(review.snapshot.providerCosts[0].transactionId).toBe(native.transactionId);});expect(await financial(f)).toEqual(before);
 });
 it("requires actual provider recognition and rejects foreign native invoice identities",async()=>{const f=await fixture(),provider=await supplierProvider(f,false),before=await financial(f);await expect(changeServiceProviderBinding(provider.ctx,provider.command,{db})).rejects.toThrow();await withTenant(db,f.org,async tx=>{expect(await tx.serviceFinancialSource.count()).toBe(0);expect(await tx.serviceAllocationProviderBinding.count()).toBe(0);});expect(await financial(f)).toEqual(before);const foreign=await fixture();await expect(changeServiceProviderBinding(foreign.ctx,{...provider.command,...foreign.input,idempotencyKey:randomUUID()},{db})).rejects.toThrow();});
 it("keeps released provider references immutable and requires the current binding for the next review",async()=>{
  const f=await fixture(),provider=await supplierProvider(f),before=await financial(f),first=await changeServiceProviderBinding(provider.ctx,provider.command,{db}),input={...f.reviewInput,providers:[{componentKey:"provider",bindingId:first.bindingId}]},review=await reviewServiceAllocation(provider.ctx,input,{db}),admitted=await admitServiceAllocation(provider.ctx,{...input,expectedVersion:review.version,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID(),reason:"Retain the actual original supplier allocation admission"},{db}),retained=await withTenant(db,f.org,tx=>tx.$queryRaw`SELECT id::text,xmin::text,to_jsonb(b) body FROM service_allocation_provider_binding b WHERE id=${first.bindingId}::uuid`);
  const released=await changeServiceProviderBinding(provider.ctx,{...provider.command,operation:"RELEASE",expectedVersion:1,idempotencyKey:randomUUID(),reason:"Release the original provider association with retained history"},{db});expect(released).toMatchObject({version:2,state:"RELEASED"});await expect(reviewServiceAllocation(provider.ctx,input,{db})).rejects.toThrow();const reattached=await changeServiceProviderBinding(provider.ctx,{...provider.command,expectedVersion:2,idempotencyKey:randomUUID(),reason:"Reattach the native provider with a new historical version"},{db});expect(reattached).toMatchObject({version:3,state:"ATTACHED"});
  await withTenant(db,f.org,async tx=>{expect(await tx.$queryRaw`SELECT id::text,xmin::text,to_jsonb(b) body FROM service_allocation_provider_binding b WHERE id=${first.bindingId}::uuid`).toEqual(retained);expect((await new ServiceAllocationRepository(tx,f.org).admission(admitted.admissionId))?.providerParts[0].bindingId).toBe(first.bindingId);expect((await new ServiceAllocationRepository(tx,f.org).bindingHistory(first.sourceId)).map(row=>row.version)).toEqual([3,2,1]);});expect(await financial(f)).toEqual(before);
 });
 it("admits the actual recognized employee cost without creating a second salary liability or exposing another provider identity",async()=>{
  const f=await fixture(),provider=await employeeProvider(f),before=await financial(f),binding=await changeServiceProviderBinding(provider.ctx,provider.command,{db}),input={...f.reviewInput,providers:[{componentKey:"provider",bindingId:binding.bindingId}]},review=await reviewServiceAllocation(provider.ctx,input,{db});expect(review.snapshot.providerCosts[0]).toMatchObject({costId:provider.costId,partyId:provider.person.id,sourceKind:"EMPLOYEE_COST",amount:{amount:"0.03",currency:"MAD"}});const result=await admitServiceAllocation(provider.ctx,{...input,expectedVersion:review.version,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID(),reason:"Admit actual recognized employee service cost without duplication"},{db});
  await withTenant(db,f.org,async tx=>{const native=await tx.employeeCompensationRecognitionLine.findUniqueOrThrow({where:{organizationId_costId:{organizationId:f.org,costId:provider.costId}}});expect(review.snapshot.providerCosts[0].transactionId).toBe(native.transactionId);expect((await new ServiceAllocationRepository(tx,f.org).admission(result.admissionId))?.providerParts[0].bindingId).toBe(binding.bindingId);});expect(await financial(f)).toEqual(before);
 });
});
