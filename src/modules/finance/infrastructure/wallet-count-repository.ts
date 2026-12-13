import { Prisma } from "@prisma/client";
import type { TenantTransaction, TenantTransactionRunner } from "@/platform/db/tenant";
import { walletCountAction, walletCorrectionAction } from "../domain/wallet-count";

const receipt={id:true,actorId:true,reason:true,action:true,resourceId:true,after:true,occurredAt:true};
export class WalletCountRepository {
  constructor(private readonly tx:TenantTransaction,private readonly organizationId:string) {}
  runner():TenantTransactionRunner {return {$transaction:work=>work(this.tx)}}
  async sealTransfer() {await this.tx.$executeRaw`SET CONSTRAINTS financial_transaction_finish_write IMMEDIATE`;}

  /** An exact opposite restores the amount but changes the reviewed evidence. All postings are immutable. */
  async movements(accountId:string,currency:string) {
    const [row]=await this.tx.$queryRaw<{balance:string;fingerprint:string;valid:boolean}[]>(Prisma.sql`
      SELECT COALESCE(sum(CASE WHEN p.side='DEBIT' THEN p.amount ELSE -p.amount END),0)::text AS balance,
             encode(sha256(convert_to(COALESCE(string_agg(p.id::text,',' ORDER BY p.id),''),'UTF8')),'hex') AS fingerprint,
             COALESCE(bool_and(t.sealed AND p.side IN ('DEBIT','CREDIT')),true) AS valid
      FROM posting p JOIN financial_transaction t ON t.id=p.transaction_id AND t.organization_id=p.organization_id
      WHERE p.organization_id=${this.organizationId}::uuid AND p.ledger_account_id=${accountId}::uuid AND p.currency=${currency}`);
    return row;
  }
  async lockCommand(commandId:string) {
    await this.tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${this.organizationId+":wallet-count:"+commandId},0))::text`);
  }
  count(accountId:string,id:string) {
    return this.tx.auditLog.findFirst({where:{organizationId:this.organizationId,resourceType:"ledger_account",
      resourceId:accountId,action:walletCountAction,id},select:receipt});
  }
  async person(actorId:string|null) {
    if(!actorId)return null;
    const account=await this.tx.userAccount.findFirst({where:{organizationId:this.organizationId,id:actorId},select:{personId:true}});
    return account?.personId??null;
  }
  replay(accountId:string,commandId:string) {
    return this.tx.auditLog.findFirst({where:{organizationId:this.organizationId,resourceType:"ledger_account",resourceId:accountId,
      action:{in:[walletCountAction,walletCorrectionAction]},after:{path:["command","commandId"],equals:commandId}},select:receipt});
  }
  history(accountId:string,currency:string,after?:string,take=21) {
    return this.tx.auditLog.findMany({where:{organizationId:this.organizationId,resourceType:"ledger_account",resourceId:accountId,
      action:walletCountAction,after:{path:["command","currency"],equals:currency},...(after?{id:{lt:after}}:{})},
      select:receipt,orderBy:{id:"desc"},take});
  }
  corrections(accountId:string,counts:string[]) {
    return this.tx.auditLog.findMany({where:{organizationId:this.organizationId,resourceType:"ledger_account",resourceId:accountId,
      action:walletCorrectionAction,OR:counts.map(id=>({after:{path:["command","countId"],equals:id}}))},select:receipt});
  }
  transactions(ids:string[]) {
    return this.tx.financialTransaction.findMany({where:{organizationId:this.organizationId,id:{in:ids}},
      select:{id:true,sealed:true,reference:true,createdBy:true,reversedByTransactions:{select:{id:true}}}});
  }
}
