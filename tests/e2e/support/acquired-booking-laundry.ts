import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { expect } from "@playwright/test";
import { createConfigRuleVersion } from "@/modules/config/application/config-service";
import { createSupplier } from "@/modules/finance/application/supplier-service";
import { getExpectedLaundryInvoice, previewExpectedLaundryInvoice, publishExpectedLaundryInvoice } from "@/modules/inventory/application/expected-laundry-invoice-service";
import { createLaundryBatch, getLaundryBatch, previewLaundryBatch, recordLaundryBatchEvent } from "@/modules/inventory/application/laundry-batch-service";
import { InventoryRepository } from "@/modules/inventory/infrastructure/inventory-repository";
import type { AccountActorContext } from "@/platform/authz/session-context";
import { laundrySupplierPricePolicyKey } from "@/platform/config/laundry-pricing-policy";
import { withTenant } from "@/platform/db/tenant";
import { nativeLaundryEvent } from "../../integration/support/laundry-batch-fixture";

export async function verifyAcquiredBookingLaundry(db: PrismaClient, ctx: AccountActorContext & { personId: string }, reservationId: string, settlementId: string) {
  const { organizationId } = ctx;
  const deps = { db, requestId: randomUUID(), ipAddress: null };
  const fixture = await withTenant(db, organizationId, async tx => {
    const reservation = await tx.reservation.findUniqueOrThrow({ where: { id: reservationId } });
    const settlement = await tx.airbnbSettlement.findUniqueOrThrow({ where: { id: settlementId } });
    const item = await tx.inventoryItem.findFirstOrThrow({ where: { organizationId, key: "bath_towel", category: "LINEN" } });
    const home = await tx.inventoryLocation.findFirstOrThrow({ where: { organizationId, propertyId: reservation.propertyId, kind: "PROPERTY" } });
    const stocktake = await tx.inventoryStocktake.findFirstOrThrow({ where: { organizationId, itemId: item.id, locationId: home.id }, include: { movement: true } });
    expect(stocktake.countedQuantity).toBe(9n);
    const locations = [];
    for (const [kind, label] of [["IN_TRANSIT", "Acquired villa to laundry"], ["LAUNDRY", "Acquired villa linen laundry"], ["IN_TRANSIT", "Laundry return to acquired villa"]]) {
      locations.push(await tx.inventoryLocation.create({ data: { organizationId, kind, label } }));
    }
    return { reservation, settlement, item, home, stocktake, locations };
  });
  const { item, home, reservation } = fixture;
  const [outbound, laundry, inbound] = fixture.locations;
  const position = (locationId: string) => withTenant(db, organizationId, tx => new InventoryRepository(tx, organizationId).position(locationId, item.id));
  expect((await position(home.id)).quantity).toBe("9");
  const supplier = await createSupplier(ctx, { displayName: "Acquired villa linen laundry", category: "LAUNDRY", idempotencyKey: randomUUID(),
    reason: "Approve the laundry supplier for this isolated test villa" }, deps);
  const quoteInput = { key: laundrySupplierPricePolicyKey(supplier.id), scopeType: "property" as const, scopeId: reservation.propertyId,
    lifecycle: "ACTIVE" as const, effectiveFrom: new Date("2020-01-01"), reason: "Approve the checked unit terms for the original linen" };
  const price = (amount: string) => JSON.stringify({ currency: "MAD", prices: [{ item: item.key, unit: item.unit, amount }],
    billing: { quantityBasis: "WASHED", billableConditions: ["USABLE"] } });
  const quote = await createConfigRuleVersion(ctx, { ...quoteInput, valueJson: price("15.90") }, deps);
  const draft = { sourceLocationId: home.id, outboundTransitId: outbound.id, laundryLocationId: laundry.id, inboundTransitId: inbound.id,
    returnLocationId: home.id, supplierId: supplier.id, reservationId, lines: [{ itemId: item.id, condition: "USABLE", quantity: "4" }],
    reason: "Review four towels from the original checkout stocktake" };
  const review = await previewLaundryBatch(ctx, draft, deps);
  const command = { draft: review.draft, reviewFingerprint: review.reviewFingerprint, idempotencyKey: randomUUID() };
  const batch = await createLaundryBatch(ctx, command, deps);
  expect((await createLaundryBatch(ctx, command, deps)).batchId).toBe(batch.batchId);
  const [line] = batch.lines;
  const workerContext = { ...ctx, authContext: { ...ctx.authContext, personId: ctx.personId } };
  const track = nativeLaundryEvent.bind(null, { ctx: workerContext, deps }, batch.batchId);
  const sent = await track("SEND", [{ lineId: line.id, from: "ORIGIN", quantity: "4" }]);
  expect((await position(home.id)).quantity).toBe("5");
  expect((await position(outbound.id)).quantity).toBe("4");
  expect((await recordLaundryBatchEvent(ctx, sent.command, deps)).eventId).toBe(sent.receipt.eventId);
  await track("RECEIVE_LAUNDRY", [{ lineId: line.id, from: "OUTBOUND", quantity: "4" }]);
  await track("WASH_COMPLETE", [{ lineId: line.id, from: "LAUNDRY_PENDING", quantity: "4" }]);
  await track("DISPATCH_RETURN", [{ lineId: line.id, from: "CLEAN_READY", quantity: "4" }]);
  await track("RECEIVE_RETURN", [{ lineId: line.id, from: "INBOUND_CLEAN", quantity: "4" }]);
  await track("CLOSE", []);
  expect((await getLaundryBatch(ctx, { id: batch.batchId }, deps)).sequence).toBeGreaterThan(0);

  const estimate = await previewExpectedLaundryInvoice(ctx, { batchId: batch.batchId, quoteVersionId: quote.id, pricingPropertyId: reservation.propertyId,
    priceAt: new Date().toISOString(), reason: "Assess the charge for four washed towels at the retained rate" }, deps);
  expect(estimate.result).toMatchObject({ total: "63.60", currency: "MAD" });
  const publish = { draft: estimate.draft, reviewFingerprint: estimate.reviewFingerprint, idempotencyKey: randomUUID() };
  const admitted = await publishExpectedLaundryInvoice(ctx, publish, deps);
  expect((await publishExpectedLaundryInvoice(ctx, publish, deps)).assessmentId).toBe(admitted.assessmentId);
  await createConfigRuleVersion(ctx, { ...quoteInput, valueJson: price("17.20"), reason: "Record the later supplier rate while retaining the assessed price" }, deps);
  const retained = await getExpectedLaundryInvoice(ctx, { id: admitted.assessmentId }, deps);
  expect(retained.receipt).toMatchObject({ draft: { quoteVersionId: quote.id }, result: { total: "63.60", currency: "MAD" } });

  await withTenant(db, organizationId, async tx => {
    const locations = [home, outbound, laundry, inbound];
    const ledger = await tx.inventoryMovement.groupBy({ by: ["locationId"], where: { organizationId, itemId: item.id, locationId: { in: locations.map(location => location.id) } }, _sum: { quantityDelta: true } });
    const inventory = new InventoryRepository(tx, organizationId);
    for (const location of locations) {
      const total = ledger.find(entry => entry.locationId === location.id)?._sum.quantityDelta?.toFixed(0) ?? "0";
      expect(total).toBe(location.id === home.id ? "9" : "0");
      expect((await inventory.position(location.id, item.id)).quantity).toBe(total);
    }
    expect(await tx.inventoryStocktake.findUniqueOrThrow({ where: { id: fixture.stocktake.id }, include: { movement: true } })).toEqual(fixture.stocktake);
    expect(await tx.airbnbSettlement.findUniqueOrThrow({ where: { id: settlementId } })).toEqual(fixture.settlement);
  });
}
