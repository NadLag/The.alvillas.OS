import { expect, test } from "@playwright/test";

test("localized documents enforce the browser security policy", async ({ request }) => {
  const responses = await Promise.all(
    ["en", "fr", "ar"].map(locale => request.get(`/${locale}/login`, { maxRedirects: 0 }))
  );

  for (const response of responses) {
    expect(response.ok()).toBe(true);
    const headers = response.headers();
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["content-security-policy"]?.split("; ")).toEqual([
      "frame-ancestors 'none'", "object-src 'none'", "base-uri 'self'", "form-action 'self'"
    ]);
    if (process.env.PLAYWRIGHT_PRODUCTION === "1") {
      expect(headers["strict-transport-security"]).toBe("max-age=31536000");
    }
  }
});

test("the field service worker retains its own content policy and cache controls", async ({ request }) => {
  const response = await request.get("/sw.js", { maxRedirects: 0 });

  expect(response.ok()).toBe(true);
  const headers = response.headers();
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["service-worker-allowed"]).toBe("/");
  expect(headers["content-security-policy"]).toBe("default-src 'self'; connect-src 'self'");
  expect(headers["cache-control"]).toContain("no-store");
});
