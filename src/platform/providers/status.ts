import { hostedInngestTarget } from "@/platform/events/inngest-runtime";
import { parseSentryDsn } from "@/platform/observability/sentry";
import { hasArabicPdfRenderer } from "@/platform/exports/pdf-renderer-mode";
import { previewPaymentEndpointAllowed } from "./payment-environment";
import { IcalReservationAdapter } from "./real";
import { pushConfiguration } from "./web-push";

export type ProviderStatus = {
  name: string;
  status: "configured" | "missing";
  requiredKeys: string[];
  missingKeys: string[];
  detail: string;
};

type ProviderRequirement = {
  name: string;
  requiredKeys: string[];
  configuredWhen?: (env: Record<string, string | undefined>) => boolean;
  detail: string;
};

// Use the same normalizer as feed ingestion. This probe never fetches a URL or persists a stay.
function canNormalizeCalendar() {
  try {
    const entries = new IcalReservationAdapter().normalize({
      content: "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Blocked\r\nDTSTART;VALUE=DATE:20000101\r\nDTEND;VALUE=DATE:20000102\r\nEND:VEVENT\r\nEND:VCALENDAR",
      source: "AIRBNB", timezone: "UTC"
    });
    return entries.length === 1 && entries[0].kind === "block" &&
      entries[0].checkIn === "2000-01-01" && entries[0].checkOut === "2000-01-02";
  } catch {
    return false;
  }
}

const providerRequirements: ProviderRequirement[] = [
  {
    name: "email",
    requiredKeys: ["RESEND_API_KEY", "EMAIL_FROM"],
    detail: "Resend transactional email provider"
  },
  {
    name: "signature",
    requiredKeys: ["DOCUMENSO_URL", "DOCUMENSO_API_TOKEN", "DOCUMENSO_WEBHOOK_SECRET"],
    detail: "Documenso signature provider"
  },
  {
    name: "payment",
    requiredKeys: ["PAYPAL_CLIENT_ID", "PAYPAL_SECRET"],
    detail: "PayPal payment adapter for direct payments"
  },
  {
    name: "storage",
    requiredKeys: ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"],
    detail: "Cloudflare R2 object storage provider"
  },
  {
    name: "reservation_adapter",
    requiredKeys: ["RESERVATION_ADAPTER_MODE"],
    detail: "iCal reservation adapter selection"
  },
  {
    name: "notification",
    requiredKeys: ["RESEND_API_KEY", "EMAIL_FROM", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"],
    configuredWhen: (env) => Boolean(env.RESEND_API_KEY && env.EMAIL_FROM && pushConfiguration(env)),
    detail: "Email and web-push notification channel"
  },
  {
    name: "web_push", requiredKeys: ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"],
    configuredWhen: (env) => Boolean(pushConfiguration(env)), detail: "VAPID web-push signing"
  },
  {
    name: "pdf",
    requiredKeys: ["PDF_RENDERER_ENDPOINT", "PDF_RENDERER_TOKEN"],
    configuredWhen: hasArabicPdfRenderer,
    detail: "Arabic PDF renderer"
  },
  {
    name: "sentry",
    requiredKeys: ["SENTRY_DSN"],
    configuredWhen: (env) => parseSentryDsn(env.SENTRY_DSN)?.envelopeUrl !== undefined,
    detail: "Sentry web/server/job error reporting"
  },
  {
    name: "inngest",
    requiredKeys: ["INNGEST_EVENT_KEY", "INNGEST_SIGNING_KEY"],
    detail: "Inngest event dispatch and function signing"
  },
  {
    name: "rate_limiter",
    requiredKeys: ["DATABASE_URL"],
    detail: "PostgreSQL rate limiter"
  }
];

export function readProviderStatuses(env: Record<string, string | undefined> = process.env): ProviderStatus[] {
  return providerRequirements.map((provider) => {
    const missingKeys = provider.requiredKeys.filter((key) => !env[key]?.trim());
    if (provider.name === "payment" && !previewPaymentEndpointAllowed(env)) missingKeys.push("PAYPAL_BASE_URL");
    if (provider.name === "reservation_adapter" && env.RESERVATION_ADAPTER_MODE !== "ical" && !missingKeys.length) {
      missingKeys.push("RESERVATION_ADAPTER_MODE");
    }
    if (provider.name === "inngest" && (env.VERCEL_ENV === "preview" || env.VERCEL_ENV === "production") &&
        !hostedInngestTarget(env)) missingKeys.push("ALVILLAS_INNGEST_BINDING_SHA256");
    if (provider.name === "reservation_adapter" && !missingKeys.length && !canNormalizeCalendar()) {
      return { name: provider.name, status: "missing", requiredKeys: provider.requiredKeys, missingKeys,
        detail: "iCal normalization failed" };
    }
    const configured = provider.configuredWhen
      ? provider.configuredWhen(env)
      : missingKeys.length === 0;

    return {
      name: provider.name,
      status: configured ? "configured" : "missing",
      requiredKeys: provider.requiredKeys,
      missingKeys: configured ? [] : missingKeys,
      detail: configured
        ? `${provider.detail} configured`
        : `${provider.detail} missing or invalid ${missingKeys.join(", ")}`
    };
  });
}
