import { readProviderStatuses } from "@/platform/providers/status";
import { describe, expect, it, vi } from "vitest";
import { digestReceiptSchema } from "@/platform/email/digest-receipt";
import {
  DocumensoSignatureProvider,
  HttpPdfRenderer,
  IcalReservationAdapter,
  PayPalPaymentProvider,
  R2StorageProvider,
  ResendEmailProvider,
  type HttpTransport
} from "@/platform/providers/real";

type TransportResponse = {
  ok: boolean;
  status: number;
  body?: unknown;
  textBody?: string;
  binaryBody?: Uint8Array;
};

function response(input: TransportResponse): Awaited<ReturnType<HttpTransport>> {
  return {
    ok: input.ok,
    status: input.status,
    json: () => Promise.resolve(input.body ?? {}),
    text: () => Promise.resolve(input.textBody ?? JSON.stringify(input.body ?? {})),
    arrayBuffer: () =>
      Promise.resolve(
        (input.binaryBody ?? new TextEncoder().encode(input.textBody ?? "")).buffer as ArrayBuffer
      )
  };
}

describe("real provider adapters", () => {
  it("sends transactional email through Resend request shape", async () => {
    const transport = vi.fn<HttpTransport>(() =>
      Promise.resolve(response({ ok: true, status: 200, body: { id: "email_1" } }))
    );
    const provider = new ResendEmailProvider(
      { RESEND_API_KEY: "re_test", EMAIL_FROM: "ALVILLAS <ops@example.test>" },
      transport
    );

    await expect(
      provider.send({
        to: "owner@example.test",
        subject: "Hello",
        html: "<p>Hello</p>",
        text: "Hello",
        locale: "fr",
        template: "owner.invite"
      })
    ).resolves.toEqual({ id: "email_1" });
    const [, request] = transport.mock.calls[0] ?? [];

    expect(transport.mock.calls[0]?.[0]).toBe("https://api.resend.com/emails");
    expect(request?.method).toBe("POST");
    expect(request?.headers?.Authorization).toBe("Bearer re_test");
    const sentBody = JSON.parse(request?.body ?? "{}") as { tags: Array<{ name: string; value: string }> };
    expect(sentBody.tags).toContainEqual({ name: "template", value: "owner_invite" });
  });

  it("uses Resend-compatible tags that round-trip through the digest receipt contract", async () => {
    const transport = vi.fn<HttpTransport>(() => Promise.resolve(response({ ok: true, status: 200, body: { id: "digest_1" } })));
    const provider = new ResendEmailProvider({ RESEND_API_KEY: "re_test", EMAIL_FROM: "ops@example.test" }, transport);
    const reference = { organizationId: crypto.randomUUID(), deliveryId: crypto.randomUUID() };
    await provider.send({ to: "owner@example.test", subject: "Digest", html: "<p>Digest</p>", locale: "fr", template: "notification.digest", deliveryReference: reference });
    const body = JSON.parse(transport.mock.calls[0][1].body ?? "{}") as { tags: Array<{ name: string; value: string }> };
    expect(body.tags.every((tag) => /^[A-Za-z0-9_-]{1,256}$/u.test(tag.name) && /^[A-Za-z0-9_-]{1,256}$/u.test(tag.value))).toBe(true);
    expect(digestReceiptSchema.parse({ type: "email.delivered", created_at: new Date().toISOString(), data: { email_id: "digest_1", tags: Object.fromEntries(body.tags.map((tag) => [tag.name, tag.value])) } }).data.tags.delivery_id).toBe(reference.deliveryId);
  });

  it("rejects invalid template tags before contacting Resend", async () => {
    const transport = vi.fn<HttpTransport>();
    const provider = new ResendEmailProvider({ RESEND_API_KEY: "re_test", EMAIL_FROM: "ops@example.test" }, transport);
    await expect(provider.send({ to: "owner@example.test", subject: "Digest", html: "<p>Digest</p>", locale: "fr", template: "invalid template" })).rejects.toThrow("Invalid email template tag");
    expect(transport).not.toHaveBeenCalled();
  });

  it("creates and distributes a Documenso signature request", async () => {
    const transport = vi
      .fn<HttpTransport>()
      .mockResolvedValueOnce(response({ ok: true, status: 200, body: { id: "recipient_1" } }))
      .mockResolvedValueOnce(response({ ok: true, status: 200, body: { id: "request_1" } }));
    const provider = new DocumensoSignatureProvider(
      { DOCUMENSO_URL: "https://documenso.example.test", DOCUMENSO_API_TOKEN: "api_test" },
      transport
    );

    await expect(
      provider.createRequest({ documentId: "doc_1", signerEmail: "owner@example.test" })
    ).resolves.toEqual({ requestId: "request_1" });
    const [, request] = transport.mock.calls[0] ?? [];

    expect(transport.mock.calls[0]?.[0]).toBe(
      "https://documenso.example.test/api/v2/document/recipient/create"
    );
    expect(request?.headers?.Authorization).toBe("api_test");
  });

  it("uses the document API secondary ID and nested signer, binding both replies to the envelope", async () => {
    const env = { DOCUMENSO_URL: "https://documenso.example.test", DOCUMENSO_API_TOKEN: "api_test" };
    const input = { documentId: "document_27", signerEmail: "Owner@example.test" };
    const signer = { id: 13, envelopeId: "envelope_A", email: "owner@example.test", role: "SIGNER" };
    const receipt = { id: 27, envelopeId: signer.envelopeId, status: "PENDING", deletedAt: null };
    const calls = (first: unknown, second: unknown) => vi.fn<HttpTransport>()
      .mockResolvedValueOnce(response({ ok: true, status: 200, body: first }))
      .mockResolvedValueOnce(response({ ok: true, status: 200, body: second }));
    const transport = calls(signer, receipt);
    await expect(new DocumensoSignatureProvider(env, transport).createRequest(input)).resolves.toEqual({ requestId: "27" });
    expect(transport.mock.calls.map(([, init]): unknown => JSON.parse(init.body ?? ""))).toEqual([
      { documentId: 27, recipient: { email: input.signerEmail, name: input.signerEmail, role: "SIGNER" } },
      { documentId: 27 }
    ]);
    for (const change of [{ role: "VIEWER" }, { email: "other@example.test" }, { id: 0 }, { envelopeId: "" }]) {
      const rejected = calls({ ...signer, ...change }, receipt);
      await expect(new DocumensoSignatureProvider(env, rejected).createRequest(input)).rejects.toMatchObject({ effect: "UNCERTAIN" });
      expect(rejected).toHaveBeenCalledTimes(1);
    }
    for (const change of [{ id: 28 }, { envelopeId: "envelope_B" }, { status: "DRAFT" }, { deletedAt: "today" }, { success: false }]) {
      const rejected = calls(signer, { ...receipt, ...change });
      await expect(new DocumensoSignatureProvider(env, rejected).createRequest({ ...input, documentId: "27" })).rejects.toMatchObject({ effect: "UNCERTAIN" });
      expect(rejected).toHaveBeenCalledTimes(2);
    }
    for (const documentId of ["0", "document_01", "9007199254740992"]) {
      const blocked = calls(signer, receipt);
      await expect(new DocumensoSignatureProvider(env, blocked).createRequest({ ...input, documentId })).rejects.toMatchObject({ effect: "NONE" });
      expect(blocked).not.toHaveBeenCalled();
    }
  });

  it("never substitutes a recipient or document ID for positive distribution evidence", async () => {
    const input = { documentId: "doc_1", signerEmail: "owner@example.test" };
    const env = { DOCUMENSO_URL: "https://documenso.example.test", DOCUMENSO_API_TOKEN: "api_test" };
    for (const body of [{}, { success: true }, { id: "request_1", success: false }, { id: " " }, null]) {
      const transport = vi.fn<HttpTransport>()
        .mockResolvedValueOnce(response({ ok: true, status: 200, body: { id: "recipient_1" } }))
        .mockResolvedValueOnce(response({ ok: true, status: 200, body }));
      await expect(new DocumensoSignatureProvider(env, transport).createRequest(input)).rejects.toMatchObject({ effect: "UNCERTAIN" });
      expect(transport).toHaveBeenCalledTimes(2);
      for (const [, init] of transport.mock.calls) expect(init).toMatchObject({ redirect: "error", cache: "no-store" });
    }
    const transport = vi.fn<HttpTransport>().mockResolvedValue(response({ ok: true, status: 200, body: { success: false } }));
    await expect(new DocumensoSignatureProvider(env, transport).createRequest(input)).rejects.toMatchObject({ effect: "UNCERTAIN" });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("keeps private provider responses and transport details out of failure messages", async () => {
    const privateValue = "private-contact@example.test";
    const failed = response({ ok: false, status: 403, textBody: privateValue });
    const read = vi.spyOn(failed, "text");
    for (const transport of [vi.fn<HttpTransport>().mockResolvedValue(failed),
      vi.fn<HttpTransport>().mockRejectedValue(new Error(privateValue))]) {
      const signing = new DocumensoSignatureProvider({
        DOCUMENSO_URL: "https://documenso.example.test", DOCUMENSO_API_TOKEN: "api_test"
      }, transport);
      const renderer = new HttpPdfRenderer({ PDF_RENDERER_ENDPOINT: "https://pdf.example.test", PDF_RENDERER_TOKEN: "test" }, transport);
      await expect(signing.createRequest({ documentId: "doc_1", signerEmail: privateValue })).rejects.not.toThrow(privateValue);
      await expect(renderer.render({ template: "owner.statement", data: {}, locale: "en" })).rejects.not.toThrow(privateValue);
      await expect(new IcalReservationAdapter(transport).sync({
        organizationId: "org", sourceId: "https://calendar.example.test/feed.ics"
      })).rejects.not.toThrow(privateValue);
      expect(transport).toHaveBeenCalledTimes(3);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("captures a PayPal order through OAuth-backed checkout capture", async () => {
    const transport = vi
      .fn<HttpTransport>()
      .mockResolvedValueOnce(response({ ok: true, status: 200, body: { access_token: "token_1" } }))
      .mockResolvedValueOnce(response({ ok: true, status: 201, body: { id: "ORDER-1", status: "COMPLETED", purchase_units: [{ payments: { captures: [
        { id: "capture_1", status: "COMPLETED", amount: { value: "100.00", currency_code: "MAD" } }
      ] } }] } }));
    const provider = new PayPalPaymentProvider(
      {
        PAYPAL_CLIENT_ID: "client",
        PAYPAL_SECRET: "secret",
        PAYPAL_BASE_URL: "https://api-m.sandbox.paypal.com"
      },
      transport
    );

    await expect(
      provider.record({ amount: "100.00", currency: "MAD", source: "ORDER-1" })
    ).resolves.toEqual({ paymentId: "capture_1" });
    const [, request] = transport.mock.calls[1] ?? [];

    expect(transport.mock.calls[1]?.[0]).toBe(
      "https://api-m.sandbox.paypal.com/v2/checkout/orders/ORDER-1/capture"
    );
    expect(request?.headers?.Authorization).toBe("Bearer token_1");
  });

  it("creates Cloudflare R2 SigV4 upload URLs without exposing the secret", async () => {
    const provider = new R2StorageProvider(
      {
        R2_ACCOUNT_ID: "account",
        R2_ACCESS_KEY_ID: "access",
        R2_SECRET_ACCESS_KEY: "super-secret",
        R2_BUCKET: "bucket"
      },
      () => new Date("2026-10-11T00:00:00.000Z")
    );

    const signed = await provider.createSignedUploadUrl({
      key: "docs/owner statement.pdf",
      contentType: "application/pdf"
    });
    const url = new URL(signed.url);

    expect(url.hostname).toBe("account.r2.cloudflarestorage.com");
    expect(url.pathname).toBe("/bucket/docs/owner%20statement.pdf");
    expect(url.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(url.search).not.toContain("super-secret");
  });

  it("counts imported iCal reservations from a real feed response", async () => {
    const transport = vi.fn<HttpTransport>(() =>
      Promise.resolve(
        response({
          ok: true,
          status: 200,
          textBody: ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "END:VEVENT", "BEGIN:VEVENT", "END:VEVENT", "END:VCALENDAR"].join(
            "\n"
          )
        })
      )
    );

    await expect(
      new IcalReservationAdapter(transport).sync({
        organizationId: "018f0a0b-0000-7000-9000-000000000001",
        sourceId: "https://calendar.example.test/feed.ics"
      })
    ).resolves.toEqual({ imported: 2 });
  });

  it("renders PDFs through an authenticated renderer endpoint", async () => {
    const pdf = new Uint8Array([37, 80, 68, 70]);
    const transport = vi.fn<HttpTransport>(() =>
      Promise.resolve(response({ ok: true, status: 200, binaryBody: pdf }))
    );
    const renderer = new HttpPdfRenderer(
      { PDF_RENDERER_ENDPOINT: "https://pdf.example.test/render", PDF_RENDERER_TOKEN: "pdf-token" },
      transport
    );

    await expect(
      renderer.render({ template: "owner.statement", data: { total: "100.00" }, locale: "en" })
    ).resolves.toEqual(pdf);
    const [, request] = transport.mock.calls[0] ?? [];

    expect(transport.mock.calls[0]?.[0]).toBe("https://pdf.example.test/render");
    expect(request?.headers?.Authorization).toBe("Bearer pdf-token");
  });
});

describe("adapter readiness and Preview boundaries", () => {
  const status = (name: string, env: Record<string, string>) => readProviderStatuses(env).find(row => row.name === name);
  it("distinguishes a selected iCal adapter from a disabled or unknown selection", () => {
    for (const mode of ["", "none", "invalid"]) {
      expect(status("reservation_adapter", { RESERVATION_ADAPTER_MODE: mode }))
        .toMatchObject({ status: "missing", missingKeys: ["RESERVATION_ADAPTER_MODE"] });
    }
    expect(status("reservation_adapter", { RESERVATION_ADAPTER_MODE: "ical" })?.status).toBe("configured");
  });

  it("requires working calendar normalization without invoking a reservation feed", () => {
    const sync = vi.spyOn(IcalReservationAdapter.prototype, "sync");
    const normalize = vi.spyOn(IcalReservationAdapter.prototype, "normalize").mockReturnValueOnce([]);
    try {
      expect(status("reservation_adapter", { RESERVATION_ADAPTER_MODE: "ical" }))
        .toMatchObject({ status: "missing", detail: "iCal normalization failed" });
      expect(sync).not.toHaveBeenCalled();
    } finally {
      normalize.mockRestore();
      sync.mockRestore();
    }
  });

  it("requires an explicit sandbox on Preview before constructing a payment client", () => {
    const preview = { VERCEL_ENV: "preview", PAYPAL_CLIENT_ID: "fixture", PAYPAL_SECRET: "fixture" };
    const transport = vi.fn();
    for (const endpoint of ["", "https://api-m.paypal.com", "https://api-m.sandbox.paypal.com.invalid"]) {
      const env = { ...preview, PAYPAL_BASE_URL: endpoint };
      expect(status("payment", env)).toMatchObject({ status: "missing", missingKeys: ["PAYPAL_BASE_URL"] });
      expect(() => new PayPalPaymentProvider(env, transport)).toThrow(/sandbox/u);
    }
    const sandbox = { ...preview, PAYPAL_BASE_URL: "https://api-m.sandbox.paypal.com" };
    expect(status("payment", sandbox)?.status).toBe("configured");
    expect(status("payment", { ...sandbox, PAYPAL_SECRET: " " })?.status).toBe("missing");
    expect(() => new PayPalPaymentProvider(sandbox, transport)).not.toThrow();
    expect(transport).not.toHaveBeenCalled();
  });
});
