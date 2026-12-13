import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { withTenant } from "@/platform/db/tenant";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { Money } from "@/platform/money/money";
import { encryptSecret } from "@/platform/auth/secret-encryption";
import type { FinanceActorContext } from "@/modules/finance/application/finance-access";
import { createOwnerPayout, submitOwnerPayout } from "@/modules/finance/application/owner-payout-service";
import { payOwnerPayout, scheduleOwnerPayout } from "@/modules/finance/application/owner-payout-payment-service";
import { FinanceRepository } from "@/modules/finance/infrastructure/finance-repository";

export const payoutTestGrants = ["financial_transaction:view", "financial_transaction:export", "financial_transaction:reconcile",
  "financial_attachment:view", "financial_attachment:create", "financial_attachment:export", "reservation:view", "owner:view", "property:view"];

export async function createTestDirectPayout(db: PrismaClient, actor: FinanceActorContext, fundingCode = "OTA_CLEARING_AIRBNB") {
  const { organizationId, actorId } = actor;
  const reference = randomUUID();
  const source = await withTenant(db, organizationId, async tx => {
    const rules = new ConfigRuleRepository(tx, organizationId), finance = new FinanceRepository(tx, organizationId);
    const property = await tx.property.create({ data: { organizationId, name: "Direct settlement " + reference.slice(-6),
      addressLine1: "Dedicated local villa", city: "Marrakech", propertyType: "VILLA", bedrooms: 1, bathrooms: 1, maxGuests: 2, amenities: [], photoUrls: [] } });
    const owner = await tx.owner.create({ data: { organizationId, displayName: "Direct payout recipient " + reference.slice(-6) } });
    const ownerId = owner.id, propertyId = property.id;
    await tx.propertyOwner.create({ data: { organizationId, ownerId, propertyId } });
    const method = await tx.ownerPayoutMethod.create({ data: { organizationId, ownerId, label: "Fictional platform recipient",
      methodType: "BANK_TRANSFER", accountHolderName: owner.displayName, currency: "MAD", countryCode: "MA",
      detailsEncrypted: encryptSecret("Dedicated fictional recipient " + reference), maskedAccount: "****0471" } });
    const from = new Date("2020-01-01");
    const existing = await rules.resolve({ key: "finance.accounting_periods", scopes: [{ scopeType: "organization", scopeId: null }] });
    if (!existing) await rules.createVersion({ key: "finance.accounting_periods", scopeType: "organization", effectiveFrom: from,
      value: { timezone: "UTC", allow_early_close: false, max_reopen_seconds: 60 }, createdBy: actorId, reason: "Dedicated settlement calendar" });
    await rules.createVersion({ key: "finance.transaction_attachments", scopeType: "organization", effectiveFrom: from, createdBy: actorId,
      value: { source: "ORIGINAL_SEALED_FINANCIAL_TRANSACTION", content_types: ["application/pdf", "image/png"], max_bytes: 1048576,
        intent_lifetime_seconds: 600, storage_read_ttl_seconds: 30, encryption: "APP_MANAGED_AUTHENTICATED_ENCRYPTION",
        history: "APPEND_ONLY_WITH_RETAINED_SUPERSEDED_FILES", rate_limit: { requests: 1000, window_seconds: 3600 } },
      reason: "Owned direct payment receipt handling" });
    const commission = await rules.createVersion({ key: "finance.commission", scopeType: "property", scopeId: propertyId,
      effectiveFrom: from, value: { rate_bps: 2000, basis: "GROSS_ACCOMMODATION", accrual_event: "ON_CONFIRMATION" },
      createdBy: actorId, reason: "Dedicated direct payout terms" });
    const stay = await tx.reservation.create({ data: { organizationId, propertyId, reference: "DIRECT-" + reference.slice(-10),
      source: "AIRBNB", guestName: "Fictional private guest", checkIn: new Date("2021-01-11"), checkOut: new Date("2021-01-14"),
      nights: 3, idempotencyKey: randomUUID(), createdBy: actorId } });
    const snapshot = await finance.createCommissionSnapshot({ reservationId: stay.id, propertyId, ownerId, configRuleId: commission.id,
      shareBps: 10000, commissionRateBps: 2000, commissionBasis: "GROSS_ACCOMMODATION", accrualEvent: "ON_CONFIRMATION", createdBy: actorId,
      snapshotValue: { config_rule_version: commission.version, payout_rule: { cadence: "OTA_SPLIT_EXPECTED_SETTLEMENT", hold_days: 0 },
        approval_thresholds: { thresholds: [] } } });
    const funding = await finance.ensureLedgerAccount({ code: fundingCode, name: "Dedicated clearing", accountType: "ASSET_LOCATION", normalSide: "DEBIT" });
    const claim = await finance.ensureLedgerAccount({ code: "OWNER_PAYABLE", name: "Owner payable", accountType: "CLAIM_OWNERSHIP", normalSide: "CREDIT" });
    const dimensions = { owner_id: ownerId, property_id: propertyId, reservation_id: stay.id };
    const amount = Money.of("51.09", "MAD");
    await finance.createFinancialTransaction({ reference: "OPENING:" + reference, idempotencyKey: randomUUID(),
      occurredAt: new Date(), createdBy: actorId, description: "Measured claim for fictional payout",
      postings: [{ ledgerAccountId: funding.id, amount, side: "DEBIT", bucket: "REVENUE_RECEIPT", dimensions },
        { ledgerAccountId: claim.id, amount, side: "CREDIT", bucket: "OWNER_REVENUE", dimensions }] });
    return { ownerId, propertyId, reservationId: stay.id, fundingAccountId: funding.id, payoutMethodId: method.id, snapshot };
  });
  const { snapshot, ...terms } = source;
  const expectedSettlementAt = "2021-02-05T09:00:00.000Z", reason = "Original platform payment verification";
  const draft = await createOwnerPayout(actor, { ...terms, expectedSettlementAt, reason, purpose: "Fictional platform payout",
    amount: "20.03", currency: "MAD", idempotencyKey: randomUUID() }, { db });
  const submitted = await submitOwnerPayout(actor, { id: draft.id, expectedVersion: 1, reason }, { db });
  const scheduled = await scheduleOwnerPayout(actor, { id: draft.id, expectedVersion: submitted.version, scheduledFor: expectedSettlementAt, reason }, { db });
  const paid = await payOwnerPayout(actor, { id: draft.id, expectedVersion: scheduled.version, paymentReference: reference, reason }, { db });
  if (!paid.transactionId) throw new Error("Sealed payment required");
  return { ...terms, snapshot, payoutId: draft.id, version: paid.version, reference, transactionId: paid.transactionId };
}
