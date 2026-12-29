import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import en from "../../messages/en.json" with { type: "json" };
import fr from "../../messages/fr.json" with { type: "json" };
import ar from "../../messages/ar.json" with { type: "json" };

const catalogs = { en, fr, ar };

function luminance(rgb: string) {
  const channels = /^rgb\((\d+), (\d+), (\d+)\)$/u.exec(rgb);
  if (!channels) throw new Error("Expected an opaque language link color");
  const [red, green, blue] = channels.slice(1).map(value => {
    const component = Number(value) / 255;
    return component <= 0.04045 ? component / 12.92 : ((component + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

test("the public website offers localized navigation, assessment and sign-in at mobile width", async ({ page, request }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  for (const [locale, { Website: t }] of Object.entries(catalogs)) {
    await page.goto(`/${locale}`);
    await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.hero.title);
    await expect(page.getByRole("heading", { name: t.pillars.ownerControl.title })).toBeVisible();
    await expect(page.getByRole("heading", { name: t.coverage.title })).toBeVisible();
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", `https://alvillas.com/${locale}`);
    await expect(page.getByTestId("home-sign-in")).toHaveAttribute("href", `/${locale}/login`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const main = page.getByRole("main");
    const skip = page.getByRole("link", { name: t.skipToContent });
    await page.keyboard.press("Tab");
    await expect(skip).toBeFocused();
    await expect(skip).toHaveCSS("clip-path", "none");
    await page.keyboard.press("Enter");
    await expect(main).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(main.locator(":focus")).toHaveCount(1);
    const languages = main.getByTestId("locale-switch");
    await expect(languages.getByRole("link")).toHaveCount(3);
    await expect(languages.getByRole("link").first()).toBeFocused();
    await expect(languages.getByRole("link").first()).toHaveCSS("outline-style", "solid");
    await expect(languages.locator('[aria-current="page"]')).toHaveAttribute("lang", locale);
    // Axe can mark identical colors as incomplete and group links with the same palette.
    const palette = await languages.getByRole("link").evaluateAll(links => links.map(link => {
      const { color, backgroundColor } = getComputedStyle(link);
      return { language: link.getAttribute("lang"), color, backgroundColor };
    }));
    for (const link of palette) {
      const text = luminance(link.color);
      const background = luminance(link.backgroundColor);
      const contrast = (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
      expect(contrast, `${locale} page, ${link.language} link`).toBeGreaterThanOrEqual(4.5);
    }
  }
  const t = ar.Website;
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await page.getByRole("navigation", { name: t.navigation }).getByRole("link", { name: t.management }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.pages.management.title);
  await page.getByRole("main").getByRole("link", { name: t.assessment }).click();
  await expect(page).toHaveURL(/\/ar\/assessment$/u);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.assessment);
  const sitemap = await request.get("/sitemap.xml");
  expect(sitemap.ok()).toBe(true);
  expect(await sitemap.text()).toContain("https://alvillas.com/ar/assessment");
  const card = await request.get("/website-card");
  expect(card.ok()).toBe(true);
  expect(card.headers()["content-type"]).toContain("image/png");

  await page.goto("/ar/login?surface=personal");
  await expect(page.getByTestId("login-email")).toBeVisible();
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex.*nofollow/u);
  await page.goto("/ar/guest");
  await expect(page.getByTestId("guest-access-page")).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute("dir", "rtl");
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex.*nofollow/u);
  await expect(page.locator('meta[name="referrer"]')).toHaveAttribute("content", "no-referrer");
});
