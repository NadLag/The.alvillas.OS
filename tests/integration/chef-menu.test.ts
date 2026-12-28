import {ServiceAllocationRepository} from "@/modules/finance/infrastructure/service-allocation-repository";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {saveTeamCompensation} from "@/modules/identity/application/team-service";
import {createEmployeeCompensationRun} from "@/modules/finance/application/employee-compensation-run-service";
import {submitEmployeeCompensation,getEmployeeCompensationSubmission} from "@/modules/finance/application/employee-compensation-submission";
import {recognizeEmployeeCompensation} from "@/modules/finance/application/employee-compensation-recognition";
import {randomUUID,randomBytes} from "node:crypto";
import {execFileSync} from "node:child_process";
import {PrismaClient} from "@prisma/client";
import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";
import {withTenant} from "@/platform/db/tenant";
import {authContextForAccount} from "@/platform/authz/account-context";
import {previewServiceCatalogChange,publishServiceCatalogChange,serviceCatalogPage,serviceCatalogVersion} from "@/modules/services/application/service-catalog-service";
import {createServiceOrder,previewServiceOrder} from "@/modules/services/application/service-order-service";
import {previewServiceOrderTransition,transitionServiceOrder} from "@/modules/services/application/service-order-transition";
import {readChefTaskRecipe} from "@/modules/services/application/chef-menu-service";
import {chefTaskResponseSchema} from "@/modules/services/domain/chef-menu-view";
import {ServiceCatalogAccessError} from "@/modules/services/domain/service-catalog";
import {ServiceOrderAccessError,ServiceOrderValidationError} from "@/modules/services/domain/service-order";
import {assignOperationTask} from "@/modules/reservations/application/operation-scheduling";
import {completeAssignedFieldTask} from "@/modules/reservations/application/reservation-service";
import {ServiceOrderRepository} from "@/modules/services/infrastructure/service-order-repository";
import {provisionIntegrationRole} from "./support/database-role";
import {nativeChefMenuFixture,ownedChefMenu} from "./support/chef-menu-fixture";
import {nativeServiceOrderFinancialFixture} from "./support/service-order-financial-fixture";
import {changeServiceProviderBinding} from "@/modules/finance/application/service-allocation-provider-binding";
import {reviewServiceAllocation,admitServiceAllocation} from "@/modules/finance/application/service-allocation-admission";
import {recognizeServiceAllocation,reverseServiceAllocation} from "@/modules/finance/application/service-allocation-recognition";
import {serviceOrderFinancialPage} from "@/modules/services/application/service-order-financial";
import {ServiceAllocationSourceChangedError} from "@/modules/finance/domain/service-allocation";
import {serviceAllocationFixtures} from "./support/service-allocation-admission-fixture";
import {pullFieldWork} from "@/modules/reservations/application/field-pull-service";
import {fieldPullInputSchema} from "@/modules/reservations/domain/field-pull";
import {FieldPullError} from "@/modules/reservations/application/field-pull-cursor";

const url=process.env.TEST_DATABASE_URL;let admin:PrismaClient,db:PrismaClient;
beforeAll(async()=>{const target=url?new URL(url):null;if(!target||!["127.0.0.1","localhost"].includes(target.hostname)||!(target.pathname.startsWith("/alvillas_automation_")||process.env.GITHUB_ACTIONS==="true"&&target.pathname==="/alvillas_os"))throw Error("Dedicated native chef database required");execFileSync(process.execPath,["node_modules/prisma/build/index.js","migrate","deploy"],{env:{...process.env,DATABASE_URL:url},stdio:"pipe"});admin=new PrismaClient({datasourceUrl:url});await provisionIntegrationRole(admin,"alvillas_ops_tests");const scoped=new URL(url!);scoped.username="alvillas_ops_tests";scoped.password="alvillas_ops_tests";db=new PrismaClient({datasourceUrl:scoped.toString()});});
afterAll(async()=>{vi.restoreAllMocks();await db?.$disconnect();await admin?.$disconnect();});
type Fixture=Awaited<ReturnType<typeof nativeChefMenuFixture>>;
async function confirm(f:Fixture){const preview=await previewServiceOrder(f.ctx,f.request,f.deps),order=await createServiceOrder(f.ctx,{request:f.request,reviewFingerprint:preview.reviewFingerprint,idempotencyKey:randomUUID()},f.deps),draft={orderId:order.orderId,expectedVersion:1,state:"CONFIRMED",taskPlan:{type:"CHEF",priority:"NORMAL",checklistTemplateKey:"owned_service"},reason:"Confirm the actual original configured chef menu"},review=await previewServiceOrderTransition(f.ctx,draft,f.deps);await transitionServiceOrder(f.ctx,{...draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);const head=await withTenant(db,f.organizationId,tx=>tx.serviceOrder.findFirstOrThrow({where:{organizationId:f.organizationId,id:order.orderId}}));const task=await withTenant(db,f.organizationId,tx=>tx.operationTask.findFirstOrThrow({where:{organizationId:f.organizationId,id:head.taskId!}}));return{...order,taskId:head.taskId!,taskVersion:task.version};}
describe("native chef menu catalog, work and financial continuity",()=>{
 it("discards an offline recipe when its task is reassigned during the batch projection",async()=>{
  const f=await nativeChefMenuFixture(admin,db),order=await confirm(f);await assignOperationTask(f.ctx,{taskId:order.taskId,expectedVersion:order.taskVersion,personId:f.chef.id,startMinute:540,idempotencyKey:randomUUID(),reason:"Assign the original chef before concurrent reassignment"},f.deps);
  const spy=vi.spyOn(ServiceOrderRepository.prototype,"chefTaskRecipes").mockImplementation(async function(this:ServiceOrderRepository,ids:readonly string[]){spy.mockRestore();const result=await this.chefTaskRecipes(ids);await withTenant(admin,f.organizationId,tx=>tx.operationTask.update({where:{id:order.taskId},data:{assignedToPersonId:f.person.id,assignedToUserAccountId:f.account.id,version:{increment:1}}}));return result;});
  try{await expect(pullFieldWork(f.chefContext,fieldPullInputSchema.parse({organization_id:f.organizationId,actor_user_id:f.chefAccount.id,mode:"assigned",include_chef_menu:true}),{db,env:{...process.env,ENCRYPTION_KEYS:"chef_field:"+randomBytes(32).toString("base64")}})).rejects.toBeInstanceOf(FieldPullError);}finally{spy.mockRestore();}
 });
 it("batches original operational recipes into actor-scoped offline work and fences revoked current authority",async()=>{
  const f=await nativeChefMenuFixture(admin,db),orders=[];for(const serviceDate of["2031-05-01","2031-05-02","2031-05-03"]){const order=await confirm({...f,request:{...f.request,serviceDate,lastServiceDate:serviceDate}});await assignOperationTask(f.ctx,{taskId:order.taskId,expectedVersion:order.taskVersion,personId:f.chef.id,startMinute:540,idempotencyKey:randomUUID(),reason:"Assign separate actual native chef service days"},f.deps);orders.push(order);}
  const env={...process.env,ENCRYPTION_KEYS:"chef_field:"+randomBytes(32).toString("base64")},input=fieldPullInputSchema.parse({organization_id:f.organizationId,actor_user_id:f.chefAccount.id,mode:"assigned",include_chef_menu:true}),spy=vi.spyOn(ServiceOrderRepository.prototype,"chefTaskRecipes");try{const response=await pullFieldWork(f.chefContext,input,{db,env});expect(response.tasks).toHaveLength(3);expect(response.tasks.map(task=>task.id).sort()).toEqual(orders.map(order=>order.taskId).sort());expect(spy).toHaveBeenCalledTimes(1);for(const task of response.tasks){expect(task.chefRecipe?.menu.preparation).toEqual(ownedChefMenu.preparation);expect(task.guestName).toBeUndefined();expect(JSON.stringify(task.chefRecipe)).not.toMatch(/internal_cost|allocation_rule_id|tax_rule_id|providers|financialPolicy/);}await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.chefAssignment.id},data:{archivedAt:new Date()}}));await expect(pullFieldWork(f.chefContext,input,{db,env})).rejects.toBeInstanceOf(FieldPullError);}finally{spy.mockRestore();}
 });
 it("publishes one canonical version, audits once, preserves original recipes and creates no financial entry",async()=>{
  const f=await nativeChefMenuFixture(admin,db),before=await withTenant(db,f.organizationId,tx=>tx.financialTransaction.count({where:{organizationId:f.organizationId}})),draft={...f.draft,entry:{...f.entry,order_terms:{...f.entry.order_terms,chef_menu:{...ownedChefMenu,serving_quantity:6}}}},review=await previewServiceCatalogChange(f.ctx,draft,f.deps),command={draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},[first,replay]=await Promise.all([publishServiceCatalogChange(f.ctx,command,f.deps),publishServiceCatalogChange(f.ctx,command,f.deps)]);
  expect(first.ruleId).toBe(replay.ruleId);expect([first.replayed,replay.replayed].sort()).toEqual([false,true]);const page=await serviceCatalogPage(f.ctx,{scope:{propertyId:f.property.id},kind:"CHEF_MENU"},f.deps);expect(page.items).toHaveLength(1);expect(page.items[0].orderTerms?.chef_menu?.serving_quantity).toBe(6);
  const original=await serviceCatalogVersion(f.ctx,{scope:{propertyId:f.property.id},ruleId:f.published.ruleId},f.deps);expect(original.items.find(row=>row.key===f.entry.key)?.orderTerms?.chef_menu).toEqual(ownedChefMenu);
  await withTenant(db,f.organizationId,async tx=>{expect(await tx.financialTransaction.count({where:{organizationId:f.organizationId}})).toBe(before);expect(await tx.auditLog.count({where:{organizationId:f.organizationId,action:"service.catalog.published",resourceId:first.ruleId}})).toBe(1);});
 });
 it("requires independent held/current chef-person authority and rejects wrong tenant sources",async()=>{
  const f=await nativeChefMenuFixture(admin,db);await expect(serviceCatalogPage({...f.ctx,organizationId:randomUUID()},{scope:{propertyId:f.property.id}},f.deps)).rejects.toBeInstanceOf(ServiceCatalogAccessError);await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.authorGrant.id},data:{archivedAt:new Date()}}));await expect(previewServiceCatalogChange(f.ctx,f.draft,f.deps)).rejects.toBeInstanceOf(ServiceCatalogAccessError);
 });
 it("retains cooking instructions in the original order and serves assigned chefs without financial access",async()=>{
  const f=await nativeChefMenuFixture(admin,db),order=await confirm(f);await expect(readChefTaskRecipe(f.chefContext,{taskId:order.taskId},f.deps)).rejects.toBeInstanceOf(ServiceOrderAccessError);await assignOperationTask(f.ctx,{taskId:order.taskId,expectedVersion:order.taskVersion,personId:f.chef.id,startMinute:540,idempotencyKey:randomUUID(),reason:"Assign the actual original selected chef"},f.deps);
  const original=chefTaskResponseSchema.parse(await readChefTaskRecipe(f.chefContext,{taskId:order.taskId},f.deps));expect(original.menu.ingredients).toEqual(ownedChefMenu.ingredients);expect(JSON.stringify(original)).not.toMatch(/internal_cost|approval_reference|allocation_rule_id|tax_rule_id|providers|totalAmount|financialPolicy/);
  const draft={...f.draft,entry:{...f.entry,order_terms:{...f.entry.order_terms,chef_menu:{...ownedChefMenu,preparation:{en:"New instructions",fr:"Nouvelles instructions",ar:"تعليمات جديدة"}}}}},review=await previewServiceCatalogChange(f.ctx,draft,f.deps);await publishServiceCatalogChange(f.ctx,{draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);expect(chefTaskResponseSchema.parse(await readChefTaskRecipe(f.chefContext,{taskId:order.taskId},f.deps)).menu.preparation).toEqual(ownedChefMenu.preparation);
  await expect(readChefTaskRecipe({...f.chefContext,organizationId:randomUUID()},{taskId:order.taskId},f.deps)).rejects.toBeInstanceOf(ServiceOrderAccessError);const denied={...f.chefContext,authContext:{...f.chefContext.authContext,permissions:new Set<string>(),assignments:[],scopes:[]}};await expect(readChefTaskRecipe(denied,{taskId:order.taskId},f.deps)).rejects.toBeInstanceOf(ServiceOrderAccessError);
 });
 it("rechecks actual assigned-work permission before returning any recipe",async()=>{
  const f=await nativeChefMenuFixture(admin,db),order=await confirm(f);await expect(readChefTaskRecipe(f.chefContext,{taskId:order.taskId},f.deps)).rejects.toBeInstanceOf(ServiceOrderAccessError);await assignOperationTask(f.ctx,{taskId:order.taskId,expectedVersion:order.taskVersion,personId:f.chef.id,startMinute:540,idempotencyKey:randomUUID(),reason:"Assign actual chef for source revocation test"},f.deps);
  const spy=vi.spyOn(ServiceOrderRepository.prototype,"chefTaskRecipe").mockImplementation(async function(this:ServiceOrderRepository,id:string){spy.mockRestore();const value=await this.chefTaskRecipe(id);await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.chefAssignment.id},data:{archivedAt:new Date()}}));return value;});try{await expect(readChefTaskRecipe(f.chefContext,{taskId:order.taskId},f.deps)).rejects.toBeInstanceOf(ServiceOrderAccessError);}finally{spy.mockRestore();}
 });
 it("rejects another task type and fulfills only actual completed cooking",async()=>{
  const f=await nativeChefMenuFixture(admin,db),preview=await previewServiceOrder(f.ctx,f.request,f.deps),order=await createServiceOrder(f.ctx,{request:f.request,reviewFingerprint:preview.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);
  await expect(previewServiceOrderTransition(f.ctx,{orderId:order.orderId,expectedVersion:1,state:"CONFIRMED",taskPlan:{type:"TRANSFER",priority:"NORMAL",checklistTemplateKey:"owned_service"},reason:"Wrong actual native operation type"},f.deps)).rejects.toBeInstanceOf(ServiceOrderValidationError);
  const actual=await confirm(f),assignment=await assignOperationTask(f.ctx,{taskId:actual.taskId,expectedVersion:actual.taskVersion,personId:f.chef.id,startMinute:600,idempotencyKey:randomUUID(),reason:"Assign actual original chef cooking work"},f.deps);expect(assignment.state).toBe("ASSIGNED");
  const chefContext={...f.chefContext,authContext:{...await authContextForAccount(f.organizationId,f.chefAccount.id,{db}),personId:f.chef.id}},checks=await withTenant(db,f.organizationId,tx=>tx.operationTaskChecklistItem.findMany({where:{organizationId:f.organizationId,taskId:actual.taskId}}));await completeAssignedFieldTask(chefContext,{taskId:actual.taskId,checklistItemIds:checks.map(row=>row.id),idempotencyKey:randomUUID(),note:"Actual original chef completed its configured cooking checklist"},f.deps);const draft={orderId:actual.orderId,expectedVersion:2,state:"FULFILLED",reason:"Review actual native chef completion evidence"},review=await previewServiceOrderTransition(f.ctx,draft,f.deps);expect((await transitionServiceOrder(f.ctx,{...draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps)).state).toBe("FULFILLED");
 });
 it("recovers only the authorized Owner-borne chef amount with its own job, without another payable",async()=>{
  const f=await nativeServiceOrderFinancialFixture(admin,db,"EMPLOYEE",undefined,ownedChefMenu,undefined,true);
  if(!("person" in f.provider))throw Error("Chef employee required");
  const personId=f.provider.person.id,org=f.organizationId;
  const terms={scopeType:"property" as const,scopeId:f.property.id,createdBy:f.account.id,
   reason:"Approve the identified completed chef job only",effectiveFrom:new Date("2020-01-01")};
  const {assignment,day,ownerId,allocationRuleId,taxRuleId}=await withTenant(db,org,async tx=>{
   const rules=new ConfigRuleRepository(tx,org);
   await rules.createVersion({...terms,scopeType:"organization",scopeId:null,key:"staff.compensation_runs",
    value:{earning_date:"RECORDED_COMPLETION",timezone:"UTC",max_period_days:31}});
   const assignment=await tx.roleAssignment.findFirstOrThrow({where:{organizationId:org,personId,scopeId:f.property.id,role:{key:"chef"}}});
   const task=await tx.operationTask.findUniqueOrThrow({where:{id:f.taskId}});
   const config=await rules.scopedSnapshot([{scopeType:"property",scopeId:f.property.id},{scopeType:"organization",scopeId:null}],task.completedAt!);
   const owner=await tx.propertyOwner.findFirstOrThrow({where:{organizationId:org,propertyId:f.property.id}});
   return {assignment,day:task.completedAt!.toISOString().slice(0,10),ownerId:owner.ownerId,
    allocationRuleId:config.resolve("finance.service_allocation")!.id,taxRuleId:config.resolve("finance.tax")!.id};
  });
  await saveTeamCompensation(f.ctx,{assignmentId:assignment.id,mode:"PER_JOB",amount:"30.00",currency:"MAD",
   expectedVersion:0,effectiveFrom:"2020-01-01",reason:terms.reason},{db});
  const run=await createEmployeeCompensationRun(f.ctx,{fromOn:day,toOn:day,currency:"MAD",purpose:terms.reason,
   reason:terms.reason,idempotencyKey:randomUUID(),jobs:[{taskId:f.taskId,assignmentId:assignment.id,confirmedAssignment:true}]},{db});
  const submission=await submitEmployeeCompensation(f.ctx,{runId:run.id,costOn:day,emergency:false,
   idempotencyKey:randomUUID(),reason:terms.reason,costs:[{runLineId:run.lines[0].id,category:"salary",costCenter:null,note:terms.reason}]},{db});
  const detail=await getEmployeeCompensationSubmission(f.ctx,{id:submission.id},{db}),cost=detail.costs[0];
  expect(detail.state).toBe("APPROVED");
  await recognizeEmployeeCompensation(f.ctx,{id:submission.id,claimId:cost.claimId,idempotencyKey:randomUUID(),currentPeriod:false,reason:terms.reason},{db});
  const line=await withTenant(db,org,tx=>tx.employeeCompensationRecognitionLine.findFirstOrThrow({
   where:{organizationId:org,costId:cost.id},include:{transaction:{include:{postings:{include:{ledgerAccount:true}}}}}}));
  const ledger=(rows:typeof line.transaction.postings)=>rows.map(p=>[p.ledgerAccount.code,p.side,p.amount.toFixed(2)]).sort();
  expect(ledger(line.transaction.postings)).toEqual([["EMPLOYEE_PAYABLE","CREDIT","30.00"],["OWNER_PAYABLE","DEBIT","30.00"]]);
  const binding={...f.provider.command,...f.input,costId:cost.id,idempotencyKey:randomUUID()};
  await expect(changeServiceProviderBinding(f.ctx,binding,{db})).rejects.toThrow();
  const decision={treatment:"OWNER_COST_WITHOUT_REIMBURSEMENT",approvalSha256:"a".repeat(64),reservationId:f.reservation.id,
   ...f.input,orderId:f.orderId,ownerId,personId,costId:cost.id,transactionId:line.transactionId,allocationRuleId,taxRuleId,
   componentKey:"provider",gross:"240.00",currency:"MAD",provider:"30.00",owner:"51.75",tax:"3.00",company:"155.25"};
  const rule=await withTenant(db,org,tx=>new ConfigRuleRepository(tx,org).createVersion({...terms,key:"finance.owner_chef_exception",
   effectiveFrom:new Date(),value:decision}));
  const bound=await changeServiceProviderBinding(f.ctx,binding,{db});
  expect((await changeServiceProviderBinding(f.ctx,binding,{db})).idempotent).toBe(true);
  const input={...f.input,serviceKey:f.entry.key,providers:[{componentKey:"provider",bindingId:bound.bindingId}]};
  const review=await reviewServiceAllocation(f.ctx,input,{db});
  expect(review.snapshot.ownerCostException).toEqual({id:rule.id,version:rule.version,decision});
  const forged={...review.snapshot,ownerCostException:undefined};
  await expect(withTenant(db,org,tx=>tx.$queryRaw`SELECT app_assert_service_chef_decision(${org}::uuid,${bound.sourceId}::uuid,${JSON.stringify(forged)}::jsonb)`)).rejects.toThrow("owner chef allocation");
  const other={...review.snapshot,ownerCostException:{...review.snapshot.ownerCostException!,decision:{...decision,ownerId:randomUUID()}}};
  await expect(withTenant(db,org,tx=>tx.$queryRaw`SELECT app_assert_service_chef_decision(${org}::uuid,${bound.sourceId}::uuid,${JSON.stringify(other)}::jsonb)`)).rejects.toThrow("owner chef allocation");
  for(const [collectionId,eventId,costId] of [
    [randomUUID(),f.input.completionEventId,cost.id],[f.input.collectionId,randomUUID(),cost.id],
    [f.input.collectionId,f.input.completionEventId,f.provider.costId]
  ]) {
   const decision=await withTenant(db,org,tx=>new ServiceAllocationRepository(tx,org).ownerChefException(collectionId,eventId,costId));
   expect(decision).toBeNull();
  }
  const admission=await admitServiceAllocation(f.ctx,{...input,expectedVersion:review.version,reviewFingerprint:review.reviewFingerprint,
   idempotencyKey:randomUUID(),reason:terms.reason},{db});
  const post={sourceId:admission.sourceId,admissionId:admission.admissionId,expectedPostingVersion:0,idempotencyKey:randomUUID(),reason:terms.reason};
  const result=await recognizeServiceAllocation(f.ctx,post,{db});
  expect((await recognizeServiceAllocation(f.ctx,post,{db})).idempotent).toBe(true);
  await expect(recognizeServiceAllocation(f.ctx,{...post,idempotencyKey:randomUUID()},{db})).rejects.toThrow();
  const rows=await withTenant(db,org,tx=>tx.posting.findMany({where:{organizationId:org,transactionId:result.transactionId},include:{ledgerAccount:true}}));
  expect(ledger(rows)).toEqual([["ALVILLAS_SERVICE_REVENUE","CREDIT","155.25"],["OWNER_PAYABLE","CREDIT","81.75"],
   ["SERVICE_TAX_PAYABLE","CREDIT","3.00"],["UNALLOCATED_COLLECTIONS","DEBIT","240.00"]]);
  expect((await serviceOrderFinancialPage(f.ctx,{orderId:f.orderId},f.deps)).pageTotals).toEqual({
   recognized:1,gross:"240.00",companyRevenue:"155.25",providerCost:"30.00",ownerAmount:"81.75",taxAmount:"3.00",margin:"155.25"});
  await withTenant(db,org,tx=>new ConfigRuleRepository(tx,org).retireVersion({
   ruleId:rule.id,effectiveFrom:new Date(),createdBy:f.account.id,reason:"Retire the single approved service exception"}));
  await expect(reviewServiceAllocation(f.ctx,input,{db})).rejects.toThrow();
  expect((await serviceOrderFinancialPage(f.ctx,{orderId:f.orderId},f.deps)).pageTotals.margin).toBe("155.25");
  await reverseServiceAllocation(f.ctx,{postingId:result.postingId,expectedPostingVersion:1,
   idempotencyKey:randomUUID(),reason:"Append the exact opposite even after the decision expired"},{db});
  await expect(recognizeServiceAllocation(f.ctx,{...post,expectedPostingVersion:2,idempotencyKey:randomUUID()},{db})).rejects.toThrow();
  expect((await serviceOrderFinancialPage(f.ctx,{orderId:f.orderId},f.deps)).pageTotals.recognized).toBe(0);
 });
 it("keeps chef compensation, collected revenue, owner/tax allocation and margin in the original financial engine",async()=>{
  const f=await nativeServiceOrderFinancialFixture(admin,db,"EMPLOYEE",undefined,ownedChefMenu),bound=await changeServiceProviderBinding(f.ctx,{...f.provider.command,...f.input},{db}),input={...f.input,serviceKey:f.entry.key,providers:[{componentKey:"provider",bindingId:bound.bindingId}]};
  const otherRole=await withTenant(db,f.organizationId,tx=>tx.role.create({data:{organizationId:f.organizationId,key:"other_chef_cost_"+randomUUID(),name:"Explicit independent employee cost contract"}})),other=await serviceAllocationFixtures(()=>db,()=>admin).employeeProvider({org:f.organizationId,account:f.account,person:f.person,role:otherRole,ctx:f.ctx,input:f.input},"30.00"),otherBinding=await changeServiceProviderBinding(other.ctx,{...other.command,...f.input},{db});await expect(reviewServiceAllocation(other.ctx,{...input,providers:[{componentKey:"provider",bindingId:otherBinding.bindingId}]},{db})).rejects.toBeInstanceOf(ServiceAllocationSourceChangedError);
  const review=await reviewServiceAllocation(f.ctx,input,{db});if(!review.sourceId)throw Error("Actual original financial source required");const forged={...review.snapshot,providerCosts:review.snapshot.providerCosts.map(cost=>({...cost,partyId:f.person.id}))};await expect(withTenant(db,f.organizationId,tx=>tx.$queryRaw`SELECT app_assert_native_chef_cost_party(${f.organizationId}::uuid,${review.sourceId}::uuid,${JSON.stringify(forged)}::jsonb)`)).rejects.toThrow("chef_menu_original_cost_party_required");
  const admitted=await admitServiceAllocation(f.ctx,{...input,expectedVersion:review.version,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID(),reason:"Admit actual original chef service ownership and native employee cost"},{db}),recognized=await recognizeServiceAllocation(f.ctx,{sourceId:admitted.sourceId,admissionId:admitted.admissionId,expectedPostingVersion:0,idempotencyKey:randomUUID(),reason:"Recognize actual original chef order effects once"},{db});expect((await serviceOrderFinancialPage(f.ctx,{orderId:f.orderId},f.deps)).pageTotals).toEqual({recognized:1,gross:"240.00",companyRevenue:"185.25",providerCost:"30.00",ownerAmount:"51.75",taxAmount:"3.00",margin:"155.25"});
  if(!("person" in f.provider))throw Error("Actual original chef person required");const chefPersonId=f.provider.person.id;await withTenant(db,f.organizationId,tx=>tx.person.update({where:{id:chefPersonId},data:{archivedAt:new Date()}}));await reverseServiceAllocation(f.ctx,{postingId:recognized.postingId,expectedPostingVersion:1,idempotencyKey:randomUUID(),reason:"Append an exact chef allocation opposite after the original chef left"},{db});expect((await serviceOrderFinancialPage(f.ctx,{orderId:f.orderId},f.deps)).pageTotals.recognized).toBe(0);
 });
});
