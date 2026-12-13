import {Prisma} from "@prisma/client";
import {sourceTuple as tuple} from "./source-tuple";
import type {TenantTransaction} from "@/platform/db/tenant";

/** Original native collection and journal identities; no estimated service or mutable balance source. */
export class ServiceAllocationSourceRepository{
 constructor(readonly tx:TenantTransaction,readonly organizationId:string){}
 /** Include all checklist rows and task events, even those excluded from the completion evidence.
  * Any changed tuple forces the original full read and business fingerprint comparison.
  */
 async collectionVersion(id:string){
  const org=this.organizationId;
  const [row]=await this.tx.$queryRaw<Array<{version:string|null}>>(Prisma.sql`
    WITH collection AS (
      SELECT transaction_id,task_id,property_id,currency,${tuple} AS ref FROM cash_collection s
      WHERE organization_id=${org}::uuid AND id=${id}::uuid
    ), entries AS (
      SELECT ledger_account_id,${tuple} AS ref FROM posting s
      WHERE organization_id=${org}::uuid AND transaction_id=(SELECT transaction_id FROM collection)
    ), task AS (
      SELECT property_id,${tuple} AS ref FROM operation_task s
      WHERE organization_id=${org}::uuid AND id=(SELECT task_id FROM collection)
    ), members AS (
      SELECT ref FROM collection UNION ALL SELECT ref FROM entries UNION ALL SELECT ref FROM task
      UNION ALL SELECT concat_ws(':',s.tableoid::text,s.code,s.xmin::text,s.ctid::text)
        FROM currency s WHERE code=(SELECT currency FROM collection)
      UNION ALL SELECT ${tuple} FROM financial_transaction s WHERE organization_id=${org}::uuid
        AND (id=(SELECT transaction_id FROM collection) OR reverses_transaction_id=(SELECT transaction_id FROM collection))
      UNION ALL SELECT ${tuple} FROM ledger_account s
        WHERE organization_id=${org}::uuid AND id IN (SELECT ledger_account_id FROM entries)
      UNION ALL SELECT ${tuple} FROM property s
        WHERE organization_id=${org}::uuid AND id IN (SELECT property_id FROM task UNION SELECT property_id FROM collection)
      UNION ALL SELECT ${tuple} FROM operation_task_checklist_item s
        WHERE organization_id=${org}::uuid AND task_id=(SELECT task_id FROM collection)
      UNION ALL SELECT ${tuple} FROM operation_task_event s
        WHERE organization_id=${org}::uuid AND task_id=(SELECT task_id FROM collection)
    )
    SELECT string_agg(ref,',' ORDER BY ref) AS version FROM members
  `);
  return row?.version??null;
 }
 collection(id:string){return this.tx.cashCollection.findFirst({where:{organizationId:this.organizationId,id},select:{
  id:true,organizationId:true,taskId:true,propertyId:true,reservationId:true,collectorUserAccountId:true,collectorPersonId:true,custodyAccountId:true,transactionId:true,amount:true,currency:true,payer:true,purpose:true,recordedAt:true,provenance:true,
  currencyRef:{select:{code:true,minorUnit:true}},property:{select:{id:true,organizationId:true,archivedAt:true,timezone:true,city:true,region:true,cityId:true,regionId:true}},
  transaction:{select:{id:true,organizationId:true,sealed:true,occurredAt:true,reversesTransactionId:true,reversedByTransactions:{select:{id:true},orderBy:{id:"asc"}},postings:{orderBy:{id:"asc"},select:{id:true,organizationId:true,transactionId:true,ledgerAccountId:true,side:true,amount:true,currency:true,bucket:true,dimensions:true,ledgerAccount:{select:{id:true,organizationId:true,code:true,accountType:true,normalSide:true,archivedAt:true}}}}}}
 }});}
}
