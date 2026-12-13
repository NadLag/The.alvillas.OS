import {createCollectorWallet,grantCollectorWallet} from "./support/collector-wallet";
import {randomUUID,randomBytes} from "node:crypto";
import {PrismaClient} from "@prisma/client";
import {beforeAll,afterAll,it,expect} from "vitest";
import {withTenant} from "@/platform/db/tenant";
import {nativeServiceOrderFixture} from "./support/service-order-fixture";
import {provisionIntegrationRole} from "./support/database-role";
import {previewServiceCatalogChange,publishServiceCatalogChange} from "@/modules/services/application/service-catalog-service";
import {previewServiceOrder,createServiceOrder} from "@/modules/services/application/service-order-service";
import {previewServiceOrderTransition,transitionServiceOrder} from "@/modules/services/application/service-order-transition";
import {readServiceOrderOriginal} from "@/modules/services/application/service-order-workspace";
import {pullFieldWork} from "@/modules/reservations/application/field-pull-service";
import {readTransferTask} from "@/modules/services/application/transfer-task-service";
import {ServiceOrderValidationError} from "@/modules/services/domain/service-order";
import {nativeServiceOrderFinancialFixture} from "./support/service-order-financial-fixture";
import {CashCustodyRepository} from "@/modules/finance/infrastructure/cash-custody-repository";
import {FinanceRepository} from "@/modules/finance/infrastructure/finance-repository";
import {postFinancialTransfer,voidFinancialTransfer,getFinancialTransferEditor,listFinancialTransfers,recoverCustodyHandover} from "@/modules/finance/application/financial-transfer-service";
import {FinancialTransactionResourceRepository} from "@/platform/ledger/financial-transaction-resource-repository";
import {financialAttachmentAuthorityChecks} from "@/platform/authz/financial-attachment-resource";
import {listAuditHistory} from "@/modules/audit/application/audit-service";
import {maskedValue} from "@/platform/authz/present";
import {authContextForAccount} from "@/platform/authz/account-context";
let admin:PrismaClient,db:PrismaClient;
beforeAll(async()=>{const url=new URL(process.env.TEST_DATABASE_URL!);if(!["127.0.0.1","localhost"].includes(url.hostname)||!(url.pathname.startsWith("/alvillas_automation_")||process.env.GITHUB_ACTIONS==="true"&&url.pathname==="/alvillas_os"))throw Error("Owned migrated transfer database required");admin=new PrismaClient({datasourceUrl:url.toString()});await provisionIntegrationRole(admin,"alvillas_ops_tests");url.username=url.password="alvillas_ops_tests";db=new PrismaClient({datasourceUrl:url.toString()});});
afterAll(async()=>{await db?.$disconnect();await admin?.$disconnect();});
it("hands over only outstanding actual driver cash through canonical native transfers and exact reversals",async()=>{
 const f=await nativeServiceOrderFinancialFixture(admin,db,"EMPLOYEE",undefined,undefined,{pickup:"Actual airport pickup",destination:"Actual managed property",pickupTime:"09:00"}),source=await withTenant(db,f.organizationId,tx=>new CashCustodyRepository(tx,f.organizationId).handoverSource(f.input.collectionId));if(!source)throw Error("Original actual driver cash receipt required");
 await withTenant(db,f.organizationId,async tx=>{const permission=await tx.permission.findFirstOrThrow({where:{organizationId:f.organizationId,key:"property_finance:view"}});await tx.rolePermission.create({data:{organizationId:f.organizationId,roleId:f.role.id,permissionId:permission.id}});});f.ctx={...f.ctx,authContext:{...await authContextForAccount(f.organizationId,f.account.id,{db}),personId:f.person.id}};
 const bank=await withTenant(db,f.organizationId,tx=>new FinanceRepository(tx,f.organizationId).ensureLedgerAccount({code:"OWNED_HANDOVER_"+randomUUID().replaceAll("-","").toUpperCase(),name:"Actual owned fixture cash destination",accountType:"ASSET_LOCATION",normalSide:"DEBIT"})),editor=await getFinancialTransferEditor(f.ctx,{cashCollectionId:source.id},f.deps);expect(editor.custody).toMatchObject({collectionId:source.id,fromAccountId:source.custodyAccountId,available:{amount:"240.00",currency:"MAD"}});
 const input={fromAccountId:source.custodyAccountId,toAccountId:bank.id,kind:"CUSTODY_HANDOVER",cashCollectionId:source.id,amount:"100.13",currency:"MAD",purpose:"Actual partial transfer cash handover",reason:"Record only the actual driver cash physically handed over",idempotencyKey:randomUUID()},[first,replay]=await Promise.all([postFinancialTransfer(f.ctx,input,f.deps),postFinancialTransfer(f.ctx,input,f.deps)]);expect(first.id).toBe(replay.id);expect(await recoverCustodyHandover(f.ctx,{cashCollectionId:source.id,idempotencyKey:input.idempotencyKey},f.deps)).toEqual({recorded:true,id:first.id});expect(await recoverCustodyHandover(f.ctx,{cashCollectionId:source.id,idempotencyKey:randomUUID()},f.deps)).toEqual({recorded:false,id:null});expect([first.idempotent,replay.idempotent].sort()).toEqual([false,true]);expect((await getFinancialTransferEditor(f.ctx,{cashCollectionId:source.id},f.deps)).custody?.available.amount).toBe("139.87");
 await expect(postFinancialTransfer(f.ctx,{...input,idempotencyKey:randomUUID(),amount:"139.88"},f.deps)).rejects.toThrow();await expect(postFinancialTransfer(f.ctx,{...input,idempotencyKey:randomUUID(),cashCollectionId:randomUUID()},f.deps)).rejects.toThrow();await expect(postFinancialTransfer(f.ctx,{...input,idempotencyKey:randomUUID(),currency:"EUR"},f.deps)).rejects.toThrow();expect((await listFinancialTransfers(f.ctx,{},f.deps)).rows.map(row=>row.id)).toContain(first.id);
 const resource=await withTenant(db,f.organizationId,async tx=>(await new FinancialTransactionResourceRepository(tx,f.organizationId).transactionResources([first.id])).get(first.id)!);expect(financialAttachmentAuthorityChecks(resource,"view")?.some(check=>check.resource.type==="cash_collection"&&check.resource.id===source.id)).toBe(true);
 const restricted={...f.ctx,authContext:{...f.ctx.authContext,permissions:new Set([...f.ctx.authContext.permissions].filter(key=>key!=="cash_collection:view"))}};await expect(getFinancialTransferEditor(restricted,{cashCollectionId:source.id},f.deps)).rejects.toThrow();expect((await listFinancialTransfers(restricted,{},f.deps)).rows.map(row=>row.id)).not.toContain(first.id);const history=await listAuditHistory(restricted,{resourceType:"financial_transaction",resourceId:first.id,action:"finance.transfer.posted"},f.deps);expect(history.rows).toHaveLength(1);expect(history.rows.every(row=>row.after===maskedValue&&row.reason===maskedValue)).toBe(true);
 const reversed=await voidFinancialTransfer(f.ctx,{id:first.id,reason:"Reverse the exact actual partial handover with an immutable opposite"},f.deps);expect(reversed.idempotent).toBe(false);expect((await getFinancialTransferEditor(f.ctx,{cashCollectionId:source.id},f.deps)).custody?.available.amount).toBe("240.00");const last=await postFinancialTransfer(f.ctx,{...input,amount:"240.00",idempotencyKey:randomUUID()},f.deps);expect(last.id).not.toBe(first.id);expect((await getFinancialTransferEditor(f.ctx,{cashCollectionId:source.id},f.deps)).custody?.available.amount).toBe("0.00");await expect(postFinancialTransfer(f.ctx,{...input,amount:"0.01",idempotencyKey:randomUUID()},f.deps)).rejects.toThrow();
});
it("separates money retained by the collector from company deposits and preserves both authorities",async()=>{
 const f=await nativeServiceOrderFinancialFixture(admin,db,"EMPLOYEE",undefined,undefined,{pickup:"Original native custody pickup",destination:"Original managed villa",pickupTime:"09:00"});
 const org=f.organizationId;
 const {source,own,other,bank,grant}=await withTenant(db,org,async tx=>{
  const source=await new CashCustodyRepository(tx,org).handoverSource(f.input.collectionId);
  if(!source)throw Error("Original receipt required");
  const grant=await grantCollectorWallet(tx,org,f.account.id,f.person.id);
  const stranger=await tx.person.create({data:{organizationId:org,displayName:"Unrelated driver"}});
  const own=await createCollectorWallet(tx,org,source.collectorPersonId,f.account.id);
  const other=await createCollectorWallet(tx,org,stranger.id,f.account.id);
  const bank=await new FinanceRepository(tx,org).ensureLedgerAccount({code:"DEPOSIT_"+randomUUID().replaceAll("-","").toUpperCase(),name:"Dedicated bank for partial deposit",accountType:"ASSET_LOCATION",normalSide:"DEBIT"});
  return {source,own,other,bank,grant};
 });
 const ctx={...f.ctx,authContext:{...await authContextForAccount(org,f.account.id,{db}),personId:f.person.id}};
 const editor=()=>getFinancialTransferEditor(ctx,{cashCollectionId:source.id},f.deps);
 const view=await editor();
 expect(view.accounts).toContainEqual({id:own.account.id,name:own.account.name,retention:true});
 expect(view.accounts.map(row=>row.id)).not.toContain(other.account.id);
 await expect(getFinancialTransferEditor(ctx,{cashCollectionId:source.id,to:other.account.id},f.deps)).rejects.toThrow();
 const input={fromAccountId:source.custodyAccountId,toAccountId:own.account.id,kind:"CUSTODY_RETENTION",cashCollectionId:source.id,
  amount:"139.87",currency:"MAD",purpose:"Retain the balance for authorized shopping",reason:"Original driver keeps only the approved amount",idempotencyKey:randomUUID()};
 for(const fields of [{toAccountId:other.account.id},{toAccountId:bank.id},{kind:"CUSTODY_HANDOVER"},{kind:"ADVANCE",cashCollectionId:undefined},{cashCollectionId:randomUUID()}]){
  await expect(postFinancialTransfer(ctx,{...input,...fields,idempotencyKey:randomUUID()},f.deps)).rejects.toThrow();
 }
 const denied={...ctx,authContext:{...ctx.authContext,permissions:new Set([...ctx.authContext.permissions].filter(k=>!k.startsWith("wallet:")))}};
 await expect(postFinancialTransfer(denied,input,f.deps)).rejects.toThrow();
 await expect(postFinancialTransfer({...ctx,organizationId:randomUUID()},input,f.deps)).rejects.toThrow();
 const deposit={...input,kind:"CUSTODY_HANDOVER",toAccountId:bank.id,amount:"100.13",purpose:"Deposit a portion of the original collection",idempotencyKey:randomUUID()};
 const handed=await postFinancialTransfer(ctx,deposit,f.deps);
 const [retained,replay]=await Promise.all([postFinancialTransfer(ctx,input,f.deps),postFinancialTransfer(ctx,input,f.deps)]);
 expect(retained.id).toBe(replay.id);
 expect([retained.idempotent,replay.idempotent].sort()).toEqual([false,true]);
 expect((await editor()).custody?.available.amount).toBe("0.00");
 await expect(postFinancialTransfer(ctx,{...input,amount:"0.01",idempotencyKey:randomUUID()},f.deps)).rejects.toThrow();
 const nonce={cashCollectionId:source.id,idempotencyKey:input.idempotencyKey};
 expect(await recoverCustodyHandover(ctx,nonce,f.deps)).toEqual({recorded:true,id:retained.id});
 await expect(recoverCustodyHandover(denied,nonce,f.deps)).rejects.toThrow();
 expect((await listFinancialTransfers(denied,{},f.deps)).rows.map(r=>r.id)).not.toContain(retained.id);
 const history=await listAuditHistory(denied,{resourceType:"financial_transaction",resourceId:retained.id,action:"finance.transfer.posted"},f.deps);
 expect(history.rows).toHaveLength(1);expect(history.rows[0].after).toEqual(maskedValue);
 const evidence=await withTenant(db,org,async tx=>{
   const resource=(await new FinancialTransactionResourceRepository(tx,org).transactionResources([retained.id])).get(retained.id)!;
   const lines=await tx.posting.findMany({where:{organizationId:org,transactionId:retained.id}});
   return {checks:financialAttachmentAuthorityChecks(resource,"view"),lines};
 });
 expect(evidence.checks?.some(c=>c.resource.type==="wallet"&&c.resource.id===own.link.id)).toBe(true);
 expect(evidence.checks?.some(c=>c.resource.type==="cash_collection"&&c.resource.id===source.id)).toBe(true);
 expect(evidence.lines.map(p=>[p.ledgerAccountId,p.side,p.bucket,p.amount.toFixed(2)]).sort()).toEqual([
   [own.account.id,"DEBIT","CUSTODY_RETENTION","139.87"],[source.custodyAccountId,"CREDIT","CUSTODY_RETENTION","139.87"]].sort());
 const reversal={id:retained.id,reason:"Cancel only the retained advance by exact opposite"};
 await expect(voidFinancialTransfer(denied,reversal,f.deps)).rejects.toThrow();
 const result=await voidFinancialTransfer(ctx,reversal,f.deps);
 expect((await voidFinancialTransfer(ctx,reversal,f.deps)).reversalTransactionId).toBe(result.reversalTransactionId);
 expect((await editor()).custody?.available.amount).toBe("139.87");
 await voidFinancialTransfer(ctx,{id:handed.id,reason:"Cancel only the original deposit by exact opposite"},f.deps);
 expect((await editor()).custody?.available.amount).toBe("240.00");
 const competitors=[deposit,input].map(command=>({...command,amount:"130.00",idempotencyKey:randomUUID()}));
 const concurrent=await Promise.allSettled(competitors.map(command=>postFinancialTransfer(ctx,command,f.deps)));
 expect(concurrent.map(item=>item.status).sort()).toEqual(["fulfilled","rejected"]);
 expect((await editor()).custody?.available.amount).toBe("110.00");
 for(const item of concurrent)if(item.status==="fulfilled"){
  await voidFinancialTransfer(ctx,{id:item.value.id,reason:"Cancel the single accepted competing movement"},f.deps);
 }
 expect((await editor()).custody?.available.amount).toBe("240.00");
 await withTenant(db,org,tx=>tx.roleAssignment.update({where:{id:grant.id},data:{validTo:new Date("2020-01-02")}}));
 await expect(postFinancialTransfer(ctx,{...input,idempotencyKey:randomUUID()},f.deps)).rejects.toThrow();
});
async function fixture(){const f=await nativeServiceOrderFixture(admin,db),terms={schemaVersion:1 as const,task_type:"TRANSFER"as const,cash:"NATIVE_CASH_CUSTODY"as const},draft={...f.draft,entry:{...f.entry,order_terms:{...f.entry.order_terms,transfer_order:terms}}},review=await previewServiceCatalogChange(f.ctx,draft,f.deps);await publishServiceCatalogChange(f.ctx,{draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);const transfer={pickup:"Actual original airport terminal",destination:"Actual managed property entrance",pickupTime:"09:00",flightReference:"AT 123",instructions:"Meet at the actual requested pickup point"},request={...f.request,transfer},priced=await previewServiceOrder(f.ctx,request,f.deps),order=await createServiceOrder(f.ctx,{request,reviewFingerprint:priced.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);return{...f,request,transfer,terms,order};}
it("retains the original pickup, configured price and task kind without creating cash or work",async()=>{
 const f=await fixture(),before=await withTenant(db,f.organizationId,tx=>tx.financialTransaction.count());await expect(previewServiceOrderTransition(f.ctx,{orderId:f.order.orderId,expectedVersion:1,state:"CONFIRMED",taskPlan:{type:"CHEF",priority:"NORMAL",checklistTemplateKey:"owned_service"},reason:"Reject a competing transfer task type"},f.deps)).rejects.toBeInstanceOf(ServiceOrderValidationError);
 const draft={orderId:f.order.orderId,expectedVersion:1,state:"CONFIRMED",taskPlan:{type:"TRANSFER",priority:"NORMAL",checklistTemplateKey:"owned_service"},reason:"Confirm the actual original transfer request"},review=await previewServiceOrderTransition(f.ctx,draft,f.deps);await transitionServiceOrder(f.ctx,{...draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);
 const task=await withTenant(db,f.organizationId,async tx=>{const o=await tx.serviceOrder.findFirstOrThrow({where:{organizationId:f.organizationId,id:f.order.orderId}});return tx.operationTask.findFirstOrThrow({where:{organizationId:f.organizationId,id:o.taskId!}});});expect(task.type).toBe("TRANSFER");expect(task.state).toBe("PLANNED");expect(task.completedAt).toBeNull();expect(await readServiceOrderOriginal(f.ctx,{orderId:f.order.orderId},f.deps)).toMatchObject({totalAmount:"240.00",request:{transfer:f.transfer},catalog:{orderTerms:{transfer_order:f.terms}}});expect(await withTenant(db,f.organizationId,tx=>tx.financialTransaction.count())).toBe(before);await expect(withTenant(db,f.organizationId,tx=>tx.operationTask.update({where:{id:task.id},data:{type:"CHEF"}}))).rejects.toThrow("transfer_original_task_type_required");await withTenant(db,f.organizationId,tx=>tx.property.update({where:{id:f.property.id},data:{timezone:"Europe/Paris"}}));expect(await readTransferTask(f.ctx,{taskId:task.id},f.deps)).toMatchObject({timezone:f.property.timezone,transfer:f.transfer});expect(await readServiceOrderOriginal(f.ctx,{orderId:f.order.orderId},f.deps)).toMatchObject({transferTimezone:f.property.timezone});
});
it("projects pickup instructions to the actual assigned actor and revokes cached work with current task access",async()=>{
 const f=await fixture(),draft={orderId:f.order.orderId,expectedVersion:1,state:"CONFIRMED",taskPlan:{type:"TRANSFER",priority:"NORMAL",checklistTemplateKey:"owned_service"},reason:"Confirm original assigned driver pickup"},review=await previewServiceOrderTransition(f.ctx,draft,f.deps);await transitionServiceOrder(f.ctx,{...draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);const task=await withTenant(db,f.organizationId,async tx=>{const o=await tx.serviceOrder.findFirstOrThrow({where:{organizationId:f.organizationId,id:f.order.orderId}});return tx.operationTask.update({where:{id:o.taskId!},data:{assignedToPersonId:f.person.id,assignedToUserAccountId:f.account.id}});});
 expect(await readTransferTask(f.ctx,{taskId:task.id},f.deps)).toMatchObject({available:true,orderId:f.order.orderId,transfer:f.transfer,guests:1,timezone:f.property.timezone});const env={...process.env,ENCRYPTION_KEYS:"owned_transfer_field:"+randomBytes(32).toString("base64")},input={organization_id:f.organizationId,actor_user_id:f.account.id,mode:"assigned"as const,include_transfers:true,known_tasks:[],only_known:false},snapshot=await pullFieldWork(f.ctx,input,{db,env}),work=snapshot.tasks.find(row=>row.id===task.id);expect(work?.transferRequest).toMatchObject({transfer:f.transfer});expect(JSON.stringify(work?.transferRequest)).not.toMatch(/financial|supplier|cost|amount|guestName|receipt/);const denied={...f.ctx,authContext:{...f.ctx.authContext,permissions:new Set([...f.ctx.authContext.permissions].filter(key=>key!=="task:view"))}};await expect(readTransferTask(denied,{taskId:task.id},f.deps)).rejects.toThrow();await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["task:view"]},data:{archivedAt:new Date()}}));await expect(readTransferTask(f.ctx,{taskId:task.id},f.deps)).rejects.toThrow();await expect(pullFieldWork(f.ctx,{...input,only_known:true,cursor:snapshot.cursor,known_tasks:[{id:task.id,revision:work!.revision}]},{db,env})).rejects.toThrow("forbidden");
});
