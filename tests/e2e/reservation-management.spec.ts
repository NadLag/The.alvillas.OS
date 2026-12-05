import { selectPaymentAccount } from "./support/payment-account-picker";
import { expect, test, type Locator } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { ensureE2EAdmin, e2eEmail, completeE2EAdminMfa, waitForE2EAdminLoginWindow } from "./support/auth";
import { reservationManagementFixture, reservationAcceptanceRows, reservationPayoutBank, reservationPayoutEvidence } from "./support/reservation-management";

test.describe("F-RES-01-16 complete reservation management", () => {
  test.skip(!process.env.DATABASE_URL, "DATABASE_URL is required for actual reservation acceptance");
  test("imports, deduplicates, modifies, cancels and reviews calendar health in EN/FR/RTL", async ({ page }, info) => {
    test.setTimeout(180000);
    const suffix = `${info.project.name}-${Date.now()}`, email = e2eEmail(`res-management-${suffix}`, info.project.name), password = process.env.ADMIN_PASSWORD ?? "correct horse battery staple";
    await ensureE2EAdmin(email, password);
    const fixture = await reservationManagementFixture(suffix);
    await page.goto("/en/login"); await waitForE2EAdminLoginWindow(page, email);
    await page.getByTestId("login-email").fill(email); await page.getByTestId("login-password").fill(password); await page.getByTestId("login-submit").click(); await completeE2EAdminMfa(page, email);
    await expect(page).toHaveURL(/\/en\/app$/u);
    const submitImport=async(importer:Locator)=>{
      const submitted=page.waitForResponse(response=>response.request().method()==="POST"&&Boolean(response.request().headers()["next-action"])&&
        new URL(response.url()).pathname.endsWith("/app/reservations/calendar")&&Boolean(response.request().postData()?.includes(fixture.propertyId)));
      await importer.locator("button[type=submit]").click();expect((await submitted).ok()).toBe(true);
      await expect(importer.getByRole("status")).toBeVisible();
    };
    let reservationId = "";
    for (const [index, locale] of ["en", "fr", "ar"].entries()) {
      const month = String(index + 4).padStart(2, "0"), checkIn = `2029-${month}-10`, checkOut = `2029-${month}-14`;
      await page.goto(`/${locale}/app/reservations/calendar?property=${fixture.propertyId}&start=2029-${month}-01&end=2029-${String(index + 5).padStart(2, "0")}-01`);
      await expect(page.getByTestId("reservation-calendar-page")).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
      const importer = page.getByTestId("import-reservations"); await importer.locator("..").locator("summary").click();
      await importer.locator('select[name="propertyId"]').selectOption(fixture.propertyId);
      await importer.getByTestId("reservation-import-csv").fill(`Confirmation code,Start date,End date,Guest,Guest email,Currency,Gross earnings\nHM-${locale}-${suffix},${checkIn},${checkOut},Guest ${locale},${locale}-${suffix}@example.test,MAD,5000.25`);
      await submitImport(importer);
      await expect(page.getByTestId("calendar-reservation").filter({ hasText: `Guest ${locale}` })).toHaveCount(1);

      await submitImport(importer);
      await expect(page.getByTestId("calendar-reservation").filter({ hasText: `Guest ${locale}` })).toHaveCount(1);
      await page.getByTestId("calendar-reservation").filter({ hasText: `Guest ${locale}` }).getByRole("link").click();
      await expect(page.getByTestId("reservation-detail-page")).toBeVisible(); reservationId = page.url().split("/").at(-1)!;
      await expect(page.getByTestId("reservation-financial-snapshot")).toHaveCount(1);
      const modify = page.getByTestId("modify-reservation"); await modify.locator("..").locator("summary").click();
      await modify.locator('input[name="checkOut"]').fill(`2029-${month}-16`);
      await modify.locator('input[name="adultCount"]').fill("2");
      await modify.locator('input[name="childCount"]').fill("1");
      await modify.locator('textarea[name="reason"]').fill("Guest requested two additional nights");
      await modify.getByRole("button").click();
      await expect(page.getByTestId("reservation-version")).toHaveText("2");
      await expect(modify.locator('input[name="adultCount"]')).toHaveValue("2");
      await expect(modify.locator('input[name="childCount"]')).toHaveValue("1");
      await expect(page.getByTestId("reservation-history-row")).toHaveCount(2); await expect(page.getByTestId("reservation-financial-snapshot")).toHaveCount(2);
      const transition = page.getByTestId("transition-reservation"); await transition.locator('select[name="status"]').selectOption("CANCELLED"); await transition.locator('textarea[name="reason"]').fill("Guest confirmed cancellation; reconcile separately"); await transition.getByRole("button").click();
      await expect(page.getByTestId("reservation-version")).toHaveText("3"); await expect(page.getByTestId("reservation-financial-snapshot")).toHaveCount(3);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    }
    const rows = await reservationAcceptanceRows(fixture.propertyId);
    expect(rows.reservations).toHaveLength(3); expect(rows.reservations.every(r => r.status === "CANCELLED")).toBe(true); expect(rows.tasks).toHaveLength(6); expect(rows.tasks.every(task => task.state === "CANCELLED")).toBe(true); expect(rows.snapshots).toBe(9);
    const bank = await reservationPayoutBank(fixture.propertyId);
    for (const locale of ["en", "fr", "ar"] as const) {
      const sourceId = `PAYOUT-${locale}-${suffix}`, transactionId = `TX-${locale}-${suffix}`;
      await page.goto(`/${locale}/app/reservations/calendar?property=${fixture.propertyId}&start=2029-09-01&end=2029-10-01`);
      const payoutImport = page.getByTestId("import-reservations"); await payoutImport.locator("..").locator("summary").click(); await payoutImport.getByTestId("reservation-import-csv").fill(`Confirmation code,Start date,End date,Guest,Currency,Gross earnings\n${sourceId},2029-09-10,2029-09-14,${sourceId},MAD,5500.00`); await submitImport(payoutImport);
      await page.getByTestId("calendar-reservation").filter({ hasText: sourceId }).getByRole("link").click(); await expect(page.getByTestId("reservation-detail-page")).toBeVisible(); const payoutReservationId = page.url().split("/").at(-1)!;
      const payoutReference = await page.getByRole("heading", { level: 1 }).innerText();
      await page.goto(`/${locale}/app/reservations`);
      const payoutCsv = `source_reservation_id,source_payout_id,source_transaction_id,currency,gross_amount,platform_fee,expected_payout,actual_receipt,reason,action\n${sourceId},PO-${suffix},${transactionId},MAD,5500.00,300.00,5200.00,5150.00,Bank fee,Review payout`;
      for (let attempt = 0; attempt < 2; attempt++) {
        await selectPaymentAccount(page,"airbnb-settlement-account",bank.id); await page.getByTestId("airbnb-settlement-csv").fill(payoutCsv);
        const completed = page.waitForResponse(response => response.request().method() === "POST" && Boolean(response.request().headers()["next-action"]) && new URL(response.url()).pathname.endsWith("/reservations"));
        await page.getByTestId("airbnb-settlement-submit").click(); expect((await completed).status()).toBeLessThan(400);
        await expect(page.getByTestId("airbnb-settlement-variance").filter({ hasText: fixture.propertyName }).filter({ hasText: payoutReference })).toHaveAttribute("data-variance", "50.00");
      }
      const payoutBefore = await reservationPayoutEvidence(fixture.propertyId, transactionId); expect(payoutBefore).toMatchObject({ settlements: 1, originals: 2, reversals: 0 });
      expect(payoutBefore.reconciliationEvidence).toHaveLength(1);
      expect(payoutBefore.reconciliationEvidence).toMatchObject([{ reconciliation: { provider: "OTA", sourceType: "AIRBNB_SETTLEMENT", state: "OPEN_VARIANCE", plan: { unit: "MONEY:MAD", expected: "5200.00", actual: "5150.00", variance: "-50.00", reason: "Bank fee", varianceAction: "Review payout" } } }]);
      await page.goto(`/${locale}/app/reservations/${payoutReservationId}`); const cancelPayout = page.getByTestId("transition-reservation"); await cancelPayout.locator('select[name="status"]').selectOption("CANCELLED"); await cancelPayout.locator('textarea[name="reason"]').fill("Cancellation of paid OTA acceptance booking"); await cancelPayout.getByRole("button").click(); await expect(page.getByTestId("reservation-version")).toHaveText("2");
      const refundPayout = page.getByTestId("refund-reservation"); await refundPayout.locator("..").locator("summary").click(); await refundPayout.locator('textarea[name="reason"]').fill("Full OTA refund including actual payout receipt"); await refundPayout.getByRole("button").click(); await expect(page.getByTestId("reservation-version")).toHaveText("3");
      const payoutAfter = await reservationPayoutEvidence(fixture.propertyId, transactionId); expect(payoutAfter).toMatchObject({ settlements: 1, originals: 2, reversals: 2, zeroBalances: true }); expect(payoutAfter.fingerprint).toBe(payoutBefore.fingerprint);
      expect(payoutAfter.reconciliationEvidence).toEqual(payoutBefore.reconciliationEvidence);
      await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
      await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      const reflow = await page.evaluate(() => ({ fits: document.documentElement.scrollWidth <= innerWidth,
        offenders: Array.from(document.querySelectorAll(".reservation-management-page *")).map(element => {
          const box = element.getBoundingClientRect(); return { tag: element.tagName, class: element.className,
            left: box.left, right: box.right, width: box.width };
        }).filter(box => box.right > innerWidth + 1 || box.left < -1).slice(0, 8) }));
      expect(reflow.fits, JSON.stringify(reflow.offenders)).toBe(true);
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
      await page.screenshot({ path: info.outputPath(`reasoned-refund-${locale}.png`), fullPage: true });
      await page.evaluate(() => { document.documentElement.style.fontSize = ""; });
    }
    await page.goto(`/en/app/reservations/calendar?property=${fixture.propertyId}&start=2029-04-01&end=2029-05-01`);
    const connect = page.getByTestId("connect-reservation-feed"); await connect.locator('select[name="propertyId"]').selectOption(fixture.propertyId); await connect.locator('input[name="name"]').fill(`Feed ${suffix}`); await connect.locator('input[name="url"]').fill("https://ical-reservation-acceptance.invalid/calendar.ics"); await connect.getByRole("button").click(); await expect(connect.getByRole("status")).toBeVisible();
    const feed = page.getByTestId("reservation-feed").filter({ hasText: `Feed ${suffix}` });
    const syncCompleted = page.waitForResponse(response => response.request().method() === "POST" && Boolean(response.request().headers()["next-action"]) && new URL(response.url()).pathname.endsWith("/reservations/calendar"));
    await feed.getByTestId("sync-reservation-feed").getByRole("button").click();
    expect((await syncCompleted).status()).toBeLessThan(400);
    await expect(feed.getByTestId("sync-reservation-feed").getByRole("alert")).toBeVisible();
    await expect(page.getByTestId("reservation-exception").filter({ hasText: "Calendar sync failed" })).toBeVisible();
    await feed.getByTestId("toggle-reservation-feed").getByRole("button").click(); await expect(feed).toContainText("Sync paused");
    await page.goto("/en/app"); await expect(page.getByTestId("reservation-command-exceptions")).toBeVisible();
    await page.context().clearCookies(); await page.goto(`/en/app/reservations/${reservationId}`); await expect(page).toHaveURL(/\/en\/login/u);
  });
});
