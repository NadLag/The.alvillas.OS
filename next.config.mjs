import createNextIntlPlugin from "next-intl/plugin";
import process from "node:process";

const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");
const documentPolicy = "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'";
const pdfRenderAssets = ["./node_modules/@sparticuz/chromium/bin/*.br", "./src/platform/exports/fonts/*.ttf"];

/** @type {import('next').NextConfig} */
const nextConfig = {
  allowedDevOrigins: ["127.0.0.1"],
  poweredByHeader: false,
  reactStrictMode: true,
  serverExternalPackages: ["pdfjs-dist", "@sparticuz/chromium", "puppeteer-core"],
  outputFileTracingIncludes: {
    // Linux CI builds on Debian, while Vercel functions load the RHEL engine.
    "/*": ["./node_modules/.prisma/client/libquery_engine-rhel-openssl-3.0.x.so.node"],
    "/*/guest": ["./src/app/globals.css", "./src/app/design-foundation.css"],
    "/*/guest/*": ["./src/app/globals.css", "./src/app/design-foundation.css"],
    "/api/finance/accountant-exports/download": pdfRenderAssets,
    "/api/documents/generation/complete": pdfRenderAssets,
    "/*/app/owner-portal/properties/*/statement-download": pdfRenderAssets,
    "/*/app/properties/*/reports/download/*": pdfRenderAssets,
    "/*/app/reports/{company,team,inventory}/download/*": pdfRenderAssets,
    "/*/app/reports/kpis/download/*": pdfRenderAssets,
    "/api/inngest": ["./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"],
    "/api/documents/signatures/preparation/*": ["./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"],
    "/api/documents/signatures/distribution/*": ["./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"],
    "/api/documents/signatures/identity/*": ["./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"],
    "/api/documents/signatures/archive/*": ["./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"]
  },
  typescript: { tsconfigPath: process.env.ALVILLAS_BUILD_TSCONFIG ?? "tsconfig.json" },
  experimental: { serverActions: { bodySizeLimit: "4mb" } },
  logging: { serverFunctions: false },
  async headers() {
    return [
      { source: "/:path*", headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ...(process.env.NODE_ENV === "production"
          ? [{ key: "Strict-Transport-Security", value: "max-age=31536000" }]
          : [])
      ] },
      { source: "/:locale(en|fr|ar)/:path*", headers: [
        { key: "Content-Security-Policy", value: documentPolicy },
        { key: "X-Frame-Options", value: "DENY" }
      ] },
      { source: "/sw.js", headers: [
        { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
        { key: "Service-Worker-Allowed", value: "/" },
        { key: "Content-Security-Policy", value: "default-src 'self'; connect-src 'self'" }
      ] }
    ];
  }
};

export default withNextIntl(nextConfig);
