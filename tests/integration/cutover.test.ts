import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { beforeAll, afterAll, expect, it } from "vitest";
import { withTenant } from "@/platform/db/tenant";
import { authContextForAccount } from "@/platform/authz/account-context";
import { createSupplier } from "@/modules/finance/application/supplier-service";
import { CutoverAccessError, rehearseCutover } from "@/platform/imports/cutover-rehearsal";
import { CutoverInputError } from "@/platform/imports/cutover";
import { cutoverPacket } from "../support/cutover-source";
import { nativeGuestHubFixture } from "./support/guest-hub-fixture";
import { provisionIntegrationRole } from "./support/database-role";

let admin:PrismaClient, db:PrismaClient;
beforeAll(async()=>{
  const url=new URL(process.env.TEST_DATABASE_URL!);
  if(!["127.0.0.1","localhost"].includes(url.hostname) ||
    !(url.pathname.startsWith("/alvillas_automation_") || process.env.GITHUB_ACTIONS==="true" && url.pathname==="/alvillas_os")) throw Error("Isolated database required");
  admin=new PrismaClient({datasourceUrl:url.toString()});
  await provisionIntegrationRole(admin,"alvillas_ops_tests");
  url.username=url.password="alvillas_ops_tests";
  db=new PrismaClient({datasourceUrl:url.toString()});
});
afterAll(async()=>{ await db?.$disconnect();await admin?.$disconnect(); });

async function fixture(){
  const f=await nativeGuestHubFixture(admin,db), {organizationId}=f;
  const ids=await withTenant(db,organizationId,async tx=>{
    const role=await tx.role.create({data:{organizationId,key:"cutover_"+randomUUID(),name:"Migration rehearsal reviewer"}});
    const keys=["property:create","property:view","property:edit","financial_transaction:edit","owner:view","supplier:create","supplier:view","supplier:edit","supplier_invoice:view","config_rule:configure",
      "financial_transaction:create","financial_transaction:view","company_ledger:reconcile","owner_statement:view","wallet:view","wallet:reconcile",
      "inventory_movement:create","inventory_movement:view","inventory_movement:override","inventory_item:view","inventory_location:view"];
    const permissions=await tx.permission.findMany({where:{organizationId,key:{in:keys}}});
    expect(keys.filter(k=>!permissions.some(p=>p.key===k))).toEqual([]);
    await tx.rolePermission.createMany({data:permissions.map(p=>({organizationId,permissionId:p.id,roleId:role.id}))});
    await tx.roleAssignment.create({data:{organizationId,roleId:role.id,personId:f.person.id,userAccountId:f.account.id,
      scopeType:"organization",validFrom:new Date("2020-01-01")}});
    await tx.currency.upsert({where:{code:"MAD"},create:{code:"MAD",name:"MAD",minorUnit:2},update:{}});
    const owner=await tx.owner.create({data:{organizationId,displayName:"Opening owner"}});
    const city=await tx.city.create({data:{organizationId,name:"Rehearsal city"}});
    const holder=await tx.person.create({data:{organizationId,displayName:"Wallet holder"}});
    const account=(code:string,accountType:string,normalSide:string)=>tx.ledgerAccount.create({data:{organizationId,code,name:code,accountType,normalSide}});
    const bank=await account("BANK_"+randomUUID().replaceAll("-","").toUpperCase(),"ASSET_LOCATION","DEBIT");
    const wallet=await account("STAFF_WALLET_"+holder.id.replaceAll("-","").toUpperCase(),"STAFF_WALLET","DEBIT");
    await tx.teamWallet.create({data:{organizationId,personId:holder.id,createdBy:f.account.id,ledgerAccountId:wallet.id}});
    const claim=await account("OWNER_PAYABLE","CLAIM_OWNERSHIP","CREDIT");
    const item=await tx.inventoryItem.create({data:{organizationId,key:"cutover.linen",unit:"piece",category:"LINEN",labels:{en:"Towels",fr:"Serviettes",ar:"مناشف"}}});
    const location=await tx.inventoryLocation.create({data:{organizationId,kind:"STORE",label:"Clean linen"}});
    return {org:organizationId,owner:owner.id,city:city.id,holder:holder.id,bank:bank.id,claim:claim.id,wallet:wallet.id,item:item.id,
      location:location.id,role:role.id};
  });
  const ctx={...f.ctx,authContext:{...await authContextForAccount(organizationId,f.account.id,{db}),personId:f.person.id}};
  const snapshot=()=>withTenant(db,organizationId,async tx=>{
    const where={organizationId};
    return {properties:await tx.property.count({where}),shares:await tx.propertyOwner.count({where}),movements:await tx.inventoryMovement.count({where}),
      journals:await tx.financialTransaction.count({where}),postings:await tx.posting.count({where}),audits:await tx.auditLog.count({where}),
      events:await tx.outboxEvent.count({where}),rules:await tx.configRule.count({where})};
  });
  const supplier=await createSupplier(ctx,{displayName:"Laundry",category:"LAUNDRY",reason:"Rehearse original supplier prices",idempotencyKey:randomUUID()},{db});
  return {ids,ctx,snapshot,packet:cutoverPacket({...ids,supplier:supplier.id})};
}
it("rehearses exact opening entries, a villa, both stock conditions and versioned prices without persisting them",async()=>{
  const f=await fixture(), before=await f.snapshot();
  const receipt=await rehearseCutover(f.ctx,f.packet,db);
  expect(receipt).toMatchObject({rolledBack:true,properties:1,priceLists:1,inventory:1,journals:1,postings:3});
  expect(await f.snapshot()).toEqual(before);
  expect(await rehearseCutover(f.ctx,f.packet,db)).toEqual(receipt);
  expect(await f.snapshot()).toEqual(before);
});
it("keeps two distinct owner claims on the same property and checks both ownership shares",async()=>{
  const f=await fixture(), {org}=f.ids;
  const second=await withTenant(db,org,tx=>tx.owner.create({data:{organizationId:org,displayName:"Second opening owner"}}));
  const before=await f.snapshot();
  f.packet.ownership=f.packet.ownership.replace("10000","6000")+"\n"+[org,"A2","V001",second.id,"4000","false"].join(",");
  f.packet.manifest.ownership++;
  f.packet.openings=f.packet.openings.replace("1000.07","600.04")+"\n"+[org,"O2",f.ids.claim,"OWNER","V001",second.id,"CREDIT","MAD","400.03"].join(",");
  f.packet.manifest.openingRows++;
  await expect(rehearseCutover(f.ctx,f.packet,db)).resolves.toMatchObject({rolledBack:true,postings:4});
  expect(await f.snapshot()).toEqual(before);
});
it("rolls back earlier applications when the opening wallet does not belong to its declared holder",async()=>{
  const f=await fixture(), before=await f.snapshot();
  f.packet.openings=f.packet.openings.replace(f.ids.holder,randomUUID());
  await expect(rehearseCutover(f.ctx,f.packet,db)).rejects.toBeInstanceOf(CutoverInputError);
  expect(await f.snapshot()).toEqual(before);
});
it("rejects another tenant and rechecks held operator authority against current grants",async()=>{
  const f=await fixture(), other=await fixture(), before=await f.snapshot();
  await expect(rehearseCutover(f.ctx,other.packet,db)).rejects.toBeInstanceOf(CutoverAccessError);
  await withTenant(db,f.ids.org,tx=>tx.rolePermission.deleteMany({where:{organizationId:f.ids.org,roleId:f.ids.role,permission:{key:"company_ledger:reconcile"}}}));
  await expect(rehearseCutover(f.ctx,f.packet,db)).rejects.toBeInstanceOf(CutoverAccessError);
  expect(await f.snapshot()).toEqual(before);
});
