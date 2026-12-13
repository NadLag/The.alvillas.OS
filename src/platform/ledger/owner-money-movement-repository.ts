import { Prisma } from "@prisma/client";
import type { TenantTransaction } from "@/platform/db/tenant";
import { latestDirectPayoutEvidence } from "./direct-payout-repository";

export type OwnerMoneyRail = "BOOKING_RECEIPT" | "APPLIED_GUEST_PAYMENT" | "SERVICE_CASH" | "ALVILLAS_PAYOUT" | "DIRECT_PLATFORM" | "PLATFORM_PENDING";
export type OwnerMoneyLocation = "BANK" | "CASH" | "FIELD_CASH" | "WALLET" | "CHANNEL_CLEARING" | "OTHER";
type Row = { id: string; reference: string; occurredAt: Date; amount: string; rail: OwnerMoneyRail;
  reversal: boolean; location: OwnerMoneyLocation | null; reservationReference: string | null; serviceTitle: unknown };
type RailTotal = { rail: OwnerMoneyRail; amount: string };
type PageResult = (Row | { id: null }) & { totals: RailTotal[] };
type CashSource = { id: string; custodyAccountId: string; transactionId: string; currency: string; amount: string };

export class OwnerMoneyMovementRepository {
  constructor(private readonly tx: TenantTransaction, private readonly organizationId: string) {}

  async movementPage(input: { ownerId: string; propertyId: string; currency: string; periodStart: Date; periodEnd: Date },
    page: { offset: bigint; size: number }) {
    const result = await this.tx.$queryRaw<PageResult[]>(Prisma.sql`
      WITH owner_posting AS (
        SELECT p.id, p.side, p.amount, p.bucket, p.dimensions, journal.reference,
          journal.occurred_at, journal.reverses_transaction_id IS NOT NULL AS reversal,
          coalesce(journal.reverses_transaction_id, journal.id) AS original_id
        FROM posting p
        JOIN ledger_account account ON account.organization_id=p.organization_id AND account.id=p.ledger_account_id
        JOIN financial_transaction journal ON journal.organization_id=p.organization_id AND journal.id=p.transaction_id AND journal.sealed
        WHERE p.organization_id=${this.organizationId}::uuid AND p.currency=${input.currency}
          AND account.code='OWNER_PAYABLE' AND account.account_type='CLAIM_OWNERSHIP' AND account.normal_side='CREDIT'
          AND p.dimensions @> jsonb_build_object('owner_id', ${input.ownerId}::text, 'property_id', ${input.propertyId}::text)
          AND journal.occurred_at>=${input.periodStart} AND journal.occurred_at<${input.periodEnd}
          AND p.bucket IN ('OWNER_REVENUE','OWNER_SERVICES','PAYOUT')
      ), classified AS (
        SELECT p.*, CASE
          WHEN p.bucket='PAYOUT' AND p.dimensions->>'source'='OWNER_PAYOUT' THEN (
            SELECT CASE WHEN account.code !~ '^OTA_CLEARING($|_)' THEN 'ALVILLAS_PAYOUT'
              WHEN EXISTS (
                SELECT 1 FROM owner_payout paid
                CROSS JOIN LATERAL (${latestDirectPayoutEvidence(this.organizationId, Prisma.sql`paid.transaction_id`)}) proof
                WHERE paid.organization_id=peer.organization_id AND paid.transaction_id=p.original_id
                  AND paid.id::text=p.dimensions->>'payout_id' AND paid.owner_id=${input.ownerId}::uuid
                  AND paid.property_id=${input.propertyId}::uuid AND paid.reservation_id::text=p.dimensions->>'reservation_id'
                  AND paid.funding_account_id=account.id AND paid.currency=peer.currency AND paid.amount=peer.amount
                  AND paid.policy_snapshot#>>'{payout,cadence}'='OTA_SPLIT_EXPECTED_SETTLEMENT'
                  AND proof.current AND proof.after->>'state'='VERIFIED' AND proof.after->>'payoutId'=paid.id::text
                  AND proof.after->>'methodSnapshotHash'=paid.method_snapshot_hash
              ) THEN 'DIRECT_PLATFORM' ELSE 'PLATFORM_PENDING' END
            FROM posting peer JOIN ledger_account account ON account.organization_id=peer.organization_id AND account.id=peer.ledger_account_id
            WHERE peer.organization_id=${this.organizationId}::uuid AND peer.transaction_id=p.original_id
              AND peer.bucket='PAYOUT_PAYMENT' AND peer.side='CREDIT' AND account.account_type='ASSET_LOCATION'
              AND peer.currency=${input.currency} AND peer.amount=p.amount
              AND peer.dimensions->>'payout_id'=p.dimensions->>'payout_id'
              AND peer.dimensions->>'owner_id'=p.dimensions->>'owner_id'
              AND peer.dimensions->>'property_id'=p.dimensions->>'property_id'
          )
          WHEN p.bucket='OWNER_REVENUE' AND p.dimensions->>'posting_kind'='owner_accommodation_revenue' AND EXISTS (
            SELECT 1 FROM posting peer JOIN ledger_account account ON account.organization_id=peer.organization_id AND account.id=peer.ledger_account_id
            WHERE peer.organization_id=${this.organizationId}::uuid AND peer.transaction_id=p.original_id
              AND peer.dimensions->>'posting_kind'='accommodation_revenue_received' AND peer.side='DEBIT'
              AND peer.currency=${input.currency} AND account.account_type='ASSET_LOCATION'
          ) THEN 'BOOKING_RECEIPT'
          WHEN p.bucket='OWNER_REVENUE' AND p.dimensions->>'application_source'='ORIGINAL_GUEST_PREPAYMENT' AND EXISTS (
            SELECT 1 FROM guest_payment_receipt receipt
            JOIN guest_payment_receipt_owner attributed ON attributed.organization_id=receipt.organization_id AND attributed.receipt_id=receipt.id
            JOIN financial_transaction receipt_journal ON receipt_journal.organization_id=receipt.organization_id
              AND receipt_journal.id=receipt.transaction_id AND receipt_journal.sealed
            WHERE receipt.organization_id=${this.organizationId}::uuid AND receipt.transaction_id::text=p.dimensions->>'original_transaction_id'
              AND receipt.property_id=${input.propertyId}::uuid AND receipt.currency=${input.currency}
              AND attributed.owner_id=${input.ownerId}::uuid
          ) THEN 'APPLIED_GUEST_PAYMENT'
          WHEN p.bucket='OWNER_SERVICES' AND p.dimensions->>'source'='SERVICE_ALLOCATION' AND EXISTS (
            SELECT 1 FROM service_allocation_posting allocation
            JOIN service_financial_source source ON source.organization_id=allocation.organization_id AND source.id=allocation.source_id
            JOIN cash_collection receipt ON receipt.organization_id=source.organization_id AND receipt.id=source.cash_collection_id
            JOIN financial_transaction receipt_journal ON receipt_journal.organization_id=receipt.organization_id
              AND receipt_journal.id=receipt.transaction_id AND receipt_journal.sealed
            WHERE allocation.organization_id=${this.organizationId}::uuid AND allocation.transaction_id=p.original_id
              AND receipt.property_id=${input.propertyId}::uuid AND receipt.currency=${input.currency}
          ) THEN 'SERVICE_CASH'
        END AS rail FROM owner_posting p
      ), eligible AS (
        SELECT line.*, CASE WHEN (line.bucket='PAYOUT' AND line.side='DEBIT') OR
          (line.bucket<>'PAYOUT' AND line.side='CREDIT') THEN line.amount ELSE -line.amount END AS signed_amount
        FROM classified line WHERE line.rail IS NOT NULL
      ), rail_total AS (
        SELECT rail, sum(signed_amount)::text AS amount, max(occurred_at) AS latest
        FROM eligible GROUP BY rail
      ), totals AS (
        SELECT coalesce(jsonb_agg(jsonb_build_object('rail',rail,'amount',amount) ORDER BY latest DESC,rail),'[]'::jsonb) AS rails
        FROM rail_total
      ), visible AS (
        SELECT * FROM eligible ORDER BY occurred_at DESC,id DESC OFFSET ${page.offset} LIMIT ${page.size + 1}
      )
      SELECT line.id,line.reference,line.occurred_at AS "occurredAt",line.signed_amount::text AS amount,line.rail,line.reversal,physical.location,
        reservation.reference AS "reservationReference", service_order.title_translations AS "serviceTitle", totals.rails AS totals
      FROM totals LEFT JOIN visible line ON true
      LEFT JOIN guest_payment_receipt guest_receipt ON line.rail='APPLIED_GUEST_PAYMENT'
        AND guest_receipt.organization_id=${this.organizationId}::uuid AND guest_receipt.property_id=${input.propertyId}::uuid
        AND guest_receipt.currency=${input.currency} AND guest_receipt.transaction_id::text=line.dimensions->>'original_transaction_id'
      LEFT JOIN service_allocation_posting allocation ON line.rail='SERVICE_CASH'
        AND allocation.organization_id=${this.organizationId}::uuid AND allocation.transaction_id=line.original_id
      LEFT JOIN service_financial_source service_source ON (service_source.organization_id,service_source.id)=(allocation.organization_id,allocation.source_id)
      LEFT JOIN cash_collection service_receipt ON (service_receipt.organization_id,service_receipt.id)=(service_source.organization_id,service_source.cash_collection_id)
        AND service_receipt.property_id=${input.propertyId}::uuid AND service_receipt.currency=${input.currency}
      LEFT JOIN reservation ON reservation.organization_id=${this.organizationId}::uuid AND reservation.property_id=${input.propertyId}::uuid
        AND reservation.id=CASE
          WHEN line.rail='BOOKING_RECEIPT' AND line.dimensions->>'reservation_id' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
            AND EXISTS (
              SELECT 1 FROM posting peer JOIN ledger_account account ON (account.organization_id,account.id)=(peer.organization_id,peer.ledger_account_id)
              WHERE peer.organization_id=${this.organizationId}::uuid AND peer.transaction_id=line.original_id
                AND peer.side='DEBIT' AND peer.currency=${input.currency} AND account.account_type='ASSET_LOCATION'
                AND peer.dimensions @> jsonb_build_object('posting_kind','accommodation_revenue_received','property_id',${input.propertyId}::text,
                  'reservation_id',line.dimensions->>'reservation_id')
            )
            THEN (line.dimensions->>'reservation_id')::uuid
          WHEN line.rail='APPLIED_GUEST_PAYMENT' THEN guest_receipt.reservation_id
          WHEN line.rail='SERVICE_CASH' THEN service_receipt.reservation_id END
      LEFT JOIN service_order ON (service_order.organization_id,service_order.task_id)=(service_receipt.organization_id,service_receipt.task_id)
        AND service_order.property_id=service_receipt.property_id AND service_order.reservation_id=reservation.id
      LEFT JOIN LATERAL (
        SELECT CASE
          WHEN account.code ~ '^CASH_CUSTODY_' THEN 'FIELD_CASH'
          WHEN account.account_type='STAFF_WALLET' THEN 'WALLET'
          WHEN account.code ~ '^OTA_CLEARING($|_)' THEN 'CHANNEL_CLEARING'
          WHEN account.code ~ '^BANK($|_)' THEN 'BANK'
          WHEN account.code ~ '^CASH($|_)' THEN 'CASH'
          ELSE 'OTHER'
        END AS location
        FROM ledger_account account
        WHERE account.organization_id=${this.organizationId}::uuid AND account.normal_side='DEBIT'
          AND account.account_type IN ('ASSET_LOCATION','STAFF_WALLET') AND account.id = (
            SELECT CASE WHEN count(DISTINCT location.id)=1 THEN (array_agg(DISTINCT location.id))[1] END
            FROM (
              SELECT peer.ledger_account_id AS id FROM posting peer
              WHERE peer.organization_id=${this.organizationId}::uuid AND peer.transaction_id=line.original_id AND peer.currency=${input.currency}
                AND peer.dimensions->>'property_id'=${input.propertyId}::text AND (
                  (line.rail='BOOKING_RECEIPT' AND peer.side='DEBIT' AND peer.dimensions->>'posting_kind'='accommodation_revenue_received'
                    AND peer.dimensions->>'reservation_id'=line.dimensions->>'reservation_id') OR
                  (line.bucket='PAYOUT' AND peer.side='CREDIT' AND peer.bucket='PAYOUT_PAYMENT' AND peer.amount=line.amount
                    AND peer.dimensions->>'payout_id'=line.dimensions->>'payout_id' AND peer.dimensions->>'owner_id'=${input.ownerId}::text)
                )
              UNION ALL
              SELECT receipt.account_id FROM guest_payment_receipt receipt
              JOIN guest_payment_receipt_owner own ON (own.organization_id,own.receipt_id)=(receipt.organization_id,receipt.id)
              JOIN financial_transaction journal ON (journal.organization_id,journal.id)=(receipt.organization_id,receipt.transaction_id) AND journal.sealed
              WHERE line.rail='APPLIED_GUEST_PAYMENT' AND receipt.organization_id=${this.organizationId}::uuid
                AND receipt.property_id=${input.propertyId}::uuid AND receipt.currency=${input.currency} AND own.owner_id=${input.ownerId}::uuid
                AND receipt.transaction_id::text=line.dimensions->>'original_transaction_id'
              UNION ALL
              SELECT receipt.custody_account_id FROM service_allocation_posting allocation
              JOIN service_financial_source source ON (source.organization_id,source.id)=(allocation.organization_id,allocation.source_id)
              JOIN cash_collection receipt ON (receipt.organization_id,receipt.id)=(source.organization_id,source.cash_collection_id)
              JOIN financial_transaction journal ON (journal.organization_id,journal.id)=(receipt.organization_id,receipt.transaction_id) AND journal.sealed
              WHERE line.rail='SERVICE_CASH' AND allocation.organization_id=${this.organizationId}::uuid AND allocation.transaction_id=line.original_id
                AND receipt.property_id=${input.propertyId}::uuid AND receipt.currency=${input.currency}
            ) location
          )
      ) physical ON true
      ORDER BY line.occurred_at DESC,line.id DESC`);
    const rows = result.flatMap(row => {
      if (row.id === null) return [];
      const { id, reference, occurredAt, amount, rail, reversal, location, reservationReference, serviceTitle } = row;
      return [{ id, reference, occurredAt, amount, rail, reversal, location, reservationReference, serviceTitle }];
    });
    return { rows: rows.slice(0, page.size), more: rows.length > page.size, totals: result[0]?.totals ?? [] };
  }

  attributedCashSources(input: { ownerId: string; propertyId: string; currency: string; periodEnd: Date }) {
    return this.tx.$queryRaw<CashSource[]>(Prisma.sql`
      WITH claims AS (
        SELECT p.transaction_id,p.bucket,p.amount,p.dimensions
        FROM posting p
        JOIN ledger_account account ON (account.organization_id,account.id)=(p.organization_id,p.ledger_account_id)
        JOIN financial_transaction journal ON (journal.organization_id,journal.id)=(p.organization_id,p.transaction_id)
        WHERE p.organization_id=${this.organizationId}::uuid AND p.currency=${input.currency} AND p.side='CREDIT'
          AND account.code='OWNER_PAYABLE' AND account.account_type='CLAIM_OWNERSHIP' AND account.normal_side='CREDIT'
          AND p.dimensions @> jsonb_build_object('owner_id',${input.ownerId}::text,'property_id',${input.propertyId}::text)
          AND journal.sealed AND journal.reverses_transaction_id IS NULL AND journal.occurred_at<${input.periodEnd}
          AND p.bucket IN ('OWNER_SERVICES','OWNER_REVENUE')
          AND NOT EXISTS (SELECT 1 FROM financial_transaction opposite WHERE opposite.organization_id=journal.organization_id
            AND opposite.reverses_transaction_id=journal.id AND opposite.sealed AND opposite.occurred_at<${input.periodEnd})
      ), fully_attributed AS (
        SELECT source.cash_collection_id AS id, claim.amount FROM claims claim
        JOIN service_allocation_posting allocation ON allocation.organization_id=${this.organizationId}::uuid AND allocation.transaction_id=claim.transaction_id
        JOIN service_financial_source source ON (source.organization_id,source.id)=(allocation.organization_id,allocation.source_id)
        WHERE claim.bucket='OWNER_SERVICES' AND claim.dimensions->>'source'='SERVICE_ALLOCATION'
        UNION
        SELECT receipt.original_collection_id, claim.amount FROM claims claim
        JOIN guest_payment_receipt receipt ON receipt.organization_id=${this.organizationId}::uuid
          AND receipt.transaction_id::text=claim.dimensions->>'original_transaction_id'
        JOIN guest_payment_receipt_owner own ON (own.organization_id,own.receipt_id)=(receipt.organization_id,receipt.id)
        JOIN financial_transaction journal ON (journal.organization_id,journal.id)=(receipt.organization_id,receipt.transaction_id)
        WHERE claim.bucket='OWNER_REVENUE' AND claim.dimensions->>'application_source'='ORIGINAL_GUEST_PREPAYMENT'
          AND receipt.original_collection_id IS NOT NULL AND receipt.property_id=${input.propertyId}::uuid
          AND receipt.currency=${input.currency} AND receipt.amount=claim.amount AND own.owner_id=${input.ownerId}::uuid
          AND journal.sealed AND journal.occurred_at<${input.periodEnd}
      )
      SELECT DISTINCT receipt.id,receipt.custody_account_id AS "custodyAccountId",receipt.transaction_id AS "transactionId",
        receipt.currency,receipt.amount::text AS amount
      FROM fully_attributed evidence
      JOIN cash_collection receipt ON receipt.organization_id=${this.organizationId}::uuid AND receipt.id=evidence.id
      JOIN financial_transaction journal ON (journal.organization_id,journal.id)=(receipt.organization_id,receipt.transaction_id)
      WHERE receipt.property_id=${input.propertyId}::uuid AND receipt.currency=${input.currency}
        AND receipt.amount=evidence.amount AND journal.sealed AND journal.reverses_transaction_id IS NULL AND journal.occurred_at<${input.periodEnd}`);
  }
}
