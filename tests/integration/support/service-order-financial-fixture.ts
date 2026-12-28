import {createManualReservation} from "@/modules/reservations/application/reservation-service";
import type {TransferRequest} from "@/platform/config/transfer-order-policy";
import {randomUUID} from "node:crypto";
import type {PrismaClient} from "@prisma/client";
import {withTenant} from "@/platform/db/tenant";
import {authContextForAccount} from "@/platform/authz/account-context";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {serviceAllocationPolicySchema} from "@/platform/config/service-allocation-policy";
import {recordFieldCashInTransaction} from "@/platform/ledger/field-cash-service";
import {cashCollectionRevision} from "@/modules/finance/domain/cash-custody";
import {EmployeeCompensationRepository} from "@/modules/finance/infrastructure/employee-compensation-repository";
import {previewServiceCatalogChange,publishServiceCatalogChange} from "@/modules/services/application/service-catalog-service";
import {previewServiceOrder,createServiceOrder} from "@/modules/services/application/service-order-service";
import {previewServiceOrderTransition,transitionServiceOrder} from "@/modules/services/application/service-order-transition";
import {assignOperationTask} from "@/modules/reservations/application/operation-scheduling";
import {completeAssignedFieldTask} from "@/modules/reservations/application/reservation-service";
import {nativeServiceOrderFixture} from "./service-order-fixture";
import {serviceAllocationFixtures} from "./service-allocation-admission-fixture";
import type {ChefMenuDefinition} from "@/platform/config/chef-menu-policy";
import type {NativeGuestHubFixtureIdentity} from "./guest-hub-fixture";

/** Reuse actual native cost producers; every fictional rule is explicit in this fixture. */
export async function nativeServiceOrderFinancialFixture(admin:PrismaClient,db:PrismaClient,kind:"SUPPLIER"|"EMPLOYEE",identity?:NativeGuestHubFixtureIdentity,chefMenu?:ChefMenuDefinition,transfer?:TransferRequest,confirmOwnership=false){
 const f=await nativeServiceOrderFixture(admin,db,identity);
 if(!confirmOwnership)return fulfillNativeFixtureServiceOrder(f,admin,db,kind,{chefMenu,transfer});
 await withTenant(db,f.organizationId,async tx=>{
  const owner=await tx.owner.create({data:{organizationId:f.organizationId,displayName:"Original confirmed chef service owner"}});
  await tx.propertyOwner.create({data:{organizationId:f.organizationId,propertyId:f.property.id,ownerId:owner.id,shareBps:10000}});
  const config=new ConfigRuleRepository(tx,f.organizationId);
  const base={scopeType:"property" as const,scopeId:f.property.id,createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),reason:"Freeze the Owner expense terms before booking"};
  await config.createVersion({...base,key:"finance.expense_treatment",value:{default_treatment:"OWNER_PAID"}});
  await config.createVersion({...base,key:"finance.approval_thresholds",value:{thresholds:[]}});
  await config.createVersion({key:"finance.commission",scopeType:"property",
   scopeId:f.property.id,createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),
   value:{rate_bps:0,basis:"GROSS_ACCOMMODATION",accrual_event:"ON_RECEIPT"},reason:"Retain the original booking owner"});
 });
 const serviceDate="2031-05-07";
 const booking=await createManualReservation(f.ctx,{propertyId:f.property.id,source:"DIRECT",guestName:"Fictional confirmed chef guest",
  guestPreferredLocale:"fr",checkIn:serviceDate,checkOut:"2031-05-10",adultCount:1,childCount:0,idempotencyKey:randomUUID()},f.deps);
 const reservation=await withTenant(db,f.organizationId,tx=>tx.reservation.findUniqueOrThrow({where:{id:booking.reservation.id}}));
 return fulfillNativeFixtureServiceOrder({...f,reservation,request:{...f.request,reservationId:reservation.id,serviceDate,lastServiceDate:serviceDate}},
  admin,db,kind,{chefMenu,transfer,confirmOwnership});
}

export async function fulfillNativeFixtureServiceOrder<F extends Awaited<ReturnType<typeof nativeServiceOrderFixture>>>(f:F,admin:PrismaClient,db:PrismaClient,kind:"SUPPLIER"|"EMPLOYEE",options:{confirmOwnership?:boolean;chefMenu?:ChefMenuDefinition;transfer?:TransferRequest;existing?:{orderId:string;gross:string;chefPersonId?:string}}={}){
 const {chefMenu,transfer,existing}=options;
 const role=await withTenant(db,f.organizationId,async tx=>{
  const keys=["service_allocation:view","service_allocation:create","service_allocation:edit","service_allocation:pay","service_allocation:void","owner:view","team_member:view","cash_collection:create","financial_transaction:create","financial_transaction:pay","financial_transaction:void"],permissions=await tx.permission.findMany({where:{organizationId:f.organizationId,key:{in:keys}}});if(permissions.length!==keys.length)throw Error("Actual native financial permissions required");
  const role=await tx.role.create({data:{organizationId:f.organizationId,key:"native_order_finance_"+randomUUID(),name:"Explicit actual native order financial grants"}});await tx.rolePermission.createMany({data:permissions.map(permission=>({organizationId:f.organizationId,roleId:role.id,permissionId:permission.id}))});await tx.roleAssignment.create({data:{organizationId:f.organizationId,roleId:role.id,userAccountId:f.account.id,personId:f.person.id,scopeType:"organization",validFrom:new Date("2020-01-01")}});
  if(!existing&&!options.confirmOwnership){const owner=await tx.owner.create({data:{organizationId:f.organizationId,displayName:"Actual original native service order owner"}});await tx.propertyOwner.create({data:{organizationId:f.organizationId,propertyId:f.property.id,ownerId:owner.id,shareBps:10000}});}
  const config=new ConfigRuleRepository(tx,f.organizationId);
  const current=existing?await config.resolve({key:"finance.accounting_periods",scopes:[{scopeType:"organization",scopeId:null}],asOf:new Date()}):null;
  if(!current)await config.createVersion({key:"finance.accounting_periods",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:f.account.id,value:{timezone:"UTC",allow_early_close:false,max_reopen_seconds:60},reason:"Explicit fictional native order accounting calendar"});return role;
 });
 const refreshed=async()=>({...f.ctx,authContext:{...await authContextForAccount(f.organizationId,f.account.id,{db}),personId:f.person.id}}),seed={org:f.organizationId,account:f.account,person:f.person,role,ctx:await refreshed(),input:{collectionId:randomUUID(),completionEventId:randomUUID()}},costs=serviceAllocationFixtures(()=>db,()=>admin),provider=kind==="SUPPLIER"?await costs.supplierProvider(seed,true,{amount:"30.00",supplier:f.supplier}):await costs.employeeProvider(seed,"30.00",existing?.chefPersonId),ctx=await refreshed();
 if("person"in provider&&!existing){
  const allocation=await withTenant(db,f.organizationId,tx=>new ConfigRuleRepository(tx,f.organizationId).createVersion({key:"finance.service_allocation",scopeType:"property",scopeId:f.property.id,effectiveFrom:new Date("2020-01-01"),createdBy:f.account.id,reason:"Explicit fictional actual employee service allocation",value:{...serviceAllocationPolicySchema.parse(f.policies.allocation.value),services:serviceAllocationPolicySchema.parse(f.policies.allocation.value).services.map(recipe=>({...recipe,components:recipe.components.map(component=>component.key==="provider"?{...component,beneficiary:"PERSON"}:component)}))}}));
  const draft={...f.draft,entry:{...f.entry,order_terms:{...f.entry.order_terms,providers:[{component_key:"provider",kind:"PERSON",id:provider.person.id}],allocation_rule_id:allocation.id,...chefMenu?{chef_menu:chefMenu}:{},...transfer?{transfer_order:{schemaVersion:1,task_type:"TRANSFER",cash:"NATIVE_CASH_CUSTODY"}}:{}}}},review=await previewServiceCatalogChange(ctx,draft,f.deps);await publishServiceCatalogChange(ctx,{draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);
 }
 if(transfer&&!("person"in provider)){const draft={...f.draft,entry:{...f.entry,order_terms:{...f.entry.order_terms,transfer_order:{schemaVersion:1,task_type:"TRANSFER",cash:"NATIVE_CASH_CUSTODY"}}}},review=await previewServiceCatalogChange(ctx,draft,f.deps);await publishServiceCatalogChange(ctx,{draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);}
 const originalRequest={...f.request,...transfer?{transfer}:{}};
 const order=existing??await (async()=>{const requested=await previewServiceOrder(ctx,originalRequest,f.deps);return createServiceOrder(ctx,{request:originalRequest,reviewFingerprint:requested.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);})();
 const confirmation={orderId:order.orderId,expectedVersion:1,state:"CONFIRMED",taskPlan:{type:chefMenu?"CHEF":"TRANSFER",priority:"NORMAL",checklistTemplateKey:"owned_service"},reason:"Confirm actual reviewed native order before performing work"},review=await previewServiceOrderTransition(ctx,confirmation,f.deps);await transitionServiceOrder(ctx,{...confirmation,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);
 const performer="person"in provider?provider.person:f.person,collector=await withTenant(db,f.organizationId,async tx=>{
  const account=performer.id===f.person.id?f.account:existing?.chefPersonId?await tx.userAccount.findFirstOrThrow({where:{organizationId:f.organizationId,personId:performer.id,status:"ACTIVE"}}):await tx.userAccount.create({data:{organizationId:f.organizationId,personId:performer.id}});
  const driver=await tx.role.findFirstOrThrow({where:{organizationId:f.organizationId,key:chefMenu?"chef":"driver"}});
  const roleWhere={organizationId:f.organizationId,roleId:driver.id,userAccountId:account.id,personId:performer.id,scopeType:"property",scopeId:f.property.id};
  if(!existing?.chefPersonId||!await tx.roleAssignment.findFirst({where:{...roleWhere,archivedAt:null}}))await tx.roleAssignment.create({data:{...roleWhere,validFrom:new Date("2020-01-01")}});
  if(chefMenu){
   const current=await tx.serviceOrder.findFirstOrThrow({where:{organizationId:f.organizationId,id:order.orderId}}),permission=await tx.permission.findFirstOrThrow({where:{organizationId:f.organizationId,key:"cash_collection:create"}}),cashRole=await tx.role.create({data:{organizationId:f.organizationId,key:"chef_cash_"+randomUUID(),name:"Explicit actual chef task cash collection grant"}});await tx.rolePermission.create({data:{organizationId:f.organizationId,roleId:cashRole.id,permissionId:permission.id}});await tx.roleAssignment.create({data:{organizationId:f.organizationId,roleId:cashRole.id,userAccountId:account.id,personId:performer.id,scopeType:"job",scopeId:current.taskId!,conditions:{assignedToMe:true},validFrom:new Date("2020-01-01")}});
  }return account;
 }),head=await withTenant(db,f.organizationId,tx=>tx.serviceOrder.findUniqueOrThrow({where:{id:order.orderId}})),task=await withTenant(db,f.organizationId,tx=>tx.operationTask.findUniqueOrThrow({where:{id:head.taskId!}})),assigned=await assignOperationTask(ctx,{taskId:task.id,expectedVersion:task.version,personId:performer.id,startMinute:540,reason:"Assign the actual native service performer and collector",idempotencyKey:randomUUID()},f.deps),collectorContext={organizationId:f.organizationId,actorId:collector.id,personId:performer.id,authContext:{...await authContextForAccount(f.organizationId,collector.id,{db}),personId:performer.id}},receipt=await withTenant(db,f.organizationId,tx=>recordFieldCashInTransaction(collectorContext,{taskId:task.id,amount:existing?.gross??"240.00",currency:"MAD",payer:"Actual fictional native order guest",purpose:"Actual collected native service order proceeds",expectedRevision:cashCollectionRevision(task.id,assigned.version,0n)},{deviceId:randomUUID(),clientOpId:randomUUID(),clientCreatedAt:null},tx,{requestId:randomUUID(),ipAddress:null})),checks=await withTenant(db,f.organizationId,tx=>tx.operationTaskChecklistItem.findMany({where:{taskId:task.id}}));
 await completeAssignedFieldTask(collectorContext,{taskId:task.id,checklistItemIds:checks.map(check=>check.id),idempotencyKey:randomUUID(),note:"Actual canonical native service completed by its assigned performer"},f.deps);
 const completed=await withTenant(db,f.organizationId,tx=>new EmployeeCompensationRepository(tx,f.organizationId).completedWork(task.id));if(!completed?.events[0])throw Error("Actual native completed work event required");const fulfillment={orderId:order.orderId,expectedVersion:2,state:"FULFILLED",reason:"Review actual native completed work before financial allocation"},fulfilled=await previewServiceOrderTransition(ctx,fulfillment,f.deps);await transitionServiceOrder(ctx,{...fulfillment,reviewFingerprint:fulfilled.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);
 return{...f,ctx,role,orderId:order.orderId,taskId:task.id,provider,input:{collectionId:receipt.id,completionEventId:completed.events[0].id}};
}
