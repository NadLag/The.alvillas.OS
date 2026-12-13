import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { writeAuditEvent } from "@/platform/audit/audit-writer";
import { authorizeUnconditionalSource } from "@/platform/authz/organization-authority";
import { present,catalogFieldPolicy } from "@/platform/authz/present";
import type { CurrentAuthorityCheck } from "@/platform/authz/current-authority";
import { prisma } from "@/platform/db/client";
import { withTenant,type TenantTransaction,type TenantTransactionRunner } from "@/platform/db/tenant";
import { commandFingerprint,jsonbFingerprint } from "@/platform/http/command-fingerprint";
import { lockWalletHolders } from "@/platform/ledger/wallet-lock";
import { Money } from "@/platform/money/money";
import { expenseFundingWalletResource,isExpenseFundingAccount } from "../domain/expense";
import { walletCount,walletQuery,walletReceipt,walletCountAction,walletCountPlan,walletCorrection,
  walletCorrectionAction,walletCorrectionReceipt,walletCorrectionTransfer } from "../domain/wallet-count";
import { FinanceRepository } from "../infrastructure/finance-repository";
import { FinancialTransferRepository } from "../infrastructure/financial-transfer-repository";
import { WalletCountRepository } from "../infrastructure/wallet-count-repository";
import { type FinanceActorContext,recheckFinanceAuthorization } from "./finance-access";
import { postFinancialTransfer } from "./financial-transfer-service";

type Deps={db?:TenantTransactionRunner;requestId?:string};
type Scope=z.infer<typeof walletQuery>;
type Count=z.infer<typeof walletCount>;
type Correction=z.infer<typeof walletCorrection>;
export class WalletCountAccessError extends Error {}
export class WalletCountConflictError extends Error {}

async function source(ctx:FinanceActorContext,tx:TenantTransaction,query:Scope,command?:Count|Correction) {
  const {organizationId}=ctx,{accountId,currency}=query;
  const finance=new FinanceRepository(tx,organizationId),repo=new WalletCountRepository(tx,organizationId);
  const transfers=new FinancialTransferRepository(tx,organizationId);
  const hint=await finance.findLedgerAccountById(accountId);
  if(!hint?.teamWallet || !isExpenseFundingAccount(hint)) throw new WalletCountAccessError();
  const wallet=expenseFundingWalletResource(organizationId,hint,"0");
  if(!wallet)throw new WalletCountAccessError();
  const financial={type:"financial_transaction",organizationId,id:accountId,financialRecordId:accountId,dataClass:"financial" as const};
  const checks:CurrentAuthorityCheck[]=[
    {action:"view",resource:financial,unconditional:true},
    {action:"view",resource:wallet,unconditional:true},
    {action:"reconcile",resource:wallet,unconditional:true}
  ];
  const verify=async()=>{
    const now=await finance.clock();
    await recheckFinanceAuthorization(ctx,tx,now,checks,new WalletCountAccessError());
    return now;
  };
  await verify();
  if(command) {
    const correction="counterpartId" in command;
    await repo.lockCommand(command.commandId);
    if(correction)await transfers.lock(command.commandId);
    await lockWalletHolders(tx,organizationId,[hint.teamWallet.personId]);
    await transfers.lockAccounts(correction?[accountId,command.counterpartId]:[accountId]);
    if(correction)checks.push({action:"approve",resource:wallet,unconditional:true});
    await verify();
  }
  const account=await finance.findLedgerAccountById(accountId);
  if(!account?.teamWallet || account.teamWallet.id!==hint.teamWallet.id || account.teamWallet.personId!==hint.teamWallet.personId ||
    account.accountType!=="STAFF_WALLET" || !isExpenseFundingAccount(account))throw new WalletCountAccessError();
  const unit=await transfers.currency(currency);
  if(!unit || unit.minorUnit>2)throw new WalletCountConflictError();
  const movement=await repo.movements(accountId,currency);
  if(!movement.valid)throw new WalletCountConflictError();
  const [last]=await repo.history(accountId,currency,undefined,1);
  const latest=last?.id??null;
  const {id:walletId,personId}=account.teamWallet;
  const review=commandFingerprint({organizationId,accountId,walletId,personId,currency,latest,movements:movement.fingerprint,minorUnit:unit.minorUnit});
  return {account,wallet,walletId,personId,minorUnit:unit.minorUnit,last,latest,review,movement,verify,repo,finance};
}

type Source=Awaited<ReturnType<typeof source>>;
function checkedReceipt(s:Source,row:NonNullable<Source["last"]>,currency:string) {
  const receipt=walletReceipt.parse(row.after);
  const {command,plan}=receipt;
  if(!row.actorId || row.reason!==command.reason || row.resourceId!==command.accountId || command.accountId!==s.account.id ||
     command.currency!==currency || receipt.personId!==s.personId || receipt.walletId!==s.walletId ||
     jsonbFingerprint(plan)!==jsonbFingerprint(walletCountPlan(command,plan.expected,receipt.movements,receipt.minorUnit)))
    throw new WalletCountConflictError();
  return receipt;
}

export function recordWalletCount(ctx:FinanceActorContext,raw:unknown,deps:Deps={}) {
  const command=walletCount.parse(raw);
  return withTenant(deps.db??prisma,ctx.organizationId,async tx=>{
    const {organizationId,actorId}=ctx;
    const s=await source(ctx,tx,command,command);
    const old=await s.repo.replay(command.accountId,command.commandId);
    if(old){
      if(old.actorId!==actorId || old.action!==walletCountAction ||
        jsonbFingerprint(checkedReceipt(s,old,command.currency).command)!==jsonbFingerprint(command))throw new WalletCountConflictError();
      await s.verify();
      return {id:old.id,idempotent:true};
    }
    if(command.review!==s.review)throw new WalletCountConflictError();
    const plan=walletCountPlan(command,s.movement.balance,s.movement.fingerprint,s.minorUnit);
    const after=walletReceipt.parse({command,walletId:s.walletId,personId:s.personId,minorUnit:s.minorUnit,movements:s.movement.fingerprint,plan});
    await writeAuditEvent(tx,{organizationId,actorId,action:walletCountAction,resourceType:"ledger_account",resourceId:command.accountId,
      reason:command.reason,requestId:deps.requestId??randomUUID(),occurredAt:await s.verify(),after});
    const result=await s.repo.replay(command.accountId,command.commandId);
    if(!result || jsonbFingerprint(result.after)!==jsonbFingerprint(after))throw new WalletCountConflictError();
    await s.verify();
    return {id:result.id,idempotent:false};
  });
}

/** A documented missing location transfer may explain a variance. No general shortfall write-off is inferred. */
export function correctWalletCount(ctx:FinanceActorContext,raw:unknown,deps:Deps={}) {
  const command=walletCorrection.parse(raw),{accountId,currency,commandId,countId,counterpartId}=command;
  const {organizationId,actorId}=ctx;
  return withTenant(deps.db??prisma,organizationId,async tx=>{
    if(counterpartId===accountId)throw new WalletCountConflictError();
    const s=await source(ctx,tx,command,command);
    const reviewer=await s.repo.person(actorId);
    if(!reviewer || ctx.authContext.personId!==reviewer || reviewer===s.personId)throw new WalletCountAccessError();
    const other=await s.finance.findLedgerAccountById(counterpartId);
    if(!other || !isExpenseFundingAccount(other) || other.teamWallet || other.accountType==="STAFF_WALLET")throw new WalletCountAccessError();
    const prior=await s.repo.replay(accountId,commandId);
    const requestId=deps.requestId??randomUUID();
    if(prior) {
      if(prior.action!==walletCorrectionAction || prior.actorId!==actorId)throw new WalletCountConflictError();
      const saved=walletCorrectionReceipt.parse(prior.after);
      if(jsonbFingerprint(saved.command)!==jsonbFingerprint(command))throw new WalletCountConflictError();
      const original=await s.repo.count(accountId,countId);
      if(!original || original.actorId===actorId)throw new WalletCountConflictError();
      const draft=walletCorrectionTransfer(command,checkedReceipt(s,original,currency));
      // The canonical transfer checks current access to both accounts even for a lost response.
      const replay=await postFinancialTransfer(ctx,draft,{db:s.repo.runner(),requestId});
      if(!replay.idempotent || replay.id!==saved.transactionId)throw new WalletCountConflictError();
      await s.verify();
      return replay;
    }
    if(!s.last || s.latest!==countId || (await s.repo.corrections(accountId,[countId])).length)throw new WalletCountConflictError();
    const recorder=await s.repo.person(s.last.actorId);
    if(!recorder || recorder===reviewer || s.last.actorId===actorId)throw new WalletCountAccessError();
    const receipt=checkedReceipt(s,s.last,currency);
    if(receipt.movements!==s.movement.fingerprint || receipt.minorUnit!==s.minorUnit ||
      Money.of(receipt.plan.variance,currency).amount.isZero() ||
      !Money.of(receipt.plan.expected,currency).equals(Money.of(s.movement.balance,currency)))throw new WalletCountConflictError();
    const draft=walletCorrectionTransfer(command,receipt);
    const result=await postFinancialTransfer(ctx,draft,{db:s.repo.runner(),requestId});
    if(result.idempotent)throw new WalletCountConflictError();
    await s.repo.sealTransfer();
    const final=await s.repo.movements(accountId,currency);
    if(!final.valid || !Money.of(final.balance,currency).equals(Money.of(receipt.plan.actual,currency)))throw new WalletCountConflictError();
    await writeAuditEvent(tx,{organizationId,actorId,action:walletCorrectionAction,resourceType:"ledger_account",resourceId:accountId,
      reason:command.reason,requestId,occurredAt:await s.verify(),after:{command,transactionId:result.id}});
    await s.verify();
    return result;
  });
}

export function getWalletCounts(ctx:FinanceActorContext,raw:unknown,deps:Deps={}) {
  const query=walletQuery.parse(raw),{accountId,currency,after}=query;
  return withTenant(deps.db??prisma,ctx.organizationId,async tx=>{
    const s=await source(ctx,tx,query);
    const history=await s.repo.history(accountId,currency,after);
    const rows=history.slice(0,20);
    const adjustments=rows.length?await s.repo.corrections(accountId,rows.map(r=>r.id)):[];
    const links=adjustments.map(row=>({...walletCorrectionReceipt.parse(row.after),actorId:row.actorId}));
    const journals=links.length?await s.repo.transactions(links.map(row=>row.transactionId)):[];
    const now=await s.verify();
    const canApprove=authorizeUnconditionalSource(ctx.authContext,"approve",s.wallet,now) &&
      ctx.authContext.personId && ctx.authContext.personId!==s.personId;
    const movements=rows.map(row=>{
      const receipt=checkedReceipt(s,row,currency),{plan}=receipt;
      const linked=links.filter(link=>link.command.countId===row.id);
      const link=linked[0],journal=link&&journals.find(j=>j.id===link.transactionId);
      if(linked.length>1 || (link&&(!journal?.sealed || journal.createdBy!==link.actorId ||
        journal.reference!=="TRANSFER:"+link.command.commandId || link.command.accountId!==accountId ||
        link.command.currency!==currency || row.actorId===link.actorId)))throw new WalletCountConflictError();
      const status:"reversed"|"corrected"|"matched"|"changed"|"open"=journal?(journal.reversedByTransactions.length?"reversed":"corrected"):
        Money.of(plan.variance,currency).amount.isZero()?"matched":
        (row.id!==s.latest || receipt.movements!==s.movement.fingerprint || receipt.minorUnit!==s.minorUnit)?"changed":"open";
      return {id:row.id,at:row.occurredAt.toISOString(),status,expected:plan.expected,actual:plan.actual,
        variance:plan.variance,reason:plan.reason,varianceAction:plan.varianceAction,
        mayCorrect:Boolean(status==="open" && canApprove && row.actorId!==ctx.actorId)} as const;
    });
    const data={balances:{amount:Money.of(s.movement.balance,currency).toJSON().amount,currency},movements};
    const visible=present({...ctx.authContext,visibleDataClasses:new Set()},"view",{...s.wallet,data},
      catalogFieldPolicy<typeof data>("wallet"),now);
    if(!Array.isArray(visible.movements) || !visible.balances || typeof visible.balances!=="object")throw new WalletCountAccessError();
    return {accountId,name:s.account.name,review:s.review,balance:visible.balances.amount,currency,
      rows:visible.movements,next:history.length>20?rows.at(-1)?.id:undefined};
  },{isolationLevel:"RepeatableRead"});
}

export async function walletCountWorkspace(ctx:FinanceActorContext,raw:unknown,deps:Deps={}) {
  const input=walletQuery.partial({currency:true}).parse(raw);
  const choices=await withTenant(deps.db??prisma,ctx.organizationId,async tx=>{
    const repo=new FinancialTransferRepository(tx,ctx.organizationId);
    const financial={type:"financial_transaction",organizationId:ctx.organizationId,dataClass:"financial" as const};
    await recheckFinanceAuthorization(ctx,tx,await new FinanceRepository(tx,ctx.organizationId).clock(),
      [{resource:financial,action:"view",organizationOnly:true}],new WalletCountAccessError());
    return repo.currencyChoices();
  });
  const report=await getWalletCounts(ctx,{...input,currency:input.currency??choices.baseCurrency},deps);
  return {...report,currencies:choices.currencies.map(c=>c.code)};
}
