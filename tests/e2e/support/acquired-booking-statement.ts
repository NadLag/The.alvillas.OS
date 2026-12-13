import { createHash, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { expect, type Page } from "@playwright/test";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { calendarDateAt, formatCurrency } from "@/i18n/format";
import { hashPassword } from "@/platform/auth/password";
import { withTenant } from "@/platform/db/tenant";
import { bootstrapOrganizationId as organizationId } from "@/platform/identity/bootstrap";
import { LedgerCalendarRepository } from "@/platform/ledger/ledger-calendar-repository";
import { Money } from "@/platform/money/money";
import en from "../../../messages/en.json" with { type: "json" };
import fr from "../../../messages/fr.json" with { type: "json" };

export async function verifyAcquiredBookingStatement(db: PrismaClient, coordinator: Page, input: { ownerId: string; propertyId: string; payoutId: string }) {
  const browser = coordinator.context().browser();
  if (!browser) throw new Error("The owner statement requires a separate authenticated browser context");
  const email = `acquisition-statement-${randomUUID()}@owned-golden-path.test`;
  const password = `${randomUUID()}-Ab9!`;
  const passwordHash = await hashPassword(password);
  const fixture = await withTenant(db, organizationId, async tx => {
    const owner = await tx.owner.findUniqueOrThrow({ where: { id: input.ownerId } });
    const payout = await tx.ownerPayout.findUniqueOrThrow({ where: { id: input.payoutId } });
    expect(payout).toMatchObject({ ownerId: owner.id, propertyId: input.propertyId });
    expect(payout.reversalTransactionId).toBeTruthy();
    const person = await tx.person.create({ data: { organizationId, displayName: owner.displayName } });
    const account = await tx.userAccount.create({ data: { organizationId, personId: person.id, email, passwordHash, status: "ACTIVE" } });
    await tx.ownerPortalAccess.create({ data: { organizationId, userAccountId: account.id, ownerId: owner.id } });
    const other = await tx.owner.create({ data: { organizationId, displayName: "Unrelated synthetic statement owner" } });
    const denied = await tx.property.create({ data: { organizationId, name: "Unrelated statement property", addressLine1: "Synthetic address", city: "Marrakech",
      propertyType: "VILLA", bedrooms: 1, bathrooms: 1, maxGuests: 2, amenities: [], photoUrls: [] } });
    await tx.propertyOwner.create({ data: { organizationId, ownerId: other.id, propertyId: denied.id, shareBps: 10000 } });
    const configured = await new LedgerCalendarRepository(tx, organizationId).configuration();
    return { account, denied, payout, timezone: configured.timezone };
  });
  const now = new Date();
  const query = new URLSearchParams({ from: calendarDateAt(new Date(now.getTime() - 86400000), fixture.timezone), to: calendarDateAt(now, fixture.timezone), currency: "MAD" });
  const ownerBrowser = await browser.newContext({ baseURL: new URL(coordinator.url()).origin });
  try {
    const page = await ownerBrowser.newPage();
    await page.goto("/en/login");
    await page.getByTestId("login-email").fill(email);
    await page.getByTestId("login-password").fill(password);
    await page.getByTestId("login-submit").click();
    await expect(page).toHaveURL(/\/en\/app/u);
    const forbidden = await page.request.get(`/en/app/owner-portal/properties/${fixture.denied.id}/statement-download?${query}&format=pdf`, { maxRetries: 0 });
    expect(forbidden.status()).toBe(404);
    const hashes: string[] = [];
    const normalize = (text: string) => text.normalize("NFKC").replace(/\s+/gu, " ");
    const closing = Money.of("3927.02", "MAD");
    for (const locale of ["en", "fr"] as const) {
      const route = `/${locale}/app/owner-portal/properties/${input.propertyId}`;
      await page.goto(`${route}?${query}`);
      await expect(page.getByTestId("owner-statement-page")).toBeVisible();
      await expect(page.getByTestId("owner-statement-opening")).toHaveAttribute("data-amount", "0.00");
      await expect(page.getByTestId("owner-statement-credits")).toHaveAttribute("data-amount", "6137.52");
      await expect(page.getByTestId("owner-statement-debits")).toHaveAttribute("data-amount", "2210.50");
      await expect(page.getByTestId("owner-statement-closing")).toHaveAttribute("data-amount", "3927.02");
      const downloaded = await page.request.get(`${route}/statement-download?${query}&format=pdf`, { maxRetries: 0 });
      expect(downloaded.status()).toBe(200);
      expect(downloaded.headers()["content-type"]).toContain("application/pdf");
      expect(downloaded.headers()["cache-control"]).toContain("no-store");
      const bytes = await downloaded.body();
      const loading = getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, useWorkerFetch: false, useWasm: false, disableFontFace: true, verbosity: 0 });
      try {
        const pdf = await loading.promise;
        const pages: string[] = [];
        for (let index = 1; index <= pdf.numPages; index++) {
          const content = await (await pdf.getPage(index)).getTextContent();
          pages.push(...content.items.flatMap(item => "str" in item ? [item.str] : []));
        }
        const text = normalize(pages.join(" "));
        const labels = { en, fr }[locale].OwnerStatementDocuments;
        expect(text).toContain(normalize(labels.title));
        expect(text).toContain(normalize(labels.closingBalance));
        expect(text).toContain(normalize(formatCurrency(locale, closing)));
        hashes.push(createHash("sha256").update(bytes).digest("hex"));
      } finally {
        await loading.destroy();
      }
    }
    await withTenant(db, organizationId, async tx => {
      const events = await tx.auditLog.findMany({ where: { organizationId, actorId: fixture.account.id, resourceId: input.propertyId, action: "owner_statement.downloaded" } });
      expect(events).toHaveLength(2);
      for (const sha256 of hashes) expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ after: expect.objectContaining({ sha256 }) })]));
      expect(await tx.ownerPayout.findUniqueOrThrow({ where: { id: input.payoutId } })).toEqual(fixture.payout);
    });
  } finally {
    await ownerBrowser.close();
  }
}
