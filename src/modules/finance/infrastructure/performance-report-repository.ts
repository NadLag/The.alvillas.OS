import { Prisma } from "@prisma/client";
import { OwnerStatementRepository } from "@/platform/ledger/owner-statement-repository";
import { CompanyLedgerRepository } from "./company-ledger-repository";
import { KpiMaterializationRepository } from "./kpi-materialization-repository";
import { KpiReportRepository } from "./kpi-report-repository";
import { InventoryReportRepository } from "./inventory-report-repository";
import { PropertyFinanceRepository } from "./property-finance-repository";
import type { CompanyPostingTotal, PortfolioNights, PropertyPostingTotal, TeamPerformanceSource } from "../domain/performance-report";

export class PerformanceReportRepository extends PropertyFinanceRepository {
  async materializedPortfolioNights(input: { fromOn: string; toOn: string; timezone: string }) {
    return await new KpiMaterializationRepository(this.tx, this.organizationId).lookup(input)
      ?? this.portfolioNights(input.fromOn, input.toOn);
  }

  kpi() {
    return new KpiReportRepository(this.tx, this.organizationId);
  }

  inventory() {
    return new InventoryReportRepository(this.tx, this.organizationId);
  }

  reportProperties() {
    return this.tx.property.findMany({ where: { organizationId: this.organizationId, archivedAt: null },
      select: { id: true, name: true, cityId: true, regionId: true }, orderBy: [{ name: "asc" }, { id: "asc" }] });
  }

  propertyPostings(input: { propertyId: string | null; currency: string; startsAt: Date; endsAt: Date; ownerId?: string; bookingSource?: string }) {
    return this.tx.$queryRaw<PropertyPostingTotal[]>(Prisma.sql`
      WITH classified AS (
        SELECT CASE
          WHEN a.account_type = 'CLAIM_OWNERSHIP' AND a.code = 'OWNER_PAYABLE' THEN
            CASE p.bucket
              WHEN 'OWNER_REVENUE' THEN 'roomRevenue'
              WHEN 'OWNER_SERVICES' THEN 'ownerServiceRevenue'
              WHEN 'COMMISSION' THEN 'commission'
              WHEN 'OTA_FEE' THEN 'platformFees'
              WHEN 'OWNER_EXPENSE' THEN 'ownerExpenses'
              WHEN 'REIMBURSEMENT' THEN 'reimbursements'
            END
          WHEN a.account_type = 'ALVILLAS_OWN' AND a.code = 'ALVILLAS_SERVICE_REVENUE' THEN 'companyServiceRevenue'
          WHEN a.account_type = 'ALVILLAS_OWN' AND a.code = 'ALVILLAS_EXPENSE' THEN 'operatingCosts'
        END AS key, p.side, p.amount
        FROM posting p
        JOIN financial_transaction t ON t.organization_id = p.organization_id AND t.id = p.transaction_id
        JOIN ledger_account a ON a.organization_id = p.organization_id AND a.id = p.ledger_account_id
        LEFT JOIN cash_collection cash ON cash.organization_id = p.organization_id
          AND cash.transaction_id = coalesce(t.reverses_transaction_id,t.id)
        WHERE p.organization_id = ${this.organizationId}::uuid AND p.currency = ${input.currency}
          ${input.propertyId ? Prisma.sql`AND coalesce(cash.property_id::text,p.dimensions->>'property_id')=${input.propertyId}` : Prisma.empty}
          ${input.ownerId ? Prisma.sql`AND p.dimensions->>'owner_id'=${input.ownerId}` : Prisma.empty}
          ${input.bookingSource ? Prisma.sql`AND EXISTS (
            SELECT 1 FROM reservation r WHERE r.organization_id=p.organization_id
              AND r.id::text=coalesce(cash.reservation_id::text,p.dimensions->>'reservation_id') AND r.source=${input.bookingSource})` : Prisma.empty}
          AND t.sealed AND t.occurred_at >= ${input.startsAt} AND t.occurred_at < ${input.endsAt}
      )
      SELECT key, sum(CASE WHEN (side = 'DEBIT') = (key IN ('commission', 'platformFees', 'ownerExpenses', 'operatingCosts'))
        THEN amount ELSE -amount END)::text AS amount
      FROM classified WHERE key IS NOT NULL GROUP BY key ORDER BY key`);
  }

  async propertyNights(propertyId: string, fromOn: string, toOn: string) {
    const [result] = await this.nights(fromOn, toOn, propertyId);
    return result;
  }

  portfolioNights(fromOn: string, toOn: string, scope?: { propertyId: string | null; ownerId?: string; bookingSource?: string }) {
    return this.nights(fromOn, toOn, scope?.propertyId ?? undefined, scope);
  }

  async companyReportSources(input: { currency: string; startsAt: Date; endsAt: Date; fromOn: string; toOn: string }) {
    // Compiling the generic plan can cost more than the whole interactive report.
    // Set this before either read. PostgreSQL restores it when withTenant ends.
    await this.tx.$executeRaw`SET LOCAL jit = off`;
    const [postings, portfolio] = await Promise.all([
      this.companyPostings(input), this.portfolioNights(input.fromOn, input.toOn)
    ]);
    return { postings, portfolio };
  }

  async commandFinance(input: { currency: string; startsAt: Date; endsAt: Date }) {
    const [postings, accounts, payable] = await Promise.all([
      this.companyPostings(input),
      new CompanyLedgerRepository(this.tx, this.organizationId).totals(input),
      new OwnerStatementRepository(this.tx, this.organizationId).portfolioPayable(input.currency, input.endsAt)
    ]);
    return { postings, accounts, payable };
  }

  companyPostings(input: { currency: string; startsAt: Date; endsAt: Date }) {
    // Inline the UTC bounds so PostgreSQL can plan each partial day as an
    // occurred_at index range. Match the indexed char(3) columns by casting
    // Prisma's text parameters, avoiding a cast on every stored currency.
    return this.tx.$queryRaw<CompanyPostingTotal[]>(Prisma.sql`
      WITH requested AS (
        SELECT ${input.startsAt}::timestamptz AS starts_at, ${input.endsAt}::timestamptz AS ends_at
      ), bounds AS NOT MATERIALIZED (
        SELECT starts_at, ends_at,
          (starts_at AT TIME ZONE 'UTC')::date + CASE WHEN (starts_at AT TIME ZONE 'UTC')::time = time '00:00' THEN 0 ELSE 1 END AS complete_start,
          (ends_at AT TIME ZONE 'UTC')::date AS complete_end
        FROM requested
      ), cash_accounts AS MATERIALIZED (
        SELECT a.id, a.organization_id, CASE WHEN a.account_type = 'ASSET_LOCATION' AND a.code ~ '^BANK($|_)'
          THEN 'bankBalance' ELSE 'cashBalance' END AS key
        FROM ledger_account a
        WHERE a.organization_id = ${this.organizationId}::uuid AND a.normal_side = 'DEBIT' AND (
          (a.account_type = 'ASSET_LOCATION' AND (a.code ~ '^BANK($|_)'
            OR (a.code ~ '^CASH($|_)' AND a.code !~ '^CASH_CUSTODY($|[_:])')))
          OR (a.account_type = 'STAFF_WALLET' AND EXISTS (
            SELECT 1 FROM team_wallet w WHERE w.organization_id = a.organization_id AND w.ledger_account_id = a.id))
        )
      ), income_accounts AS MATERIALIZED (
        SELECT a.id, a.organization_id, a.code, CASE a.code
          WHEN 'ALVILLAS_COMMISSION_REVENUE' THEN 'commission'
          WHEN 'ALVILLAS_SERVICE_REVENUE' THEN 'companyServiceRevenue'
          WHEN 'ALVILLAS_EXPENSE' THEN 'operatingCosts'
        END AS key
        FROM ledger_account a
        WHERE a.organization_id = ${this.organizationId}::uuid AND a.account_type = 'ALVILLAS_OWN'
          AND a.code IN ('ALVILLAS_COMMISSION_REVENUE', 'ALVILLAS_SERVICE_REVENUE', 'ALVILLAS_EXPENSE')
      ), cash_parts AS (
        SELECT a.key, sum(d.amount) AS amount
        FROM bounds b JOIN company_posting_day d ON d.posting_day < b.complete_end
        JOIN cash_accounts a ON a.organization_id = d.organization_id AND a.id = d.ledger_account_id
        WHERE d.organization_id = ${this.organizationId}::uuid AND d.currency = ${input.currency}::bpchar AND d.company_total
        GROUP BY a.key
        UNION ALL
        SELECT a.key, sum(CASE WHEN p.side = 'DEBIT' THEN p.amount ELSE -p.amount END)
        FROM bounds b JOIN financial_transaction t
          ON t.occurred_at >= (b.complete_end::timestamp AT TIME ZONE 'UTC') AND t.occurred_at < b.ends_at
        JOIN posting p ON p.organization_id = t.organization_id AND p.transaction_id = t.id
        JOIN cash_accounts a ON a.organization_id = p.organization_id AND a.id = p.ledger_account_id
        WHERE t.organization_id = ${this.organizationId}::uuid AND t.sealed AND p.currency = ${input.currency}::bpchar
        GROUP BY a.key
      ), period_parts AS (
        SELECT a.key, d.property_key, sum(CASE WHEN a.code = 'ALVILLAS_EXPENSE' THEN d.amount ELSE -d.amount END) AS amount
        FROM bounds b JOIN company_posting_day d ON d.posting_day >= b.complete_start AND d.posting_day < b.complete_end
        JOIN income_accounts a ON a.organization_id = d.organization_id AND a.id = d.ledger_account_id
        WHERE d.organization_id = ${this.organizationId}::uuid AND d.currency = ${input.currency}::bpchar AND NOT d.company_total
        GROUP BY a.key, d.property_key
        UNION ALL
        SELECT a.key, p.dimensions->>'property_id',
          sum(CASE WHEN (p.side = 'DEBIT') = (a.code = 'ALVILLAS_EXPENSE') THEN p.amount ELSE -p.amount END)
        FROM bounds b JOIN financial_transaction t ON (
          (t.occurred_at >= b.starts_at AND t.occurred_at < least(b.ends_at, b.complete_start::timestamp AT TIME ZONE 'UTC'))
          OR (t.occurred_at >= greatest(b.starts_at, greatest(b.complete_start, b.complete_end)::timestamp AT TIME ZONE 'UTC')
            AND t.occurred_at < b.ends_at)
        )
        JOIN posting p ON p.organization_id = t.organization_id AND p.transaction_id = t.id
        JOIN income_accounts a ON a.organization_id = p.organization_id AND a.id = p.ledger_account_id
        WHERE t.organization_id = ${this.organizationId}::uuid AND t.sealed AND p.currency = ${input.currency}::bpchar
        GROUP BY a.key, p.dimensions->>'property_id'
      )
      SELECT key, NULL::uuid AS "propertyId", sum(amount)::text AS amount FROM cash_parts GROUP BY key
      UNION ALL
      SELECT p.key, property.id AS "propertyId", sum(p.amount)::text AS amount
      FROM period_parts p
      LEFT JOIN property ON property.organization_id = ${this.organizationId}::uuid AND property.id::text = p.property_key
      GROUP BY p.key, property.id
      ORDER BY key, "propertyId"`);
  }

  teamPerformance(input: { currency: string; timezone: string; fromOn: string; toOn: string; startsAt: Date; endsAt: Date }) {
    return this.tx.$queryRaw<TeamPerformanceSource[]>(Prisma.sql`
      WITH workload AS (
        SELECT assigned_to_person_id AS person_id, count(*) AS assigned,
          count(*) FILTER (WHERE state IN ('PLANNED','ASSIGNED','IN_PROGRESS','BLOCKED')) AS open
        FROM operation_task
        WHERE organization_id = ${this.organizationId}::uuid AND archived_at IS NULL
          AND state NOT IN ('CANCELLED','SKIPPED') AND assigned_to_person_id IS NOT NULL
          AND due_date BETWEEN ${input.fromOn}::date AND ${input.toOn}::date
        GROUP BY assigned_to_person_id
      ), completions AS (
        SELECT task.completed_by_person_id AS person_id, count(*) AS completed,
          count(*) FILTER (WHERE (task.completed_at AT TIME ZONE property.timezone)::date <= task.due_date) AS on_time
        FROM operation_task task JOIN property ON property.organization_id=task.organization_id AND property.id=task.property_id
        WHERE task.organization_id = ${this.organizationId}::uuid AND task.completed_by_person_id IS NOT NULL AND task.state = 'COMPLETED'
          AND task.completed_at >= ${input.startsAt} AND task.completed_at < ${input.endsAt}
        GROUP BY task.completed_by_person_id
      ), compensation AS (
        SELECT c.person_id, sum(CASE WHEN p.side='CREDIT' THEN p.amount ELSE -p.amount END) AS recognized
        FROM posting p JOIN financial_transaction t ON t.organization_id=p.organization_id AND t.id=p.transaction_id
        JOIN ledger_account a ON a.organization_id=p.organization_id AND a.id=p.ledger_account_id
        JOIN employee_compensation_claim c ON c.organization_id=p.organization_id AND c.id::text=p.dimensions->>'employee_compensation_claim_id'
          AND c.person_id::text=p.dimensions->>'employee_person_id'
        WHERE p.organization_id=${this.organizationId}::uuid AND p.currency=${input.currency}
          AND a.code='EMPLOYEE_PAYABLE' AND a.account_type='CLAIM_OWNERSHIP' AND p.bucket='EMPLOYEE_COMPENSATION'
          AND t.sealed AND t.occurred_at>=${input.startsAt} AND t.occurred_at<${input.endsAt}
        GROUP BY c.person_id
      ), wallet AS (
        SELECT w.person_id, sum(p.amount) FILTER (WHERE p.side='DEBIT') AS debit,
          sum(p.amount) FILTER (WHERE p.side='CREDIT') AS credit
        FROM team_wallet w JOIN posting p ON p.organization_id=w.organization_id AND p.ledger_account_id=w.ledger_account_id
        JOIN financial_transaction t ON t.organization_id=p.organization_id AND t.id=p.transaction_id
        WHERE w.organization_id=${this.organizationId}::uuid AND p.currency=${input.currency}
          AND t.sealed AND t.occurred_at>=${input.startsAt} AND t.occurred_at<${input.endsAt}
        GROUP BY w.person_id
      ), involved AS (
        SELECT person_id FROM workload UNION SELECT person_id FROM completions
        UNION SELECT person_id FROM compensation UNION SELECT person_id FROM wallet
      )
      SELECT p.id, p.display_name AS name, coalesce(w.assigned,0)::text AS assigned, coalesce(w.open,0)::text AS open,
        coalesce(j.completed,0)::text AS completed, coalesce(j.on_time,0)::text AS "onTime",
        coalesce(c.recognized,0)::text AS recognized, coalesce(wallet.debit,0)::text AS "walletDebits",
        coalesce(wallet.credit,0)::text AS "walletCredits"
      FROM involved staff JOIN person p ON p.organization_id=${this.organizationId}::uuid AND p.id=staff.person_id
      LEFT JOIN workload w ON w.person_id=p.id LEFT JOIN completions j ON j.person_id=p.id
      LEFT JOIN compensation c ON c.person_id=p.id LEFT JOIN wallet ON wallet.person_id=p.id
      ORDER BY p.display_name,p.id`);
  }

  protected nights(fromOn: string, toOn: string, propertyId?: string, scope?: { ownerId?: string; bookingSource?: string }) {
    // Keep dates as scalar columns on the scoped properties. Both lateral aggregates can
    // then use the tenant/property/date indexes without scanning the full reservation history.
    return this.tx.$queryRaw<PortfolioNights[]>(Prisma.sql`
      WITH properties AS MATERIALIZED (
        SELECT id, name, bounds.starts, bounds.ends, daterange(bounds.starts, bounds.ends, '[)') AS period
        FROM property CROSS JOIN (SELECT ${fromOn}::date AS starts, ${toOn}::date + 1 AS ends) bounds
        WHERE organization_id = ${this.organizationId}::uuid
        ${propertyId ? Prisma.sql`AND id = ${propertyId}::uuid` : Prisma.sql`AND archived_at IS NULL AND status = 'ACTIVE'`}
        ${scope?.ownerId ? Prisma.sql`AND EXISTS (SELECT 1 FROM property_owner owner
          WHERE owner.organization_id=property.organization_id AND owner.property_id=property.id
            AND owner.owner_id=${scope.ownerId}::uuid AND owner.archived_at IS NULL)` : Prisma.empty}
      )
      SELECT p.id AS "propertyId", p.name AS "propertyName",
        ((upper(p.period) - lower(p.period)) - blocked.total)::text AS available,
        occupied.total::text AS occupied, blocked.total::text AS blocked,
        (coalesce(r.original_nights,0) - occupied.total + overlap.total)::text AS conflicts
      FROM properties p
      CROSS JOIN LATERAL (
        -- The overlap predicate guarantees a nonempty intersection. Keep each
        -- stay's length separate from the union so duplicate nights still count.
        SELECT range_agg(daterange(greatest(r.check_in, p.starts), least(r.check_out, p.ends), '[)')) AS nights,
          sum(least(r.check_out, p.ends) - greatest(r.check_in, p.starts)) AS original_nights
        FROM reservation r
        WHERE r.property_id = p.id AND r.organization_id = ${this.organizationId}::uuid AND r.archived_at IS NULL
          AND r.status IN ('CHECKED_IN','STAYING','CHECKED_OUT','FINANCIAL_RECONCILIATION','CLOSED')
          ${scope?.bookingSource ? Prisma.sql`AND r.source=${scope.bookingSource}` : Prisma.empty}
          AND r.check_in < p.ends AND r.check_out > p.starts
      ) r
      CROSS JOIN LATERAL (
        SELECT range_agg(daterange(b.check_in, b.check_out, '[)') * p.period) AS nights
        FROM calendar_block b
        WHERE b.property_id = p.id AND b.organization_id = ${this.organizationId}::uuid AND b.status = 'ACTIVE' AND b.archived_at IS NULL
          AND b.check_in < p.ends AND b.check_out > p.starts
      ) b
      CROSS JOIN LATERAL (SELECT coalesce(sum(upper(night) - lower(night)),0) AS total FROM unnest(b.nights) AS night) blocked
      CROSS JOIN LATERAL (SELECT coalesce(sum(upper(night) - lower(night)),0) AS total FROM unnest(r.nights) AS night) occupied
      CROSS JOIN LATERAL (SELECT coalesce(sum(upper(night) - lower(night)),0) AS total FROM unnest(r.nights * b.nights) AS night) overlap
      ORDER BY p.name,p.id`);
  }
}
