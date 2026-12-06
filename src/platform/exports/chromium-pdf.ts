import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AppLocale } from "@/i18n/routing";
import { escapeHtml } from "@/platform/encoding/html";

export type PrintBlock =
  | { kind: "heading" | "paragraph" | "bullet"; text: string }
  | { kind: "fields"; fields: readonly (readonly [label: string, value: string])[] };

const printTimeoutMs = 30_000;
let fonts: Promise<readonly [latin: string, arabic: string]> | undefined;
let bundledBrowser: Promise<string> | undefined;

function localFonts() {
  const folder = join(process.cwd(), "src/platform/exports/fonts");
  fonts ??= Promise.all([
    readFile(join(folder, "SourceSans3-Regular.ttf"), "base64"),
    readFile(join(folder, "NotoSansArabic.ttf"), "base64")
  ]).catch((error: unknown) => {
    fonts = undefined;
    throw error;
  });
  return fonts;
}

function printBlocks(blocks: readonly PrintBlock[]) {
  return blocks.map(block => {
    switch (block.kind) {
      case "heading": return `<h2 dir="auto">${escapeHtml(block.text)}</h2>`;
      case "paragraph": return `<p dir="auto">${escapeHtml(block.text)}</p>`;
      case "bullet": return `<ul><li dir="auto">${escapeHtml(block.text)}</li></ul>`;
      case "fields": return `<dl>${block.fields.map(([label, value]) =>
        `<div><dt dir="auto">${escapeHtml(label)}</dt><dd dir="auto">${escapeHtml(value)}</dd></div>`).join("")}</dl>`;
    }
  }).join("");
}

/** Only native structured text is printable. The browser receives a blank page and local font bytes. */
export async function renderChromiumPdf(
  input: { locale: AppLocale; title: string; blocks: readonly PrintBlock[] },
  localBrowserPath?: string
) {
  const [{ default: puppeteer }, [latin, arabic]] = await Promise.all([import("puppeteer-core"), localFonts()]);
  const chromium = localBrowserPath ? null : (await import("@sparticuz/chromium")).default;
  if (chromium) {
    bundledBrowser ??= chromium.executablePath().catch((error: unknown) => {
      bundledBrowser = undefined;
      throw error;
    });
  }
  const executablePath = localBrowserPath ?? await bundledBrowser;
  if (!executablePath) throw new Error("Chromium is unavailable");
  const { HOME, PATH, TMP, TEMP, TMPDIR, SystemRoot, LD_LIBRARY_PATH, FONTCONFIG_PATH } = process.env;
  const browser = await puppeteer.launch({ executablePath, headless: "shell", pipe: true,
    args: ["--disable-gpu", "--disable-domain-reliability", "--no-pings",
      ...(chromium ? ["--no-sandbox", "--disable-setuid-sandbox", "--no-zygote"] : [])],
    timeout: printTimeoutMs,
    env: { HOME, PATH, TMP, TEMP, TMPDIR, SystemRoot, LD_LIBRARY_PATH, FONTCONFIG_PATH } });
  try {
    const page = await browser.newPage();
    await page.setJavaScriptEnabled(false);
    await page.setOfflineMode(true);
    await page.setContent(`<!doctype html><html lang="${input.locale}" dir="${input.locale === "ar" ? "rtl" : "ltr"}">
      <head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'">
        <title>${escapeHtml(input.title)}</title><style>
        @font-face{font-family:Alvillas;src:url(data:font/ttf;base64,${latin});font-weight:400}
        @font-face{font-family:NotoArabic;src:url(data:font/ttf;base64,${arabic});font-weight:100 900}
        @page{size:A4;margin:13mm}body{font:10pt/1.55 Alvillas,NotoArabic,sans-serif;color:#182326;overflow-wrap:anywhere}
        :lang(ar){font-family:NotoArabic,Alvillas,sans-serif}h1{font-size:19pt;color:#0b6b5f}h2{font-size:13pt;break-after:avoid}
        p,li{white-space:pre-wrap;orphans:2;widows:2}dl{border-block-start:1px solid #cdd5d0;padding-block-start:6pt}
        dl div{display:grid;grid-template-columns:1fr 2fr;gap:8pt;break-inside:avoid;margin-block-end:3pt}
        dt{font-weight:700}dd{margin:0;white-space:pre-wrap}
        </style></head><body><h1 dir="auto">${escapeHtml(input.title)}</h1>${printBlocks(input.blocks)}</body></html>`,
    { waitUntil: "load", timeout: printTimeoutMs });
    return await page.pdf({ printBackground: true, preferCSSPageSize: true, tagged: true, timeout: printTimeoutMs });
  } finally {
    await browser.close();
  }
}
