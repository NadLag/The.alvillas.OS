import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { createElement } from "react";
import { Document, Page, Text, renderToBuffer } from "@react-pdf/renderer";
import { expect, test, type Page as BrowserPage } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { z } from "zod";
import { formatCurrencyAmount } from "@/i18n/format";
import { ownerLedgerPath } from "@/modules/finance/domain/owner-ledger";
import { completeE2EAdminMfa, e2eEmail, ensureE2EAdmin, waitForE2EAdminLoginWindow } from "./support/auth";
import en from "../../messages/en.json" with { type: "json" };
import fr from "../../messages/fr.json" with { type: "json" };
import ar from "../../messages/ar.json" with { type: "json" };

async function authenticate(page: BrowserPage, project: string) {
  const password = randomUUID() + "-Qa!", email = e2eEmail("direct-" + randomUUID().slice(0, 8), project);
  await ensureE2EAdmin(email, password);
  await page.goto("/en/login");
  await waitForE2EAdminLoginWindow(page, email);
  await page.getByTestId("login-email").fill(email);
  await page.getByTestId("login-password").fill(password);
  await page.getByTestId("login-submit").click();
  await completeE2EAdminMfa(page, email);
  await expect(page).toHaveURL(/\/en\/app$/u);
  return z.object({ user: z.object({ id: z.uuid() }) }).parse(await (await page.request.get("/api/auth/session")).json()).user.id;
}

for (const locale of ["en", "fr", "ar"] as const) test("Review an original OTA payment receipt in " + locale, async ({ page, browser }, info) => {
  test.setTimeout(300_000);
  const url = new URL(process.env.DATABASE_URL ?? "invalid:");
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || !(url.pathname.startsWith("/alvillas_automation_") ||
    process.env.GITHUB_ACTIONS === "true" && url.pathname === "/alvillas_os")) throw new Error("Owned local fixtures required");
  const viewport = { width: 360, height: 850 };
  const other = await browser.newContext({ baseURL: info.project.use.baseURL, viewport });
  const copy = { en, fr, ar }[locale];
  try {
    const payer = await authenticate(page, info.project.name), reviewer = await other.newPage();
    expect(await authenticate(reviewer, info.project.name)).not.toBe(payer);
    const { stdout } = await promisify(execFile)(process.execPath, ["node_modules/tsx/dist/cli.mjs", "tests/e2e/support/direct-payout-fixture-worker.ts", payer],
      { windowsHide: true, timeout: 120000 });
    const source = z.strictObject({ transactionId: z.uuid(), ownerId: z.uuid(), propertyId: z.uuid(), reference: z.uuid() }).parse(JSON.parse(stdout));
    const path = "/" + locale + "/app/finance/attachments?transactionId=" + source.transactionId;
    const pdf = await renderToBuffer(createElement(Document, {}, createElement(Page, { size: "A5" },
      createElement(Text, {}, "Fictional direct payment to the owner · 20.03 MAD · " + source.reference))));
    await page.goto(path);
    await page.getByTestId("attachment-kind").selectOption("RECEIPT");
    await page.getByTestId("attachment-file").setInputFiles({ name: "direct-payment.pdf", mimeType: "application/pdf", buffer: pdf });
    await page.getByTestId("attachment-reason").fill("Original fictional platform receipt");
    await page.getByTestId("attachment-submit").click();
    await expect(page.getByTestId("attachment-history-item")).toHaveCount(1);
    await reviewer.goto(path);
    const file = reviewer.getByTestId("attachment-history-item");
    await file.getByTestId("direct-review").click();
    await expect(file.getByTestId("direct-status")).toHaveText(copy.DirectPayoutReceipt.OPEN);
    await expect(file.getByTestId("direct-submit")).toHaveCount(0);
    const download = reviewer.waitForEvent("download");
    await file.getByRole("button", { name: copy.FinancialAttachments.download, exact: true }).click();
    expect(await readFile(await (await download).path())).toEqual(pdf);
    await file.getByTestId("direct-review").click();
    await file.locator('[name="paymentReference"]').fill(source.reference);
    await file.locator('[name="currency"]').fill("MAD");
    await file.locator('[name="amount"]').fill("20.03");
    await file.locator('[name="confirmed"]').check();
    expect(await reviewer.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    expect((await new AxeBuilder({ page: reviewer }).analyze()).violations).toEqual([]);
    await file.getByTestId("direct-submit").click();
    await expect(file.getByTestId("direct-status")).toHaveText(copy.DirectPayoutReceipt.VERIFIED);
    await page.goto(ownerLedgerPath(locale, source.ownerId, source.propertyId) + "?fundsPage=1");
    await expect(page.getByTestId("owner-funds-direct")).toHaveText(formatCurrencyAmount(locale, "20.03", "MAD"));
    await expect(page.getByTestId("owner-funds-paid")).toHaveText(formatCurrencyAmount(locale, "0.00", "MAD"));
    await expect(page.getByTestId("owner-funds-summary")).not.toContainText(source.reference);
    await file.locator('[name="reason"]').fill("The platform sent a replacement receipt");
    await file.getByTestId("direct-submit").click();
    await expect(file.getByTestId("direct-status")).toHaveText(copy.DirectPayoutReceipt.WITHDRAWN);
    await page.reload();
    await expect(page.getByTestId("owner-funds-direct")).toHaveText(copy.OwnerPortal.funds.directUnavailable);
    await expect(page.getByTestId("owner-funds-movement")).toContainText(copy.OwnerPortal.funds.rails.PLATFORM_PENDING);
  } finally { await other.close(); }
});
