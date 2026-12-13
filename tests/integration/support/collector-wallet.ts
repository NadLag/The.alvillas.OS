import {randomUUID} from "node:crypto";
import type {TenantTransaction} from "@/platform/db/tenant";

export async function createCollectorWallet(tx:TenantTransaction, organizationId:string, personId:string, actorId:string) {
  const account=await tx.ledgerAccount.create({data:{
    organizationId,code:"STAFF_WALLET_"+personId.replaceAll("-","").toUpperCase(),
    name:"Dedicated expense wallet "+randomUUID().slice(0,8),accountType:"STAFF_WALLET",normalSide:"DEBIT"
  }});
  const link=await tx.teamWallet.create({data:{organizationId, personId, ledgerAccountId:account.id,createdBy:actorId}});
  return {account,link};
}

export async function grantCollectorWallet(tx:TenantTransaction,organizationId:string,userAccountId:string,personId:string){
  const permissions=await tx.permission.findMany({where:{organizationId,key:{in:["property_finance:view","wallet:view","wallet:pay","wallet:void"]}}});
  if(permissions.length!==4) throw Error("Missing financial custody fixture grants");
  const role=await tx.role.create({data:{organizationId,key:"retained_cash_"+randomUUID(),name:"Collector expense access"}});
  await tx.rolePermission.createMany({data:permissions.map(permission=>({organizationId,roleId:role.id,permissionId:permission.id}))});
  return tx.roleAssignment.create({data:{organizationId,userAccountId,personId,roleId:role.id,scopeType:"organization",validFrom:new Date("2020-01-01")}});
}
