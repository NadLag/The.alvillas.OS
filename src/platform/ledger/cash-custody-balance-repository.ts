import { Prisma } from "@prisma/client";
import type { TenantTransaction } from "@/platform/db/tenant";

type CashOrigin = { id: string; custodyAccountId: string; transactionId: string; currency: string };

export function readCashCustodyBalances(
  tx: TenantTransaction, organizationId: string, sources: readonly CashOrigin[], before?: Date
) {
  if (!sources.length) return Promise.resolve([]);
  const origins = sources.map(source => Prisma.sql`(${source.id}::uuid,${source.custodyAccountId}::uuid,${source.transactionId}::uuid,${source.currency}::text)`);
  return tx.$queryRaw<Array<{ id: string; amount: string }>>(Prisma.sql`
    SELECT origin.id, ledger.amount FROM (VALUES ${Prisma.join(origins)}) origin(id,account_id,journal_id,currency)
    CROSS JOIN LATERAL (
      SELECT COALESCE(sum(CASE WHEN p.side='DEBIT' THEN p.amount ELSE -p.amount END),0)::text AS amount
      FROM posting p JOIN financial_transaction journal ON (journal.organization_id,journal.id)=(p.organization_id,p.transaction_id)
      WHERE p.organization_id=${organizationId}::uuid AND p.ledger_account_id=origin.account_id AND p.currency=origin.currency
        AND journal.sealed ${before ? Prisma.sql`AND journal.occurred_at < ${before}` : Prisma.empty}
        AND (journal.id=origin.journal_id OR journal.reverses_transaction_id=origin.journal_id OR p.dimensions->>'custody_collection_id'=origin.id::text)
    ) ledger`);
}
