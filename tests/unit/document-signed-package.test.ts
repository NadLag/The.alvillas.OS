import { createHash } from "node:crypto";
import { createElement } from "react";
import { Document, Page, Text, renderToBuffer } from "@react-pdf/renderer";
import { describe, expect, it } from "vitest";
import { assertSignedPdfPreservesOriginal } from "@/modules/documents/infrastructure/document-pdf-metadata";
import { readCompletedSignaturePackage } from "@/modules/documents/infrastructure/signed-signature-package";
import { signatureRequestMetadataSchema } from "@/platform/providers/signature-request";
import { ownedSignatureProvider } from "../integration/support/document-signature-provider";

const originalClause = "Original exact contract amount 9007199254740993.07 MAD remains payable to its actual owner";
async function pdf(text: string) { return new Uint8Array(await renderToBuffer(createElement(Document, {}, createElement(Page, { size: "A4" }, createElement(Text, {}, text))))); }
async function fixture() {
  const http = await ownedSignatureProvider(), original = await pdf(originalClause), input = { reference: "original_native_signed_archive", title: "Original signed archive contract", locale: "fr" as const, signingOrder: "SEQUENTIAL" as const, methods: { typed: true, draw: false, upload: false }, file: { name: "original.pdf", bytes: original, sha256: createHash("sha256").update(original).digest("hex") }, recipients: [{ name: "Owned actual signer", email: "original-signer@example.test", role: "SIGNER" as const, signingOrder: 1, fields: [{ type: "SIGNATURE" as const, page: 1, positionX: 10, positionY: 80, width: 30, height: 5 }] }] };
  const { requestId } = await http.provider.prepareSignatureRequest(input); await http.provider.distributeSignatureRequest({ requestId }); http.state.lifecycle = { status: "COMPLETED", signingStatus: "SIGNED", signedAt: new Date().toISOString() }; http.state.signedPdf = await pdf(originalClause + " Owned completed signing representation; technical fixture only"); http.state.certificatePdf = await pdf("Owned provider completion certificate " + requestId + " original-signer@example.test; no legal acceptance claim");
  const account = { origin: http.origin, teamId: http.teamId, scopeEnvelopeId: http.scopeEnvelopeId, scopeReference: http.scopeReference }, metadata = signatureRequestMetadataSchema.parse({ ...input, file: { name: input.file.name, sha256: input.file.sha256 } }), options = { env: { NODE_ENV: "test" as const }, provider: http.provider, providerOrigin: http.origin };
  return { http, original, input, requestId, account, metadata, options, read: () => readCompletedSignaturePackage(account, metadata, requestId, 1024 * 1024, options) };
}
describe("read-only complete original signed package", () => {
  it("accepts CE coordinate serialization but rejects resizing and distinct coordinates", async () => {
    const render = async (text: string) => Buffer.from(await renderToBuffer(
      createElement(Document, {}, createElement(Page, { size: "A4" }, createElement(Text, {}, text)))));
    const original = await render(originalClause), completed = await render(originalClause + " TEST ONLY");
    // Renderers quantize dimensions before writing. Use equal-length page boxes
    // to exercise the provider's actual decimal spelling without moving xrefs.
    const box = "MediaBox [0 0 595.280029 841.890015]";
    expect(original.includes(box) && completed.includes(box)).toBe(true);
    const page = (coords: string) => new Uint8Array(Buffer.from(completed.toString("latin1").replace(
      box, ("MediaBox [" + coords + "]").padEnd(box.length)), "latin1"));
    await expect(assertSignedPdfPreservesOriginal(original, page("0 0 595.28003 841.89001"))).resolves.toBeUndefined();
    await expect(assertSignedPdfPreservesOriginal(original, page("0 0 595.28003 841.890035"))).rejects.toThrow();
    await expect(assertSignedPdfPreservesOriginal(original, page("0 0 595.28 841.89"))).rejects.toThrow();
    await expect(assertSignedPdfPreservesOriginal(original, page("0 0 841.890015 595.280029"))).rejects.toThrow();
    await expect(assertSignedPdfPreservesOriginal(original, page("1 0 596.280029 841.890015"))).rejects.toThrow();
  });
  it("retains the exact original contract, actual signed PDF and separate authenticated certificate without another POST", async () => {
    const f = await fixture(); try { const before = f.http.calls.filter(call => call.method === "POST").length, result = await f.read(); expect(result.signed.sha256).toBe(createHash("sha256").update(f.http.state.signedPdf!).digest("hex")); expect(result.certificate.sha256).toBe(createHash("sha256").update(f.http.state.certificatePdf!).digest("hex")); expect(result.signed.sha256).not.toBe(f.input.file.sha256); expect(result.certificate.sha256).not.toBe(result.signed.sha256); expect(result.scopeProof.teamId).toBe(f.http.teamId); expect(result.observation.status).toBe("COMPLETED"); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(before); } finally { await f.http.close(); }
  });
  it("rejects a changed signing instant while the provider still reports COMPLETED", async () => {
    const f = await fixture();
    try {
      f.http.state.afterCertificate = () => {
        f.http.state.recipientLifecycle[1] = { signedAt: "2025-10-01T12:00:00.000Z" };
        return Promise.resolve();
      };
      await expect(f.read()).rejects.toThrow();
    } finally { await f.http.close(); }
  });

  it("matches the retained webhook identity before accepting new downloads", async () => {
    const f = await fixture();
    try {
      const completion = await f.http.provider.readSignatureRequest({ requestId: f.requestId, reference: f.metadata.reference });
      const read = () => readCompletedSignaturePackage(f.account, f.metadata, f.requestId, 1024 * 1024, { ...f.options, completion });
      completion.recipients[0].id++;
      completion.fields[0].recipientId++;
      await expect(read()).rejects.toThrow();
      expect(f.http.calls.some(call => call.path.includes("version=signed") || call.path.includes("certificate/download"))).toBe(false);
      completion.recipients[0].id--;
      completion.fields[0].recipientId--;
      f.http.state.recipientLifecycle[1] = { readStatus: "OPENED" };
      await expect(read()).resolves.toMatchObject({ observation: { status: "COMPLETED" } });
    } finally { await f.http.close(); }
  });
  it.each(["wrong-team", "wrong-pdf", "substituted-recipient", "fail-read"] as const)("rejects %s rather than trusting completed-looking bytes", async fault => {
    const f = await fixture(); try { f.http.state.fault = fault; await expect(f.read()).rejects.toThrow(); expect(f.http.calls.filter(call => call.path.includes("certificate/download"))).toHaveLength(0); } finally { await f.http.close(); }
  });
  it("rejects incomplete required actions before downloading either claimed signed artifact", async () => { const f = await fixture(); try { f.http.state.recipientLifecycle[1] = { signingStatus: "NOT_SIGNED", signedAt: null }; await expect(f.read()).rejects.toThrow(); expect(f.http.calls.some(call => call.path.includes("version=signed") || call.path.includes("certificate/download"))).toBe(false); } finally { await f.http.close(); } });
  it.each(["original", "different-contract", "invalid-pdf"] as const)("rejects a %s representation returned as the signed original", async mode => { const f = await fixture(); try { f.http.state.signedPdf = mode === "original" ? f.original : mode === "different-contract" ? await pdf("A substituted unsigned business agreement") : new TextEncoder().encode("not a PDF"); await expect(f.read()).rejects.toThrow(); } finally { await f.http.close(); } });
  it("rejects a document returned as the certificate and a completion regression during its actual read", async () => { const f = await fixture(); try { const certificate = f.http.state.certificatePdf; f.http.state.certificatePdf = f.original; await expect(f.read()).rejects.toThrow(); f.http.state.certificatePdf = certificate; f.http.state.afterCertificate = () => { f.http.state.lifecycle = { status: "PENDING", signingStatus: "NOT_SIGNED", signedAt: null }; return Promise.resolve(); }; await expect(f.read()).rejects.toThrow(); } finally { await f.http.close(); } });
});
