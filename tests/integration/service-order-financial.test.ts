import {randomUUID} from "node:crypto";
import {execFileSync} from "node:child_process";
import {PrismaClient} from "@prisma/client";
import {afterAll,beforeAll,describe,expect,it} from "vitest";
import {withTenant} from "@/platform/db/tenant";
import {authContextForAccount} from "@/platform/authz/account-context";
import {previewServiceOrder,createServiceOrder} from "@/modules/services/application/service-order-service";
import {inspectOriginalServiceOrder} from "@/modules/services/application/service-order-original";
import {serviceOrderFinancialPage} from "@/modules/services/application/service-order-financial";
import {ServiceOrderAccessError} from "@/modules/services/domain/service-order";
import {serviceOrderFinancialPageSchema} from "@/modules/services/domain/service-order-view";
import {changeServiceProviderBinding} from "@/modules/finance/application/service-allocation-provider-binding";
import {reviewServiceAllocation,admitServiceAllocation} from "@/modules/finance/application/service-allocation-admission";
import {recognizeServiceAllocation,reverseServiceAllocation} from "@/modules/finance/application/service-allocation-recognition";
import {getOwnerMoneyMovements} from "@/modules/owner-portal/application/owner-money-movements";
import {ownerPortalActorContextFromSession} from "@/modules/owner-portal/application/owner-portal-access";
import {recoverServiceAllocationCommand} from "@/modules/finance/application/service-allocation-command-service";
import {readServiceAllocationWorkspace} from "@/modules/finance/application/service-allocation-workspace-service";
import {serviceAllocationCollectionsSchema} from "@/modules/finance/domain/service-allocation-workspace";
import {ServiceAllocationAccessError,ServiceAllocationSourceChangedError} from "@/modules/finance/domain/service-allocation";
import {nativeServiceOrderFinancialFixture} from "./support/service-order-financial-fixture";
import {nativeServiceOrderFixture} from "./support/service-order-fixture";
import {provisionIntegrationRole} from "./support/database-role";

const url=process.env.TEST_DATABASE_URL;let admin:PrismaClient,db:PrismaClient;
beforeAll(async()=>{const target=url?new URL(url):null;if(!target||!["127.0.0.1","localhost"].includes(target.hostname)||!(target.pathname.startsWith("/alvillas_automation_")||process.env.GITHUB_ACTIONS==="true"&&target.pathname==="/alvillas_os"))throw Error("Dedicated native order financial database required");execFileSync(process.execPath,["node_modules/prisma/build/index.js","migrate","deploy"],{env:{...process.env,DATABASE_URL:url},stdio:"pipe"});admin=new PrismaClient({datasourceUrl:url});await provisionIntegrationRole(admin,"alvillas_ops_tests");const scoped=new URL(url!);scoped.username="alvillas_ops_tests";scoped.password="alvillas_ops_tests";db=new PrismaClient({datasourceUrl:scoped.toString()});});
afterAll(async()=>{await db?.$disconnect();await admin?.$disconnect();});
describe("canonical service order actual native financial effects",()=>{
 it.each(["SUPPLIER","EMPLOYEE"]as const)("scopes %s fixture permission selection with a database client that bypasses RLS",async kind=>{
  const other=await nativeServiceOrderFixture(admin,db),f=await nativeServiceOrderFinancialFixture(admin,admin,kind);
  expect(f.organizationId).not.toBe(other.organizationId);
  const grants=await admin.rolePermission.findMany({where:{organizationId:f.organizationId,roleId:f.role.id},include:{permission:true}});
  expect(grants.length).toBeGreaterThan(0);
  expect(new Set(grants.map(grant=>grant.permission.organizationId))).toEqual(new Set([f.organizationId]));
  expect(f.provider.costId).toBeTruthy();
 });
 it("requires independent held and current allocation authority even before an order has financial sources",async()=>{
  const f=await nativeServiceOrderFixture(admin,db),role=await withTenant(db,f.organizationId,async tx=>{const role=await tx.role.create({data:{organizationId:f.organizationId,key:"empty_order_finance_"+randomUUID(),name:"Explicit independent financial-source access"}});for(const key of["owner:view","team_member:view"]){const permission=await tx.permission.findFirstOrThrow({where:{organizationId:f.organizationId,key}});await tx.rolePermission.create({data:{organizationId:f.organizationId,roleId:role.id,permissionId:permission.id}});}const grant=await tx.roleAssignment.create({data:{organizationId:f.organizationId,userAccountId:f.account.id,personId:f.person.id,roleId:role.id,scopeType:"organization",validFrom:new Date("2020-01-01")}});return{role,grant};}),ctx={...f.ctx,authContext:{...await authContextForAccount(f.organizationId,f.account.id,{db}),personId:f.person.id}},review=await previewServiceOrder(ctx,f.request,f.deps),order=await createServiceOrder(ctx,{request:f.request,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);
  await withTenant(db,f.organizationId,async tx=>{expect((await inspectOriginalServiceOrder(ctx,tx,order.orderId)).root.id).toBe(order.orderId);});await expect(serviceOrderFinancialPage(ctx,{orderId:order.orderId},f.deps)).rejects.toBeInstanceOf(ServiceOrderAccessError);
  await withTenant(db,f.organizationId,async tx=>{const permission=await tx.permission.findFirstOrThrow({where:{organizationId:f.organizationId,key:"service_allocation:view"}});await tx.rolePermission.create({data:{organizationId:f.organizationId,roleId:role.role.id,permissionId:permission.id}});});await expect(serviceOrderFinancialPage(ctx,{orderId:order.orderId},f.deps)).rejects.toBeInstanceOf(ServiceOrderAccessError);
  const allowed={...ctx,authContext:{...await authContextForAccount(f.organizationId,f.account.id,{db}),personId:f.person.id}};expect(serviceOrderFinancialPageSchema.parse(await serviceOrderFinancialPage(allowed,{orderId:order.orderId},f.deps)).items).toEqual([]);await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:role.grant.id},data:{archivedAt:new Date()}}));await expect(serviceOrderFinancialPage(allowed,{orderId:order.orderId},f.deps)).rejects.toBeInstanceOf(ServiceOrderAccessError);
 });
 it.each(["SUPPLIER","EMPLOYEE"]as const)("recognizes actual %s costs and collected order margin exactly once, with original history and native reversals",async kind=>{
  const f=await nativeServiceOrderFinancialFixture(admin,db,kind),read=()=>serviceOrderFinancialPage(f.ctx,{orderId:f.orderId},f.deps).then(value=>serviceOrderFinancialPageSchema.parse(value)),original=await withTenant(db,f.organizationId,tx=>tx.serviceOrderEvent.findMany({where:{orderId:f.orderId},orderBy:{version:"asc"}}));
  expect((await read()).pageTotals.recognized).toBe(0);expect(serviceAllocationCollectionsSchema.parse(await readServiceAllocationWorkspace(f.ctx,{operation:"COLLECTIONS",propertyId:f.property.id,taskId:randomUUID()},{db})).items).toEqual([]);
  const binding=await changeServiceProviderBinding(f.ctx,{...f.provider.command,...f.input},{db}),input={...f.input,serviceKey:f.entry.key,providers:[{componentKey:"provider",bindingId:binding.bindingId}]};await expect(reviewServiceAllocation(f.ctx,{...input,serviceKey:"unrelated_service"},{db})).rejects.toBeInstanceOf(ServiceAllocationSourceChangedError);
  const review=await reviewServiceAllocation(f.ctx,input,{db}),admission=await admitServiceAllocation(f.ctx,{...input,expectedVersion:review.version,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID(),reason:"Admit actual canonical order collections and native provider costs"},{db}),command={sourceId:admission.sourceId,admissionId:admission.admissionId,expectedPostingVersion:0,idempotencyKey:randomUUID(),reason:"Recognize actual native canonical order financial effects"},[first,replay]=await Promise.all([recognizeServiceAllocation(f.ctx,command,{db}),recognizeServiceAllocation(f.ctx,command,{db})]);
  expect(replay.postingId).toBe(first.postingId);const page=await read();expect(page.pageTotals).toEqual({recognized:1,gross:"240.00",companyRevenue:"185.25",providerCost:"30.00",ownerAmount:"51.75",taxAmount:"3.00",margin:"155.25"});expect(page.items).toHaveLength(1);expect(page.items[0].postingId).toBe(first.postingId);
  const ownerAccount=await withTenant(db,f.organizationId,async tx=>{
   const ownership=await tx.propertyOwner.findFirstOrThrow({where:{organizationId:f.organizationId,propertyId:f.property.id}});
   const person=await tx.person.create({data:{organizationId:f.organizationId,displayName:"Scoped service proceeds owner"}});
   const account=await tx.userAccount.create({data:{organizationId:f.organizationId,personId:person.id}});
   await tx.ownerPortalAccess.create({data:{organizationId:f.organizationId,ownerId:ownership.ownerId,userAccountId:account.id}});
   return account;
  });
  const owner=await ownerPortalActorContextFromSession({user:{id:ownerAccount.id,personId:ownerAccount.personId,organizationId:f.organizationId,
   preferredLocale:"ar",sessionId:randomUUID(),sessionRevoked:false,securitySetupRequired:false},expires:new Date(Date.now()+3600000).toISOString()},{db});
  if(!owner)throw new Error("Actual service proceeds owner access required");
  const funds=await getOwnerMoneyMovements(owner,f.property.id,{currency:"MAD"},1,f.deps);
  expect(funds.movements).toMatchObject([{rail:"SERVICE_CASH",reservationReference:f.reservation.reference,serviceTitle:f.entry.name}]);
  expect(JSON.stringify(funds.movements)).not.toContain(f.reservation.guestName);
  expect(JSON.stringify(funds.movements)).not.toContain(f.reservation.id);
  const financialKeys=new Set(["service_order:view","service_allocation:view","owner:view","supplier:view","team_member:view","cash_collection:view","financial_transaction:view","owner_statement:view","company_ledger:view","supplier_invoice:view","employee_payable:view","staff_compensation:view"]),financialOnly={...f.ctx,authContext:{...f.ctx.authContext,permissions:new Set([...f.ctx.authContext.permissions].filter(key=>financialKeys.has(key))),assignments:f.ctx.authContext.assignments?.map(row=>({...row,permissions:new Set([...row.permissions].filter(key=>financialKeys.has(key)))})).filter(row=>row.permissions.size>0)}};expect(serviceOrderFinancialPageSchema.parse(await serviceOrderFinancialPage(financialOnly,{orderId:f.orderId},f.deps)).pageTotals).toEqual(page.pageTotals);await withTenant(db,f.organizationId,async tx=>{await expect(inspectOriginalServiceOrder(financialOnly,tx,f.orderId)).rejects.toBeInstanceOf(ServiceOrderAccessError);});
  expect((await recoverServiceAllocationCommand(f.ctx,{key:command.idempotencyKey,taskId:f.taskId},{db})).request).toMatchObject({resultId:first.postingId,idempotent:true});await expect(recoverServiceAllocationCommand(f.ctx,{key:command.idempotencyKey,taskId:randomUUID()},{db})).rejects.toBeInstanceOf(ServiceAllocationAccessError);
  const held={...f.ctx,authContext:{...f.ctx.authContext,permissions:new Set<string>(),assignments:[],scopes:[]}};await expect(serviceOrderFinancialPage(held,{orderId:f.orderId},f.deps)).rejects.toBeInstanceOf(ServiceOrderAccessError);await expect(serviceOrderFinancialPage({...f.ctx,organizationId:randomUUID()},{orderId:f.orderId},f.deps)).rejects.toBeInstanceOf(ServiceOrderAccessError);
  await withTenant(db,f.organizationId,async tx=>{expect(await tx.serviceAllocationPosting.count({where:{sourceId:admission.sourceId,kind:"RECOGNITION"}})).toBe(1);expect(await tx.serviceOrderEvent.findMany({where:{orderId:f.orderId},orderBy:{version:"asc"}})).toEqual(original);});await reverseServiceAllocation(f.ctx,{postingId:first.postingId,expectedPostingVersion:1,idempotencyKey:randomUUID(),reason:"Append the actual native order allocation journal opposite"},{db});const reversed=await read();expect(reversed.pageTotals.recognized).toBe(0);expect(reversed.pageTotals.margin).toBe("0.00");expect(reversed.items[0].postingId).toBeNull();await withTenant(db,f.organizationId,async tx=>{expect(await tx.serviceOrderEvent.findMany({where:{orderId:f.orderId},orderBy:{version:"asc"}})).toEqual(original);});
 });
});
