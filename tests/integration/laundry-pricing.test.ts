import {randomUUID} from "node:crypto";
import {PrismaClient} from "@prisma/client";
import {beforeAll,afterAll,afterEach,it,expect,vi} from "vitest";
import {withTenant} from "@/platform/db/tenant";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {laundrySupplierPricePolicyKey} from "@/platform/config/laundry-pricing-policy";
import {SupplierPriceRepository} from "@/modules/inventory/infrastructure/supplier-price-repository";
import {createConfigRuleVersion,activateConfigRuleVersion,retireConfigRuleVersion,getConfigAdminModel} from "@/modules/config/application/config-service";
import {provisionIntegrationRole} from "./support/database-role";
import {nativeSupplierPriceFixture} from "./support/laundry-pricing-fixture";
import * as auditWriter from "@/platform/audit/audit-writer";
import {previewSupplierPrice,publishSupplierPrice,recoverSupplierPrice,getSupplierPriceVersion,supplierPricePage,supplierPriceSupplierChoices,supplierPricePropertyChoices} from "@/modules/inventory/application/supplier-price-service";
import {InventoryCatalogAccessError,InventoryCatalogConflictError} from "@/modules/inventory/domain/catalog-errors";
import {supplierPriceReceiptKey} from "@/modules/inventory/domain/supplier-price-command";
import {setSupplierArchived} from "@/modules/finance/application/supplier-service";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import {z} from "zod";
import { NotificationRepository } from "@/platform/notifications/notification-repository";
import { notificationDestination } from "@/platform/notifications/notification";
import { tickSupplierAlerts } from "@/platform/notifications/supplier-alerts";
let admin:PrismaClient,db:PrismaClient;
beforeAll(async()=>{const url=new URL(process.env.TEST_DATABASE_URL!);if(!["127.0.0.1","localhost"].includes(url.hostname)||!(url.pathname.startsWith("/alvillas_automation_")||process.env.GITHUB_ACTIONS==="true"&&url.pathname==="/alvillas_os"))throw Error("Owned original laundry pricing database required");admin=new PrismaClient({datasourceUrl:url.toString()});await provisionIntegrationRole(admin,"alvillas_ops_tests");url.username=url.password="alvillas_ops_tests";db=new PrismaClient({datasourceUrl:url.toString()});});
afterAll(async()=>{vi.restoreAllMocks();await db?.$disconnect();await admin?.$disconnect();});afterEach(()=>vi.restoreAllMocks());
const fixture=()=>nativeSupplierPriceFixture(admin,db);
type Fixture=Awaited<ReturnType<typeof fixture>>;
const facts=(f:Fixture)=>withTenant(db,f.organizationId,async tx=>({rules:await tx.configRule.count({where:{organizationId:f.organizationId,key:f.key}}),versions:await tx.$queryRaw<Array<{id:string;body:string}>>`SELECT id,md5(to_jsonb(p)::text) AS body FROM supplier_price_list_version p WHERE organization_id=${f.organizationId}::uuid ORDER BY id`,audits:await tx.auditLog.count({where:{organizationId:f.organizationId}}),financial:await tx.financialTransaction.count({where:{organizationId:f.organizationId}}),postings:await tx.posting.count({where:{organizationId:f.organizationId}})}));

it("routes an effective property price change once and links only authorized readers to the exact version", async () => {
  const f = await fixture();
  const scope = { scopeType: "property" as const, scopeId: f.property.id };
  const draft = {
    kind: "CREATE" as const, supplierId: f.supplier.id, scope, policy: f.policy,
    lifecycle: "ACTIVE" as const, effectiveFrom: "2020-01-01T00:00:00.000Z", effectiveTo: null,
    reason: "Review the original rates for this property only"
  };
  const publish = async (input: Parameters<typeof previewSupplierPrice>[1]) => {
    const reviewed = await previewSupplierPrice(f.actor, input, f.deps);
    return publishSupplierPrice(f.actor, {
      draft: reviewed.draft, reviewFingerprint: reviewed.reviewFingerprint, idempotencyKey: randomUUID()
    }, f.deps);
  };
  const first = await publish(draft);
  await withTenant(db, f.organizationId, async tx => {
    await new ConfigRuleRepository(tx, f.organizationId).createVersion({
      key: "notification.routing.supplier_prices_changed", ...scope, effectiveFrom: new Date("2020-01-01"),
      createdBy: f.account.id, reason: "Send property rate changes to this authorized recipient",
      value: { roles: [], people: [f.person.id], assigned: false, channels: ["in_app"] }
    });
    await tx.notificationPreference.upsert({
      where: { organizationId_userAccountId: { organizationId: f.organizationId, userAccountId: f.account.id } },
      create: { organizationId: f.organizationId, userAccountId: f.account.id, inAppEnabled: true, inAppOperations: true },
      update: { inAppEnabled: true, inAppOperations: true }
    });
  });
  expect(await tickSupplierAlerts(f.organizationId, db)).toBe(0);

  const nextPolicy = { ...f.policy, prices: [{ ...f.policy.prices[0], amount: "18.27" }] };
  const next = await publish({ ...draft, policy: nextPolicy, effectiveFrom: "2020-01-02T00:00:00.000Z" });
  const unpublished = await publish({
    ...draft, policy: { ...f.policy, prices: [{ ...f.policy.prices[0], amount: "19.30" }] },
    lifecycle: "DRAFT", effectiveFrom: "2020-01-03T00:00:00.000Z"
  });
  expect(await tickSupplierAlerts(f.organizationId, db)).toBe(1);
  expect(await tickSupplierAlerts(f.organizationId, db)).toBe(0);
  const { notices, targets, otherTenant } = await withTenant(db, f.organizationId, async tx => {
    const notices = await tx.notification.findMany({ where: {
      organizationId: f.organizationId, recipientId: f.account.id, kind: "supplier_prices_changed"
    }});
    const targets = await new NotificationRepository(tx, f.organizationId).targets(notices);
    const otherTenant = await new NotificationRepository(tx, randomUUID()).targets(notices);
    return { notices, targets, otherTenant };
  });
  expect(notices.map(notice => notice.targetId)).toEqual([next.versionId]);
  expect(targets.get(next.versionId)).toMatchObject({ propertyId: f.property.id, id: f.supplier.id, ruleKey: f.key });
  expect(otherTenant.size).toBe(0);
  const target = targets.get(next.versionId) ?? null;
  const input = { kind: "supplier_prices_changed" as const, recipientId: f.account.id, targetId: next.versionId };
  for (const locale of ["en", "fr", "ar"] as const) {
    expect(notificationDestination(f.actor.authContext, input, target, locale))
      .toBe(`/${locale}/app/inventory/supplier-prices?version=${next.versionId}`);
  }
  const wrongProperty = randomUUID();
  const restricted = { ...f.actor.authContext, assignments: f.actor.authContext.assignments?.map(assignment =>
    assignment.permissions.has("property:view") ? { ...assignment, scope: {
      organizationId: f.organizationId, scopeType: "property" as const, scopeId: wrongProperty
    }} : assignment
  ) };
  expect(notificationDestination(restricted, input, target, "en")).toBeNull();
  expect((await getSupplierPriceVersion(f.actor, { id: first.versionId }, f.deps)).policy.prices[0].amount).toBe("15.90");
  expect((await getSupplierPriceVersion(f.actor, { id: unpublished.versionId }, f.deps)).lifecycle).toBe("DRAFT");
  const evidence = await facts(f);
  expect(evidence.financial).toBe(0);
  expect(evidence.postings).toBe(0);
});

it("uses native configuration versions, effective resolution and lifecycle for immutable original supplier quotes",async()=>{
 const f=await fixture(),first=await createConfigRuleVersion(f.actor,f.input,f.deps),draft=await createConfigRuleVersion(f.actor,{...f.input,lifecycle:"DRAFT",valueJson:JSON.stringify({...f.policy,prices:[{...f.policy.prices[0],amount:"18.27"}]})},f.deps);expect(first.value).toEqual({...f.policy,prices:[{...f.policy.prices[0],amount:"15.90"}]});expect(draft.version).toBe(2);const original=await withTenant(db,f.organizationId,tx=>new SupplierPriceRepository(tx,f.organizationId).head(first.id));expect(original).toMatchObject({supplierId:f.supplier.id,configRuleId:first.id});const resolve=()=>withTenant(db,f.organizationId,tx=>new ConfigRuleRepository(tx,f.organizationId).resolve({key:f.key,scopes:[{scopeType:"organization",scopeId:null}],asOf:new Date("2030-01-01")}));expect((await resolve())?.id).toBe(first.id);const active=await activateConfigRuleVersion(f.actor,{ruleId:draft.id,effectiveFrom:new Date("2020-01-02"),reason:"Activate the reviewed original supplier quote with its full native provenance"},f.deps);expect(active.version).toBe(3);expect((await resolve())?.id).toBe(active.id);await retireConfigRuleVersion(f.actor,{ruleId:active.id,effectiveFrom:new Date("2020-01-03"),reason:"Retire the original quote without rewriting any prior price version"},f.deps);expect(await resolve()).toBeNull();expect((await facts(f)).versions).toHaveLength(4);await expect(withTenant(db,f.organizationId,tx=>tx.$executeRaw`UPDATE supplier_price_list_version SET currency='EUR' WHERE organization_id=${f.organizationId}::uuid`)).rejects.toThrow();expect((await facts(f)).financial).toBe(0);expect((await facts(f)).postings).toBe(0);
});
it("rejects incompatible original units and unattributed or foreign supplier references without a partial price version",async()=>{
 const f=await fixture(),other=await fixture(),before=await facts(f);await expect(createConfigRuleVersion(f.actor,{...f.input,valueJson:JSON.stringify({...f.policy,prices:[{...f.policy.prices[0],unit:"invented pack"}]})},f.deps)).rejects.toThrow("supplier_price_original_units_required");expect(await facts(f)).toEqual(before);await expect(createConfigRuleVersion(f.actor,{...f.input,key:laundrySupplierPricePolicyKey(other.supplier.id)},f.deps)).rejects.toThrow();expect(await facts(f)).toEqual(before);await expect(withTenant(db,f.organizationId,tx=>new ConfigRuleRepository(tx,f.organizationId).createVersion({key:f.key,scopeType:"organization",value:f.policy,effectiveFrom:new Date("2020-01-01"),createdBy:f.account.id,reason:"An unreviewed low-level version cannot forge native source audit"}))).rejects.toThrow("supplier_price_original_configuration_proof_required");expect(await facts(f)).toEqual(before);await withTenant(db,other.organizationId,async tx=>{expect(await tx.$queryRaw`SELECT id FROM supplier_price_list_version WHERE organization_id=${f.organizationId}::uuid`).toEqual([]);});
});
it("rolls back native price and provenance rows when independent financial visibility is withdrawn at the original audit fence",async()=>{
 const f=await fixture(),before=await facts(f),original=auditWriter.writeAuditEvent;let withdrew=false;vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{await original(tx,event);if(event.action==="config_rule.version.created"&&!withdrew){withdrew=true;await withTenant(db,f.organizationId,t=>t.roleAssignment.update({where:{id:f.grants["supplier_invoice:view"]},data:{archivedAt:new Date()}}));}});await expect(createConfigRuleVersion(f.actor,f.input,f.deps)).rejects.toThrow();expect(withdrew).toBe(true);expect(await facts(f)).toEqual(before);
});
it("retains actual property provenance and hides price values when the original supplier grant is withdrawn",async()=>{
 const f=await fixture(),other=await fixture(),before=await facts(f);await expect(createConfigRuleVersion(f.actor,{...f.input,scopeType:"property",scopeId:other.property.id},f.deps)).rejects.toThrow();expect(await facts(f)).toEqual(before);const rule=await createConfigRuleVersion(f.actor,{...f.input,scopeType:"property",scopeId:f.property.id},f.deps);expect((await getConfigAdminModel(f.actor,{ruleKey:f.key},f.deps)).rules.map(row=>row.id)).toEqual([rule.id]);await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["supplier:view"]},data:{archivedAt:new Date()}}));const hidden=await getConfigAdminModel(f.actor,{ruleKey:f.key},f.deps);expect(hidden.rules).toEqual([]);expect(JSON.stringify(hidden)).not.toContain("15.90");
});
it("publishes a reviewed original quote once under concurrent replay and recovers its immutable native version",async()=>{
 const f=await fixture(),draft={kind:"CREATE",supplierId:f.supplier.id,scope:{scopeType:"organization",scopeId:null},policy:f.policy,lifecycle:"ACTIVE",effectiveFrom:"2020-01-01T00:00:00.000Z",effectiveTo:null,reason:"Review this original supplier quote with exact native item prices"},review=await previewSupplierPrice(f.actor,draft,f.deps),command={draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},results=await Promise.all([publishSupplierPrice(f.actor,command,f.deps),publishSupplierPrice(f.actor,command,f.deps)]);expect(results.map(row=>row.replayed).sort()).toEqual([false,true]);expect(results[0].versionId).toBe(results[1].versionId);expect(await recoverSupplierPrice(f.actor,{idempotencyKey:command.idempotencyKey},f.deps)).toMatchObject({recorded:true,receipt:{versionId:results[0].versionId}});expect((await getSupplierPriceVersion(f.actor,{id:results[0].versionId},f.deps)).policy.prices[0].amount).toBe("15.90");expect((await supplierPricePage(f.actor,{supplierId:f.supplier.id,scope:{scopeType:"organization",scopeId:null}},f.deps)).items).toHaveLength(1);expect((await facts(f)).rules).toBe(1);await expect(publishSupplierPrice(f.actor,{...command,draft:{...review.draft,reason:"Changed original review cannot reuse its recorded nonce"}},f.deps)).rejects.toBeInstanceOf(InventoryCatalogConflictError);await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.grants["supplier_invoice:view"]},data:{archivedAt:new Date()}}));await expect(getSupplierPriceVersion(f.actor,{id:results[0].versionId},f.deps)).rejects.toBeInstanceOf(InventoryCatalogAccessError);expect((await facts(f)).financial).toBe(0);
});
it("reviews native draft activation and retirement without rewriting prior supplier quotes or financial history",async()=>{
 const f=await fixture(),draft={kind:"CREATE",supplierId:f.supplier.id,scope:{scopeType:"property",scopeId:f.property.id},policy:f.policy,lifecycle:"DRAFT",effectiveFrom:"2020-01-01T00:00:00.000Z",effectiveTo:null,reason:"Review an original property-scoped draft supplier quote"},review=await previewSupplierPrice(f.actor,draft,f.deps),created=await publishSupplierPrice(f.actor,{draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);let sourceId=created.versionId;for(const kind of["ACTIVATE","RETIRE"]as const){const next=await previewSupplierPrice(f.actor,{kind,versionId:sourceId,effectiveFrom:kind==="ACTIVATE"?"2020-01-02T00:00:00.000Z":"2020-01-03T00:00:00.000Z",reason:"Review the next original native supplier price lifecycle version"},f.deps),result=await publishSupplierPrice(f.actor,{draft:next.draft,reviewFingerprint:next.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);expect((await getSupplierPriceVersion(f.actor,{id:result.versionId},f.deps)).lifecycle).toBe(kind==="ACTIVATE"?"ACTIVE":"RETIRED");sourceId=result.versionId;}expect((await getSupplierPriceVersion(f.actor,{id:created.versionId},f.deps)).lifecycle).toBe("DRAFT");expect((await facts(f)).versions).toHaveLength(3);expect((await facts(f)).financial).toBe(0);expect((await facts(f)).postings).toBe(0);
});
it("closes absent price requests durably and forbids changing their original financial command receipts",async()=>{
 const f=await fixture(),draft={kind:"CREATE",supplierId:f.supplier.id,scope:{scopeType:"organization",scopeId:null},policy:f.policy,lifecycle:"ACTIVE",effectiveFrom:"2020-01-01T00:00:00.000Z",effectiveTo:null,reason:"Review original supplier pricing before absent-command recovery"},review=await previewSupplierPrice(f.actor,draft,f.deps),nonce=randomUUID();expect(await recoverSupplierPrice(f.actor,{idempotencyKey:nonce},f.deps)).toEqual({recorded:false,receipt:null});await expect(publishSupplierPrice(f.actor,{draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:nonce},f.deps)).rejects.toBeInstanceOf(InventoryCatalogConflictError);await expect(withTenant(db,f.organizationId,tx=>tx.outboxEvent.updateMany({where:{organizationId:f.organizationId,idempotencyKey:supplierPriceReceiptKey(nonce)},data:{payload:{forged:true}}}))).rejects.toThrow("supplier_price_original_receipt_immutable");expect((await facts(f)).versions).toEqual([]);
});
it("keeps archived supplier quote history available while denying a new active quote",async()=>{
 const f=await fixture(),draft={kind:"CREATE",supplierId:f.supplier.id,scope:{scopeType:"organization",scopeId:null},policy:f.policy,lifecycle:"ACTIVE",effectiveFrom:"2020-01-01T00:00:00.000Z",effectiveTo:null,reason:"Review the original quote before the actual supplier is archived"},review=await previewSupplierPrice(f.actor,draft,f.deps),saved=await publishSupplierPrice(f.actor,{draft:review.draft,reviewFingerprint:review.reviewFingerprint,idempotencyKey:randomUUID()},f.deps);await setSupplierArchived(f.actor,{id:f.supplier.id,expectedVersion:0,archived:true,reason:"Archive the actual original supplier while retaining price history"},f.deps);expect((await getSupplierPriceVersion(f.actor,{id:saved.versionId},f.deps)).policy.prices[0].amount).toBe("15.90");expect((await supplierPriceSupplierChoices(f.actor,{query:"Original laundry price supplier"},f.deps)).items).toEqual([]);expect((await supplierPriceSupplierChoices(f.actor,{query:"Original laundry price supplier",includeArchivedSuppliers:true},f.deps)).items.map(row=>row.id)).toEqual([f.supplier.id]);await expect(previewSupplierPrice(f.actor,draft,f.deps)).rejects.toBeInstanceOf(InventoryCatalogAccessError);const retire=await previewSupplierPrice(f.actor,{kind:"RETIRE",versionId:saved.versionId,effectiveFrom:"2020-01-02T00:00:00.000Z",reason:"Retire the actual archived supplier quote without changing its prior version"},f.deps);expect((await publishSupplierPrice(f.actor,{draft:retire.draft,reviewFingerprint:retire.reviewFingerprint,idempotencyKey:randomUUID()},f.deps)).replayed).toBe(false);
});
it("filters original property and configuration scope before the price property picker page boundary",async()=>{
 const f=await fixture(),identity=randomUUID().replaceAll("-","");await withTenant(db,f.organizationId,async tx=>{for(let index=1;index<=56;index++)await tx.property.create({data:{id:"0000"+identity.slice(0,4)+"-"+identity.slice(4,8)+"-4"+identity.slice(8,11)+"-8"+identity.slice(11,14)+"-"+identity.slice(14,20)+index.toString(16).padStart(6,"0"),organizationId:f.organizationId,name:"Prior unrelated supplier price property "+index,addressLine1:"Owned private property picker acceptance",city:f.property.city,cityId:f.property.cityId,regionId:f.property.regionId,timezone:"Africa/Casablanca",propertyType:"VILLA",bedrooms:1,bathrooms:1,maxGuests:2,amenities:[],photoUrls:[]}});for(const key of["property:view","config_rule:view"]){const permission=await tx.permission.findFirstOrThrow({where:{organizationId:f.organizationId,key}}),roles=await tx.rolePermission.findMany({where:{organizationId:f.organizationId,permissionId:permission.id},select:{roleId:true}});await tx.roleAssignment.updateMany({where:{organizationId:f.organizationId,userAccountId:f.account.id,roleId:{in:roles.map(row=>row.roleId)}},data:{archivedAt:new Date()}});const role=await tx.role.create({data:{organizationId:f.organizationId,key:"actual_scoped_price_picker_"+randomUUID(),name:"Actual original price property scope "+key}});await tx.rolePermission.create({data:{organizationId:f.organizationId,roleId:role.id,permissionId:permission.id}});await tx.roleAssignment.create({data:{organizationId:f.organizationId,userAccountId:f.account.id,personId:f.person.id,roleId:role.id,scopeType:"property",scopeId:f.property.id,validFrom:new Date("2020-01-01")}});}});const page=await supplierPricePropertyChoices(f.actor,{},f.deps);expect(page.items.map(row=>row.id)).toEqual([f.property.id]);expect(page.next).toBeNull();expect((await supplierPricePropertyChoices(f.actor,{query:"%"},f.deps)).items).toEqual([]);
});
it("runs the actual original supplier-price browser producer through native suppliers and independent cost grants",async()=>{
 const f=await fixture(),output=resolve(".tmp/native-supplier-price-producer-"+randomUUID()+"/fixture.private.json");await promisify(execFile)(process.execPath,[resolve("node_modules/tsx/dist/cli.mjs"),resolve("tests/e2e/support/supplier-price-fixture-worker.ts"),JSON.stringify({organizationId:f.organizationId,accountId:f.account.id,personId:f.person.id,guestLocale:"ar",output})],{env:process.env,windowsHide:true,timeout:120000,maxBuffer:2*1024*1024});const actual=z.object({supplierId:z.uuid(),propertyId:z.uuid(),propertyLabel:z.string(),financialCount:z.number()}).passthrough().parse(JSON.parse(await readFile(output,"utf8")));expect(actual.propertyLabel).toContain("Actual original supplier pricing property");expect((await supplierPricePage(f.actor,{supplierId:actual.supplierId,scope:{scopeType:"property",scopeId:actual.propertyId}},f.deps)).items).toEqual([]);expect(actual.financialCount).toBe(0);
});
