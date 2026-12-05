import {randomUUID} from "node:crypto";
import {Prisma,PrismaClient} from "@prisma/client";
import {beforeAll,afterAll,afterEach,it,expect,vi} from "vitest";
import {withTenant} from "@/platform/db/tenant";
import {authContextForAccount} from "@/platform/authz/account-context";
import {nativeGuestHubFixture} from "./support/guest-hub-fixture";
import {provisionIntegrationRole} from "./support/database-role";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {inventoryProcurementExportRateLimitKey} from "@/platform/rate-limit/export-policy";
import {inventoryProcurementList} from "@/modules/inventory/application/procurement-service";
import {InventoryProcurementRepository} from "@/modules/inventory/infrastructure/procurement-repository";
import {previewInventoryMovement,publishInventoryMovement} from "@/modules/inventory/application/movement-service";
import {inventoryCountContext,previewInventoryCount,publishInventoryCount} from "@/modules/inventory/application/stocktake-service";
import {InventoryCatalogAccessError,InventoryCatalogConflictError,InventoryCatalogRateLimitError} from "@/modules/inventory/domain/catalog-errors";
let admin:PrismaClient,db:PrismaClient;
const originalStreams = Object.getOwnPropertyDescriptor(InventoryProcurementRepository.prototype, "streams")!.value as InventoryProcurementRepository["streams"];
beforeAll(async()=>{const url=new URL(process.env.TEST_DATABASE_URL!);if(!["127.0.0.1","localhost"].includes(url.hostname)||!(url.pathname.startsWith("/alvillas_automation_")||process.env.GITHUB_ACTIONS==="true"&&url.pathname==="/alvillas_os"))throw Error("Owned procurement database required");admin=new PrismaClient({datasourceUrl:url.toString()});await provisionIntegrationRole(admin,"alvillas_ops_tests");url.username=url.password="alvillas_ops_tests";db=new PrismaClient({datasourceUrl:url.toString()});});
afterAll(async()=>{vi.restoreAllMocks();await db?.$disconnect();await admin?.$disconnect();});
afterEach(()=>vi.restoreAllMocks());
async function fixture(){const f=await nativeGuestHubFixture(admin,db),grants:Record<string,string>={},saved=await withTenant(db,f.organizationId,async tx=>{
 for(const key of["inventory_movement:view","inventory_movement:create","inventory_movement:override","inventory_item:view","inventory_location:view","config_rule:view","property:view"]){const permission=await tx.permission.findFirstOrThrow({where:{organizationId:f.organizationId,key}}),role=await tx.role.create({data:{organizationId:f.organizationId,key:"native_procurement_"+randomUUID(),name:"Actual procurement "+key}});await tx.rolePermission.create({data:{organizationId:f.organizationId,roleId:role.id,permissionId:permission.id}});grants[key]=(await tx.roleAssignment.create({data:{organizationId:f.organizationId,personId:f.person.id,userAccountId:f.account.id,roleId:role.id,scopeType:"organization",validFrom:new Date("2020-01-01")}})).id;}
 const item=await tx.inventoryItem.create({data:{organizationId:f.organizationId,key:"procurement.original",category:"CONSUMABLE",unit:"package",labels:{en:"Original procurement supplies",fr:"Fournitures originales"}}}),location=await tx.inventoryLocation.create({data:{organizationId:f.organizationId,kind:"PROPERTY",propertyId:f.property.id,label:"Original procurement property"}}),store=await tx.inventoryLocation.create({data:{organizationId:f.organizationId,kind:"STORE",label:"Original procurement store"}}),policy=await new ConfigRuleRepository(tx,f.organizationId).createVersion({key:"inventory.minimums",scopeType:"organization",createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value:{minimums:[{item:item.key,quantity:10,reorder:{basis:"AVAILABLE",target:12}},{item:"procurement.missing",quantity:1}],location_overrides:[{location_id:store.id,minimums:[{item:item.key,quantity:2,reorder:{basis:"PHYSICAL",target:4}}]}]},reason:"Actual configured original-item procurement minimum and target"});return{item,location,store,policy};});return{...f,...saved,grants,ctx:{...f.ctx,authContext:{...await authContextForAccount(f.organizationId,f.account.id,{db}),personId:f.person.id}},deps:{db}};}
type Fixture=Awaited<ReturnType<typeof fixture>>;
async function grantExport(f: Fixture) {
  return withTenant(db, f.organizationId, async tx => {
    const keys = ["inventory_movement:export", "inventory_item:export", "inventory_location:export", "config_rule:export"];
    const permissions = await tx.permission.findMany({ where: { organizationId: f.organizationId, key: { in: keys } } });
    expect(permissions).toHaveLength(4);
    const role = await tx.role.create({ data: {
      organizationId: f.organizationId, key: "actual_procurement_export_" + randomUUID(), name: "Independent actual original procurement export"
    } });
    await tx.rolePermission.createMany({ data: permissions.map(permission => ({
      organizationId: f.organizationId, roleId: role.id, permissionId: permission.id
    })) });
    return tx.roleAssignment.create({ data: {
      organizationId: f.organizationId, roleId: role.id, userAccountId: f.account.id, personId: f.person.id,
      scopeType: "organization", validFrom: new Date("2020-01-01")
    } });
  });
}
async function post(f:Fixture,change:Record<string,unknown>){const draft={itemId:f.item.id,locationId:f.location.id,quantity:"1",reason:"Actual original movement for procurement requirement",...change},review=await previewInventoryMovement(f.ctx,draft,f.deps);return publishInventoryMovement(f.ctx,{draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);}
const facts=(f:Fixture)=>withTenant(db,f.organizationId,async tx=>({stock:await tx.$queryRaw(Prisma.sql`SELECT id,xmin::text,md5(to_jsonb(m)::text) AS body FROM inventory_movement m WHERE organization_id=${f.organizationId}::uuid ORDER BY id`),financial:await tx.financialTransaction.count({where:{organizationId:f.organizationId}}),postings:await tx.posting.count({where:{organizationId:f.organizationId}}),audit:await tx.auditLog.count({where:{organizationId:f.organizationId}}),outbox:await tx.outboxEvent.count({where:{organizationId:f.organizationId}})}));
it("derives exact shortages from original holds/counts and location overrides without stock or accounting writes",async()=>{const f=await fixture();await post(f,{kind:"PURCHASE",quantity:"9007199254741000"});await post(f,{kind:"RESERVATION",quantity:"9007199254740993",reservationId:f.reservation.id});const context=await inventoryCountContext(f.ctx,{itemId:f.item.id,locationId:f.location.id},f.deps),draft={itemId:f.item.id,locationId:f.location.id,expected:{quantity:context.position.quantity,reserved:context.position.reserved,damaged:context.position.damaged,revision:context.position.revision},countedQuantity:"0",reason:"Actual physical count preserves original reserved units"},review=await previewInventoryCount(f.ctx,draft,f.deps);await publishInventoryCount(f.ctx,{draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);const before=await facts(f),page=await inventoryProcurementList(f.ctx,{locationId:f.location.id},f.deps);expect(page.items.find(row=>row.key===f.item.key)).toMatchObject({condition:"READY",unit:"package",requirement:{basis:"AVAILABLE",current:"-9007199254740993",suggestedQuantity:"9007199254741005"}});expect(page.items.find(row=>row.key==="procurement.missing")).toMatchObject({condition:"MISSING",itemId:null});const store=await inventoryProcurementList(f.ctx,{locationId:f.store.id},f.deps);expect(store.items).toHaveLength(1);expect(store.items[0].requirement).toMatchObject({basis:"PHYSICAL",minimum:"2",target:"4",suggestedQuantity:"4"});expect((await inventoryProcurementList(f.ctx,{locationId:f.location.id,query:"%"},f.deps)).items).toEqual([]);expect(await facts(f)).toEqual(before);});
it("retains all 200 configured review lines and rejects foreign locations or withdrawn current source access",async()=>{const f=await fixture(),other=await fixture();await withTenant(db,f.organizationId,tx=>new ConfigRuleRepository(tx,f.organizationId).createVersion({key:"inventory.minimums",scopeType:"property",scopeId:f.property.id,createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value:{minimums:Array.from({length:200},(_,index)=>({item:"procurement.configured."+index,quantity:1,name:{en:"Original required "+index,fr:"Besoin original "+index},unit:"piece",category:"LINEN"}))},reason:"Complete bounded actual procurement configuration"}));expect((await inventoryProcurementList(f.ctx,{locationId:f.location.id},f.deps)).items).toHaveLength(200);await expect(inventoryProcurementList(other.ctx,{locationId:f.location.id},other.deps)).rejects.toBeInstanceOf(InventoryCatalogAccessError);let changed=false;vi.spyOn(InventoryProcurementRepository.prototype,"streams").mockImplementation(async function(this:InventoryProcurementRepository,...args){const value=await originalStreams.apply(this,args);if(!changed){changed=true;await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["config_rule:view"]},data:{archivedAt:new Date()}}));}return value;});await expect(inventoryProcurementList(f.ctx,{locationId:f.location.id},f.deps)).rejects.toBeInstanceOf(InventoryCatalogAccessError);expect(changed).toBe(true);});
it("requires a fresh list when effective original minimums change during the source read",async()=>{const f=await fixture();let changed=false;const spy=vi.spyOn(InventoryProcurementRepository.prototype,"streams").mockImplementation(async function(this:InventoryProcurementRepository,...args){const value=await originalStreams.apply(this,args);if(!changed){changed=true;await withTenant(db,f.organizationId,tx=>new ConfigRuleRepository(tx,f.organizationId).createVersion({key:"inventory.minimums",scopeType:"property",scopeId:f.property.id,createdBy:f.account.id,effectiveFrom:new Date("2020-01-01"),value:{minimums:[{item:f.item.key,quantity:25}]},reason:"Actual reviewed requirement changed during procurement read"}));}return value;});try{await expect(inventoryProcurementList(f.ctx,{locationId:f.location.id},f.deps)).rejects.toBeInstanceOf(InventoryCatalogConflictError);}finally{spy.mockRestore();}expect(changed).toBe(true);expect((await inventoryProcurementList(f.ctx,{locationId:f.location.id},f.deps)).items[0].requirement?.suggestedQuantity).toBe("25");});
it("requires independent held/current export rights and audits only a fully authorized original list",async()=>{const f=await fixture();expect((await inventoryProcurementList(f.ctx,{locationId:f.location.id},f.deps)).canExport).toBe(false);await expect(inventoryProcurementList(f.ctx,{locationId:f.location.id},{db,exporting:true})).rejects.toBeInstanceOf(InventoryCatalogAccessError);const assignment=await grantExport(f);await expect(inventoryProcurementList(f.ctx,{locationId:f.location.id},{db,exporting:true})).rejects.toBeInstanceOf(InventoryCatalogAccessError);const actor={...f.ctx,authContext:{...await authContextForAccount(f.organizationId,f.account.id,{db}),personId:f.person.id}},exported=await inventoryProcurementList(actor,{locationId:f.location.id},{db,exporting:true});expect(exported.canExport).toBe(true);expect(await withTenant(db,f.organizationId,tx=>tx.auditLog.count({where:{organizationId:f.organizationId,actorId:f.account.id,action:"inventory.procurement.exported",resourceId:f.location.id}}))).toBe(1);const before=await facts(f);let changed=false;vi.spyOn(InventoryProcurementRepository.prototype,"streams").mockImplementation(async function(this:InventoryProcurementRepository,...args){const value=await originalStreams.apply(this,args);if(!changed){changed=true;await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:assignment.id},data:{archivedAt:new Date()}}));}return value;});await expect(inventoryProcurementList(actor,{locationId:f.location.id},{db,exporting:true})).rejects.toBeInstanceOf(InventoryCatalogAccessError);expect(changed).toBe(true);expect(await facts(f)).toEqual(before);});

it("applies the configured export budget before reading stock and isolates it by tenant", async () => {
  const f = await fixture(), other = await fixture();
  await grantExport(f);
  await grantExport(other);
  await withTenant(db, f.organizationId, tx => new ConfigRuleRepository(tx, f.organizationId).createVersion({
    key: inventoryProcurementExportRateLimitKey, scopeType: "organization", createdBy: f.account.id,
    effectiveFrom: new Date("2020-01-01"), value: { requests: 1, window_seconds: 86_400 },
    reason: "Dedicated exact procurement export admission test"
  }));
  const actor = { ...f.ctx, authContext: await authContextForAccount(f.organizationId, f.account.id, { db }) };
  const otherActor = { ...other.ctx, authContext: await authContextForAccount(other.organizationId, other.account.id, { db }) };
  const input = { locationId: f.location.id }, deps = { db, exporting: true };
  const before = await facts(f);
  const streams = vi.spyOn(InventoryProcurementRepository.prototype, "streams");
  const outcomes = await Promise.allSettled([
    inventoryProcurementList(actor, input, deps),
    inventoryProcurementList(actor, input, deps)
  ]);
  expect(outcomes.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1);
  const denied = outcomes.find(outcome => outcome.status === "rejected");
  expect(denied?.reason as unknown).toBeInstanceOf(InventoryCatalogRateLimitError);
  expect(streams).toHaveBeenCalledTimes(2);
  expect(await facts(f)).toEqual({ ...before, audit: before.audit + 1 });
  await expect(inventoryProcurementList(otherActor, input, deps)).rejects.toBeInstanceOf(InventoryCatalogAccessError);
  await expect(inventoryProcurementList(otherActor, { locationId: other.location.id }, deps)).resolves.toMatchObject({ canExport: true });
  await expect(inventoryProcurementList(actor, input, { db })).resolves.toMatchObject({ canExport: true });
});
