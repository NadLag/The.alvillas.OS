import { Prisma } from "@prisma/client";
import type { TenantTransaction } from "@/platform/db/tenant";
import type { RawOwnerLedgerPosting } from "./owner-statement";

type OwnerLedgerPostingRow = {
  id: string;
  transactionId: string;
  reference: string;
  occurredAt: Date;
  occurredAtIso: string;
  description: string | null;
  side: "DEBIT" | "CREDIT";
  amount: string;
  currency: string;
  bucket: string | null;
  dimensions: Prisma.JsonValue | null;
  locationName: string | null;
  locationCode: string | null;
  locationAllocations: RawOwnerLedgerPosting["locationAllocations"] | null;
  propertyName: string | null;
  reservationId: string | null;
  reversal: boolean;
};

function jsonObject(value: Prisma.JsonValue | null): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  return value;
}

function ownerClaimPostings(organizationId: string) {
  return Prisma.sql`
    SELECT p.dimensions
    FROM posting p
    JOIN ledger_account a ON a.id=p.ledger_account_id AND a.organization_id=p.organization_id
    JOIN financial_transaction ft ON ft.id=p.transaction_id AND ft.organization_id=p.organization_id
    WHERE p.organization_id=${organizationId}::uuid AND a.code='OWNER_PAYABLE' AND a.account_type='CLAIM_OWNERSHIP'
  `;
}

export class OwnerStatementRepository {
  constructor(private readonly tx:TenantTransaction,private readonly organizationId:string){}

  async portfolioPayable(currency: string, endsAt: Date) {
    const [row] = await this.tx.$queryRaw<{ balance: string }[]>(Prisma.sql`
      SELECT coalesce(sum(CASE WHEN p.side='CREDIT' THEN p.amount ELSE -p.amount END),0)::text AS balance
      FROM posting p
      JOIN ledger_account a ON (a.organization_id,a.id)=(p.organization_id,p.ledger_account_id)
      JOIN financial_transaction journal ON (journal.organization_id,journal.id)=(p.organization_id,p.transaction_id)
      WHERE p.organization_id=${this.organizationId}::uuid AND a.code='OWNER_PAYABLE'
        AND a.account_type='CLAIM_OWNERSHIP' AND a.normal_side='CREDIT'
        AND p.currency=${currency} AND journal.sealed AND journal.occurred_at<${endsAt}`);
    return row.balance;
  }

  async listOwnerLedgerPostings(input: {
    ownerId: string;
    propertyId?: string;
    periodEnd: Date;
    currency?: string;
    includeLocations?: boolean;
  }): Promise<RawOwnerLedgerPosting[]> {
    const rows = await this.tx.$queryRaw<OwnerLedgerPostingRow[]>(Prisma.sql`
      SELECT
        p.id,
        p.transaction_id AS "transactionId",
        ft.reference,
        ft.occurred_at AS "occurredAt",
        to_char(ft.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAtIso",
        CASE WHEN employee_link.id IS NOT NULL THEN employee_cost.note ELSE ft.description END AS description,
        p.side,
        p.amount::text AS amount,
        p.currency,
        p.bucket,
        p.dimensions,
        property.name AS "propertyName",
        reservation.id AS "reservationId",
        ft.reverses_transaction_id IS NOT NULL AS reversal,
        ${input.includeLocations === false
          ? Prisma.sql`NULL::text AS "locationName", NULL::text AS "locationCode", NULL::jsonb AS "locationAllocations"`
          : Prisma.sql`location.name AS "locationName", location.code AS "locationCode", location.allocations AS "locationAllocations"`}
      FROM posting p
      INNER JOIN ledger_account owner_account
        ON owner_account.id = p.ledger_account_id
       AND owner_account.organization_id = p.organization_id
      INNER JOIN financial_transaction ft
        ON ft.id = p.transaction_id
       AND ft.organization_id = p.organization_id
      LEFT JOIN employee_compensation_recognition_line employee_link ON employee_link.organization_id=ft.organization_id AND employee_link.transaction_id=ft.id
      LEFT JOIN employee_compensation_cost employee_cost ON employee_cost.organization_id=employee_link.organization_id AND employee_cost.id=employee_link.cost_id
      LEFT JOIN reservation ON reservation.organization_id=p.organization_id AND reservation.id::text=p.dimensions->>'reservation_id'
        AND reservation.property_id::text=p.dimensions->>'property_id' AND reservation.archived_at IS NULL
      LEFT JOIN property ON property.organization_id=p.organization_id AND property.id::text=p.dimensions->>'property_id'
      ${input.includeLocations === false ? Prisma.empty : Prisma.sql`LEFT JOIN LATERAL (
        SELECT CASE WHEN evidence.location_count = 1 AND evidence.opposing_custody_only THEN evidence.name END AS name,
          CASE WHEN evidence.location_count = 1 AND evidence.opposing_custody_only THEN evidence.code END AS code,
          CASE WHEN evidence.location_count > 0 AND evidence.only_posting_on_its_side AND evidence.total = p.amount
            AND (evidence.location_count > 1 OR NOT evidence.opposing_custody_only)
            THEN evidence.allocations END AS allocations
        FROM (
          SELECT count(DISTINCT counterpart.location_id) FILTER (WHERE counterpart.opposite) AS location_count,
            min(counterpart.name) FILTER (WHERE counterpart.opposite AND counterpart.location_id IS NOT NULL) AS name,
            min(counterpart.code) FILTER (WHERE counterpart.opposite AND counterpart.location_id IS NOT NULL) AS code,
            bool_and(NOT counterpart.opposite OR counterpart.location_id IS NOT NULL) AS opposing_custody_only,
            bool_and(counterpart.opposite) AS only_posting_on_its_side,
            sum(counterpart.amount) AS total,
            jsonb_agg(jsonb_build_object('locationName', CASE WHEN counterpart.location_id IS NOT NULL THEN counterpart.name END,
              'amount', counterpart.amount::text) ORDER BY counterpart.id) AS allocations
          FROM (
            SELECT CASE WHEN a.account_type = 'ASSET_LOCATION' THEN a.id END AS location_id,
              a.name, a.code, leg.id, leg.amount, leg.side <> p.side AS opposite
            FROM posting leg
            JOIN ledger_account a ON a.id = leg.ledger_account_id AND a.organization_id = leg.organization_id
            WHERE leg.organization_id = p.organization_id AND leg.transaction_id = p.transaction_id
              AND leg.currency = p.currency AND leg.id <> p.id
          ) counterpart
        ) evidence
      ) location ON true`}
      WHERE p.organization_id = ${this.organizationId}::uuid
        AND owner_account.code = 'OWNER_PAYABLE'
        AND owner_account.account_type = 'CLAIM_OWNERSHIP'
        AND p.dimensions @> jsonb_build_object('owner_id', ${input.ownerId})
        ${input.propertyId ? Prisma.sql`AND p.dimensions @> jsonb_build_object('property_id', ${input.propertyId})` : Prisma.empty}
        ${input.currency ? Prisma.sql`AND p.currency=${input.currency}` : Prisma.empty}
        AND ft.occurred_at < ${input.periodEnd}
      ORDER BY ft.occurred_at ASC, ft.reference ASC, p.id ASC
    `);

    return rows.map(({ locationAllocations, ...row }) => ({
      ...row,
      ...(locationAllocations ? { locationAllocations } : {}),
      dimensions: jsonObject(row.dimensions)
    }));
  }

  async hasOwnerLedgerPropertyHistory(ownerId:string,propertyId:string):Promise<boolean>{
    const [row]=await this.tx.$queryRaw<Array<{found:boolean}>>(Prisma.sql`SELECT EXISTS(
      ${ownerClaimPostings(this.organizationId)}
      AND p.dimensions @> jsonb_build_object('owner_id',${ownerId},'property_id',${propertyId})) AS found`);
    return row.found;
  }

  listOwnerLedgerHistoricalProperties(ownerIds: readonly string[]) {
    if (!ownerIds.length) return [];
    const owners = ownerIds.map(id => Prisma.sql`p.dimensions @> jsonb_build_object('owner_id',${id})`);
    return this.tx.$queryRaw<Array<{ ownerId: string; id: string; name: string; cityId: string | null; regionId: string | null }>>(Prisma.sql`
      SELECT DISTINCT history.dimensions->>'owner_id' AS "ownerId", property.id, property.name, property.city_id AS "cityId", property.region_id AS "regionId"
      FROM (${ownerClaimPostings(this.organizationId)} AND (${Prisma.join(owners, " OR ")})) history
      JOIN property ON property.organization_id=${this.organizationId}::uuid AND property.id::text=history.dimensions->>'property_id'
      ORDER BY "ownerId", property.id
    `);
  }

}
