import { getOwnerFinancialReport } from "@/modules/owner-portal/application/owner-financial-report";
import { downloadOwnerStatement } from "@/modules/owner-portal/application/owner-statement-download";
import { getOwnerPayoutHistory } from "@/modules/owner-portal/application/owner-payout-history";
import { getOwnerMoneyMovements } from "@/modules/owner-portal/application/owner-money-movements";
import { getOwnerFinancialActivity } from "@/modules/owner-portal/application/owner-financial-activity";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { renderIdentityEmail } from "@/platform/email/identity-templates";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";
import { revokeOwnerRepresentative } from "@/modules/core/application/core-service";
import { withTenant } from "@/platform/db/tenant";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { FinanceRepository } from "@/modules/finance/infrastructure/finance-repository";
import { writeAuditEvent } from "@/platform/audit/audit-writer";
import { Money } from "@/platform/money/money";
import { LedgerCalendarConfigurationError } from "@/platform/ledger/ledger-calendar-repository";
import { ownerPortalActorContextFromSession } from "@/modules/owner-portal/application/owner-portal-access";
import { getOwnerStatement, listOwnerPortalProperties, OwnerPortalAuthorizationError, OwnerPortalNotFoundError } from "@/modules/owner-portal/application/owner-portal-service";
import { OwnerPortalRepository } from "@/modules/owner-portal/infrastructure/owner-portal-repository";
import * as auditWriter from "@/platform/audit/audit-writer";
import { provisionIntegrationRole } from "./support/database-role";
import { buildOwnerStatement, statementPeriodDates } from "@/platform/ledger/owner-statement";
import { OwnerStatementRepository } from "@/platform/ledger/owner-statement-repository";
import { activateInvitation, createInvitation, ensureStandardIdentitySetup, startTotpEnrollment, confirmTotpEnrollment } from "@/modules/identity/application/identity-service";
import { identityActorContextFromSession } from "@/modules/identity/application/identity-access";
import { authContextForAccount } from "@/platform/authz/account-context";
import { totpCode } from "@/platform/auth/totp";
import { prepareAccountantExport } from "@/modules/finance/application/accountant-export-service";
import { comparePilotMonth } from "@/modules/finance/domain/pilot-month";
import { parseCsv } from "@/platform/imports/csv";
import { spreadsheetCsvCell } from "@/platform/exports/spreadsheet-cell";
import { exportAccountantFile, type AccountantExportLabels } from "@/modules/finance/application/accountant-file-export";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { accountantExportFixtureAuthority } from "./support/accountant-export";
import en from "../../messages/en.json";
import fr from "../../messages/fr.json";
import { AccountantExportChangedError } from "@/modules/finance/domain/accountant-export";

const url = process.env.TEST_DATABASE_URL; let admin: PrismaClient, db: PrismaClient;
beforeAll(async () => {
  const target = url ? new URL(url) : null;
  if (!target || !["localhost", "127.0.0.1"].includes(target.hostname) || !(target.pathname.startsWith("/alvillas_automation_statement168_") || target.pathname.startsWith("/alvillas_automation_integrity167_") || process.env.GITHUB_ACTIONS === "true" && target.pathname === "/alvillas_os")) throw Error("Owned native statement database required");
  admin = new PrismaClient({ datasourceUrl: url }); await provisionIntegrationRole(admin, "alvillas_ops_tests");
  const restricted = new URL(url!); restricted.username = restricted.password = "alvillas_ops_tests"; db = new PrismaClient({ datasourceUrl: restricted.toString() });
  expect(await db.$queryRaw`SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`).toEqual([{ rolsuper: false, rolbypassrls: false }]);
  for (const code of ["MAD", "EUR"]) await admin.currency.upsert({ where: { code }, update: {}, create: { code, name: code, minorUnit: 2 } });
});
afterAll(async () => { await db?.$disconnect(); await admin?.$disconnect(); });

async function fixture(timezone: string | null = "Europe/Paris", org = randomUUID()) {
  await admin.organization.upsert({ where: { id: org }, update: {}, create: { id: org, name: "Original statement data acceptance", baseCurrency: "MAD" } });
  const f = await withTenant(db, org, async tx => {
    const person = await tx.person.create({ data: { organizationId: org, displayName: "Actual statement owner" } }),
      account = await tx.userAccount.create({ data: { organizationId: org, personId: person.id, email: "statement-" + randomUUID() + "@example.test" } }),
      owner = await tx.owner.create({ data: { organizationId: org, displayName: "Original entitled owner" } }),
      property = await tx.property.create({ data: { organizationId: org, name: "Original statement villa", addressLine1: "Native statement acceptance", city: "Marrakech", propertyType: "VILLA", bedrooms: 1, bathrooms: 1, maxGuests: 2, amenities: [], photoUrls: [] } });
    await tx.propertyOwner.create({ data: { organizationId: org, propertyId: property.id, ownerId: owner.id, shareBps: 10000, isPrimary: true } });
    await tx.ownerPortalAccess.create({ data: { organizationId: org, userAccountId: account.id, ownerId: owner.id } });
    if (timezone && org !== bootstrapOrganizationId) await new ConfigRuleRepository(tx, org).createVersion({ key: "finance.accounting_periods", scopeType: "organization", effectiveFrom: new Date("2000-01-01"), createdBy: account.id,
      value: { timezone, allow_early_close: false, max_reopen_seconds: 60 }, reason: "Explicit original financial statement calendar" });
    const finance = new FinanceRepository(tx, org), bank = await finance.ensureLedgerAccount({ code: "STATEMENT_BANK", name: "Original custody", accountType: "ASSET_LOCATION", normalSide: "DEBIT" }),
      claim = await finance.ensureLedgerAccount({ code: "OWNER_PAYABLE", name: "Original owner claim", accountType: "CLAIM_OWNERSHIP", normalSide: "CREDIT" });
    return { org, account, person, owner, property, bank, claim };
  });
  const ctx = await ownerPortalActorContextFromSession({ user: { id: f.account.id, personId: f.person.id, organizationId: org, email: f.account.email,
    preferredLocale: "en", sessionId: randomUUID(), sessionRevoked: false, securitySetupRequired: false }, expires: new Date(Date.now() + 3600000).toISOString() }, { db });
  if (!ctx) throw Error("Actual native owner access required"); return { ...f, ctx };
}
async function append(f: Awaited<ReturnType<typeof fixture>>, currency: string, amount: string, at: string, side: "CREDIT" | "DEBIT" = "CREDIT") {
  return withTenant(db, f.org, tx => {
    const value = Money.of(amount, currency), dimensions = { owner_id: f.owner.id, property_id: f.property.id }, bucket = side === "CREDIT" ? "OWNER_REVENUE" : "OWNER_EXPENSE";
    return new FinanceRepository(tx, f.org).createFinancialTransaction({ reference: "ORIGINAL-STATEMENT:" + randomUUID(), description: "Original exact statement source", occurredAt: new Date(at), createdBy: f.account.id, idempotencyKey: randomUUID(),
      postings: [{ ledgerAccountId: f.bank.id, side: side === "CREDIT" ? "DEBIT" : "CREDIT", amount: value, bucket, dimensions }, { ledgerAccountId: f.claim.id, side, amount: value, bucket, dimensions }] });
  });
}
const facts = (org: string) => withTenant(db, org, tx => tx.$queryRaw<Array<{ kind: string; xmin: string; body: string }>>`
  SELECT 'journal' AS kind,xmin::text,to_jsonb(t)::text AS body FROM financial_transaction t WHERE organization_id=${org}::uuid
  UNION ALL SELECT 'posting',xmin::text,to_jsonb(p)::text FROM posting p WHERE organization_id=${org}::uuid ORDER BY kind,body`);

async function internalCustodyStatement(f: Awaited<ReturnType<typeof fixture>>, day: string) {
  const period = statementPeriodDates({ from: day, to: day });
  return withTenant(db, f.org, async tx => {
    const postings = await new OwnerStatementRepository(tx, f.org).listOwnerLedgerPostings({
      ownerId: f.owner.id, propertyId: f.property.id, currency: "MAD", periodEnd: period.periodEnd
    });
    return buildOwnerStatement({ ...period, organizationId: f.org, ownerId: f.owner.id, ownerName: f.owner.displayName,
      propertyId: f.property.id, propertyName: f.property.name, currency: "MAD", postings });
  });
}

async function exporter(f: Awaited<ReturnType<typeof fixture>>) {
  await ensureStandardIdentitySetup(f.org, { db });
  const staff = await withTenant(db, f.org, async tx => {
    const person = await tx.person.create({ data: { organizationId: f.org, displayName: "Independent actual accountant" } });
    const account = await tx.userAccount.create({ data: { organizationId: f.org, personId: person.id, mfaRequired: true, email: "actual-accountant-" + randomUUID() + "@example.test" } });
    return { org: f.org, person, account };
  });
  await accountantExportFixtureAuthority(db, staff, ["OWNER_STATEMENTS"]);
  const ctx = await identityActorContextFromSession({ user: { id: staff.account.id, personId: staff.person.id, organizationId: f.org,
    preferredLocale: "en", sessionId: randomUUID(), sessionRevoked: false, securitySetupRequired: true }, expires: new Date(Date.now() + 3600000).toISOString() }, { db });
  if (!ctx) throw Error("Actual own-factor enrollment context required");
  const pending = await startTotpEnrollment(ctx, { db }); await confirmTotpEnrollment(ctx, pending.credentialId, totpCode(pending.secret), { db });
  return { organizationId: f.org, actorId: staff.account.id, authContext: { ...await authContextForAccount(f.org, staff.account.id, { db }), personId: staff.person.id } };
}

describe("native shared statement generation", () => {
  it("requires a financial calendar after checking ownership and recovers on the configured civil date without rewriting history", async () => {
    const f = await fixture(null), other = await fixture();
    await append(f, "MAD", "20.03", "2026-11-01T23:30:00Z");
    const original = await facts(f.org), input = { from: "2026-11-02", to: "2026-11-02", currency: "MAD" };
    const deps = { db, requestId: randomUUID() };
    const labels = { date: "Date", bucket: "Category", reference: "Reference", amount: "Amount", currency: "Currency",
      opening: "Opening", credits: "Credits", debits: "Debits", closing: "Closing", bucketName: (bucket: string) => bucket };
    await expect(getOwnerStatement(f.ctx, other.property.id, input, deps)).rejects.toThrow(OwnerPortalAuthorizationError);
    for (const read of [
      () => getOwnerStatement(f.ctx, f.property.id, input, deps),
      () => getOwnerMoneyMovements(f.ctx, f.property.id, input, 1, deps),
      () => getOwnerPayoutHistory(f.ctx, f.property.id, input, 1, deps),
      () => getOwnerFinancialActivity(f.ctx, f.property.id, input, deps),
      () => getOwnerFinancialReport(f.ctx, f.property.id, "2026", "MAD", deps),
      () => downloadOwnerStatement(f.ctx, f.property.id, input, "en", "csv", labels, deps)
    ]) await expect(read()).rejects.toThrow(LedgerCalendarConfigurationError);
    await withTenant(db, f.org, tx => tx.organizationProfile.create({
      data: { organizationId: f.org, brandName: "Explicit owner calendar", timezone: "Europe/Paris" }
    }));
    const view = await getOwnerStatement(f.ctx, f.property.id, input, deps);
    expect(view.openingBalance.toJSON().amount).toBe("0.00");
    expect(view.periodCreditTotal.toJSON().amount).toBe("20.03");
    expect(view.closingBalance.toJSON().amount).toBe("20.03");
    expect(await facts(f.org)).toEqual(original);
  });

  it("onboards an invited owner only while canonical contact and scope match", async () => {
    const f = await fixture("Europe/Paris", bootstrapOrganizationId);
    const email = "owner-onboarding-" + randomUUID() + "@example.test", phone = "+2127" + Date.now().toString().slice(-8);
    const setEmail = (value: string) => withTenant(db, f.org, tx => tx.owner.update({ where: { id: f.owner.id }, data: { email: value } }));
    await setEmail(email);
    const actor = { organizationId: f.org, actorId: f.account.id, personId: f.person.id, authContext: {
      organizationId: f.org, permissions: new Set(["identity:create", "role:assign", "role:override", "owner:view"]),
      scopes: [{ organizationId: f.org, scopeType: "organization" as const }]
    } };
    const input = { displayName: f.owner.displayName, email, phone, roleKey: "owner", preferredLocale: "ar" as const,
      scopeType: "owner" as const, scopeId: f.owner.id, expiresInHours: 1 };
    const deps = { db, origin: "http://localhost:3000", requestId: randomUUID() };
    await expect(createInvitation(actor, { ...input, email: "other-" + email }, deps)).rejects.toThrow("not found");
    const invitation = await createInvitation(actor, input, deps);
    const activationUrl = deps.origin + "/ar/activate/" + invitation.code + "?surface=owner";
    expect(renderIdentityEmail("identity.invitation.delivery_requested", {
      toEmail: email, locale: input.preferredLocale, channel: "email", expiresAt: invitation.expiresAt.toISOString(),
      activationCode: invitation.code, activationUrl, roleKey: input.roleKey
    }, deps.origin).text).toContain(activationUrl);
    const activation = { code: invitation.code, phone, pin: "732170", password: "OwnerAcceptance#871" };
    await expect(activateInvitation({ ...activation, password: undefined }, deps)).rejects.toThrow("requires a password");
    await setEmail("replaced-" + email);
    await expect(activateInvitation(activation, deps)).rejects.toThrow("not found");
    await setEmail(email);
    const active = await activateInvitation(activation, deps);
    expect(active.ownerPortal).toBe(true);
    const activeAccount = await withTenant(db, f.org, tx => tx.userAccount.findUniqueOrThrow({ where: { id: active.userAccountId }, select: { id: true, personId: true } }));
    const scope = await ownerPortalActorContextFromSession({ user: { id: activeAccount.id, personId: activeAccount.personId,
      organizationId: f.org, email, preferredLocale: "ar", sessionId: randomUUID(), sessionRevoked: false, securitySetupRequired: false },
      expires: new Date(Date.now() + 3600000).toISOString() }, { db });
    if (!scope) throw new Error("Activated owner cannot access the portal");
    expect(await listOwnerPortalProperties(scope, { db })).toEqual([expect.objectContaining({ propertyId: f.property.id, canViewFinances: true })]);
    await expect(activateInvitation(activation, deps)).rejects.toThrow("already used");
  });

  it("activates only a recorded representative and revokes access without granting owner finances", async () => {
    const f = await fixture("Europe/Paris", bootstrapOrganizationId);
    const other = await fixture();
    const email = "owner-rep-" + randomUUID() + "@example.test", phone = "+2126" + Date.now().toString().slice(-8);
    const representative = await withTenant(db, f.org, tx => tx.ownerRepresentative.create({ data: {
      organizationId: f.org, ownerId: f.owner.id, displayName: "Recorded representative", email, phone
    } }));
    const actor = { organizationId: f.org, actorId: f.account.id, personId: f.person.id, authContext: {
      organizationId: f.org, permissions: new Set(["identity:create", "role:assign", "role:override", "owner:view", "owner:edit"]),
      scopes: [{ organizationId: f.org, scopeType: "organization" as const }]
    } };
    const input = { displayName: representative.displayName, email, phone, roleKey: "owner_representative",
      scopeType: "owner" as const, scopeId: f.owner.id, expiresInHours: 1 };
    const deps = { db, origin: "http://localhost:3000", requestId: randomUUID() };
    await expect(createInvitation(actor, { ...input, scopeId: other.owner.id }, deps)).rejects.toThrow("not found");
    const invitation = await createInvitation(actor, input, deps);
    const active = await activateInvitation({ code: invitation.code, phone, pin: "573911", password: "RepresentativeAcceptance#542" }, deps);
    const activeAccount = await withTenant(db, f.org, tx => tx.userAccount.findUniqueOrThrow({ where: { id: active.userAccountId } }));
    const session = { user: { id: activeAccount.id, personId: activeAccount.personId, organizationId: f.org, email,
      preferredLocale: "en", sessionId: randomUUID(), sessionRevoked: false, securitySetupRequired: false },
      expires: new Date(Date.now() + 3600000).toISOString() };
    const scope = await ownerPortalActorContextFromSession(session, { db });
    if (!scope) throw new Error("Activated representative cannot access the portal");
    expect(await listOwnerPortalProperties(scope, { db }, { includeCondition: true })).toEqual([
      expect.objectContaining({ propertyId: f.property.id, canViewFinances: false, condition: "CLEAR" })
    ]);
    await expect(getOwnerStatement(scope, f.property.id, {}, { db, requestId: randomUUID() })).rejects.toThrow(OwnerPortalAuthorizationError);
    await revokeOwnerRepresentative(actor, f.owner.id, representative.id, deps);
    expect(await ownerPortalActorContextFromSession(session, { db })).toBeNull();
    expect(await listOwnerPortalProperties(scope, { db })).toEqual([]);
    expect(await withTenant(db, f.org, tx => tx.auditLog.count({ where: {
      action: "owner.representative.revoke", resourceId: f.owner.id
    } }))).toBe(1);
  });

  it("separates owner-attributed receipt and settlement custody evidence from the remaining payable", async () => {
    const f = await fixture(), at = new Date("2026-11-02T12:00:00Z");
    const booking = await withTenant(db, f.org, async tx => {
      const finance = new FinanceRepository(tx, f.org);
      const dims = { owner_id: f.owner.id, property_id: f.property.id }, payout = { ...dims, source: "OWNER_PAYOUT", payout_id: randomUUID() };
      const reservation = await tx.reservation.create({ data: { organizationId: f.org, propertyId: f.property.id,
        reference: "RES-OWNER-SOURCE", source: "DIRECT", guestName: "Private owner statement guest",
        checkIn: new Date("2026-11-02"), checkOut: new Date("2026-11-03"), nights: 1, idempotencyKey: randomUUID() } });
      const bookingDimensions = { ...dims, reservation_id: reservation.id };
      const booked = Money.of("125.01", "MAD"), paid = Money.of("45.02", "MAD");
      const post = (postings: Parameters<typeof finance.createFinancialTransaction>[0]["postings"]) => finance.createFinancialTransaction({
        reference: "OWNER-SOURCE:" + randomUUID(), occurredAt: at, description: "Original owner money movement", createdBy: f.account.id, idempotencyKey: randomUUID(), postings
      });
      await post([
        { ledgerAccountId: f.bank.id, side: "DEBIT", amount: booked, bucket: "OWNER_REVENUE", dimensions: { ...bookingDimensions, posting_kind: "accommodation_revenue_received" } },
        { ledgerAccountId: f.claim.id, side: "CREDIT", amount: booked, bucket: "OWNER_REVENUE", dimensions: { ...bookingDimensions, posting_kind: "owner_accommodation_revenue" } }
      ]);
      await post([
        { ledgerAccountId: f.bank.id, side: "CREDIT", amount: paid, bucket: "PAYOUT_PAYMENT", dimensions: payout },
        { ledgerAccountId: f.claim.id, side: "DEBIT", amount: paid, bucket: "PAYOUT", dimensions: payout }
      ]);
      return reservation;
    });
    await append(f, "MAD", "10.00", at.toISOString(), "DEBIT");
    const before = await facts(f.org);
    const value = await getOwnerMoneyMovements(f.ctx, f.property.id, { from: "2026-11-02", to: "2026-11-02", currency: "MAD" }, 1, { db, requestId: randomUUID() });
    expect(value.payable.toJSON().amount).toBe("69.99");
    expect(value.allocated.toJSON().amount).toBe("125.01");
    expect(value.charges.toJSON().amount).toBe("10.00");
    expect(value.payments.toJSON().amount).toBe("45.02");
    expect(value.collected.map(([rail, amount]) => [rail, amount.toJSON().amount])).toEqual([["BOOKING_RECEIPT", "125.01"]]);
    expect(value.movements).toHaveLength(2);
    expect(value.movements.find(row => row.rail === "BOOKING_RECEIPT")?.reservationReference).toBe(booking.reference);
    expect(value.movements.find(row => row.rail === "ALVILLAS_PAYOUT")?.reservationReference).toBeNull();
    expect(JSON.stringify(value.movements)).not.toContain(booking.guestName);
    expect(JSON.stringify(value.movements)).not.toContain(booking.id);
    const report = await getOwnerFinancialReport(f.ctx, f.property.id, "2026", "MAD", { db, requestId: randomUUID() });
    expect(report.funds.payable.toJSON().amount).toBe("69.99");
    expect(report.funds.allocated.toJSON().amount).toBe("125.01");
    expect(report.funds.charges.toJSON().amount).toBe("10.00");
    expect(report.funds.transferred.toJSON().amount).toBe("45.02");
    expect(report.funds.collected.map(([rail, amount]) => [rail, amount.toJSON().amount])).toEqual([["BOOKING_RECEIPT", "125.01"]]);
    expect(report.payouts.forecast).toBeNull();
    const payouts = await getOwnerPayoutHistory(f.ctx, f.property.id, { from: "2026-11-02", to: "2026-11-02", currency: "MAD" }, 1, { db, requestId: randomUUID() });
    expect(payouts.rows).toEqual([]);
    expect(payouts.plannedTotal.toJSON().amount).toBe("0.00");
    expect(await facts(f.org)).toEqual(before);
  });

  it("attributes exact owner custody credits and debits across both original asset accounts", async () => {
    const f = await fixture();
    const reserve = await withTenant(db, f.org, tx => new FinanceRepository(tx, f.org).ensureLedgerAccount({
      code: "STATEMENT_RESERVE", name: "Original reserve custody", accountType: "ASSET_LOCATION", normalSide: "DEBIT"
    }));
    await withTenant(db, f.org, async tx => {
      const finance = new FinanceRepository(tx, f.org), dimensions = { owner_id: f.owner.id, property_id: f.property.id };
      for (const movement of [
        { side: "CREDIT", amount: "0.07", bank: "0.03", reserve: "0.04", bucket: "OWNER_REVENUE" },
        { side: "DEBIT", amount: "0.03", bank: "0.01", reserve: "0.02", bucket: "OWNER_EXPENSE" }
      ] as const) {
        const opposite = movement.side === "CREDIT" ? "DEBIT" : "CREDIT", bucket = movement.bucket;
        await finance.createFinancialTransaction({ reference: "SPLIT-STATEMENT:" + randomUUID(), description: "Original split custody statement source",
          occurredAt: new Date("2026-11-02T12:00:00Z"), createdBy: f.account.id, idempotencyKey: randomUUID(),
          postings: [
            { ledgerAccountId: f.bank.id, side: opposite, amount: Money.of(movement.bank, "MAD"), bucket, dimensions },
            { ledgerAccountId: reserve.id, side: opposite, amount: Money.of(movement.reserve, "MAD"), bucket, dimensions },
            { ledgerAccountId: f.claim.id, side: movement.side, amount: Money.of(movement.amount, "MAD"), bucket, dimensions }
          ] });
      }
    });
    await append(f, "EUR", "9007199254740993.07", "2026-11-02T12:01:00Z");
    const original = await facts(f.org), statement = await internalCustodyStatement(f, "2026-11-02");
    expect(statement.currency).toBe("MAD");
    expect(statement.closingBalance.toJSON().amount).toBe("0.04");
    expect(statement.heldBreakdown.map(row => [row.locationName, row.amount.toJSON().amount])).toEqual([
      [f.bank.name, "0.02"], [reserve.name, "0.02"]
    ]);
    const ownerView = await getOwnerStatement(f.ctx, f.property.id, { from: "2026-11-02", to: "2026-11-02", currency: "MAD" }, { db, requestId: randomUUID() });
    expect(ownerView.heldBreakdown.map(row => [row.locationName, row.amount.toJSON().amount])).toEqual([["UNALLOCATED", "0.04"]]);
    expect(await facts(f.org)).toEqual(original);
  });

  it("leaves shared multi-owner custody unallocated without disclosing another owner's sources", async () => {
    const f = await fixture();
    await withTenant(db, f.org, async tx => {
      const finance = new FinanceRepository(tx, f.org), other = await tx.owner.create({ data: { organizationId: f.org, displayName: "Another retained owner" } });
      const reserve = await finance.ensureLedgerAccount({ code: "OTHER_RESERVE", name: "Other original custody", accountType: "ASSET_LOCATION", normalSide: "DEBIT" });
      const bucket = "OWNER_REVENUE";
      await finance.createFinancialTransaction({ reference: "SHARED-STATEMENT:" + randomUUID(), description: "Original ambiguous shared custody source",
        occurredAt: new Date("2026-11-02T12:00:00Z"), createdBy: f.account.id, idempotencyKey: randomUUID(),
        postings: [
          { ledgerAccountId: f.bank.id, side: "DEBIT", amount: Money.of("0.06", "MAD"), bucket, dimensions: {} },
          { ledgerAccountId: reserve.id, side: "DEBIT", amount: Money.of("0.05", "MAD"), bucket, dimensions: {} },
          { ledgerAccountId: f.claim.id, side: "CREDIT", amount: Money.of("0.04", "MAD"), bucket, dimensions: { owner_id: f.owner.id, property_id: f.property.id } },
          { ledgerAccountId: f.claim.id, side: "CREDIT", amount: Money.of("0.07", "MAD"), bucket, dimensions: { owner_id: other.id, property_id: f.property.id } }
        ] });
    });
    const original = await facts(f.org), statement = await internalCustodyStatement(f, "2026-11-02");
    expect(statement.closingBalance.toJSON().amount).toBe("0.04");
    expect(statement.lines).toHaveLength(1);
    expect(statement.heldBreakdown.map(row => [row.locationName, row.amount.toJSON().amount])).toEqual([["UNALLOCATED", "0.04"]]);
    expect(await facts(f.org)).toEqual(original);
  });

  it("attributes only the cash portion of a mixed-custody credit and reversal", async () => {
    const f = await fixture();
    await withTenant(db, f.org, async tx => {
      const finance = new FinanceRepository(tx, f.org);
      const unsettled = await finance.ensureLedgerAccount({
        code: "UNSETTLED_STATEMENT", name: "Original unsettled claim", accountType: "CLAIM_OWNERSHIP", normalSide: "DEBIT"
      });
      const dimensions = { owner_id: f.owner.id, property_id: f.property.id };
      const bucket = "OWNER_REVENUE";
      const credit = await finance.createFinancialTransaction({
        reference: "MIXED-STATEMENT:" + randomUUID(), description: "Original only partly collected owner claim",
        occurredAt: new Date("2026-11-02T12:00:00Z"), createdBy: f.account.id, idempotencyKey: randomUUID(),
        postings: [
          { ledgerAccountId: f.bank.id, side: "DEBIT", amount: Money.of("0.07", "MAD"), bucket, dimensions },
          { ledgerAccountId: unsettled.id, side: "DEBIT", amount: Money.of("0.04", "MAD"), bucket, dimensions },
          { ledgerAccountId: f.claim.id, side: "CREDIT", amount: Money.of("0.11", "MAD"), bucket, dimensions }
        ]
      });
      const reversal = await finance.createFinancialTransaction({
        reference: "MIXED-STATEMENT-REVERSAL:" + randomUUID(), description: "Original reversal of mixed owner custody",
        occurredAt: new Date("2026-11-03T12:00:00Z"), createdBy: f.account.id, idempotencyKey: randomUUID(), reversesTransactionId: credit.id,
        postings: [
          { ledgerAccountId: f.bank.id, side: "CREDIT", amount: Money.of("0.07", "MAD"), bucket, dimensions },
          { ledgerAccountId: unsettled.id, side: "CREDIT", amount: Money.of("0.04", "MAD"), bucket, dimensions },
          { ledgerAccountId: f.claim.id, side: "DEBIT", amount: Money.of("0.11", "MAD"), bucket, dimensions }
        ]
      });
      await writeAuditEvent(tx, {
        organizationId: f.org, actorId: f.account.id, action: "finance.transaction.reversed", resourceType: "financial_transaction",
        resourceId: credit.id, after: { transactionId: credit.id, reversalTransactionId: reversal.id },
        reason: "Correct the original mixed-custody credit", requestId: randomUUID(), occurredAt: new Date("2026-11-03T12:00:00Z")
      });
    });
    const original = await facts(f.org);
    const beforeReversal = await internalCustodyStatement(f, "2026-11-02");
    expect(beforeReversal.heldBreakdown.map(row => [row.locationName, row.amount.toJSON().amount])).toEqual([
      [f.bank.name, "0.07"], ["UNALLOCATED", "0.04"]
    ]);
    expect(beforeReversal.closingBalance.toJSON().amount).toBe("0.11");
    const afterReversal = await internalCustodyStatement(f, "2026-11-03");
    expect(afterReversal.openingBalance.toJSON().amount).toBe("0.11");
    expect(afterReversal.closingBalance.toJSON().amount).toBe("0.00");
    expect(afterReversal.heldBreakdown).toEqual([]);
    expect(await facts(f.org)).toEqual(original);
  });

  it("does not claim a cash location for either owner's share of ambiguous mixed custody", async () => {
    const f = await fixture();
    await withTenant(db, f.org, async tx => {
      const finance = new FinanceRepository(tx, f.org);
      const other = await tx.owner.create({ data: { organizationId: f.org, displayName: "Another entitled owner" } });
      const unsettled = await finance.ensureLedgerAccount({
        code: "SHARED_UNSETTLED", name: "Original shared unsettled claim", accountType: "CLAIM_OWNERSHIP", normalSide: "DEBIT"
      });
      const bucket = "OWNER_REVENUE";
      await finance.createFinancialTransaction({
        reference: "SHARED-MIXED-STATEMENT:" + randomUUID(), description: "Original mixed custody without a per-owner allocation",
        occurredAt: new Date("2026-11-02T12:00:00Z"), createdBy: f.account.id, idempotencyKey: randomUUID(),
        postings: [
          { ledgerAccountId: f.bank.id, side: "DEBIT", amount: Money.of("0.06", "MAD"), bucket, dimensions: {} },
          { ledgerAccountId: unsettled.id, side: "DEBIT", amount: Money.of("0.05", "MAD"), bucket, dimensions: {} },
          { ledgerAccountId: f.claim.id, side: "CREDIT", amount: Money.of("0.04", "MAD"), bucket, dimensions: { owner_id: f.owner.id, property_id: f.property.id } },
          { ledgerAccountId: f.claim.id, side: "CREDIT", amount: Money.of("0.07", "MAD"), bucket, dimensions: { owner_id: other.id, property_id: f.property.id } }
        ]
      });
    });
    const original = await facts(f.org);
    const statement = await internalCustodyStatement(f, "2026-11-02");
    expect(statement.lines).toHaveLength(1);
    expect(statement.closingBalance.toJSON().amount).toBe("0.04");
    expect(statement.heldBreakdown.map(row => [row.locationName, row.amount.toJSON().amount])).toEqual([["UNALLOCATED", "0.04"]]);
    expect(await facts(f.org)).toEqual(original);
  });

  it("withholds rendered bytes and success history when the financial calendar changes during export", async () => {
    const f = await fixture(), actor = await exporter(f); await append(f, "MAD", "0.07", "2026-11-01T23:30:00Z"); const original = await facts(f.org);
    const input = { kind: "OWNER_STATEMENTS", format: "CSV", locale: "en", fromOn: "2026-11-02", toOn: "2026-11-02", currency: "MAD", ownerId: f.owner.id,
      propertyId: f.property.id, reason: "Protect actual original statement generation from a concurrent financial calendar change" };
    let rendered = false;
    await expect(prepareAccountantExport(actor, input, async () => {
      rendered = true; await withTenant(db, f.org, tx => new ConfigRuleRepository(tx, f.org).createVersion({ key: "finance.accounting_periods", scopeType: "organization",
        effectiveFrom: new Date("2000-01-01"), createdBy: actor.actorId, value: { timezone: "Asia/Tokyo", allow_early_close: false, max_reopen_seconds: 60 },
        reason: "Publish an independently committed replacement financial calendar during rendering" })); return new Uint8Array([1, 2, 3]);
    }, { db })).rejects.toThrow(AccountantExportChangedError);
    expect(rendered).toBe(true); expect(await facts(f.org)).toEqual(original);
    expect(await withTenant(db, f.org, tx => tx.auditLog.count({ where: { action: "finance.accountant_export.generated" } }))).toBe(0);
  });
  it("compares a full legacy month against the authorized original ledger and rejects a superseded template", async () => {
    const f = await fixture(), actor = await exporter(f);
    await append(f, "EUR", "9007199254740993.07", "2024-10-31T23:30:00Z");
    await append(f, "EUR", "0.03", "2024-11-02T12:00:00Z", "DEBIT");
    const original = await facts(f.org);
    const input = { kind: "OWNER_STATEMENTS", format: "CSV", locale: "en", fromOn: "2024-11-01", toOn: "2024-11-30", currency: "EUR",
      ownerId: f.owner.id, propertyId: f.property.id, reason: "Compare the historical owner month to the legacy book" };
    const compare = (csv: string | null) => prepareAccountantExport(actor, input,
      (document, limit) => comparePilotMonth(document, limit, csv, en.AccountantExports.pilot), { db });
    const [header, ...rows] = parseCsv((await compare(null)).csv);
    expect(rows.map(row => [row[2], row[5]])).toEqual([
      ["2024-11-01", "0.00"], ["2024-11-30", "9007199254740993.04"],
      ["2024-11-01", "9007199254740993.07"], ["2024-11-02", "-0.03"]
    ]);
    rows.forEach((row, index) => row.splice(7, 3, "external-" + index, row[2], row[5]));
    rows[2][9] = "9007199254740993.00";
    const file = [header, ...rows].map(row => row.map((value, column) => spreadsheetCsvCell(value, column === 5 || column === 9)).join(",")).join("\n");
    const review = await compare(file);
    expect(review).toMatchObject({ equal: 3, open: 1, explained: 0 });
    expect(parseCsv(review.csv)[3][11]).toBe("0.07");
    expect(await facts(f.org)).toEqual(original);
    await append(f, "EUR", "0.01", "2024-11-03T12:00:00Z");
    const updated = await facts(f.org);
    await expect(compare(file)).rejects.toThrow(AccountantExportChangedError);
    expect(await facts(f.org)).toEqual(updated);
    expect(await withTenant(db, f.org, tx => tx.auditLog.count({ where: { action: "finance.accountant_export.generated" } }))).toBe(2);
  });

  it("shares the financial calendar and exact source totals between owner portal and real CSV/PDF exports", async () => {
    const f = await fixture(), actor = await exporter(f);
    await append(f, "EUR", "9007199254740993.07", "2026-11-01T23:30:00Z");
    await append(f, "EUR", "0.03", "2026-11-02T12:00:00Z", "DEBIT"); await append(f, "MAD", "0.07", "2026-11-02T12:01:00Z");
    const original = await facts(f.org), input = { kind: "OWNER_STATEMENTS", format: "CSV", locale: "en", fromOn: "2026-11-02", toOn: "2026-11-02", currency: "EUR",
      ownerId: f.owner.id, propertyId: f.property.id, reason: "Verify actual original owner statement documents and source consistency" },
      statement = await getOwnerStatement(f.ctx, f.property.id, { from: input.fromOn, to: input.toOn, currency: input.currency }, { db, requestId: randomUUID() }),
      source = await prepareAccountantExport(actor, input, document => document, { db });
    expect(source.timezone).toBe(statement.timezone); expect(source.timezone).toBe("Europe/Paris");
    expect(source.rows[0].cells).toMatchObject({ opening: { value: statement.openingBalance.toJSON().amount }, credits: { value: statement.periodCreditTotal.toJSON().amount },
      debits: { value: statement.periodDebitTotal.toJSON().amount }, closing: { value: statement.closingBalance.toJSON().amount } });
    expect(statement.closingBalance.toJSON().amount).toBe("9007199254740993.04");
    expect(source.rows.slice(1).map(row => row.cells.postingId?.value)).toEqual(statement.lines.map(line => line.postingId));
    for (const locale of ["en", "fr"] as const) {
      const messages = ({ en, fr })[locale].AccountantExports, labels: AccountantExportLabels = { title: messages.reports.OWNER_STATEMENTS, headers: messages.columns,
        metadata: messages.metadata, metadataRow: messages.metadataRow, sourceRow: messages.sourceRow, metadataSheet: messages.metadataSheet, dataSheet: messages.dataSheet },
        csv = new TextDecoder().decode(await exportAccountantFile(actor, { ...input, locale }, labels, { db }));
      expect(csv).toContain("Europe/Paris"); expect(csv).toContain("9007199254740993.04"); expect(csv).toContain("OWNER_EXPENSE");
      expect(csv).toContain("9007199254740993.07"); expect(csv).not.toContain("MAD");
      const bytes = await exportAccountantFile(actor, { ...input, locale, format: "PDF" }, labels, { db });
      expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
      const task = getDocument({ data: bytes, useSystemFonts: false, useWorkerFetch: false, useWasm: false, disableFontFace: true }); let text = "";
      try { const pdf = await task.promise; for (let page = 1; page <= pdf.numPages; page++) text += (await (await pdf.getPage(page)).getTextContent()).items.map(item => "str" in item ? item.str : "").join("\n"); }
      finally { await task.destroy(); }
      expect(text).toContain("9007199254740993.04"); expect(text).toContain("Europe/Paris");
      for (const line of statement.lines) expect(text).toContain(line.postingId);
    }
    expect(await facts(f.org)).toEqual(original);
    const audit = await withTenant(db, f.org, tx => tx.auditLog.findMany({ where: { action: "finance.accountant_export.generated" }, select: { after: true } }));
    expect(audit).toHaveLength(5); expect(audit.every(row => row.after && typeof row.after === "object" && !Array.isArray(row.after) && row.after.timezone === statement.timezone)).toBe(true);
    expect(await withTenant(db, f.org, tx => tx.roleAssignment.count({ where: { userAccountId: f.account.id } }))).toBe(0);
  });
  it("uses the configured financial civil day for owner-portal opening and movements", async () => {
    const f = await fixture(); await append(f, "MAD", "0.07", "2026-11-01T23:30:00Z"); const original = await facts(f.org);
    const statement = await getOwnerStatement(f.ctx, f.property.id, { from: "2026-11-02", to: "2026-11-02" }, { db, requestId: randomUUID() });
    expect(statement.timezone).toBe("Europe/Paris"); expect(statement.periodStart.toISOString()).toBe("2026-11-01T23:00:00.000Z");
    expect(statement.openingBalance.toJSON().amount).toBe("0.00"); expect(statement.periodCreditTotal.toJSON().amount).toBe("0.07");
    expect(statement.closingBalance.toJSON().amount).toBe("0.07"); expect(statement.lines).toHaveLength(1);
    const postings = await withTenant(db, f.org, tx => new OwnerStatementRepository(tx, f.org).listOwnerLedgerPostings({ ownerId: f.owner.id, propertyId: f.property.id, periodEnd: statement.periodEnd, currency: "MAD" })),
      originalUtcInterpretation = buildOwnerStatement({ organizationId: f.org, ownerId: f.owner.id, ownerName: f.owner.displayName, propertyId: f.property.id, propertyName: f.property.name,
        ...statementPeriodDates({ from: "2026-11-02", to: "2026-11-02" }), currency: "MAD", postings });
    expect(originalUtcInterpretation.openingBalance.toJSON().amount).toBe("0.07"); expect(originalUtcInterpretation.periodCreditTotal.toJSON().amount).toBe("0.00");
    expect(await facts(f.org)).toEqual(original);
  });
  it("preserves the actual configured Casablanca calendar without assuming a fixed offset", async () => {
    const f = await fixture("Africa/Casablanca"); await append(f, "MAD", "0.07", "2026-11-01T23:30:00Z"); const original = await facts(f.org),
      statement = await getOwnerStatement(f.ctx, f.property.id, { from: "2026-11-02", to: "2026-11-02" }, { db, requestId: randomUUID() });
    expect(statement.timezone).toBe("Africa/Casablanca"); expect(statement.periodStart.toISOString()).toBe("2026-11-02T00:00:00.000Z");
    expect(statement.openingBalance.toJSON().amount).toBe("0.07"); expect(statement.periodCreditTotal.toJSON().amount).toBe("0.00");
    expect(statement.closingBalance.toJSON().amount).toBe("0.07"); expect(statement.lines).toHaveLength(0); expect(await facts(f.org)).toEqual(original);
  });
  it("keeps selected EUR large cents separate from original MAD without FX or financial rewrites", async () => {
    const f = await fixture(); await append(f, "EUR", "9007199254740993.07", "2026-11-02T12:00:00Z"); await append(f, "MAD", "0.07", "2026-11-02T12:01:00Z");
    const original = await facts(f.org), input = { from: "2026-11-02", to: "2026-11-02", currency: "EUR" }, statement = await getOwnerStatement(f.ctx, f.property.id, input, { db, requestId: randomUUID() });
    expect(statement.currency).toBe("EUR"); expect(statement.openingBalance.toJSON().amount).toBe("0.00");
    expect(statement.periodCreditTotal.toJSON().amount).toBe("9007199254740993.07"); expect(statement.closingBalance.toJSON().amount).toBe("9007199254740993.07");
    expect(statement.lines).toHaveLength(1); expect(statement.lines[0].amount.toJSON().currency).toBe("EUR"); expect(await facts(f.org)).toEqual(original);
    const deps = { db, requestId: randomUUID() };
    const activity = await getOwnerFinancialActivity(f.ctx, f.property.id, { ...input, posting: statement.lines[0].postingId }, deps);
    expect(activity.rows.map(row => row.amount.toJSON())).toEqual([{ currency: "EUR", amount: "9007199254740993.07" }]);
    expect(activity.detail).toMatchObject({ category: "OWNER_REVENUE", reference: statement.lines[0].reference });
    expect(Object.keys(activity.detail ?? {})).not.toContain("description");
    const labels = { date: "Date", bucket: "Category", reference: "Reference", amount: "Amount", currency: "Currency",
      opening: "Opening", credits: "Credits", debits: "Debits", closing: "Closing", bucketName: (bucket: string) => bucket };
    const [csv, pdf] = await Promise.all([
      downloadOwnerStatement(f.ctx, f.property.id, input, "en", "csv", labels, deps),
      downloadOwnerStatement(f.ctx, f.property.id, input, "fr", "pdf", labels, deps)
    ]);
    expect(csv.filename).toBe("statement-2026-11-02-2026-11-02-EUR.csv");
    expect(new TextDecoder().decode(csv.bytes)).toContain("9007199254740993.07");
    expect(new TextDecoder().decode(pdf.bytes.slice(0, 5))).toBe("%PDF-");
    const report = await getOwnerFinancialReport(f.ctx, f.property.id, "2026", "EUR", deps);
    expect(report.rows.map(row => [row.month, row.amount.accommodation.toJSON().amount])).toEqual([["2026-11", "9007199254740993.07"]]);
    expect(report.totals.find(row => row.key === "accommodation")?.amount.toJSON()).toEqual({ amount: "9007199254740993.07", currency: "EUR" });
    await expect(downloadOwnerStatement(f.ctx, randomUUID(), input, "en", "csv", labels, deps)).rejects.toThrow();
    await expect(getOwnerFinancialActivity(f.ctx, f.property.id, { ...input, currency: "MAD", posting: statement.lines[0].postingId }, deps)).rejects.toThrow();
    await expect(getOwnerFinancialActivity(f.ctx, randomUUID(), input, deps)).rejects.toThrow();
    expect(await facts(f.org)).toEqual(original);
  });

  it("withholds a statement when the native owner link is revoked during the source read", async () => {
    const f = await fixture();
    await append(f, "MAD", "0.07", "2026-11-02T12:00:00Z");
    const original = await facts(f.org);
    const list = Object.getOwnPropertyDescriptor(OwnerPortalRepository.prototype, "listOwnerLedgerPostings")!.value as OwnerPortalRepository["listOwnerLedgerPostings"];
    const read = vi.spyOn(OwnerPortalRepository.prototype, "listOwnerLedgerPostings").mockImplementationOnce(async function (this: OwnerPortalRepository, input) {
      const postings = await list.call(this, input);
      expect(postings).toHaveLength(1);
      const changed = await withTenant(db, f.org, tx => tx.ownerPortalAccess.updateMany({
        where: { userAccountId: f.account.id, ownerId: f.owner.id, archivedAt: null }, data: { archivedAt: new Date() }
      }));
      expect(changed.count).toBe(1);
      return postings;
    });
    try {
      await expect(getOwnerStatement(f.ctx, f.property.id, { from: "2026-11-02", to: "2026-11-02" }, { db, requestId: randomUUID() })).rejects.toBeInstanceOf(OwnerPortalNotFoundError);
      expect(read).toHaveBeenCalledOnce();
    } finally {
      read.mockRestore();
    }
    expect(await withTenant(db, f.org, tx => tx.auditLog.count({ where: { action: "owner_statement.view" } }))).toBe(0);
    expect(await facts(f.org)).toEqual(original);
  });

  it("rolls back statement audit when the entitled owner is replaced during publication", async () => {
    const f = await fixture();
    await append(f, "MAD", "0.19", "2026-11-02T12:00:00Z");
    const replacement = await withTenant(db, f.org, tx => tx.owner.create({ data: { organizationId: f.org, displayName: "Replacement entitled owner" } }));
    const original = await facts(f.org), writeAuditEvent = auditWriter.writeAuditEvent;
    const wrote = vi.spyOn(auditWriter, "writeAuditEvent").mockImplementationOnce(async (tx, event) => {
      await writeAuditEvent(tx, event);
      await withTenant(db, f.org, async current => {
        const archivedAt = new Date();
        await current.ownerPortalAccess.updateMany({ where: { userAccountId: f.account.id, ownerId: f.owner.id, archivedAt: null }, data: { archivedAt } });
        await current.propertyOwner.updateMany({ where: { propertyId: f.property.id, ownerId: f.owner.id, archivedAt: null }, data: { archivedAt } });
        await current.propertyOwner.create({ data: { organizationId: f.org, propertyId: f.property.id, ownerId: replacement.id, shareBps: 10000, isPrimary: true } });
        await current.ownerPortalAccess.create({ data: { organizationId: f.org, userAccountId: f.account.id, ownerId: replacement.id } });
      });
    });
    const period = { from: "2026-11-02", to: "2026-11-02" };
    try {
      await expect(getOwnerStatement(f.ctx, f.property.id, period, { db, requestId: randomUUID() })).rejects.toBeInstanceOf(OwnerPortalNotFoundError);
      expect(wrote).toHaveBeenCalledOnce();
    } finally {
      wrote.mockRestore();
    }
    await expect(getOwnerStatement(f.ctx, f.property.id, period, { db, requestId: randomUUID() })).rejects.toBeInstanceOf(OwnerPortalNotFoundError);
    expect(await withTenant(db, f.org, tx => tx.auditLog.count({ where: { action: "owner_statement.view" } }))).toBe(0);
    expect(await facts(f.org)).toEqual(original);
  });
});
