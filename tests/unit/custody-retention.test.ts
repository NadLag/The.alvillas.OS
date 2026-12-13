import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import fc from "fast-check";
import { custodyDestinationKind, financialTransferSchema, financialTransferPostings, transferKindMatches } from "@/modules/finance/domain/financial-transfer";

describe("cash retained for authorized expenses", () => {
  const collector = randomUUID();
  const bank = { code: "BANK", accountType: "ASSET_LOCATION", normalSide: "DEBIT", archivedAt: null };
  const wallet = { ...bank, accountType: "STAFF_WALLET", code: "STAFF_WALLET_"+collector.replaceAll("-","").toUpperCase(),
    teamWallet: { id: randomUUID(), personId: collector, person: { archivedAt: null } } };
  const command = { fromAccountId: randomUUID(), toAccountId: randomUUID(), idempotencyKey: randomUUID(), currency: "MAD",
    amount: "46.07", cashCollectionId: randomUUID(), kind: "CUSTODY_RETENTION", purpose: "Retain authorized shopping funds", reason: "Original receipt and linked collector wallet" };
  it("only offers a live wallet owned by the original collector", () => {
    expect(custodyDestinationKind(wallet, collector)).toBe("CUSTODY_RETENTION");
    expect(custodyDestinationKind(bank, collector)).toBe("CUSTODY_HANDOVER");
    expect(custodyDestinationKind(wallet, randomUUID())).toBeNull();
    expect(custodyDestinationKind({ ...wallet, teamWallet: null }, collector)).toBeNull();
    expect(custodyDestinationKind({ ...wallet, archivedAt: new Date() }, collector)).toBeNull();
    expect(custodyDestinationKind({ ...wallet, teamWallet: { ...wallet.teamWallet, person: { archivedAt: new Date() } } }, collector)).toBeNull();
    expect(custodyDestinationKind({ ...bank, code: "CASH_CUSTODY_OTHER" }, collector)).toBeNull();
    expect(transferKindMatches("CUSTODY_RETENTION", bank, wallet)).toBe(false);
  });
  it("keeps the receipt mandatory and separate from ordinary transfers", () => {
    expect(financialTransferSchema.safeParse({...command,cashCollectionId:undefined}).success).toBe(false);
    for (const kind of ["ADVANCE","TRANSFER","RETURN"]) expect(financialTransferSchema.safeParse({...command,kind}).success).toBe(false);
  });
  it("conserves every minor unit in the wallet and original custody without posting a cost", () => {
    fc.assert(fc.property(fc.bigInt({min:1n,max:999999999999999999n}), cents => {
      const value = (cents / 100n).toString()+"."+(cents % 100n).toString().padStart(2,"0");
      const postings = financialTransferPostings(financialTransferSchema.parse({...command, amount:value}));
      expect(postings.map(p=>[p.ledgerAccountId,p.side])).toEqual([[command.toAccountId,"DEBIT"],[command.fromAccountId,"CREDIT"]]);
      for(const p of postings) {
        expect(p.amount.toJSON()).toEqual({amount:value,currency:"MAD"});
        expect(p.bucket).toBe("CUSTODY_RETENTION");
        expect(p.dimensions).toMatchObject({custody_collection_id:command.cashCollectionId,kind:command.kind,transfer_id:command.idempotencyKey});
      }
    }));
  });
});
