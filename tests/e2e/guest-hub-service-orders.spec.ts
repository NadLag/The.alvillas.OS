import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test as base, type Locator, type Page } from "@playwright/test";
import { build } from "esbuild";
import { z } from "zod";
import { formatCurrencyAmount, formatDate, formatNumber, formatRecipeQuantity } from "@/i18n/format";
import { ownedChefMenu } from "../support/chef-menu-definition";
import ar from "../../messages/ar.json" with { type: "json" };
import fr from "../../messages/fr.json" with { type: "json" };

const executeWorker = promisify(execFile);
let compiledWorker: ReturnType<typeof compileGuestOrderWorker> | undefined;

async function compileGuestOrderWorker() {
  const result = await build({
    entryPoints: ["tests/e2e/support/guest-service-order-fixture-worker.cts"],
    bundle: true,
    packages: "external",
    platform: "node",
    format: "cjs",
    write: false
  });
  return result.outputFiles[0].contents;
}

async function prepareGuestOrders(kind: "service" | "chef" | "grocery" | "transfer" | "categories") {
  compiledWorker ??= compileGuestOrderWorker();
  const worker = await compiledWorker;
  const scratch = resolve(".tmp");
  await mkdir(scratch, { recursive: true });
  const workspace = await mkdtemp(join(scratch, "guest-orders-"));
  const entry = join(workspace, "fixture.cjs");
  try {
    await writeFile(entry, worker, { flag: "wx" });
    const { stdout } = await executeWorker(process.execPath, [entry, kind], { encoding: "utf8", timeout: 60_000 });
    return z.object({ token: z.string().min(1), serviceKey: z.string().min(1) }).strict().parse(JSON.parse(stdout));
  } finally {
    await rm(entry, { force: true });
    await rmdir(workspace);
  }
}

type GuestOrderFixture = Awaited<ReturnType<typeof prepareGuestOrders>>;

// Resolve the native data before the tests request a browser context or page.
const test = base.extend<{ serviceOrder: GuestOrderFixture; transferOrder: GuestOrderFixture }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires fixture destructuring.
  serviceOrder: [async ({}, use) => {
    await use(await prepareGuestOrders("service"));
  }, { timeout: 65_000 }],
  // eslint-disable-next-line no-empty-pattern -- Playwright requires fixture destructuring.
  transferOrder: [async ({}, use) => {
    await use(await prepareGuestOrders("transfer"));
  }, { timeout: 65_000 }]
});

async function visitGuestOrders(page: Page, fixture: GuestOrderFixture) {
  const visited = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/guest-hub/visit");
  await page.goto(`/ar/guest#${fixture.token}`, { waitUntil: "domcontentloaded" });
  expect((await visited).status()).toBe(200);
  await page.waitForURL(/\/ar\/guest\/[a-f0-9-]{36}$/u);
  const orders = page.getByTestId("guest-service-order-entry");
  await expect(orders).toBeVisible();
  return { orders, serviceKey: fixture.serviceKey };
}

async function browseGuestServices(page: Page, orders: Locator) {
  const listed = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/service-orders/view"));
  await orders.getByRole("button", { name: ar.GuestServiceOrders.browse }).click();
  expect((await listed).status()).toBe(200);
}

test("an Arabic Guest Hub capability orders an approved native service", async ({ serviceOrder, page, context, request }) => {
  test.setTimeout(150000);
  const { orders, serviceKey } = await visitGuestOrders(page, serviceOrder);
  expect(await page.evaluate(() => document.documentElement.dir)).toBe("rtl");
  const guest = new URL(page.url());
  const linkId = guest.pathname.split("/").at(-1);
  const denied = await request.post(`/api/guest-hub/links/${linkId}/service-orders/view`, { headers: { Origin: guest.origin }, data: {} });
  expect(denied.status()).toBe(404);
  expect(denied.headers()["cache-control"]).toContain("no-store");
  await browseGuestServices(page, orders);
  const service = orders.getByRole("combobox", { name: ar.GuestServiceOrders.service, exact: true });
  await service.selectOption(serviceKey);
  await expect(service).toHaveValue(serviceKey);
  const quantity = orders.getByLabel(ar.GuestServiceOrders.quantity, { exact: true });
  await quantity.fill("2");
  const review = orders.getByTestId("guest-service-order-review");
  const total = formatCurrencyAmount("ar", "240.00", "MAD");
  const requestReview = async () => {
    const reviewed = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/service-orders/review"));
    await orders.getByRole("button", { name: ar.GuestServiceOrders.review }).click();
    expect((await reviewed).status()).toBe(200);
    await expect(review.getByText(total, { exact: true })).toBeVisible();
  };
  await requestReview();
  await review.getByRole("button", { name: ar.GuestServiceOrders.edit }).click();
  await expect(quantity).toHaveValue("2");
  await requestReview();
  await review.getByRole("checkbox", { name: ar.GuestServiceOrders.acknowledge }).check();
  const admitted = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/service-orders/admit"));
  await review.getByRole("button", { name: ar.GuestServiceOrders.submit }).click();
  expect((await admitted).status()).toBe(200);
  const receipt = orders.getByTestId("guest-service-order-receipt");
  await expect(receipt.getByText(ar.GuestServiceOrders.received, { exact: true })).toBeVisible();
  await expect(receipt.getByText(ar.GuestServiceOrders.orderState.REQUESTED, { exact: true })).toBeVisible();
  await expect(receipt.getByText(total, { exact: true })).toBeVisible();
  await context.setOffline(true);
  await expect(orders).toHaveCount(0);
});

test.describe("retained guest service requests", () => {
  test.describe.configure({ timeout: 150000 });
  let fixture: GuestOrderFixture;
  test.beforeAll(async () => { fixture = await prepareGuestOrders("service"); });

  test("a guest reopens a recorded service request in Arabic and French without a command nonce", async ({ page }) => {
    const { orders } = await visitGuestOrders(page, fixture);
    await browseGuestServices(page, orders);
    await orders.getByRole("button", { name: ar.GuestServiceOrders.review }).click();
    const review = orders.getByTestId("guest-service-order-review");
    await review.getByRole("checkbox", { name: ar.GuestServiceOrders.acknowledge }).check();
    await review.getByRole("button", { name: ar.GuestServiceOrders.submit }).click();
    await expect(orders.getByTestId("guest-service-order-receipt")).toBeVisible();

    const current = new URL(page.url());
    const link = current.pathname.split("/").at(-1);
    for (const [locale, labels] of [["ar", ar.GuestServiceOrders], ["fr", fr.GuestServiceOrders]] as const) {
      await page.goto(`/${locale}/guest/${link}`);
      await expect(orders.getByTestId("guest-service-order-receipt")).toHaveCount(0);
      const response = page.waitForResponse(reply => reply.request().method() === "POST" && reply.url().endsWith("/service-orders/status"));
      const status = orders.getByTestId("guest-service-order-status");
      await status.getByRole("button", { name: labels.viewStatus }).click();
      const reply = await response;
      expect(reply.status()).toBe(200);
      expect(reply.request().postData()).toBe("{}");
      expect(reply.headers()["cache-control"]).toBe("private, no-store");
      await expect(status.getByRole("listitem")).toHaveCount(1);
      await expect(status.getByText(labels.orderState.REQUESTED, { exact: true })).toBeVisible();
    }
  });
});

test.describe("released Chef menus", () => {
  test.describe.configure({ timeout: 150000 });
  let fixture: GuestOrderFixture;
  test.beforeAll(async () => { fixture = await prepareGuestOrders("chef"); });

  test("an Arabic guest can review an approved Chef menu with its listed allergens", async ({ page }) => {
    const { orders, serviceKey } = await visitGuestOrders(page, fixture);
    await browseGuestServices(page, orders);
    await expect(orders.getByRole("combobox", { name: ar.GuestServiceOrders.service, exact: true })).toHaveValue(serviceKey);
    const menu = orders.getByTestId("guest-chef-menu");
    await expect(menu.getByTestId("guest-chef-menu-price")).toHaveText(
      ar.GuestServiceOrders.chefMenu.rate.FIXED.replace("{amount}", formatCurrencyAmount("ar", "120.00", "MAD"))
    );
    await expect(menu.getByText(ar.GuestServiceOrders.chefMenu.servingsPerUnit, { exact: true })).toBeVisible();
    await expect(menu.getByText(ownedChefMenu.ingredients[0].name.ar, { exact: true })).toBeVisible();
    await expect(menu.getByText(ownedChefMenu.allergens[0].name.ar, { exact: true })).toBeVisible();
    await expect(orders.getByText(ownedChefMenu.preparation.ar, { exact: true })).toHaveCount(0);
    await orders.getByRole("button", { name: ar.GuestServiceOrders.review }).click();
    const review = orders.getByTestId("guest-service-order-review");
    await expect(review.getByText(formatCurrencyAmount("ar", "120.00", "MAD"), { exact: true })).toBeVisible();
    await expect(review.getByTestId("guest-chef-menu").getByText(ownedChefMenu.allergens[0].name.ar, { exact: true })).toBeVisible();
  });
});

test.describe("retained grocery requests", () => {
  test.describe.configure({ timeout: 150000 });
  let fixture: GuestOrderFixture;
  test.beforeAll(async () => { fixture = await prepareGuestOrders("grocery"); });

  test("an Arabic guest can submit exact grocery quantities with purchase instructions", async ({ page }) => {
    const { orders } = await visitGuestOrders(page, fixture);
    await browseGuestServices(page, orders);
    const editor = orders.getByTestId("grocery-items-editor");
    await editor.getByRole("button", { name: ar.Groceries.add, exact: true }).click();
    const unit = "كيلوغرام";
    const quantity = formatRecipeQuantity("ar", "0.100001");
    await editor.getByLabel(ar.Groceries.name, { exact: true }).fill("طماطم");
    await editor.getByLabel(ar.Groceries.quantity, { exact: true }).fill(quantity);
    await editor.getByLabel(ar.Groceries.unit, { exact: true }).fill(unit);
    await editor.getByLabel(ar.Groceries.notes, { exact: true }).fill("طماطم كاملة");
    await orders.getByRole("button", { name: ar.GuestServiceOrders.review }).click();
    const review = orders.getByTestId("guest-service-order-review");
    const items = review.getByTestId("grocery-items");
    await expect(items.getByText(quantity + " " + unit, { exact: true })).toBeVisible();
    await expect(items.getByText("طماطم كاملة", { exact: true })).toBeVisible();
    await review.getByRole("checkbox", { name: ar.GuestServiceOrders.acknowledge }).check();
    await review.getByRole("button", { name: ar.GuestServiceOrders.submit }).click();
    await expect(orders.getByTestId("guest-service-order-receipt").getByText(ar.GuestServiceOrders.orderState.REQUESTED, { exact: true })).toBeVisible();

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(orders.getByTestId("guest-service-order-receipt")).toHaveCount(0);
    const status = orders.getByTestId("guest-service-order-status");
    await status.getByRole("button", { name: ar.GuestServiceOrders.viewStatus }).click();
    const openList = status.getByRole("button", { name: ar.GuestServiceOrders.groceryList, exact: true });
    await expect(openList).toBeVisible();
    await expect(openList).toHaveAttribute("aria-expanded", "false");
    const fetched = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/service-orders/grocery-list"));
    await openList.click();
    const response = await fetched;
    expect(response.status()).toBe(200);
    expect(response.headers()["cache-control"]).toBe("private, no-store");
    const retained = status.getByTestId("grocery-items");
    await expect(retained.getByText("طماطم", { exact: true })).toBeVisible();
    await expect(retained.getByText(quantity + " " + unit, { exact: true })).toBeVisible();
    await expect(retained.getByText("طماطم كاملة", { exact: true })).toBeVisible();
    await expect(openList).toHaveAttribute("aria-expanded", "true");
    await openList.click();
    await expect(retained).toHaveCount(0);
  });
});

test("an Arabic guest books one property-local transfer pickup", async ({ transferOrder, page }) => {
  test.setTimeout(150000);
  const { orders } = await visitGuestOrders(page, transferOrder);
  await browseGuestServices(page, orders);
  const fields = orders.getByTestId("transfer-request-fields");
  await fields.getByLabel(ar.Transfers.pickup, { exact: true }).fill("باب المطار");
  await fields.getByLabel(ar.Transfers.destination, { exact: true }).fill("مدخل الحديقة");
  await fields.getByLabel(ar.Transfers.pickupTime, { exact: true }).fill("14:35");
  await fields.getByLabel(ar.Transfers.flightReference, { exact: true }).fill("SYN-2031");
  await expect(orders.getByLabel(ar.GuestServiceOrders.pickupDate, { exact: true })).toHaveValue("2031-05-01");
  await expect(orders.getByLabel(ar.GuestServiceOrders.lastServiceDate, { exact: true })).toHaveCount(0);
  const reviewed = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/service-orders/review"));
  await orders.getByRole("button", { name: ar.GuestServiceOrders.review }).click();
  expect((await reviewed).status()).toBe(200);
  const review = orders.getByTestId("guest-service-order-review");
  const pickup = review.getByTestId("transfer-details");
  await expect(pickup.getByText("باب المطار", { exact: true })).toBeVisible();
  await expect(pickup.locator("time")).toHaveAttribute("datetime", "2031-05-01T14:35");
  await expect(pickup.getByText("(Africa/Casablanca)", { exact: true })).toBeVisible();
  await expect(review.getByText(formatCurrencyAmount("ar", "120.00", "MAD"), { exact: true })).toBeVisible();
  await expect(pickup.getByText(ar.Transfers.cashHelp, { exact: true })).toHaveCount(0);
  await review.getByRole("checkbox", { name: ar.GuestServiceOrders.acknowledge }).check();
  await review.getByRole("button", { name: ar.GuestServiceOrders.submit }).click();
  await expect(orders.getByTestId("guest-service-order-receipt").getByText(ar.GuestServiceOrders.orderState.REQUESTED, { exact: true })).toBeVisible();
});

test.describe("categorized service requests", () => {
  test.describe.configure({ timeout: 150000 });
  let fixture: GuestOrderFixture;
  test.beforeAll(async () => { fixture = await prepareGuestOrders("categories"); });

  test("an Arabic guest can choose approved cleaning and experiences for one stay", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    const { orders } = await visitGuestOrders(page, fixture);
    await browseGuestServices(page, orders);
    const service = orders.getByRole("combobox", { name: ar.GuestServiceOrders.service, exact: true });
    const categories = service.locator("optgroup");
    await expect(categories).toHaveCount(2);
    await expect(categories.nth(0)).toHaveAttribute("label", ar.GuestServiceOrders.category.CLEANING);
    await expect(categories.nth(1)).toHaveAttribute("label", ar.GuestServiceOrders.category.EXPERIENCE);
    const labels = ar.GuestServiceOrders;
    const start = orders.getByLabel(labels.serviceDate, { exact: true });
    const end = orders.getByLabel(labels.lastServiceDate, { exact: true });
    const quantity = orders.getByLabel(labels.quantity, { exact: true });
    const review = orders.getByTestId("guest-service-order-review");
    const details = review.getByTestId("guest-service-review-details");
    const valueFor = (label: string) => details.locator("div")
      .filter({ has: page.getByText(label, { exact: true }) }).locator("dd");

    async function checkReview(category: "CLEANING" | "EXPERIENCE", first: string, last: string, units: number, amount: string) {
      await orders.getByRole("button", { name: labels.review }).click();
      await expect(review.getByText(labels.category[category], { exact: true })).toBeVisible();
      await expect(review.getByText(formatCurrencyAmount("ar", amount, "MAD"), { exact: true })).toBeVisible();
      for (const [label, date] of [[labels.serviceDate, first], [labels.lastServiceDate, last]]) {
        const time = valueFor(label).locator("time");
        await expect(time).toHaveAttribute("datetime", date);
        await expect(time).toHaveText(formatDate("ar", new Date(date), { timeZone: "UTC" }));
      }
      await expect(valueFor(labels.quantity)).toHaveText(formatNumber("ar", String(units)));
      await expect(valueFor(labels.guests)).toHaveText(formatNumber("ar", "1"));
      expect(await details.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    }

    async function submitReview() {
      await review.getByRole("checkbox", { name: labels.acknowledge }).check();
      const admitted = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/service-orders/admit"));
      await review.getByRole("button", { name: labels.submit }).click();
      expect((await admitted).status()).toBe(200);
      await expect(orders.getByTestId("guest-service-order-receipt").getByText(labels.orderState.REQUESTED, { exact: true })).toBeVisible();
    }

    await service.selectOption("owned_cleaning");
    const cleaning = await service.locator('option[value="owned_cleaning"]').innerText();
    await start.fill("2031-05-02");
    await end.fill("2031-05-03");
    await checkReview("CLEANING", "2031-05-02", "2031-05-03", 1, "95.00");
    await submitReview();

    await service.selectOption("owned_experience");
    const experience = await service.locator('option[value="owned_experience"]').innerText();
    await start.fill("2031-05-04");
    await end.fill("2031-05-04");
    await checkReview("EXPERIENCE", "2031-05-04", "2031-05-04", 1, "180.00");
    await review.getByRole("button", { name: labels.edit }).click();
    await expect(start).toHaveValue("2031-05-04");
    await expect(end).toHaveValue("2031-05-04");
    await quantity.fill("2");
    await checkReview("EXPERIENCE", "2031-05-04", "2031-05-04", 2, "360.00");
    await submitReview();

    await page.reload({ waitUntil: "domcontentloaded" });
    const status = orders.getByTestId("guest-service-order-status");
    await status.getByRole("button", { name: labels.viewStatus }).click();
    for (const [title, date] of [[cleaning, "2031-05-02"], [experience, "2031-05-04"]]) {
      const saved = status.getByRole("listitem").filter({ has: page.getByText(title, { exact: true }) });
      await expect(saved.locator("time")).toHaveAttribute("datetime", date);
      await expect(saved.getByText(labels.orderState.REQUESTED, { exact: true })).toBeVisible();
    }
  });
});
