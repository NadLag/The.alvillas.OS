import { randomUUID } from "node:crypto";
import type { AccountActorContext } from "@/platform/authz/session-context";
import type { CurrentAuthorityCheck } from "@/platform/authz/current-authority";
import { withTenant, type TenantTransactionRunner, type TenantTransaction } from "@/platform/db/tenant";
import { writeAuditEvent } from "@/platform/audit/audit-writer";
import { lockWalletHolders } from "@/platform/ledger/wallet-lock";
import { Money } from "@/platform/money/money";
import { createProperty, updatePropertyOwnership } from "@/modules/core/application/core-service";
import { saveSupplierPriceList } from "@/modules/finance/application/supplier-price-list";
import { recheckFinanceAuthorization } from "@/modules/finance/application/finance-access";
import { expenseFundingWalletResource, isExpenseFundingAccount } from "@/modules/finance/domain/expense";
import { FinanceRepository } from "@/modules/finance/infrastructure/finance-repository";
import { FinancialTransferRepository } from "@/modules/finance/infrastructure/financial-transfer-repository";
import { AccountingPeriodRepository } from "@/modules/finance/infrastructure/accounting-period-repository";
import { SupplierInvoiceRepository } from "@/modules/finance/infrastructure/supplier-invoice-repository";
import { previewInventoryMovementInTransaction, publishInventoryMovement } from "@/modules/inventory/application/movement-service";
import { InventoryMovementRepository } from "@/modules/inventory/infrastructure/movement-repository";
import { CutoverInputError, planCutover } from "./cutover";
import { CutoverRepository } from "./cutover-repository";

type Plan = ReturnType<typeof planCutover>;
export class CutoverAccessError extends Error {}

function requiredChecks(plan: Plan) {
  const {organizationId} = plan.manifest;
  const checks: CurrentAuthorityCheck[] = [];
  const requireGrant = (type:string,action:CurrentAuthorityCheck["action"],dataClass:"financial"|"operational"|"personal") => {
    checks.push({action,resource:{organizationId,type,dataClass},organizationOnly:true});
  };
  if (plan.villas.length) {
    requireGrant("property","create","operational");
    requireGrant("owner","view","personal");
    if (plan.villas.some(v=>v.shares.length>1)) {
      requireGrant("property","edit","operational");
      requireGrant("financial_transaction","edit","financial");
    }
  }
  if (plan.lines.length) {
    requireGrant("financial_transaction","create","financial");
    requireGrant("financial_transaction","view","financial");
    requireGrant("company_ledger","reconcile","financial");
    if (plan.lines.some(l=>l.kind==="OWNER")) requireGrant("owner_statement","view","financial");
    if (plan.lines.some(l=>l.kind==="WALLET")) requireGrant("wallet","reconcile","financial");
  }
  if (plan.inventory.length) requireGrant("inventory_movement","create","operational");
  if (plan.priceLists.length) requireGrant("supplier","view","personal");
  return checks;
}

async function openingEntries(actor: AccountActorContext, plan: Plan, tx: TenantTransaction, repository: CutoverRepository,
  mapped: Map<string,string>, checks: CurrentAuthorityCheck[], verify:(now:Date)=>Promise<void>, requestId:string) {
  const {organizationId,actorId}=actor, finance=new FinanceRepository(tx,organizationId);
  const at = new Date(plan.manifest.asOf);
  if (at > await finance.clock()) throw new CutoverInputError("manifest");
  await new AccountingPeriodRepository(tx,organizationId).lockPostingCalendar();
  await lockWalletHolders(tx,organizationId,plan.lines.filter(l=>l.kind==="WALLET").map(l=>l.party_id));
  await new FinancialTransferRepository(tx,organizationId).lockAccounts(plan.lines.map(l=>l.account_id));
  for (const control of plan.manifest.controls) {
    const currency=await new SupplierInvoiceRepository(tx,organizationId).currency(control.currency);
    if (!currency || currency.minorUnit>2) throw new CutoverInputError("openings");
    const postings=[];
    for (const line of plan.lines.filter(row=>row.currency===control.currency)) {
      const account=await finance.findLedgerAccountById(line.account_id);
      const propertyId=mapped.get(line.property_source);
      const value=Money.of(line.amount,line.currency);
      if (!account || account.archivedAt || value.amount.decimalPlaces()>currency.minorUnit ||
          (line.kind==="BANK" && (!isExpenseFundingAccount(account) || !account.code.startsWith("BANK_") || account.teamWallet)) ||
          (line.kind==="WALLET" && (!isExpenseFundingAccount(account) || account.accountType!=="STAFF_WALLET" || account.teamWallet?.personId!==line.party_id)) ||
          (line.kind==="OWNER" && (!propertyId || account.code!=="OWNER_PAYABLE" || account.accountType!=="CLAIM_OWNERSHIP" || account.normalSide!=="CREDIT")) ||
          (line.kind==="COUNTERPART" && account.accountType!=="EQUITY")) throw new CutoverInputError("openings");
      const resource={organizationId,type:"financial_transaction",dataClass:"financial" as const,propertyId,occurredAt:at,amount:value.toJSON().amount};
      checks.push({action:"view",resource:{...resource,id:account.id,financialRecordId:account.id}},{action:"create",resource});
      const wallet=expenseFundingWalletResource(organizationId,account,value.toJSON().amount,at);
      if (wallet) checks.push({action:"view",resource:wallet},{action:"reconcile",resource:wallet});
      if (propertyId) checks.push({action:"view",resource:{...resource,type:"owner_statement",ownerId:line.party_id}});
      if (await repository.hasMovements(line.account_id,line.currency,propertyId)) throw new CutoverInputError("openings");
      const dimensions={source:"OPENING_BALANCE",batch:plan.manifest.batch,source_id:line.source_id,
        ...(propertyId?{owner_id:line.party_id,property_id:propertyId}:{}),
        ...(wallet?{wallet_id:wallet.walletId,person_id:line.party_id}:{})};
      postings.push({ledgerAccountId:account.id,side:line.side,amount:value,bucket:"ADJUSTMENT",dimensions});
    }
    const reference="OPENING:"+plan.manifest.batch+":"+currency.code;
    const journal=await finance.createFinancialTransaction({occurredAt:at,createdBy:actorId,postings,
      description:plan.manifest.reason,reference,idempotencyKey:reference,recheckAuthorization:verify});
    const total=(side:string)=>journal.postings.filter(p=>p.side===side).reduce((sum,p)=>sum.add(Money.of(p.amount.toString(),p.currency)),Money.zero(currency.code));
    if (journal.postings.length!==postings.length || !total("DEBIT").equals(Money.of(control.debit,currency.code)) ||
        !total("CREDIT").equals(Money.of(control.credit,currency.code))) throw new CutoverInputError("openings");
    await writeAuditEvent(tx,{organizationId,actorId,requestId,occurredAt:await finance.clock(),action:"finance.opening_rehearsed",
      resourceType:"financial_transaction",resourceId:journal.id,reason:plan.manifest.reason,after:{digest:plan.digest,reference}});
  }
}

/** This entry point exercises real writes and deferred constraints but can never commit them. */
export async function rehearseCutover(actor: AccountActorContext, input: unknown, db: TenantTransactionRunner) {
  const plan=planCutover(input), {organizationId}=actor;
  if (plan.manifest.organizationId!==organizationId) throw new CutoverAccessError();
  const checks=requiredChecks(plan), requestId=randomUUID();
  const rollback = new Error("Cutover rehearsal complete");
  try {
    await withTenant(db,organizationId,async tx=>{
      const repository=new CutoverRepository(tx,organizationId), deps={db:repository.runner(),requestId};
      const finance=new FinanceRepository(tx,organizationId);
      const verify=(now:Date)=>recheckFinanceAuthorization(actor,tx,now,checks,new CutoverAccessError());
      await verify(await finance.clock());
      const mapped=new Map<string,string>();
      for (const villa of plan.villas) {
        for (const share of villa.shares) checks.push({action:"view",
          resource:{organizationId,type:"owner",dataClass:"personal",id:share.ownerId,ownerId:share.ownerId}});
      }
      await verify(await finance.clock());
      for (const villa of plan.villas) {
        const created=await createProperty(actor,villa.property,deps);
        const {shares}=villa;
        const final=shares.length===1 ? created : await updatePropertyOwnership(actor,{
          propertyId:created.id,reason:plan.manifest.reason,shares
        },deps);
        if (final.owners.length!==shares.length || shares.some(s=>!final.owners.some(o=>
          o.id===s.ownerId && o.shareBps===s.shareBps && o.isPrimary===s.isPrimary))) throw new CutoverInputError("ownership");
        mapped.set(villa.key,created.id);
      }
      for (const command of plan.priceLists) {
        const receipt=await saveSupplierPriceList(actor,command,deps);
        if (receipt.version!==command.expectedVersion+1) throw new CutoverInputError("prices");
      }
      const stock=new InventoryMovementRepository(tx,organizationId);
      for (const row of plan.inventory) {
        const position=()=>stock.position(row.location_id,row.item_id);
        const original=await position();
        if (original.revision!=="0" || original.quantity!=="0" || original.damaged!=="0" || original.reserved!=="0") throw new CutoverInputError("stock");
        for (const [condition,quantity] of [["USABLE",row.usable],["DAMAGED",row.damaged]] as const) {
          if (quantity==="0") continue;
          const draft={itemId:row.item_id,locationId:row.location_id,kind:"ADJUSTMENT",direction:"ADD",condition,quantity,reason:plan.manifest.reason};
          const {reviewFingerprint}=await previewInventoryMovementInTransaction(actor,tx,draft);
          await publishInventoryMovement(actor,{draft,reviewFingerprint,idempotencyKey:randomUUID()},deps);
        }
        const final=await position();
        if (final.damaged!==row.damaged || final.reserved!=="0" ||
            BigInt(final.quantity)!==BigInt(row.usable)+BigInt(row.damaged)) throw new CutoverInputError("stock");
      }
      if (plan.lines.length) await openingEntries(actor,plan,tx,repository,mapped,checks,verify,requestId);
      await repository.checkDeferredGuards();
      await verify(await finance.clock());
      throw rollback;
    },{timeout:120000});
  } catch (error) {
    if (error!==rollback) throw error;
    return {rolledBack:true as const,digest:plan.digest,properties:plan.villas.length,priceLists:plan.priceLists.length,
      inventory:plan.inventory.length,journals:plan.manifest.controls.length,postings:plan.lines.length};
  }
  throw new Error("Transaction failed to confirm rollback");
}
