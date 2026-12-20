// A Preview must never inherit the live capture endpoint through a missing or mis-scoped variable.
export function previewPaymentEndpointAllowed(env: Record<string, string | undefined>) {
  return env.VERCEL_ENV !== "preview" ||
    /^https:\/\/api-m\.sandbox\.paypal\.com\/?$/u.test(env.PAYPAL_BASE_URL ?? "");
}
