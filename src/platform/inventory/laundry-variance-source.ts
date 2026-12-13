import type {VarianceSourceAuthority} from "@/modules/finance/application/variance-workflow-service";
import type {VarianceFacts} from "@/modules/finance/domain/variance-facts";
import {VarianceWorkflowSourceError,VarianceWorkflowConflictError,VarianceWorkflowConfigurationError} from "@/modules/finance/domain/variance-workflow";
import {DocumentConfigurationError} from "@/modules/documents/domain/document-command";
import {FinanceRepository} from "@/modules/finance/infrastructure/finance-repository";
import {assertSupplierInvoiceAuthority,SupplierInvoiceAccessError} from "@/modules/finance/application/supplier-invoice-access";
import {ActualLaundryInvoiceRepository} from "@/modules/inventory/infrastructure/actual-laundry-invoice-repository";
import {readActualLaundryAssociationSnapshot} from "@/modules/inventory/application/actual-laundry-invoice-service";
import {expectedLaundryAssessmentInTransaction} from "@/modules/inventory/application/expected-laundry-invoice-service";
import {inventoryMovementAuthorityInTransaction} from "@/modules/inventory/application/movement-service";
import {InventoryCatalogAccessError,InventoryCatalogConflictError} from "@/modules/inventory/domain/catalog-errors";
import {recheckAccountAuthorization,type CurrentAuthorityCheck} from "@/platform/authz/current-authority";
import {jsonbFingerprint} from "@/platform/http/command-fingerprint";
import {Money} from "@/platform/money/money";
import type {TenantTransaction} from "@/platform/db/tenant";

function translate(error:unknown):never{
 if(error instanceof InventoryCatalogAccessError||error instanceof SupplierInvoiceAccessError)throw new VarianceWorkflowSourceError();
 if(error instanceof DocumentConfigurationError)throw new VarianceWorkflowConfigurationError();
 if(error instanceof InventoryCatalogConflictError)throw new VarianceWorkflowConflictError();
 throw error;
}
export async function authorizeLaundryVarianceBrowsing(ctx:Parameters<VarianceSourceAuthority>[0],tx:TenantTransaction){
 try{await inventoryMovementAuthorityInTransaction(ctx,tx);await assertSupplierInvoiceAuthority(ctx,tx,"view",await new FinanceRepository(tx,ctx.organizationId).clock());}catch(error){translate(error);}
}

/** Compare immutable native invoice associations with their retained original
 * estimate. No amount, posting, payable, allocation or stock row is written. */
export const authorizeLaundryVarianceSource:VarianceSourceAuthority=async(ctx,reference,tx,access)=>{
 if(reference.provider!=="LAUNDRY")throw new VarianceWorkflowSourceError();
 try{
  const finance=new FinanceRepository(tx,ctx.organizationId),repository=new ActualLaundryInvoiceRepository(tx,ctx.organizationId);
  const expected=await expectedLaundryAssessmentInTransaction(ctx,tx,reference.id);
  const heads=await repository.activeBatch(expected.head.batchId);
  const assessments=new Map([[reference.id,expected]]);
  const associations:Array<Awaited<ReturnType<typeof readActualLaundryAssociationSnapshot>>>=[];
  const totals=new Map<string,Money>();
  const sourceChecks:CurrentAuthorityCheck[]=[];
  for(const head of heads){
   const association=await readActualLaundryAssociationSnapshot(ctx,tx,head.id,assessments.get(head.expectedInvoiceId));
   if(association.head.expectedInvoiceId!==head.expectedInvoiceId)throw new VarianceWorkflowConflictError();
   assessments.set(head.expectedInvoiceId,association.expected);
   associations.push(association);
   sourceChecks.push(...association.source.checks);
   if(head.expectedInvoiceId===reference.id){
    const total=association.value.actual.total;
    totals.set(total.currency,(totals.get(total.currency)??Money.zero(total.currency)).add(Money.of(total.amount,total.currency)));
   }
  }
  if(access==="history")sourceChecks.push({action:"view",organizationOnly:true,resource:{type:"audit_log",organizationId:ctx.organizationId,dataClass:"financial"}});
  const action=access==="ASSIGN"?"edit":access==="RESOLVE"||access==="REOPEN"?"approve":"view";
  const checkAuthority=async()=>{
   const now=await finance.clock();
   await assertSupplierInvoiceAuthority(ctx,tx,action,now);
   await recheckAccountAuthorization(ctx,tx,now,[...sourceChecks,...[...assessments.values()].flatMap(value=>[
    ...value.batch.source.checks,...value.quote.selected.checks
   ])],new VarianceWorkflowSourceError());
  };
  await checkAuthority();

  const expectedMoney={amount:expected.value.result.total!,currency:expected.value.result.currency};
  const actualMoney=[...totals.values()].map(value=>value.toJSON()).sort((a,b)=>a.currency.localeCompare(b.currency));
  let facts:VarianceFacts;
  if(actualMoney.length!==1||actualMoney[0].currency!==expectedMoney.currency)facts={kind:"UNAVAILABLE",unit:"LAUNDRY",currency:null,expected:null,actual:null,variance:null,reason:actualMoney.length?"CURRENCY_MISMATCH":heads.length?"BASELINE_CHANGED":"NO_ACTUAL",expectedMoney,actualMoney};
  else facts={kind:"MONEY",unit:"MONEY:"+expectedMoney.currency,currency:expectedMoney.currency,expected:expectedMoney.amount,actual:actualMoney[0].amount,variance:Money.of(actualMoney[0].amount,expectedMoney.currency).subtract(Money.of(expectedMoney.amount,expectedMoney.currency)).toJSON().amount,priceChangeAssociations:heads.filter(row=>row.expectedInvoiceId===reference.id).map(row=>row.id)};
  return{facts,recheck:async()=>{
   try{
    await checkAuthority();
    for(const [id,original] of assessments){
     const current=await expectedLaundryAssessmentInTransaction(ctx,tx,id);
     if(current.batch.witness!==original.batch.witness||jsonbFingerprint(current.value)!==jsonbFingerprint(original.value))throw new VarianceWorkflowConflictError();
    }
    for(const association of associations)await association.recheckOriginal();
    if(await expected.batch.repository.sequence(expected.head.batchId)!==expected.batch.sequence)throw new VarianceWorkflowConflictError();
    if(jsonbFingerprint(heads)!==jsonbFingerprint(await repository.activeBatch(expected.head.batchId)))throw new VarianceWorkflowConflictError();
    await checkAuthority();
   }catch(error){translate(error);}
  }};
 }catch(error){translate(error);}
};
