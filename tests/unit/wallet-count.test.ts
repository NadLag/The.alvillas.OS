import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import fc from "fast-check";
import { Money } from "@/platform/money/money";
import { walletCount,walletCountPlan,walletCorrectionTransfer } from "@/modules/finance/domain/wallet-count";
import { financialTransferPostings } from "@/modules/finance/domain/financial-transfer";
import { ReconciliationSourceError } from "@/modules/finance/domain/reconciliation";

const command={accountId:randomUUID(),currency:"MAD",review:"a".repeat(64),commandId:randomUUID(),
  actual:"0.00",reason:"Count checked with receipt",varianceAction:"Investigate the source receipt"};
const fingerprint="1".repeat(64);
const decimal=(n:bigint)=>Money.of(n.toString(),"MAD").multiply("0.01").toJSON().amount;

it("a correction moves only the exact signed difference and conserves total funds",()=>{
  fc.assert(fc.property(fc.bigInt({min:-99999999999999999n,max:99999999999999999n}),
    fc.bigInt({min:0n,max:99999999999999999n}),(start,end)=>{
      const entry={...command,actual:decimal(end)},balance=decimal(start);
      const plan=walletCountPlan(entry,balance,fingerprint,2);
      expect(plan.variance).toBe(decimal(end-start));
      const receipt={command:entry,movements:fingerprint,plan,minorUnit:2,walletId:randomUUID(),personId:randomUUID()};
      const input={accountId:command.accountId,currency:"MAD",commandId:randomUUID(),countId:randomUUID(),
        counterpartId:randomUUID(),reason:"Verified bank receipt",purpose:"Omitted location transfer"};
      if(start===end){expect(()=>walletCorrectionTransfer(input,receipt)).toThrow();return}
      const draft=walletCorrectionTransfer(input,receipt);
      const lines=financialTransferPostings(draft);
      expect(lines[0].amount.equals(lines[1].amount)).toBe(true);
      expect(lines.map(p=>p.side)).toEqual(["DEBIT","CREDIT"]);
      const final=lines.filter(p=>p.ledgerAccountId===entry.accountId).reduce((sum,p)=>
        p.side==="DEBIT"?sum.add(p.amount):sum.subtract(p.amount),Money.of(balance,"MAD"));
      expect(final.toJSON().amount).toBe(entry.actual);
    }),{numRuns:150});
});

it("keeps both zero sides as evidence and blocks transfers on an exact count",()=>{
  const plan=walletCountPlan(command,"0.00",fingerprint,2);
  expect(plan.evidence.map(e=>e.side)).toEqual(["ACTUAL","EXPECTED"]);
  expect(plan.varianceAction).toBeNull();
  expect(()=>walletCorrectionTransfer({accountId:command.accountId,countId:randomUUID(),commandId:randomUUID(),
    counterpartId:randomUUID(),currency:"MAD",purpose:"No adjustment",reason:"Balanced counting receipt"},
    {command,plan,movements:fingerprint,minorUnit:2,walletId:randomUUID(),personId:randomUUID()})).toThrow();
});
it("requires follow-up on a mismatch and honors the actual currency precision",()=>{
  expect(()=>walletCountPlan({...command,varianceAction:undefined},"0.01",fingerprint,2)).toThrow(ReconciliationSourceError);
  expect(()=>walletCountPlan({...command,actual:"0.01"},"0.00",fingerprint,0)).toThrow(ReconciliationSourceError);
});
it.each(["-1","0.001","1e5","00","0,50","99999999999999999"])("rejects an invalid counted amount %s",actual=>{
  expect(walletCount.safeParse({...command,actual}).success).toBe(false);
});
it("refuses caller-supplied balances and posting instructions",()=>{
  expect(walletCount.safeParse({...command,expected:"1.00",postings:[]}).success).toBe(false);
});
