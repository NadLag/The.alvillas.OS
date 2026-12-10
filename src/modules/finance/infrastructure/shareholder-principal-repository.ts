import type { Prisma } from "@prisma/client";
import type { TenantTransaction } from "@/platform/db/tenant";
import { shareholderPrincipalAccountType, shareholderPrincipalBucket } from "@/platform/ledger/business-personal-transfer-policy";
import { Money } from "@/platform/money/money";
import { ShareholderPrincipalConflict } from "../domain/shareholder-principal";

export class ShareholderPrincipalRepository {
  constructor(private readonly tx: TenantTransaction, private readonly organizationId: string) {}

  accountCodes(bankCode: string, liabilityCode: string) {
    return this.tx.ledgerAccount.findMany({
      where: { organizationId: this.organizationId, archivedAt: null, OR: [
        { code: bankCode, accountType: "ASSET_LOCATION", normalSide: "DEBIT", teamWallet: null },
        { code: liabilityCode, accountType: shareholderPrincipalAccountType, normalSide: "CREDIT" }
      ] },
      select: { id: true, code: true }
    });
  }

  bankLine(id: string) {
    return this.tx.bankStatementLine.findUnique({
      where: { organizationId_id: { organizationId: this.organizationId, id } },
      select: { id: true, ledgerAccountId: true, postedOn: true, amount: true, currency: true, bankIdentityHash: true, factHash: true,
        originalImport: { select: { admission: { select: { actorId: true, fileSha256: true } } } } }
    });
  }

  agreement(id: string, shareholderId: string) {
    return this.tx.document.findFirst({
      where: { organizationId: this.organizationId, id, sourceKind: "PERSON", personId: shareholderId, archivedAt: null,
        privacy: { hasEvery: ["sensitive", "financial"] }, versions: { some: {} } },
      select: { id: true, revision: true, versions: { take: 1, orderBy: { number: "desc" }, select: { id: true, cipherSha256: true } } }
    });
  }

  async lockAgreement(id: string) {
    await this.tx.$queryRaw`SELECT id FROM document WHERE organization_id=${this.organizationId}::uuid AND id=${id}::uuid FOR SHARE`;
  }

  bankLines(accountId: string, bankIdentityHash: string, actorId: string, effectiveFrom: string, through: string) {
    return this.tx.$queryRaw<{ id: string; externalId: string | null; postedOn: Date; amount: Prisma.Decimal }[]>`
      SELECT l.id, l.external_id AS "externalId", l.posted_on AS "postedOn", l.amount
      FROM bank_statement_line l
      JOIN bank_statement_import imported ON (imported.organization_id, imported.id) = (l.organization_id, l.original_import_id)
      JOIN bank_statement_admission admission ON (admission.organization_id, admission.id) = (imported.organization_id, imported.admission_id)
      WHERE l.organization_id = ${this.organizationId}::uuid AND l.ledger_account_id = ${accountId}::uuid
        AND l.currency = 'MAD' AND l.bank_identity_hash = ${bankIdentityHash} AND l.amount <> 0
        AND l.posted_on BETWEEN ${effectiveFrom}::date AND ${through}::date
        AND admission.actor_id <> ${actorId}::uuid
        AND app_bank_statement_line_is_current(l.organization_id, l.id)
        AND NOT EXISTS (
          SELECT 1 FROM financial_transaction journal WHERE journal.organization_id = l.organization_id
            AND journal.idempotency_key = 'shareholder-principal:' || l.id::text
        )
        AND NOT EXISTS (
          SELECT 1 FROM bank_reconciliation_entry entry
          WHERE entry.organization_id = l.organization_id AND entry.ledger_account_id = l.ledger_account_id AND entry.action = 'MATCH'
            AND (EXISTS (SELECT 1 FROM bank_reconciliation_allocation a WHERE a.organization_id = entry.organization_id
                  AND a.entry_id = entry.id AND a.line_id = l.id)
              OR EXISTS (SELECT 1 FROM bank_reconciliation_evidence e WHERE e.organization_id = entry.organization_id
                  AND e.entry_id = entry.id AND e.line_id = l.id))
            AND NOT EXISTS (SELECT 1 FROM bank_reconciliation_entry released WHERE released.organization_id = entry.organization_id
                AND released.previous_entry_id = entry.id)
        )
      ORDER BY l.posted_on DESC, l.id DESC LIMIT 50`;
  }

  originalJournals(liabilityId: string) {
    return this.tx.posting.findMany({ where: { organizationId: this.organizationId, ledgerAccountId: liabilityId, bucket: shareholderPrincipalBucket,
      transaction: { sealed: true, reversesTransactionId: null, reversedByTransactions: { none: {} } } }, orderBy: { id: "desc" }, take: 50,
      select: { dimensions: true, amount: true, side: true, transaction: { select: { occurredAt: true } } } });
  }

  journal(idempotencyKey: string) {
    return this.tx.financialTransaction.findFirst({ where: { organizationId: this.organizationId, idempotencyKey, sealed: true },
      select: { id: true, createdBy: true, reversesTransactionId: true, occurredAt: true,
        reversedByTransactions: { take: 1, select: { id: true } },
        postings: { select: { id: true, ledgerAccountId: true, side: true, currency: true, amount: true, bucket: true, dimensions: true } } }
    });
  }

  approval(transactionId: string) {
    return this.tx.auditLog.findFirst({ where: { organizationId: this.organizationId, resourceId: transactionId,
      resourceType: "financial_transaction", action: "finance.shareholder_principal.approved" }, select: { actorId: true, after: true } });
  }

  async currentBankLine(id: string) {
    const [row] = await this.tx.$queryRaw<{ current: boolean }[]>`
      SELECT app_bank_statement_line_is_current(${this.organizationId}::uuid, ${id}::uuid) AS current`;
    return row?.current === true;
  }

  async sealJournal() {
    await this.tx.$executeRaw`SET CONSTRAINTS financial_transaction_finish_write IMMEDIATE`;
  }

  async availablePrincipal(accountId: string, shareholderId: string, occurredAt: Date) {
    // The service holds the shareholder and ledger-account locks through this query and the sealed posting.
    // A backdated debit must leave sufficient principal at its own date and after every later movement.
    const [state] = await this.tx.$queryRaw<{ available: Prisma.Decimal; inconsistent: boolean }[]>`
      WITH principal AS (
        SELECT t.id, p.id AS posting_id, t.occurred_at, p.currency, p.bucket, p.dimensions,
          SUM(CASE WHEN p.side='CREDIT' THEN p.amount ELSE -p.amount END) OVER (
            ORDER BY t.occurred_at, t.id, p.id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS balance
        FROM posting p JOIN financial_transaction t ON (p.organization_id,p.transaction_id)=(t.organization_id,t.id)
        WHERE p.organization_id=${this.organizationId}::uuid AND p.ledger_account_id=${accountId}::uuid AND t.sealed
      )
      SELECT LEAST(
        COALESCE((SELECT balance FROM principal WHERE occurred_at<=${occurredAt} ORDER BY occurred_at DESC,id DESC,posting_id DESC LIMIT 1),0),
        COALESCE((SELECT MIN(balance) FROM principal WHERE occurred_at>${occurredAt}),'Infinity'::numeric)
      ) AS available,
      (EXISTS(SELECT 1 FROM principal WHERE bucket IS DISTINCT FROM ${shareholderPrincipalBucket} OR currency<>'MAD'
        OR dimensions->>'shareholder_person_id' IS DISTINCT FROM ${shareholderId}) OR EXISTS (
          SELECT 1 FROM posting other JOIN ledger_account account ON (other.organization_id,other.ledger_account_id)=(account.organization_id,account.id)
          JOIN financial_transaction journal ON (other.organization_id,other.transaction_id)=(journal.organization_id,journal.id)
          WHERE other.organization_id=${this.organizationId}::uuid AND other.ledger_account_id<>${accountId}::uuid
            AND account.account_type=${shareholderPrincipalAccountType} AND journal.sealed AND other.bucket=${shareholderPrincipalBucket}
            AND other.dimensions->>'shareholder_person_id'=${shareholderId}
      )) AS inconsistent`;
    if (!state || state.inconsistent) throw new ShareholderPrincipalConflict();
    return Money.of(state.available.toFixed(2), "MAD");
  }
}
