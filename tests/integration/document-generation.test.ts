import { renderChromiumPdf } from "@/platform/exports/chromium-pdf";
import { documentPdfInputSchema } from "@/modules/documents/domain/document-pdf";
import { searchDocuments } from "@/modules/documents/application/document-search-service";
import { readDocumentRetention,readDocumentRetentionPolicyContext,reviewDocumentRetention,admitDocumentRetention } from "@/modules/documents/application/document-retention-service";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { PrismaClient } from "@prisma/client";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { withTenant, type TenantTransactionOptions } from "@/platform/db/tenant";
import { authContextForAccount } from "@/platform/authz/account-context";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { Money } from "@/platform/money/money";
import { formatCurrency } from "@/i18n/format";
import { ensureStandardIdentitySetup } from "@/modules/identity/application/identity-service";
import { FinanceRepository } from "@/modules/finance/infrastructure/finance-repository";
import { DocumentObjectStore } from "@/modules/documents/infrastructure/document-object-store";
import { reviewDocumentTemplate, admitDocumentTemplate } from "@/modules/documents/application/document-template-authoring";
import { completeDocumentParts, recoverDocumentUpload, appendDocumentHistory, documentArchiveContext, documentJson } from "@/modules/documents/application/document-archive";
import { DocumentRepository } from "@/modules/documents/infrastructure/document-repository";
import { encryptBytes } from "@/platform/auth/secret-encryption";
import { commandFingerprint } from "@/platform/http/command-fingerprint";
import { reviewDocumentGeneration } from "@/modules/documents/application/document-generation-review";
import { admitDocumentGeneration, recoverDocumentGeneration, documentGenerationOutboxKey } from "@/modules/documents/application/document-generation-admission";
import { documentGenerationSnapshotSchema, documentGenerationRequested } from "@/modules/documents/domain/document-generation";
import { documentTemplateMediaType } from "@/modules/documents/domain/document-template-format";
import { openDocumentGenerationInput } from "@/modules/documents/infrastructure/document-generation-payload";
import { provisionIntegrationRole } from "./support/database-role";
import * as auditWriter from "@/platform/audit/audit-writer";
import { publishDocumentGeneration } from "@/modules/documents/application/document-generation-publication";
import { downloadDocumentVersion, readDocumentHistory } from "@/modules/documents/application/document-archive";
import { DocumentPdfRenderer } from "@/modules/documents/infrastructure/document-pdf-renderer";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { executeDocumentGenerationReference, failDocumentGenerationReference } from "@/modules/documents/application/document-generation-worker";
import { readDocumentSourceWorkspace } from "@/modules/documents/application/document-workspace";
import type { Prisma } from "@prisma/client";
import { reviewNativeSignature, admitNativeSignature, recoverNativeSignature, signatureDraftOutboxKey, readNativeSignatureChoices } from "@/modules/documents/application/document-signature-draft";
import { nativeSignatureSnapshotSchema, nativeSignatureRecipientIdentitySchema, nativeSignatureDraftCreated } from "@/modules/documents/domain/document-signature-command";
import { openNativeSignatureRecipient } from "@/modules/documents/infrastructure/document-signature-recipient-payload";
import { createSupplier } from "@/modules/finance/application/supplier-service";
import { ownedSignatureProvider } from "./support/document-signature-provider";
import { readSignaturePreparationTarget, reviewSignaturePreparation, admitSignaturePreparation, recoverSignaturePreparation, signaturePreparationOutboxKey } from "@/modules/documents/application/document-signature-preparation";
import { executeSignaturePreparationReference } from "@/modules/documents/application/document-signature-preparation-worker";
import { SignaturePreparationRepository } from "@/modules/documents/infrastructure/signature-preparation-repository";
import { openSignatureProviderEvidence } from "@/modules/documents/infrastructure/signature-provider-payload";
import { reviewSignatureDistribution, admitSignatureDistribution, recoverSignatureDistribution, signatureDistributionOutboxKey, originalSignatureDistribution } from "@/modules/documents/application/document-signature-distribution";
import { executeSignatureDistributionReference } from "@/modules/documents/application/document-signature-distribution-worker";
import { readNativeSignatureProviderEvidence } from "@/modules/documents/application/document-signature-provider-evidence";
import { reconcileSignatureDistribution } from "@/modules/documents/application/document-signature-reconciliation";
import { listNativeSignatures, readNativeSignatureHistory } from "@/modules/documents/application/document-signature-history";
import { receiveSignatureWebhook, signatureWebhookOutboxKey } from "@/modules/documents/application/document-signature-webhook";
import { executeSignatureWebhookReference } from "@/modules/documents/application/document-signature-webhook-worker";
import { SignatureWebhookRepository } from "@/modules/documents/infrastructure/signature-webhook-repository";
import { openSignatureWebhook } from "@/modules/documents/infrastructure/document-signature-webhook-payload";
import { parseDocumensoWebhookEvidence, type documensoDocumentEvents } from "@/modules/documents/infrastructure/documenso-webhook";
import { listSignatureIdentityCandidates, reviewSignatureIdentityRecovery, admitSignatureIdentityRecovery, recoverSignatureIdentityRecovery, signatureIdentityRecoveryOutboxKey } from "@/modules/documents/application/document-signature-identity-recovery";
import { executeSignatureIdentityRecoveryReference } from "@/modules/documents/application/document-signature-identity-worker";
import { reconcileSignatureIdentityRecovery } from "@/modules/documents/application/document-signature-identity-reconciliation";
import { SignatureIdentityRecoveryRepository } from "@/modules/documents/infrastructure/signature-identity-recovery-repository";
import { createElement } from "react";
import { Document as PdfDocument, Page as PdfPage, Text as PdfText, renderToBuffer } from "@react-pdf/renderer";
import { SignedSignatureRepository } from "@/modules/documents/infrastructure/signed-signature-repository";
import { executeSignedArchiveReference } from "@/modules/documents/application/document-signed-archive-worker";
import { signedArchiveOutboxKey } from "@/modules/documents/application/document-signed-archive-admission";
import { reviewSignedArchive, reconcileSignedArchive, recoverSignedArchive, signedReconciliationOutboxKey } from "@/modules/documents/application/document-signed-archive-reconciliation";

let admin: PrismaClient, db: PrismaClient, server: Server, base: string, puts = 0;
const signatureServers: Array<Awaited<ReturnType<typeof ownedSignatureProvider>>> = [];
const objects = new Map<string, Buffer>(), env = { NODE_ENV: "test" as const, ENCRYPTION_KEYS: "native-generation:" + randomBytes(32).toString("base64") };
const store = (transport: typeof fetch = fetch) => new DocumentObjectStore({ createSignedUploadUrl: ({ key }) => Promise.resolve({ url: base + "/" + key }), createSignedDownloadUrl: ({ key }) => Promise.resolve({ url: base + "/" + key }) }, transport, env);
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL; if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) throw Error("Owned native PostgreSQL required");
  admin = new PrismaClient({ datasourceUrl: url }); await provisionIntegrationRole(admin, "alvillas_ops_tests"); const scoped = new URL(url); scoped.username = scoped.password = "alvillas_ops_tests"; db = new PrismaClient({ datasourceUrl: scoped.toString() });
  server = createServer((request, response) => { void (async () => {
    const key = request.url!; if (request.method === "PUT") { puts++; if (request.headers["if-none-match"] !== "*") { response.writeHead(400).end(); return; } const chunks: Buffer[] = []; for await (const chunk of request as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk)); if (objects.has(key)) response.writeHead(412).end(); else { objects.set(key, Buffer.concat(chunks)); response.writeHead(200).end(); } }
    else { const value = objects.get(key); if (value) response.writeHead(200, { "content-length": value.length }).end(value); else response.writeHead(404).end(); }
  })().catch(() => response.destroy()); }); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); const address = server.address(); if (!address || typeof address === "string") throw Error("Owned object transport required"); base = "http://127.0.0.1:" + address.port;
});
afterAll(async () => { for (const provider of signatureServers) await provider.close(); await db?.$disconnect(); await admin?.$disconnect(); if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } });
async function fixture(financial = false, selectedLocale: "en" | "fr" | "ar" = "fr", amendments = false) {
  const organizationId = randomUUID(); await admin.organization.create({ data: { id: organizationId, name: "Actual native generation acceptance", baseCurrency: "MAD" } }); await ensureStandardIdentitySetup(organizationId, { db });
  const saved = await withTenant(db, organizationId, async tx => {
    const property = await tx.property.create({ data: { organizationId, name: "Actual original generated villa", addressLine1: "Original entered address", city: "Marrakech", propertyType: "VILLA", bedrooms: 2, bathrooms: 2, maxGuests: 4, amenities: [], photoUrls: [] } }), person = await tx.person.create({ data: { organizationId, displayName: "Actual native generator" } }), account = await tx.userAccount.create({ data: { organizationId, personId: person.id } }), role = await tx.role.create({ data: { organizationId, key: "generation_" + randomUUID(), name: "Explicit generation source grants" } }), keys = ["document:view", "document:create", "document:export", "document_template:view", "document_template:create", "document_template:export", "document_instance:view", "document_instance:create", "document_instance:export", "property:view", "property:export", "property_finance:view", "property_finance:export", "financial_transaction:view", "financial_transaction:export"], permissions = await tx.permission.findMany({ where: { organizationId, key: { in: keys } } }); expect(permissions).toHaveLength(keys.length);
    if (amendments) permissions.push(...await tx.permission.findMany({ where: { organizationId, key: { in: ["document:edit", "document_template:edit"] } } }));
    await tx.rolePermission.createMany({ data: permissions.map(permission => ({ organizationId, roleId: role.id, permissionId: permission.id })) }); const assignment = await tx.roleAssignment.create({ data: { organizationId, userAccountId: account.id, personId: person.id, roleId: role.id, scopeType: "organization", validFrom: new Date("2020-01-01") } });
    await new ConfigRuleRepository(tx, organizationId).createVersion({ key: "documents.archive", scopeType: "organization", effectiveFrom: new Date("2020-01-01"), reason: "Explicit actual native generation policy", value: { source: "NATIVE_DOCUMENT_ARCHIVE", encryption: "APP_MANAGED_AEAD", history: "APPEND_ONLY", downloads: "AUTHORIZED_SERVER_PROXY", storage_url_seconds: 30, upload_admission: { window_seconds: 3600, max_requests: 100 }, upload_transport: { window_seconds: 3600, max_requests: 100 }, types: [{ key: "generated_agreement", labels: { en: "Generated agreement", fr: "Convention générée", ar: "اتفاقية منشأة" }, sources: ["PROPERTY", "FINANCIAL_TRANSACTION"], privacy: ["financial"], content_types: ["application/pdf", documentTemplateMediaType], max_bytes: 1048576 }] } }); return { property, person, account, assignment };
  });
  const ctx = { organizationId, actorId: saved.account.id, authContext: { ...await authContextForAccount(organizationId, saved.account.id, { db }), personId: saved.person.id } }, reference = "GENERATION:" + randomUUID(), journal = financial ? await withTenant(db, organizationId, async tx => {
    const finance = new FinanceRepository(tx, organizationId), bank = await finance.ensureLedgerAccount({ code: "GENERATION_BANK", name: "Actual original custody", accountType: "ASSET_LOCATION", normalSide: "DEBIT" }), claim = await finance.ensureLedgerAccount({ code: "GENERATION_OWNER", name: "Actual original ownership", accountType: "CLAIM_OWNERSHIP", normalSide: "CREDIT" }), amount = Money.of("9007199254740993.07", "MAD"), dimensions = { property_id: saved.property.id };
    return finance.createFinancialTransaction({ reference, description: "Actual original generation financial evidence", idempotencyKey: randomUUID(), createdBy: ctx.actorId, occurredAt: await finance.clock(), postings: [{ ledgerAccountId: bank.id, side: "DEBIT", amount, bucket: "OWNER_REVENUE", dimensions }, { ledgerAccountId: claim.id, side: "CREDIT", amount, bucket: "OWNER_REVENUE", dimensions }] });
  }) : null, marker = "PRIVATE-TEMPLATE-" + randomUUID(), templates = [];
  for (const locale of (selectedLocale === "ar" ? ["en", "fr", "ar"] as const : ["en", "fr"] as const)) {
    const definition = { schemaVersion: 1, templateKey: "actual_agreement", locale, title: (locale === "en" ? "Agreement " : locale === "ar" ? "اتفاقية تجريبية " : "Convention ") + (financial ? "{{transaction_reference}}" : "{{property}}"), variables: financial ? [{ key: "transaction_reference", kind: "TEXT" }, { key: "transaction_amount", kind: "MONEY" }] : [{ key: "property", kind: "TEXT" }], blocks: [{ kind: "PARAGRAPH", text: marker + (financial ? " {{transaction_amount}}" : " {{property}}") }] }, draft = { documentId: null, source: { kind: "PROPERTY", id: saved.property.id }, typeKey: "generated_agreement", title: "Original " + locale + " definition", supersedesId: null, effectiveFrom: null, definition }, review = await reviewDocumentTemplate(ctx, draft, { db }), command = { ...draft, idempotencyKey: randomUUID(), reviewFingerprint: review.reviewFingerprint, reason: "Retain actual authored native language original" }, admission = await admitDocumentTemplate(ctx, command, { db, env }), completed = await completeDocumentParts(ctx, { admissionId: admission.id }, { db, env, objects: store() }); templates.push({ command, versionId: completed.version!.id });
  }
  const draft = { templateVersionId: templates[selectedLocale === "en" ? 0 : selectedLocale === "ar" ? 2 : 1].versionId, variantVersionIds: templates.map(template => template.versionId), source: journal ? { kind: "FINANCIAL_TRANSACTION", id: journal.id } : { kind: "PROPERTY", id: saved.property.id }, title: "Actual generated archive caption", effectiveFrom: null }, review = await reviewDocumentGeneration(ctx, draft, { db, env }), command = { ...draft, idempotencyKey: randomUUID(), reviewFingerprint: review.reviewFingerprint, reason: "Generate from the retained actual native source" };
  return { organizationId, ctx, ...saved, journal, marker, templates, draft, command };
}
const money = (organizationId: string) => withTenant(db, organizationId, tx => tx.$queryRaw`SELECT t.id::text,t.xmin::text,md5(to_jsonb(t)::text) AS body FROM financial_transaction t WHERE organization_id=${organizationId}::uuid UNION ALL SELECT p.id::text,p.xmin::text,md5(to_jsonb(p)::text) FROM posting p WHERE organization_id=${organizationId}::uuid ORDER BY id`);
async function amendedTemplates(f: Awaited<ReturnType<typeof fixture>>) {
  const ids: string[] = [];
  for (const original of f.templates) {
    const version = await withTenant(db, f.organizationId, tx => tx.documentVersion.findUniqueOrThrow({ where: { id: original.versionId } }));
    const reviewDraft = { source: original.command.source, typeKey: original.command.typeKey, title: original.command.title, effectiveFrom: original.command.effectiveFrom,
      documentId: version.documentId, supersedesId: version.id, definition: { ...original.command.definition,
      blocks: [{ kind: "PARAGRAPH", text: f.marker + " AMENDED " + (f.journal ? "{{transaction_amount}}" : "{{property}}") }] } };
    const review = await reviewDocumentTemplate(f.ctx, reviewDraft, { db }), receipt = await admitDocumentTemplate(f.ctx, { ...reviewDraft, idempotencyKey: randomUUID(),
      reviewFingerprint: review.reviewFingerprint, reason: "Retain the actual revised authored language original" }, { db, env });
    const complete = await completeDocumentParts(f.ctx, { admissionId: receipt.id }, { db, env, objects: store() }); ids.push(complete.version!.id);
  }
  return ids;
}
async function amendmentCommand(f: Awaited<ReturnType<typeof fixture>>, original: { documentId: string; versionId: string | null }, ids: string[]) {
  if (!original.versionId) throw Error("The actual original must be published before its amendment");
  const draft = { ...f.draft, documentId: original.documentId, supersedesId: original.versionId, templateVersionId: ids[1], variantVersionIds: ids },
    review = await reviewDocumentGeneration(f.ctx, draft, { db, env });
  return { ...draft, idempotencyKey: randomUUID(), reviewFingerprint: review.reviewFingerprint, reason: "Append an actual generated amendment without changing its original" };
}
const lineage = (organizationId: string, documentId: string) => withTenant(db, organizationId, tx => tx.$queryRaw<Array<{ id: string; xmin: string; body: string }>>`
  SELECT i.id::text,i.xmin::text,md5(to_jsonb(i)::text) AS body FROM document_instance i WHERE i.document_id=${documentId}::uuid
  UNION ALL SELECT v.id::text,v.xmin::text,md5(to_jsonb(v)::text) FROM document_version v WHERE v.document_id=${documentId}::uuid
  UNION ALL SELECT a.id::text,a.xmin::text,md5(to_jsonb(a)::text) FROM document_admission a WHERE a.document_id=${documentId}::uuid ORDER BY id`);
// Production uses the bundled Linux browser. Exercise the same native PDF
// renderer on developer machines with the existing local Playwright browser.
const arabicPdf = new DocumentPdfRenderer(process.platform === "linux" ? "chromium" : {
  async render(input) {
    const { source } = documentPdfInputSchema.parse(input.data);
    const { chromium } = await import("@playwright/test");
    return renderChromiumPdf({ locale: input.locale, title: source.title, blocks: source.blocks.map(block => ({
      kind: block.kind === "BULLET" ? "bullet" : block.kind === "HEADING" ? "heading" : "paragraph", text: block.text
    })) }, chromium.executablePath());
  }
});
async function signatureFixture(locale: "en" | "fr" | "ar" = "fr", includeGuest = false) {
  const f = await fixture(true, locale, true), keys = ["signature:view", "signature:create", "owner:view", "owner:export", "guest:view", "guest:export", "supplier:view", "supplier:create", "supplier:export", "team_member:view", "team_member:export", "staff_document:view", "staff_document:export"];
  const parties = await withTenant(db, f.organizationId, async tx => {
    const permissions = await tx.permission.findMany({ where: { organizationId: f.organizationId, key: { in: keys } } }); expect(permissions).toHaveLength(keys.length);
    await tx.rolePermission.createMany({ data: permissions.map(permission => ({ organizationId: f.organizationId, roleId: f.assignment.roleId, permissionId: permission.id })) });
    const person = await tx.person.update({ where: { id: f.person.id }, data: { email: "staff-original@example.test" } }),
      owner = await tx.owner.create({ data: { organizationId: f.organizationId, displayName: "Actual private owner", email: "owner-original@example.test" } }),
      guest = await tx.guestRecord.create({ data: { organizationId: f.organizationId, displayName: "Actual private guest", email: "guest-original@example.test" } }); return { person, owner, guest };
  }), ctx = { ...f.ctx, authContext: { ...await authContextForAccount(f.organizationId, f.ctx.actorId, { db }), personId: f.person.id } },
    supplier = await createSupplier(ctx, { displayName: "Actual private supplier", category: "Contract service", email: "supplier-original@example.test", idempotencyKey: randomUUID(), reason: "Create the real native signature counterparty" }, { db }),
    generationReview = await reviewDocumentGeneration(ctx, f.draft, { db, env }), command = { ...f.command, reviewFingerprint: generationReview.reviewFingerprint },
    intent = await admitDocumentGeneration(ctx, command, { db, env }), complete = await publishDocumentGeneration(ctx, { instanceId: intent.id }, { db, env, objects: store(), ...locale === "ar" ? { pdf: arabicPdf } : {} });
  if (!complete.versionId) throw Error("Actual archived native PDF required");
  const signatureDraft = { instanceId: intent.id, documentVersionId: complete.versionId, recipients: [{ kind: "OWNER" as const, id: parties.owner.id }, ...includeGuest ? [{ kind: "GUEST" as const, id: parties.guest.id }] : []] }, review = await reviewNativeSignature(ctx, signatureDraft, { db, env }),
    signatureCommand = { ...signatureDraft, idempotencyKey: randomUUID(), reviewFingerprint: review.reviewFingerprint, reason: "Request the exact original native agreement and counterparty" };
  return { ...f, ctx, command, parties, supplier, intent, complete, signatureDraft, signatureCommand };
}
const signatureRows = (organizationId: string) => withTenant(db, organizationId, tx => tx.$queryRaw<Array<{ kind: string; count: bigint }>>`
  SELECT 'signature' AS kind,count(*) FROM signature WHERE organization_id=${organizationId}::uuid
  UNION ALL SELECT 'recipient',count(*) FROM signature_recipient WHERE organization_id=${organizationId}::uuid
  UNION ALL SELECT 'event',count(*) FROM signature_event WHERE organization_id=${organizationId}::uuid
  UNION ALL SELECT 'history',count(*) FROM document_action WHERE organization_id=${organizationId}::uuid
  UNION ALL SELECT 'outbox',count(*) FROM outbox_event WHERE organization_id=${organizationId}::uuid
  UNION ALL SELECT 'audit',count(*) FROM audit_log WHERE organization_id=${organizationId}::uuid ORDER BY kind`);
async function revokeSignaturePermission(f: Awaited<ReturnType<typeof signatureFixture>>, key: string) {
  await withTenant(db, f.organizationId, async tx => { const permission = await tx.permission.findFirstOrThrow({ where: { organizationId: f.organizationId, key } });
    await tx.rolePermission.deleteMany({ where: { organizationId: f.organizationId, roleId: f.assignment.roleId, permissionId: permission.id } }); });
}
async function preparationFixture(locale: "en" | "fr" | "ar" = "fr", shared?: Awaited<ReturnType<typeof ownedSignatureProvider>>, includeGuest = false, interfaceLocale?: "en" | "fr") {
  const f = await signatureFixture(locale, includeGuest), http = shared ?? await ownedSignatureProvider(); if (!shared) signatureServers.push(http);
  await withTenant(db, f.organizationId, tx => new ConfigRuleRepository(tx, f.organizationId).createVersion({ key: "documents.signatures", scopeType: "organization", effectiveFrom: new Date("2020-01-01"), reason: "Explicit owned technical provider contract; no legal acceptance claim",
    value: { source: "NATIVE_DOCUMENT_SIGNATURES", provider: "DOCUMENSO", enabled: true, account: { origin: http.origin, teamId: http.teamId, scopeEnvelopeId: http.scopeEnvelopeId, scopeReference: http.scopeReference },
      legal: { signatureLevel: "owned technical fixture only", ownerDecisionReference: "owned legal decision fixture", certificateDecisionReference: "owned certificate decision fixture", ...interfaceLocale ? { arabicDocument: { interfaceLocale, decisionReference: "Test language decision only" } } : {} },
      signing: { order: "SEQUENTIAL", methods: { typed: true, draw: false, upload: false }, delivery: { expiration: { unit: "day", amount: 17 }, reminders: { sendAfter: { disabled: true }, repeatEvery: { disabled: true } },
        emailSettings: { recipientSigningRequest: true, recipientRemoved: false, recipientSigned: false, documentPending: false, documentCompleted: true, documentDeleted: false, ownerDocumentCompleted: true, ownerRecipientExpired: true, ownerDocumentCreated: false } } } } }));
  const signature = await admitNativeSignature(f.ctx, f.signatureCommand, { db, env }), row = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(signature.id)); if (!row) throw Error("Original signature required");
  const preparationDraft = { signatureId: row.id, recipients: row.recipients.map((recipient, index) => ({ recipientId: recipient.id, role: "SIGNER" as const, signingOrder: index + 1, fields: [{ type: "SIGNATURE" as const, page: 1, positionX: 10, positionY: 80, width: 30, height: 5 }] })) },
    review = await reviewSignaturePreparation(f.ctx, preparationDraft, { db, env, objects: store() }), preparationCommand = { ...preparationDraft, idempotencyKey: randomUUID(), reviewFingerprint: review.reviewFingerprint, reason: "Prepare the exact native original without distribution" };
  return { ...f, http, signature, preparationDraft, preparationCommand, deps: { db, env, objects: store(), provider: http.provider, providerOrigin: http.origin } };
}
async function admitPreparation(f: Awaited<ReturnType<typeof preparationFixture>>) {
  const receipt = await admitSignaturePreparation(f.ctx, f.preparationCommand, f.deps), event = await withTenant(db, f.organizationId, tx => tx.outboxEvent.findUniqueOrThrow({ where: { organizationId_idempotencyKey: { organizationId: f.organizationId, idempotencyKey: signaturePreparationOutboxKey(f.ctx.actorId, receipt.idempotencyKey) } } }));
  return { receipt, reference: { organizationId: f.organizationId, outboxEventId: event.id } };
}
it("requires an explicit signing interface decision for Arabic originals before any provider request", async () => {
  const http = await ownedSignatureProvider(); signatureServers.push(http);
  await expect(preparationFixture("ar", http)).rejects.toThrow("document_configuration_unavailable");
  expect(http.calls).toHaveLength(0);
});
it.each(["fr", "en"] as const)("keeps Arabic originals and binds the approved %s interface", async interfaceLocale => {
  const f = await preparationFixture("ar", undefined, false, interfaceLocale);
  const target = await readSignaturePreparationTarget(f.ctx, { signatureId: f.signature.id }, f.deps);
  expect(target).toMatchObject({ document: { locale: "ar" }, interfaceLocale });
  const prepared = await admitPreparation(f);
  expect((await executeSignaturePreparationReference(prepared.reference, f.deps)).state).toBe("PREPARED");
  const attempt = await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparationAttempt(f.signature.id));
  const requestId = attempt!.evidence.find(row => row.kind === "PREPARED")!.providerRequestId!;
  const request = await f.http.provider.readSignatureRequest({ requestId, reference: f.signature.id });
  expect(request.locale).toBe(interfaceLocale);
  const original = await f.http.provider.downloadSignatureRequest({ requestId, reference: f.signature.id, itemId: request.items[0].id, version: "original" });
  expect(original.sha256).toBe(target.document.sha256);
});
async function distributionFixture(locale: "en" | "fr" = "fr") {
  const f = await preparationFixture(locale), prepared = await admitPreparation(f); expect((await executeSignaturePreparationReference(prepared.reference, f.deps)).state).toBe("PREPARED");
  await withTenant(db, f.organizationId, async tx => { const permission = await tx.permission.findFirstOrThrow({ where: { organizationId: f.organizationId, key: "signature:edit" } }); await tx.rolePermission.create({ data: { organizationId: f.organizationId, roleId: f.assignment.roleId, permissionId: permission.id } }); });
  const ctx = { ...f.ctx, authContext: { ...await authContextForAccount(f.organizationId, f.ctx.actorId, { db }), personId: f.person.id } }, draft = { preparationId: prepared.receipt.id }, review = await reviewSignatureDistribution(ctx, draft, f.deps), distributionCommand = { ...draft, delivery: "EMAIL" as const, idempotencyKey: randomUUID(), reviewFingerprint: review.reviewFingerprint, reason: "Explicitly send the reviewed original private agreement" };
  return { ...f, ctx, prepared, distributionCommand };
}
async function admitDistribution(f: Awaited<ReturnType<typeof distributionFixture>>) {
  const receipt = await admitSignatureDistribution(f.ctx, f.distributionCommand, f.deps), event = await withTenant(db, f.organizationId, tx => tx.outboxEvent.findUniqueOrThrow({ where: { organizationId_idempotencyKey: { organizationId: f.organizationId, idempotencyKey: signatureDistributionOutboxKey(f.ctx.actorId, receipt.idempotencyKey) } } }));
  return { receipt, reference: { organizationId: f.organizationId, outboxEventId: event.id } };
}
async function webhookFixture(includeGuest = false) {
  const f = await preparationFixture("fr", undefined, includeGuest), prepared = await admitPreparation(f); await executeSignaturePreparationReference(prepared.reference, f.deps);
  const attempt = await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparationAttempt(f.signature.id)), evidence = attempt!.evidence.find(row => row.kind === "PREPARED")!; if (!evidence.providerRequestId) throw Error("Actual acknowledged original required");
  const webhookEnv = { ...env, DOCUMENSO_WEBHOOK_SECRET: randomBytes(32).toString("base64url") }, deps = { ...f.deps, env: webhookEnv }, scope = { organizationId: f.organizationId, providerScopeHash: evidence.providerScopeHash };
  return { ...f, prepared, attempt: attempt!, requestId: evidence.providerRequestId, webhookEnv, deps, scope };
}
type WebhookFixture = Awaited<ReturnType<typeof webhookFixture>>;
async function webhookBytes(f: WebhookFixture, event: typeof documensoDocumentEvents[number], createdAt = new Date().toISOString()) {
  const actual = await f.http.provider.readSignatureRequest({ requestId: f.requestId, reference: f.signature.id }); return new TextEncoder().encode(JSON.stringify({ event, createdAt, payload: { envelopeId: f.requestId, externalId: f.signature.id, source: "DOCUMENT", status: actual.status, completedAt: f.http.state.lifecycle.completedAt ?? null,
    organizationId: "UNTRUSTED-PROVIDER-TENANT", title: "PRIVATE AUTHENTICATED PROVIDER ORIGINAL", token: f.http.token,
    recipients: actual.recipients.map(recipient => ({ id: recipient.id, envelopeId: f.requestId, role: recipient.role, readStatus: recipient.readStatus, signingStatus: recipient.signingStatus, sendStatus: recipient.sendStatus, signedAt: recipient.signedAt, expiresAt: recipient.expiresAt, expirationNotifiedAt: event === "RECIPIENT_EXPIRED" ? createdAt : null })) } }));
}
async function admitWebhook(f: WebhookFixture, bytes: Uint8Array) {
  const receipt = await receiveSignatureWebhook(f.scope, f.webhookEnv.DOCUMENSO_WEBHOOK_SECRET, bytes, f.deps), event = await withTenant(db, f.organizationId, tx => tx.outboxEvent.findUniqueOrThrow({ where: { organizationId_idempotencyKey: { organizationId: f.organizationId, idempotencyKey: signatureWebhookOutboxKey(receipt.id) } } }));
  return { receipt, reference: { organizationId: f.organizationId, outboxEventId: event.id } };
}
async function identityRecoveryFixture(advanced = false) {
  const f = await preparationFixture(), prepared = await admitPreparation(f); f.http.state.fault = "lost-create"; expect((await executeSignaturePreparationReference(prepared.reference, f.deps)).state).toBe("UNCERTAIN"); f.http.state.fault = "none";
  const requestId = f.http.requestId!; if (advanced) await f.http.provider.distributeSignatureRequest({ requestId });
  await withTenant(db, f.organizationId, async tx => { const permission = await tx.permission.findFirstOrThrow({ where: { organizationId: f.organizationId, key: "signature:edit" } }); await tx.rolePermission.create({ data: { organizationId: f.organizationId, roleId: f.assignment.roleId, permissionId: permission.id } }); });
  const ctx = { ...f.ctx, authContext: { ...await authContextForAccount(f.organizationId, f.ctx.actorId, { db }), personId: f.person.id } }, webhookEnv = { ...env, DOCUMENSO_WEBHOOK_SECRET: randomBytes(32).toString("base64url") }, deps = { ...f.deps, env: webhookEnv }, attempt = (await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparationAttempt(f.signature.id)))!, intent = (await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparation(attempt.intentId)))!, actual = await f.http.provider.readSignatureRequest({ requestId, reference: f.signature.id }), body = new TextEncoder().encode(JSON.stringify({ event: advanced ? "DOCUMENT_SENT" : "DOCUMENT_CREATED", createdAt: new Date().toISOString(), payload: { envelopeId: requestId, externalId: f.signature.id, source: "DOCUMENT", status: actual.status, recipients: actual.recipients.map(recipient => ({ id: recipient.id, envelopeId: requestId, role: recipient.role, sendStatus: recipient.sendStatus })) } })), webhook = await receiveSignatureWebhook({ organizationId: f.organizationId, providerScopeHash: intent.providerScopeHash }, webhookEnv.DOCUMENSO_WEBHOOK_SECRET, body, deps);
  return { ...f, ctx, deps, prepared, attempt, requestId, webhook, draft: { signatureId: f.signature.id, webhookId: webhook.id } };
}
async function reviewedIdentity(f: Awaited<ReturnType<typeof identityRecoveryFixture>>) { const review = await reviewSignatureIdentityRecovery(f.ctx, f.draft, f.deps); return { ...f.draft, reviewFingerprint: review.reviewFingerprint, idempotencyKey: randomUUID(), reason: "Explicit review of the actual original provider identity" }; }
async function admittedIdentity(f: Awaited<ReturnType<typeof identityRecoveryFixture>>) { const command = await reviewedIdentity(f), receipt = await admitSignatureIdentityRecovery(f.ctx, command, f.deps), outbox = await withTenant(db, f.organizationId, tx => tx.outboxEvent.findUniqueOrThrow({ where: { organizationId_idempotencyKey: { organizationId: f.organizationId, idempotencyKey: signatureIdentityRecoveryOutboxKey(f.ctx.actorId, command.idempotencyKey) } } })); return { command, receipt, reference: { organizationId: f.organizationId, outboxEventId: outbox.id } }; }
describe("explicit reviewed native signature identity recovery", () => {
  it("rolls back a binding and its system audit when operator authority is withdrawn after provider evidence auditing", async () => {
    const f = await identityRecoveryFixture(), { reference } = await admittedIdentity(f), write = auditWriter.writeAuditEvent; let revoked = false; const spy = vi.spyOn(auditWriter, "writeAuditEvent").mockImplementation(async (tx, event) => { const result = await write(tx, event); if (!revoked && event.action === "documents.signature.provider_observed") { revoked = true; await withTenant(db, f.organizationId, other => other.roleAssignment.update({ where: { id: f.assignment.id }, data: { validTo: new Date("2020-01-02") } })); } return result; });
    try { await expect(executeSignatureIdentityRecoveryReference(reference, f.deps)).rejects.toThrow("document_unavailable"); } finally { spy.mockRestore(); } expect(revoked).toBe(true); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderEvidence.count({ where: { identityRecoveryId: { not: null } } }))).toBe(0); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(1);
  });
  it("retains a separately committed identity and completes independent callback facts after the operator is deactivated", async () => {
    const f = await identityRecoveryFixture(true), { command, receipt, reference } = await admittedIdentity(f); let lost = false; const acknowledge = { $transaction: async (work: Parameters<typeof withTenant>[2]) => { const result = await db.$transaction(work), bound = await withTenant(db, f.organizationId, tx => tx.signatureProviderEvidence.count({ where: { identityRecoveryId: receipt.id } })); if (!lost && bound) { lost = true; throw Error("Owned binding committed before interruption"); } return result; } } as unknown as typeof db;
    await expect(executeSignatureIdentityRecoveryReference(reference, { ...f.deps, db: acknowledge })).rejects.toThrow("Owned binding committed before interruption"); await withTenant(db, f.organizationId, tx => tx.userAccount.update({ where: { id: f.ctx.actorId }, data: { status: "DEACTIVATED", deactivatedAt: new Date(), sessionVersion: { increment: 1 } } })); expect((await executeSignatureIdentityRecoveryReference(reference, f.deps)).state).toBe("BOUND_ADVANCED"); await expect(recoverSignatureIdentityRecovery(f.ctx, { idempotencyKey: command.idempotencyKey }, f.deps)).rejects.toThrow("document_unavailable"); expect(await withTenant(db, f.organizationId, tx => tx.signatureEvent.count({ where: { state: "SENT" } }))).toBe(1); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(2);
  });
  it("recovers a lost durable admission acknowledgement without rewriting its original command or ciphertext", async () => {
    const f = await identityRecoveryFixture(), command = await reviewedIdentity(f); let lost = false; const acknowledge = { $transaction: async (work: Parameters<typeof withTenant>[2]) => { const result = await db.$transaction(work), recorded = await withTenant(db, f.organizationId, tx => tx.signatureProviderIdentityRecovery.count()); if (!lost && recorded) { lost = true; throw Error("Owned identity admission acknowledgement lost"); } return result; } } as unknown as typeof db;
    await expect(admitSignatureIdentityRecovery(f.ctx, command, { ...f.deps, db: acknowledge })).rejects.toThrow("Owned identity admission acknowledgement lost"); const original = await withTenant(db, f.organizationId, tx => tx.signatureProviderIdentityRecovery.findFirstOrThrow()); expect(await recoverSignatureIdentityRecovery(f.ctx, { idempotencyKey: command.idempotencyKey }, f.deps)).toMatchObject({ id: original.id, state: "ADMITTED" }); await admitSignatureIdentityRecovery(f.ctx, command, f.deps); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderIdentityRecovery.findFirstOrThrow())).toEqual(original); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(1);
  });
  it("denies another actor's private nonce and a foreign tenant's retained candidate without disclosing identity", async () => {
    const f = await identityRecoveryFixture(), foreign = await fixture(), { command } = await admittedIdentity(f), account = await withTenant(db, f.organizationId, async tx => { const person = await tx.person.create({ data: { organizationId: f.organizationId, displayName: "Different nonce reader" } }); return tx.userAccount.create({ data: { organizationId: f.organizationId, personId: person.id } }); }), other = { organizationId: f.organizationId, actorId: account.id, authContext: await authContextForAccount(f.organizationId, account.id, { db }) };
    await expect(recoverSignatureIdentityRecovery(other, { idempotencyKey: command.idempotencyKey }, f.deps)).rejects.toThrow("document_unavailable"); await expect(reviewSignatureIdentityRecovery(foreign.ctx, f.draft, f.deps)).rejects.toThrow("document_unavailable"); expect(await withTenant(db, foreign.organizationId, tx => tx.signatureProviderIdentityRecovery.findMany({ where: { commandKey: command.idempotencyKey } }))).toEqual([]); expect(await withTenant(db, foreign.organizationId, tx => tx.signatureProviderWebhook.findMany({ where: { id: f.webhook.id } }))).toEqual([]);
  });
  it("protects the recovery nonce across every original document protocol", async () => {
    const f = await identityRecoveryFixture(), { command } = await admittedIdentity(f);
    await expect(admitSignaturePreparation(f.ctx, { ...f.preparationCommand, idempotencyKey: command.idempotencyKey }, f.deps)).rejects.toThrow("document_source_changed"); await expect(admitNativeSignature(f.ctx, { ...f.signatureCommand, idempotencyKey: command.idempotencyKey }, f.deps)).rejects.toThrow("document_source_changed"); await expect(admitDocumentGeneration(f.ctx, { ...f.command, idempotencyKey: command.idempotencyKey }, f.deps)).rejects.toThrow("document_source_changed"); await expect(recoverDocumentUpload(f.ctx, { idempotencyKey: command.idempotencyKey }, f.deps)).rejects.toThrow("document_unavailable"); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderIdentityRecovery.count())).toBe(1);
  });
  it("requires atomic native admission audit/outbox and rejects a divergent later provider identity without financial changes", async () => {
    const f = await identityRecoveryFixture(), before = await money(f.organizationId), { receipt, reference } = await admittedIdentity(f), original = (await withTenant(db, f.organizationId, tx => new SignatureIdentityRecoveryRepository(tx, f.organizationId).identityRecovery(receipt.id)))!, command = { ...original.input as Prisma.JsonObject, idempotencyKey: randomUUID() }, canonicalRequest = JSON.stringify({ organizationId: f.organizationId, actorId: f.ctx.actorId, input: command }), commandHash = commandFingerprint({ organizationId: f.organizationId, actorId: f.ctx.actorId, input: command }), snapshot = { ...original.policySnapshot as Prisma.JsonObject, command, commandHash };
    await expect(withTenant(db, f.organizationId, tx => tx.signatureProviderIdentityRecovery.create({ data: { ...original, evidence: undefined, id: randomUUID(), commandKey: command.idempotencyKey, commandHash, canonicalRequest, input: command, policySnapshot: snapshot, authorizationCap: documentJson(original.authorizationCap) } }))).rejects.toThrow("atomic actor audit");
    await executeSignatureIdentityRecoveryReference(reference, f.deps); const evidence = await withTenant(db, f.organizationId, tx => tx.signatureProviderEvidence.findFirstOrThrow({ where: { identityRecoveryId: original.id } })); await expect(withTenant(db, f.organizationId, tx => tx.signatureProviderEvidence.create({ data: { ...evidence, id: randomUUID(), identityRecoveryId: null, providerRequestId: "different_original_provider_identity", observationHash: commandFingerprint({ owned: randomUUID() }) } }))).rejects.toThrow("different provider identity");
    await expect(withTenant(db, f.organizationId, tx => tx.signatureProviderIdentityRecovery.update({ where: { id: original.id }, data: { reason: "Rewrite retained original reason" } }))).rejects.toThrow(); await expect(withTenant(db, f.organizationId, tx => tx.signatureProviderEvidence.update({ where: { id: evidence.id }, data: { payloadCipher: new Uint8Array([1, 2, 3]) } }))).rejects.toThrow(); expect(await money(f.organizationId)).toEqual(before);
  });
  it("requires independent actual and held signature edit authority without borrowing the original requester's grant", async () => {
    const f = await identityRecoveryFixture(), noEdit = { ...f.ctx, authContext: { ...f.ctx.authContext, permissions: new Set([...f.ctx.authContext.permissions].filter(key => key !== "signature:edit")) } }, before = await money(f.organizationId), calls = f.http.calls.length;
    await expect(listSignatureIdentityCandidates(noEdit, { signatureId: f.signature.id }, f.deps)).rejects.toThrow("document_unavailable"); await expect(reviewSignatureIdentityRecovery(noEdit, f.draft, f.deps)).rejects.toThrow("document_unavailable"); expect(f.http.calls).toHaveLength(calls);
    const command = await reviewedIdentity(f); await withTenant(db, f.organizationId, async tx => { const permission = await tx.permission.findFirstOrThrow({ where: { organizationId: f.organizationId, key: "signature:edit" } }); await tx.rolePermission.deleteMany({ where: { organizationId: f.organizationId, roleId: f.assignment.roleId, permissionId: permission.id } }); });
    await expect(admitSignatureIdentityRecovery(f.ctx, command, f.deps)).rejects.toThrow("document_unavailable"); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderIdentityRecovery.count())).toBe(0); expect(await money(f.organizationId)).toEqual(before);
  });
  it("lets another actually authorized operator review the original after requester deactivation and current policy disabling", async () => {
    const f = await identityRecoveryFixture(), other = await withTenant(db, f.organizationId, async tx => { const person = await tx.person.create({ data: { organizationId: f.organizationId, displayName: "Independent identity recovery operator" } }), account = await tx.userAccount.create({ data: { organizationId: f.organizationId, personId: person.id } }); await tx.roleAssignment.create({ data: { organizationId: f.organizationId, userAccountId: account.id, personId: person.id, roleId: f.assignment.roleId, scopeType: "organization", validFrom: new Date("2020-01-01") } }); await tx.userAccount.update({ where: { id: f.ctx.actorId }, data: { status: "DEACTIVATED", deactivatedAt: new Date(), sessionVersion: { increment: 1 } } }); await new ConfigRuleRepository(tx, f.organizationId).createVersion({ key: "documents.signatures", scopeType: "organization", effectiveFrom: new Date(), reason: "Keep immutable original facts while disabling new provider effects", value: { source: "NATIVE_DOCUMENT_SIGNATURES", provider: "DOCUMENSO", enabled: false, account: null, legal: null, signing: null } }); return { person, account }; }), ctx = { organizationId: f.organizationId, actorId: other.account.id, authContext: { ...await authContextForAccount(f.organizationId, other.account.id, { db }), personId: other.person.id } }, independent = { ...f, ctx };
    await expect(reviewSignatureIdentityRecovery(f.ctx, f.draft, f.deps)).rejects.toThrow("document_unavailable"); const { receipt, reference } = await admittedIdentity(independent); expect((await executeSignatureIdentityRecoveryReference(reference, f.deps)).state).toBe("BOUND_DRAFT"); const row = (await withTenant(db, f.organizationId, tx => new SignatureIdentityRecoveryRepository(tx, f.organizationId).identityRecovery(receipt.id)))!; expect(row.requestedBy).toBe(ctx.actorId); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(1);
  });
  it("rolls back admission and its audit/outbox if actual authority is withdrawn after the final request audit", async () => {
    const f = await identityRecoveryFixture(), command = await reviewedIdentity(f), write = auditWriter.writeAuditEvent; let revoked = false; const spy = vi.spyOn(auditWriter, "writeAuditEvent").mockImplementation(async (tx, event) => { const result = await write(tx, event); if (!revoked && event.action === "documents.signature.identity_recovery_requested") { revoked = true; await withTenant(db, f.organizationId, other => other.roleAssignment.update({ where: { id: f.assignment.id }, data: { validTo: new Date("2020-01-02") } })); } return result; });
    try { await expect(admitSignatureIdentityRecovery(f.ctx, command, f.deps)).rejects.toThrow("document_unavailable"); } finally { spy.mockRestore(); } expect(revoked).toBe(true); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderIdentityRecovery.count())).toBe(0); expect(await withTenant(db, f.organizationId, tx => tx.outboxEvent.count({ where: { type: "documents.signature.identity_recovery_requested" } }))).toBe(0); expect(await withTenant(db, f.organizationId, tx => tx.auditLog.count({ where: { action: "documents.signature.identity_recovery_requested" } }))).toBe(0);
  });
  it("denies a worker after operator withdrawal before binding without issuing provider reads or another POST", async () => {
    const f = await identityRecoveryFixture(), { reference } = await admittedIdentity(f), calls = f.http.calls.length; await withTenant(db, f.organizationId, tx => tx.roleAssignment.update({ where: { id: f.assignment.id }, data: { validTo: new Date("2020-01-02") } })); await expect(executeSignatureIdentityRecoveryReference(reference, f.deps)).rejects.toThrow("document_unavailable"); expect(f.http.calls).toHaveLength(calls); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderEvidence.count({ where: { identityRecoveryId: { not: null } } }))).toBe(0);
  });
  it("recovers a lost binding acknowledgement and historical keys without treating the pending callback as complete", async () => {
    const f = await identityRecoveryFixture(true), { command, receipt, reference } = await admittedIdentity(f); let lost = false; const acknowledge = { $transaction: async (work: Parameters<typeof withTenant>[2], options?:TenantTransactionOptions) => { const result = await db.$transaction(work,options); const bound = await withTenant(db, f.organizationId, tx => tx.signatureProviderEvidence.count({ where: { identityRecoveryId: receipt.id } })); if (!lost && bound) { lost = true; throw Error("Owned committed identity binding acknowledgement lost"); } return result; } } as unknown as typeof db;
    await expect(executeSignatureIdentityRecoveryReference(reference, { ...f.deps, db: acknowledge })).rejects.toThrow("Owned committed identity binding acknowledgement lost"); expect(lost).toBe(true); expect((await recoverSignatureIdentityRecovery(f.ctx, { idempotencyKey: command.idempotencyKey }, f.deps)).state).toBe("UNCERTAIN");
    const rotated = { ...f.deps, env: { ...f.deps.env, ENCRYPTION_KEYS: "rotated-identity:" + randomBytes(32).toString("base64") + "," + f.deps.env.ENCRYPTION_KEYS } }; expect((await reconcileSignatureIdentityRecovery(f.ctx, { recoveryId: receipt.id }, rotated)).state).toBe("BOUND_ADVANCED"); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderEvidence.count({ where: { identityRecoveryId: receipt.id } }))).toBe(1); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(2); expect(await withTenant(db, f.organizationId, tx => tx.signatureEvent.count({ where: { state: "SENT" } }))).toBe(1);
  });
  it("serializes concurrent admissions and binding workers into one immutable recovery and one original identity", async () => {
    const f = await identityRecoveryFixture(), command = await reviewedIdentity(f), receipts = await Promise.all([1, 2, 3].map(() => admitSignatureIdentityRecovery(f.ctx, command, f.deps))); expect(new Set(receipts.map(row => row.id)).size).toBe(1); const event = await withTenant(db, f.organizationId, tx => tx.outboxEvent.findUniqueOrThrow({ where: { organizationId_idempotencyKey: { organizationId: f.organizationId, idempotencyKey: signatureIdentityRecoveryOutboxKey(f.ctx.actorId, command.idempotencyKey) } } })), reference = { organizationId: f.organizationId, outboxEventId: event.id };
    await Promise.all([1, 2, 3].map(() => executeSignatureIdentityRecoveryReference(reference, f.deps))); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderIdentityRecovery.count())).toBe(1); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderEvidence.count({ where: { identityRecoveryId: receipts[0].id } }))).toBe(1); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(1);
    await expect(admitSignatureIdentityRecovery(f.ctx, { ...command, reason: "Changed original recovery reason" }, f.deps)).rejects.toThrow("document_source_changed"); await expect(recoverDocumentUpload(f.ctx, { idempotencyKey: command.idempotencyKey }, f.deps)).rejects.toThrow("document_unavailable");
  });
  it("binds a reviewed original private draft through actual GETs without inventing a creation acknowledgement", async () => {
    const f = await identityRecoveryFixture(), before = await money(f.organizationId), posts = f.http.calls.filter(call => call.method === "POST").length, listed = await listSignatureIdentityCandidates(f.ctx, { signatureId: f.signature.id }, f.deps); expect(listed.items.map(item => item.webhookId)).toEqual([f.webhook.id]); expect(JSON.stringify(listed)).not.toContain(f.requestId);
    const review = await reviewSignatureIdentityRecovery(f.ctx, f.draft, f.deps); expect(review.candidate.providerRequestId).toBe(f.requestId); expect(review.candidate.createdAt).not.toBeNull(); expect(review.recipients).toHaveLength(1);
    const { command, receipt, reference } = await admittedIdentity(f); expect(receipt.state).toBe("ADMITTED"); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(posts); expect((await executeSignatureIdentityRecoveryReference(reference, f.deps)).state).toBe("BOUND_DRAFT");
    const attempt = (await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparationAttempt(f.signature.id)))!, evidence = attempt.evidence.find(item => item.kind === "PREPARED")!, intent = (await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparation(attempt.intentId)))!, payload = readNativeSignatureProviderEvidence(intent, evidence, { contractHash: evidence.contractHash, document: { sha256: evidence.originalPdfSha256 } }, env);
    expect(evidence.identityRecoveryId).toBe(receipt.id); expect(payload.prepareReceipt).toBeNull(); expect(payload.preparationProof).toBe("READBACK_IDENTITY_RECOVERY"); expect(payload.identityRecovery?.requestedBy).toBe(f.ctx.actorId); expect(payload.observation?.status).toBe("DRAFT"); expect(payload.observationReceipt).not.toBeNull();
    expect((await recoverSignatureIdentityRecovery(f.ctx, { idempotencyKey: command.idempotencyKey }, f.deps)).state).toBe("BOUND_DRAFT"); expect(await admitSignatureIdentityRecovery(f.ctx, command, f.deps)).toMatchObject({ id: receipt.id, state: "BOUND_DRAFT" }); expect((await reconcileSignatureIdentityRecovery(f.ctx, { recoveryId: receipt.id }, f.deps)).state).toBe("BOUND_DRAFT"); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(posts); expect(await withTenant(db, f.organizationId, tx => tx.signatureEvent.count({ where: { state: { not: "DRAFT" } } }))).toBe(0); expect(await money(f.organizationId)).toEqual(before);
  });
  it("retains advanced readback as an explicit identity fact and replays the authenticated callback without a private-draft or signed claim", async () => {
    const f = await identityRecoveryFixture(true), before = await money(f.organizationId), posts = f.http.calls.filter(call => call.method === "POST").length, { receipt, reference } = await admittedIdentity(f); expect((await executeSignatureIdentityRecoveryReference(reference, f.deps)).state).toBe("BOUND_ADVANCED");
    const row = (await withTenant(db, f.organizationId, tx => new SignatureIdentityRecoveryRepository(tx, f.organizationId).identityRecovery(receipt.id)))!; expect(row.evidence).toHaveLength(1); expect(row.evidence[0]).toMatchObject({ kind: "UNCERTAIN", providerState: null, providerRequestId: f.requestId }); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderEvidence.count({ where: { kind: "PREPARED" } }))).toBe(0); expect((await readNativeSignatureHistory(f.ctx, { signatureId: f.signature.id }, f.deps)).signature.state).toBe("SENT"); expect(await withTenant(db, f.organizationId, tx => tx.signatureEvent.count({ where: { state: "SIGNED" } }))).toBe(0);
    await executeSignatureIdentityRecoveryReference(reference, f.deps); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(posts); expect(await withTenant(db, f.organizationId, tx => tx.signatureEvent.count({ where: { state: "SENT" } }))).toBe(1); expect(await money(f.organizationId)).toEqual(before);
  });
  it("can explicitly distribute a recovered private original while retaining the absence of a creation POST receipt", async () => {
    const f = await identityRecoveryFixture(), { reference } = await admittedIdentity(f); await executeSignatureIdentityRecoveryReference(reference, f.deps); const draft = { preparationId: f.prepared.receipt.id }, review = await reviewSignatureDistribution(f.ctx, draft, f.deps), command = { ...draft, delivery: "EMAIL" as const, idempotencyKey: randomUUID(), reviewFingerprint: review.reviewFingerprint, reason: "Explicit distribution after reviewed original identity recovery" }, sent = await admitSignatureDistribution(f.ctx, command, f.deps), event = await withTenant(db, f.organizationId, tx => tx.outboxEvent.findUniqueOrThrow({ where: { organizationId_idempotencyKey: { organizationId: f.organizationId, idempotencyKey: signatureDistributionOutboxKey(f.ctx.actorId, sent.idempotencyKey) } } }));
    expect((await executeSignatureDistributionReference({ organizationId: f.organizationId, outboxEventId: event.id }, f.deps)).state).toBe("SENT"); expect(f.http.calls.filter(call => call.path.endsWith("/create"))).toHaveLength(1); expect(f.http.calls.filter(call => call.path.endsWith("/distribute"))).toHaveLength(1);
    const attempt = (await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).distributionAttempt(f.signature.id)))!, evidence = attempt.evidence.find(item => item.kind === "SENT")!, intent = (await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).distribution(sent.id)))!, value = readNativeSignatureProviderEvidence(intent, evidence, { contractHash: evidence.contractHash, document: { sha256: evidence.originalPdfSha256 } }, env); expect(value.prepareReceipt).toBeNull(); expect(value.preparationIdentity?.proof).toBe("READBACK_IDENTITY_RECOVERY"); expect(value.distributionProof).toBe("POST_ACKNOWLEDGED"); expect(value.identityRecovery).toBeUndefined();
  });
  it.each(["wrong-team", "wrong-pdf", "substituted-recipient", "fail-read"] as const)("rejects %s during review without an admitted recovery or another POST", async fault => {
    const f = await identityRecoveryFixture(), before = await money(f.organizationId), posts = f.http.calls.filter(call => call.method === "POST").length; f.http.state.fault = fault; await expect(reviewSignatureIdentityRecovery(f.ctx, f.draft, f.deps)).rejects.toThrow(); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderIdentityRecovery.count())).toBe(0); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(posts); expect(await money(f.organizationId)).toEqual(before);
  });
});
async function signedArchiveFixture() {
  const f = await webhookFixture(); await withTenant(db, f.organizationId, async tx => { const permission = await tx.permission.findFirstOrThrow({ where: { organizationId: f.organizationId, key: "signature:edit" } }); await tx.rolePermission.create({ data: { organizationId: f.organizationId, roleId: f.assignment.roleId, permissionId: permission.id } }); });
  const ctx = { ...f.ctx, authContext: { ...await authContextForAccount(f.organizationId, f.ctx.actorId, { db }), personId: f.person.id } }, original = await downloadDocumentVersion(ctx, { versionId: f.complete.versionId }, f.deps), task = getDocument({ data: new Uint8Array(original.bytes), useSystemFonts: false, useWorkerFetch: false, useWasm: false, disableFontFace: true, verbosity: 0 }), pages = [];
  try { const pdf = await task.promise; for (let number = 1; number <= pdf.numPages; number++) { const page = await pdf.getPage(number), box = page.getViewport({ scale: 1 }), text = (await page.getTextContent()).items.map(item => "str" in item ? item.str : "").join(" "); pages.push(createElement(PdfPage, { key: number, size: [box.width, box.height] }, createElement(PdfText, { style: { fontSize: 8 } }, text), createElement(PdfText, { style: { fontSize: 8 } }, "Owned actual provider signing representation; technical fixture only"))); } } finally { await task.destroy(); }
  f.http.state.signedPdf = new Uint8Array(await renderToBuffer(createElement(PdfDocument, {}, ...pages))); f.http.state.certificatePdf = new Uint8Array(await renderToBuffer(createElement(PdfDocument, {}, createElement(PdfPage, { size: "A4" }, createElement(PdfText, {}, "Owned provider completion certificate " + f.requestId + "; no legal acceptance claim")))));
  await f.http.provider.distributeSignatureRequest({ requestId: f.requestId }); f.http.state.lifecycle = { status: "COMPLETED", signingStatus: "SIGNED", signedAt: new Date().toISOString(), completedAt: new Date().toISOString() };
  const callback = await admitWebhook(f, await webhookBytes(f, "DOCUMENT_COMPLETED")); await executeSignatureWebhookReference(callback.reference, f.deps);
  const archive = await withTenant(db, f.organizationId, tx => new SignedSignatureRepository(tx, f.organizationId).signedArchiveForSignature(f.signature.id)); if (!archive) throw Error("Actual completed signature must admit its archive");
  const outbox = await withTenant(db, f.organizationId, tx => tx.outboxEvent.findUniqueOrThrow({ where: { organizationId_idempotencyKey: { organizationId: f.organizationId, idempotencyKey: signedArchiveOutboxKey(archive.id) } } }));
  return { ...f, ctx, original, callback, archive, archiveReference: { organizationId: f.organizationId, outboxEventId: outbox.id } };
}
describe("native original signed archive publication", () => {
  it("blocks a changed completion instant before creating any archive artifact", async () => {
    const f = await signedArchiveFixture(), before = await money(f.organizationId);
    const posts = f.http.calls.filter(call => call.method === "POST").length;
    f.http.state.lifecycle.signedAt = "2025-10-01T12:00:00.000Z";
    await expect(executeSignedArchiveReference(f.archiveReference, f.deps)).rejects.toThrow("document_source_changed");
    const row = await withTenant(db, f.organizationId, tx => new SignedSignatureRepository(tx, f.organizationId).signedArchive(f.archive.id));
    expect(row?.artifacts).toHaveLength(0);
    expect(row?.evidence).toHaveLength(0);
    expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(posts);
    expect((await reviewSignedArchive(f.ctx, { signatureId: f.signature.id }, f.deps)).receipt.state).toBe("PENDING");
    expect(await money(f.organizationId)).toEqual(before);
  });
  it("publishes both real provider PDFs with system attribution and preserves every original financial row", async () => {
    const f = await signedArchiveFixture(), before = await money(f.organizationId), original = await lineage(f.organizationId, f.complete.documentId), posts = f.http.calls.filter(call => call.method === "POST").length;
    expect((await reviewSignedArchive(f.ctx, { signatureId: f.signature.id }, f.deps)).receipt).toMatchObject({ state: "PENDING", signedVersionId: null, certificateVersionId: null });
    expect(await executeSignedArchiveReference(f.archiveReference, f.deps)).toEqual({ archiveId: f.archive.id, state: "COMPLETE" });
    const row = (await withTenant(db, f.organizationId, tx => new SignedSignatureRepository(tx, f.organizationId).signedArchive(f.archive.id)))!; expect(row.artifacts).toHaveLength(2); expect(row.evidence.map(item => item.kind)).toEqual(["ARCHIVE_CAPTURED", "SIGNED"]); expect(row.artifacts.every(asset => asset.admission.version?.number === 1)).toBe(true); expect(row.artifacts.every(asset => asset.documentId !== f.complete.documentId)).toBe(true);
    for (const asset of row.artifacts) { const file = await downloadDocumentVersion(f.ctx, { versionId: asset.admission.version!.id }, f.deps); expect(file.bytes).toEqual(Buffer.from(asset.kind === "SIGNED_ORIGINAL" ? f.http.state.signedPdf! : f.http.state.certificatePdf!)); expect((await readDocumentHistory(f.ctx, { documentId: asset.documentId }, f.deps)).document.signedArtifact).toMatchObject({ kind: asset.kind, signatureId: f.signature.id, originalVersionId: f.complete.versionId }); }
    const actions = await withTenant(db, f.organizationId, tx => tx.documentAction.findMany({ where: { documentId: { in: row.artifacts.map(asset => asset.documentId) } } })); expect(actions).toHaveLength(6); expect(actions.every(action => action.actorId === null)).toBe(true); expect(row.artifacts.every(asset => asset.document.createdBy === f.ctx.actorId && asset.admission.version?.createdBy === f.ctx.actorId)).toBe(true);
    expect((await readNativeSignatureHistory(f.ctx, { signatureId: f.signature.id }, f.deps)).signature.state).toBe("SIGNED"); expect((await reviewSignedArchive(f.ctx, { signatureId: f.signature.id }, f.deps)).receipt.state).toBe("COMPLETE"); const reads = f.http.calls.length; await executeSignedArchiveReference(f.archiveReference, f.deps); expect(f.http.calls).toHaveLength(reads); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(posts); expect(await money(f.organizationId)).toEqual(before); expect(await lineage(f.organizationId, f.complete.documentId)).toEqual(original);
  });
  it("retains first captured bytes after an object acknowledgement is lost and completes after key rotation without another provider read", async () => {
    const f = await signedArchiveFixture(), before = await money(f.organizationId); let lost = false; const fault = store(async (input, init) => { const response = await fetch(input, init); if (init?.method === "PUT" && !lost) { lost = true; throw Error("Owned object acknowledgement lost after its conditional write"); } return response; });
    await expect(executeSignedArchiveReference(f.archiveReference, { ...f.deps, objects: fault })).rejects.toThrow("document_source_changed"); const capture = (await withTenant(db, f.organizationId, tx => new SignedSignatureRepository(tx, f.organizationId).signedArchive(f.archive.id)))!; expect(capture.artifacts).toHaveLength(2); expect(capture.artifacts.every(asset => !asset.admission.version)).toBe(true); expect(capture.evidence.map(item => item.kind)).toEqual(["ARCHIVE_CAPTURED"]);
    for (const asset of capture.artifacts) await expect(readDocumentHistory(f.ctx, { documentId: asset.documentId }, f.deps)).rejects.toThrow("document_unavailable");
    const reads = f.http.calls.length, rotated = { ...f.webhookEnv, ENCRYPTION_KEYS: "signed-archive-rotated:" + randomBytes(32).toString("base64") + "," + f.webhookEnv.ENCRYPTION_KEYS }, rotatedStore = new DocumentObjectStore({ createSignedUploadUrl: ({ key }) => Promise.resolve({ url: base + "/" + key }), createSignedDownloadUrl: ({ key }) => Promise.resolve({ url: base + "/" + key }) }, fetch, rotated); f.http.state.fault = "fail-read"; f.http.state.signedPdf = new Uint8Array([0]); f.http.state.certificatePdf = new Uint8Array([1]);
    expect((await executeSignedArchiveReference(f.archiveReference, { ...f.deps, env: rotated, objects: rotatedStore })).state).toBe("COMPLETE"); expect(f.http.calls).toHaveLength(reads); const completed = (await withTenant(db, f.organizationId, tx => new SignedSignatureRepository(tx, f.organizationId).signedArchive(f.archive.id)))!; expect(completed.artifacts.map(asset => asset.payloadCipher)).toEqual(capture.artifacts.map(asset => asset.payloadCipher)); expect(await money(f.organizationId)).toEqual(before);
  });
  it("durably queues a reviewed reconciliation and recovers its nonce without invoking the provider from HTTP", async () => {
    const f = await signedArchiveFixture(), review = await reviewSignedArchive(f.ctx, { signatureId: f.signature.id }, f.deps), command = { signatureId: f.signature.id, idempotencyKey: randomUUID(), reviewFingerprint: review.reviewFingerprint, reason: "Recover the exact original completed signing archive" }, calls = f.http.calls.length, result = await reconcileSignedArchive(f.ctx, command, f.deps); expect(result.recorded).toBe(true); expect(result.receipt?.state).toBe("PENDING"); expect(f.http.calls).toHaveLength(calls); expect(await recoverSignedArchive(f.ctx, { idempotencyKey: command.idempotencyKey }, f.deps)).toEqual(result); expect(await reconcileSignedArchive(f.ctx, command, f.deps)).toEqual(result);
    const outbox = await withTenant(db, f.organizationId, tx => tx.outboxEvent.findUniqueOrThrow({ where: { organizationId_idempotencyKey: { organizationId: f.organizationId, idempotencyKey: signedReconciliationOutboxKey(f.ctx.actorId, command.idempotencyKey) } } })); expect((await executeSignedArchiveReference({ organizationId: f.organizationId, outboxEventId: outbox.id }, f.deps)).state).toBe("COMPLETE"); expect((await recoverSignedArchive(f.ctx, { idempotencyKey: command.idempotencyKey }, f.deps)).receipt?.state).toBe("COMPLETE"); await expect(reconcileSignedArchive(f.ctx, { ...command, reason: "Changed original reconciliation is forbidden" }, f.deps)).rejects.toThrow("document_source_changed");
  });
  it.each(["signature:view", "document_template:export", "financial_transaction:export", "owner:export"])("denies retained artifacts after current %s revocation before any object I/O", async key => {
    const f = await signedArchiveFixture(); await executeSignedArchiveReference(f.archiveReference, f.deps); const archive = (await withTenant(db, f.organizationId, tx => new SignedSignatureRepository(tx, f.organizationId).signedArchive(f.archive.id)))!, asset = archive.artifacts[0]; await revokeSignaturePermission(f, key); const transport = vi.fn(fetch), denied = { ...f.deps, objects: store(transport) };
    await expect(downloadDocumentVersion(f.ctx, { versionId: asset.admission.version!.id }, denied)).rejects.toThrow("document_unavailable"); expect(transport).not.toHaveBeenCalled(); await expect(readDocumentHistory(f.ctx, { documentId: asset.documentId }, denied)).rejects.toThrow("document_unavailable"); expect((await readDocumentSourceWorkspace(f.ctx, { source: f.draft.source, kind: "FILE" }, denied)).items.some(row => archive.artifacts.some(item => item.documentId === row.id))).toBe(false);
  });
  it("keeps both artifacts unpublished after an invalid certificate and recovers only the actual complete pair", async () => {
    const f = await signedArchiveFixture(), before = await money(f.organizationId), certificate = f.http.state.certificatePdf, posts = f.http.calls.filter(call => call.method === "POST").length; f.http.state.certificatePdf = new Uint8Array([0, 1]); await expect(executeSignedArchiveReference(f.archiveReference, f.deps)).rejects.toThrow("document_source_changed");
    const pending = (await withTenant(db, f.organizationId, tx => new SignedSignatureRepository(tx, f.organizationId).signedArchive(f.archive.id)))!; expect(pending.artifacts).toHaveLength(0); expect(pending.evidence).toHaveLength(0); expect(await withTenant(db, f.organizationId, tx => tx.signatureEvent.count({ where: { state: "SIGNED" } }))).toBe(0); f.http.state.certificatePdf = certificate; expect((await executeSignedArchiveReference(f.archiveReference, f.deps)).state).toBe("COMPLETE"); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(posts); expect(await money(f.organizationId)).toEqual(before);
  });
  it("intersects held recipient grants before reading a published object even while stored grants remain valid", async () => {
    const f = await signedArchiveFixture(); await executeSignedArchiveReference(f.archiveReference, f.deps); const archive = (await withTenant(db, f.organizationId, tx => new SignedSignatureRepository(tx, f.organizationId).signedArchive(f.archive.id)))!, transport = vi.fn(fetch), held = { ...f.ctx, authContext: { ...f.ctx.authContext, permissions: new Set([...f.ctx.authContext.permissions].filter(key => key !== "owner:export")) } };
    await expect(downloadDocumentVersion(held, { versionId: archive.artifacts[0].admission.version!.id }, { ...f.deps, objects: store(transport) })).rejects.toThrow("document_unavailable"); expect(transport).not.toHaveBeenCalled();
  });
  it("denies a late recipient revocation after the download audit without returning private bytes", async () => {
    const f = await signedArchiveFixture(); await executeSignedArchiveReference(f.archiveReference, f.deps); const archive = (await withTenant(db, f.organizationId, tx => new SignedSignatureRepository(tx, f.organizationId).signedArchive(f.archive.id)))!, writer = auditWriter.writeAuditEvent, before = await withTenant(db, f.organizationId, tx => tx.auditLog.count()), spy = vi.spyOn(auditWriter, "writeAuditEvent").mockImplementation(async (tx, event) => { const result = await writer(tx, event); if (event.action === "documents.version_downloaded") await withTenant(db, f.organizationId, async mutation => { const permission = await mutation.permission.findFirstOrThrow({ where: { organizationId: f.organizationId, key: "owner:export" } }); await mutation.rolePermission.deleteMany({ where: { organizationId: f.organizationId, roleId: f.assignment.roleId, permissionId: permission.id } }); }); return result; });
    try { await expect(downloadDocumentVersion(f.ctx, { versionId: archive.artifacts[0].admission.version!.id }, f.deps)).rejects.toThrow("document_unavailable"); } finally { spy.mockRestore(); } expect(await withTenant(db, f.organizationId, tx => tx.auditLog.count())).toBe(before);
  });
  it("keeps both archive tables and worker references inside the actual tenant before provider access", async () => {
    const f = await signedArchiveFixture(), foreign = randomUUID(); await admin.organization.create({ data: { id: foreign, name: "Foreign archive isolation fixture", baseCurrency: "MAD" } }); const calls = f.http.calls.length; expect(await withTenant(db, foreign, tx => tx.signatureSignedArchive.count())).toBe(0); expect(await withTenant(db, foreign, tx => tx.signatureSignedArtifact.count())).toBe(0); await expect(executeSignedArchiveReference({ organizationId: foreign, outboxEventId: f.archiveReference.outboxEventId }, f.deps)).rejects.toThrow("document_unavailable"); expect(f.http.calls).toHaveLength(calls);
  });
  it("publishes independent original facts after requester offboarding and current provider disablement", async () => {
    const f = await signedArchiveFixture(), before = await money(f.organizationId); await withTenant(db, f.organizationId, async tx => { await tx.userAccount.update({ where: { id: f.ctx.actorId }, data: { status: "DEACTIVATED", deactivatedAt: new Date(), sessionVersion: { increment: 1 } } }); await new ConfigRuleRepository(tx, f.organizationId).createVersion({ key: "documents.signatures", scopeType: "organization", effectiveFrom: new Date(), reason: "Disable new effects while retaining the completed original signing archive", value: { source: "NATIVE_DOCUMENT_SIGNATURES", provider: "DOCUMENSO", enabled: false, account: null, legal: null, signing: null } }); });
    expect((await executeSignedArchiveReference(f.archiveReference, f.deps)).state).toBe("COMPLETE"); await expect(reviewSignedArchive(f.ctx, { signatureId: f.signature.id }, f.deps)).rejects.toThrow("document_unavailable"); expect(await money(f.organizationId)).toEqual(before);
  });
  it("retains the exact signed source version independently of a later generated amendment", async () => {
    const f = await signedArchiveFixture(), ids = await amendedTemplates(f), command = await amendmentCommand(f, f.complete, ids), admitted = await admitDocumentGeneration(f.ctx, command, f.deps), amended = await publishDocumentGeneration(f.ctx, { instanceId: admitted.id }, f.deps); expect(amended.versionId).not.toBe(f.complete.versionId); const before = await lineage(f.organizationId, f.complete.documentId);
    await executeSignedArchiveReference(f.archiveReference, f.deps); const history = await readNativeSignatureHistory(f.ctx, { signatureId: f.signature.id }, f.deps); expect(history.signature.documentVersionId).toBe(f.complete.versionId); expect(await lineage(f.organizationId, f.complete.documentId)).toEqual(before); expect((await downloadDocumentVersion(f.ctx, { versionId: f.complete.versionId }, f.deps)).bytes).toEqual(f.original.bytes);
  });
  it("recovers an acknowledgement lost after committed reconciliation and rejects cross-protocol nonce reuse", async () => {
    const f = await signedArchiveFixture(), review = await reviewSignedArchive(f.ctx, { signatureId: f.signature.id }, f.deps), command = { signatureId: f.signature.id, idempotencyKey: randomUUID(), reviewFingerprint: review.reviewFingerprint, reason: "Retain the actual archive recovery admission through a lost acknowledgement" }; let lost = false; const acknowledge = { $transaction: async (work: Parameters<typeof withTenant>[2]) => { const result = await db.$transaction(work); if (!lost) { lost = true; throw Error("Owned reconciliation committed before lost acknowledgement"); } return result; } } as unknown as typeof db;
    await expect(reconcileSignedArchive(f.ctx, command, { ...f.deps, db: acknowledge })).rejects.toThrow("Owned reconciliation committed before lost acknowledgement"); expect((await recoverSignedArchive(f.ctx, { idempotencyKey: command.idempotencyKey }, f.deps)).recorded).toBe(true); expect(await withTenant(db, f.organizationId, tx => tx.documentAction.count({ where: { action: "SIGNED_ARCHIVE_RECONCILED" } }))).toBe(1); await expect(recoverNativeSignature(f.ctx, { idempotencyKey: command.idempotencyKey }, f.deps)).rejects.toThrow("document_unavailable");
  });
  it.each(["CREATED", "ADMITTED", "VERSION_ADDED", "ARCHIVED"])("rejects an audited human impersonation of signed-artifact %s history natively", async action => {
    const f = await signedArchiveFixture(); await executeSignedArchiveReference(f.archiveReference, f.deps); const archive = (await withTenant(db, f.organizationId, tx => new SignedSignatureRepository(tx, f.organizationId).signedArchive(f.archive.id)))!, asset = archive.artifacts[0], original = await withTenant(db, f.organizationId, tx => tx.documentAction.findFirstOrThrow({ where: { documentId: asset.documentId, actorId: null, action: action === "ARCHIVED" ? "CREATED" : action } })), before = await money(f.organizationId);
    await expect(withTenant(db, f.organizationId, async tx => { const id = randomUUID(); await tx.documentAction.create({ data: { ...original, id, action, actorId: f.ctx.actorId, before: documentJson(original.before), after: documentJson(original.after) } }); await auditWriter.writeAuditEvent(tx, { organizationId: f.organizationId, actorId: f.ctx.actorId, action: "documents." + action.toLowerCase(), resourceType: "document", resourceId: id, after: { documentId: asset.documentId, commandHash: original.commandHash }, reason: original.reason, requestId: randomUUID(), occurredAt: original.occurredAt }); })).rejects.toThrow("signed artifact history requires its actual system attribution");
    expect(await withTenant(db, f.organizationId, tx => tx.documentAction.count({ where: { documentId: asset.documentId, actorId: { not: null } } }))).toBe(0); expect(await money(f.organizationId)).toEqual(before);
  });
  it("serializes concurrent archive workers onto one captured pair and one audited signed publication", async () => {
    const f = await signedArchiveFixture(), before = await money(f.organizationId), posts = f.http.calls.filter(call => call.method === "POST").length, results = await Promise.all([executeSignedArchiveReference(f.archiveReference, f.deps), executeSignedArchiveReference(f.archiveReference, f.deps)]); expect(results.every(result => result.state === "COMPLETE" && result.archiveId === f.archive.id)).toBe(true);
    const archive = (await withTenant(db, f.organizationId, tx => new SignedSignatureRepository(tx, f.organizationId).signedArchive(f.archive.id)))!; expect(archive.evidence.map(row => row.kind)).toEqual(["ARCHIVE_CAPTURED", "SIGNED"]); expect(archive.artifacts).toHaveLength(2); expect(archive.artifacts.every(row => row.admission.version?.number === 1)).toBe(true); expect(await withTenant(db, f.organizationId, tx => tx.signatureEvent.count({ where: { signatureId: f.signature.id, state: "SIGNED" } }))).toBe(1); expect(await withTenant(db, f.organizationId, tx => tx.documentAction.count({ where: { documentId: { in: archive.artifacts.map(row => row.documentId) } } }))).toBe(6); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(posts); expect(await money(f.organizationId)).toEqual(before);
  });
});

describe("durable authenticated native signature webhook observations", () => {
  it("recovers a lost committed intake acknowledgement without replacing its original encrypted callback", async () => {
    const f = await webhookFixture(), bytes = await webhookBytes(f, "DOCUMENT_CREATED"); let lost = false; const acknowledge = { $transaction: async (work: Parameters<typeof withTenant>[2]) => { const result = await db.$transaction(work); if (!lost) { lost = true; throw Error("Owned committed intake acknowledgement lost"); } return result; } } as unknown as typeof db;
    await expect(receiveSignatureWebhook(f.scope, f.webhookEnv.DOCUMENSO_WEBHOOK_SECRET, bytes, { ...f.deps, db: acknowledge })).rejects.toThrow("Owned committed intake acknowledgement lost"); const first = await withTenant(db, f.organizationId, tx => tx.signatureProviderWebhook.findFirstOrThrow());
    const rotated = { ...f.webhookEnv, ENCRYPTION_KEYS: "rotated-webhook:" + randomBytes(32).toString("base64") + "," + f.webhookEnv.ENCRYPTION_KEYS }, receipt = await receiveSignatureWebhook(f.scope, f.webhookEnv.DOCUMENSO_WEBHOOK_SECRET, bytes, { ...f.deps, env: rotated }); expect(receipt.id).toBe(first.id); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderWebhook.findFirstOrThrow())).toEqual(first); expect(await withTenant(db, f.organizationId, tx => tx.outboxEvent.count({ where: { type: "documents.signature.webhook_received" } }))).toBe(1);
  });
  it("retains an early authenticated callback without adopting an unacknowledged creation identity or issuing another POST", async () => {
    const f = await preparationFixture(), prepared = await admitPreparation(f), secret = randomBytes(32).toString("base64url"), webhookEnv = { ...env, DOCUMENSO_WEBHOOK_SECRET: secret }; f.http.state.fault = "lost-create"; expect((await executeSignaturePreparationReference(prepared.reference, f.deps)).state).toBe("UNCERTAIN"); const requestId = f.http.requestId; expect(requestId).not.toBeNull(); f.http.state.fault = "none";
    const body = new TextEncoder().encode(JSON.stringify({ event: "DOCUMENT_CREATED", createdAt: new Date().toISOString(), payload: { envelopeId: requestId, externalId: f.signature.id, source: "DOCUMENT", status: "DRAFT", recipients: [] } })), attempt = await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparationAttempt(f.signature.id)), intent = await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparation(attempt!.intentId)), admitted = await receiveSignatureWebhook({ organizationId: f.organizationId, providerScopeHash: intent!.providerScopeHash }, secret, body, { ...f.deps, env: webhookEnv }), event = await withTenant(db, f.organizationId, tx => tx.outboxEvent.findUniqueOrThrow({ where: { organizationId_idempotencyKey: { organizationId: f.organizationId, idempotencyKey: signatureWebhookOutboxKey(admitted.id) } } })), calls = f.http.calls.length;
    await expect(executeSignatureWebhookReference({ organizationId: f.organizationId, outboxEventId: event.id }, { ...f.deps, env: webhookEnv })).rejects.toThrow("document_source_changed"); expect(f.http.calls).toHaveLength(calls); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(1); expect(await withTenant(db, f.organizationId, tx => tx.signatureEvent.count({ where: { state: { not: "DRAFT" } } }))).toBe(0); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderWebhook.count())).toBe(1);
  });
  it("retains every chronological event beyond a complete private history page", async () => {
    const f = await webhookFixture(); await f.http.provider.distributeSignatureRequest({ requestId: f.requestId }); f.http.state.lifecycle.readStatus = "OPENED"; const at = Date.now(), ids = [];
    for (let index = 0; index < 51; index++) { const admitted = await admitWebhook(f, await webhookBytes(f, "DOCUMENT_OPENED", new Date(at + index).toISOString())); await executeSignatureWebhookReference(admitted.reference, f.deps); }
    const first = await readNativeSignatureHistory(f.ctx, { signatureId: f.signature.id }, f.deps); expect(first.events).toHaveLength(50); expect(first.next).toBeTruthy(); ids.push(...first.events.map(event => event.id)); const second = await readNativeSignatureHistory(f.ctx, { signatureId: f.signature.id, cursor: first.next }, f.deps); expect(second.events).toHaveLength(2); expect(second.next).toBeNull(); ids.push(...second.events.map(event => event.id)); expect(new Set(ids).size).toBe(52); expect(second.events.at(-1)!.state).toBe("DRAFT"); expect(first.signature.state).toBe("VIEWED"); expect(second.signature.state).toBe("VIEWED");
  });
  it("does not regress a verified view when an earlier sent callback arrives later", async () => {
    const f = await webhookFixture(); await f.http.provider.distributeSignatureRequest({ requestId: f.requestId }); const at = new Date(), sent = await admitWebhook(f, await webhookBytes(f, "DOCUMENT_SENT", at.toISOString())); f.http.state.lifecycle.readStatus = "OPENED"; const opened = await admitWebhook(f, await webhookBytes(f, "DOCUMENT_OPENED", new Date(at.getTime() + 1).toISOString())); await executeSignatureWebhookReference(opened.reference, f.deps); await executeSignatureWebhookReference(sent.reference, f.deps);
    const history = await readNativeSignatureHistory(f.ctx, { signatureId: f.signature.id }, f.deps); expect(history.signature.state).toBe("VIEWED"); expect(history.events.map(event => event.state)).toEqual(["VIEWED", "SENT", "DRAFT"]);
  });
  it("records a callback during the original send without duplicating the native SENT fact or provider POST", async () => {
    const f = await distributionFixture(), { receipt, reference } = await admitDistribution(f), webhookEnv = { ...env, DOCUMENSO_WEBHOOK_SECRET: randomBytes(32).toString("base64url") }, prepared = await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparationAttempt(f.signature.id)), original = prepared!.evidence.find(value => value.kind === "PREPARED")!;
    f.http.state.afterDistribute = async () => { const body = new TextEncoder().encode(JSON.stringify({ event: "DOCUMENT_SENT", createdAt: new Date().toISOString(), payload: { envelopeId: original.providerRequestId, externalId: f.signature.id, source: "DOCUMENT", status: "PENDING", recipients: [] } })), admitted = await receiveSignatureWebhook({ organizationId: f.organizationId, providerScopeHash: original.providerScopeHash }, webhookEnv.DOCUMENSO_WEBHOOK_SECRET, body, { ...f.deps, env: webhookEnv }), outbox = await withTenant(db, f.organizationId, tx => tx.outboxEvent.findUniqueOrThrow({ where: { organizationId_idempotencyKey: { organizationId: f.organizationId, idempotencyKey: signatureWebhookOutboxKey(admitted.id) } } })); await executeSignatureWebhookReference({ organizationId: f.organizationId, outboxEventId: outbox.id }, { ...f.deps, env: webhookEnv }); };
    const before = await money(f.organizationId); expect((await executeSignatureDistributionReference(reference, f.deps)).state).toBe("SENT"); expect((await recoverSignatureDistribution(f.ctx, { idempotencyKey: receipt.idempotencyKey }, f.deps)).state).toBe("SENT"); expect((await reconcileSignatureDistribution(f.ctx, { distributionId: receipt.id }, f.deps)).state).toBe("SENT"); expect(f.http.calls.filter(call => call.path.endsWith("/distribute"))).toHaveLength(1); expect(await withTenant(db, f.organizationId, tx => tx.signatureEvent.count({ where: { state: "SENT" } }))).toBe(1); expect(await money(f.organizationId)).toEqual(before);
  });
  it("does not regress a view recorded before the original sender finishes its successful readback", async () => {
    const f = await distributionFixture(), { reference } = await admitDistribution(f), webhookEnv = { ...env, DOCUMENSO_WEBHOOK_SECRET: randomBytes(32).toString("base64url") }, prepared = await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparationAttempt(f.signature.id)), original = prepared!.evidence.find(value => value.kind === "PREPARED")!;
    f.http.state.afterDistribute = async () => { f.http.state.lifecycle.readStatus = "OPENED"; const body = new TextEncoder().encode(JSON.stringify({ event: "DOCUMENT_OPENED", createdAt: new Date().toISOString(), payload: { envelopeId: original.providerRequestId, externalId: f.signature.id, source: "DOCUMENT", status: "PENDING", recipients: [{ id: 1, envelopeId: original.providerRequestId, role: "SIGNER", readStatus: "OPENED" }] } })), admitted = await receiveSignatureWebhook({ organizationId: f.organizationId, providerScopeHash: original.providerScopeHash }, webhookEnv.DOCUMENSO_WEBHOOK_SECRET, body, { ...f.deps, env: webhookEnv }), outbox = await withTenant(db, f.organizationId, tx => tx.outboxEvent.findUniqueOrThrow({ where: { organizationId_idempotencyKey: { organizationId: f.organizationId, idempotencyKey: signatureWebhookOutboxKey(admitted.id) } } })); await executeSignatureWebhookReference({ organizationId: f.organizationId, outboxEventId: outbox.id }, { ...f.deps, env: webhookEnv }); };
    expect((await executeSignatureDistributionReference(reference, f.deps)).state).toBe("SENT"); expect((await readNativeSignatureHistory(f.ctx, { signatureId: f.signature.id }, { ...f.deps, env: webhookEnv })).signature.state).toBe("VIEWED"); expect(f.http.calls.filter(call => call.path.endsWith("/distribute"))).toHaveLength(1);
  });
  it("retains an authenticated original, verifies real HTTP distribution once and preserves financial history on replay", async () => {
    const f = await webhookFixture(), before = await money(f.organizationId); await f.http.provider.distributeSignatureRequest({ requestId: f.requestId }); const bytes = await webhookBytes(f, "DOCUMENT_SENT"), { receipt, reference } = await admitWebhook(f, bytes), calls = f.http.calls.filter(call => call.method === "POST").length;
    expect(await executeSignatureWebhookReference(reference, f.deps)).toEqual({ webhookId: receipt.id, state: "RECORDED" }); const original = await withTenant(db, f.organizationId, tx => new SignatureWebhookRepository(tx, f.organizationId).webhook(receipt.id));
    expect(original).not.toBeNull(); const recovered = openSignatureWebhook({ organizationId: f.organizationId, webhookId: receipt.id, signatureId: f.signature.id, preparationAttemptId: f.attempt.id, providerScopeHash: f.scope.providerScopeHash, providerRequestId: f.requestId, providerEventId: original!.providerEventId, eventType: original!.eventType, occurredAt: original!.occurredAt.toISOString(), payloadSha256: original!.payloadSha256, payloadByteSize: original!.payloadByteSize }, original!.payloadCipher, f.webhookEnv); expect(recovered).toEqual(bytes); expect(parseDocumensoWebhookEvidence(recovered).event).toBe("DOCUMENT_SENT");
    const row = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(f.signature.id)); expect(row!.events.map(event => event.state)).toEqual(["DRAFT", "SENT"]); expect(row!.events[1].signedVersionId).toBeNull(); expect(row!.documentVersionId).toBe(f.complete.versionId);
    expect((await receiveSignatureWebhook(f.scope, f.webhookEnv.DOCUMENSO_WEBHOOK_SECRET, bytes, f.deps)).id).toBe(receipt.id); const reads = f.http.calls.length; await executeSignatureWebhookReference(reference, f.deps); expect(f.http.calls).toHaveLength(reads); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(calls); expect(await money(f.organizationId)).toEqual(before);
  });
  it.each(["wrong-team", "wrong-pdf", "substituted-recipient", "fail-read"] as const)("keeps authenticated %s failures unconfirmed without inventing history or another effect", async fault => {
    const f = await webhookFixture(); await f.http.provider.distributeSignatureRequest({ requestId: f.requestId }); const { reference } = await admitWebhook(f, await webhookBytes(f, "DOCUMENT_SENT")), posts = f.http.calls.filter(call => call.method === "POST").length, before = await money(f.organizationId); f.http.state.fault = fault;
    await expect(executeSignatureWebhookReference(reference, f.deps)).rejects.toThrow("document_source_changed"); expect((await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(f.signature.id)))!.events.map(event => event.state)).toEqual(["DRAFT"]); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(posts); expect(await money(f.organizationId)).toEqual(before);
    f.http.state.fault = "none"; expect((await executeSignatureWebhookReference(reference, f.deps)).state).toBe("RECORDED"); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(posts);
  });
  it("records an actual recipient view without declaring a signed archive", async () => {
    const f = await webhookFixture(); await f.http.provider.distributeSignatureRequest({ requestId: f.requestId }); f.http.state.lifecycle.readStatus = "OPENED"; const { reference } = await admitWebhook(f, await webhookBytes(f, "DOCUMENT_OPENED")); await executeSignatureWebhookReference(reference, f.deps);
    const row = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(f.signature.id)); expect(row!.events.map(event => event.state)).toEqual(["DRAFT", "VIEWED"]); expect(row!.events.every(event => event.signedVersionId === null)).toBe(true);
  });
  it("keeps partial signatures distinct from actual completion and retains completion without fabricating SIGNED", async () => {
    const f = await webhookFixture(true), before = await money(f.organizationId), at = new Date().toISOString(); await f.http.provider.distributeSignatureRequest({ requestId: f.requestId }); f.http.state.recipientLifecycle[1] = { signingStatus: "SIGNED", signedAt: at }; const partial = await admitWebhook(f, await webhookBytes(f, "DOCUMENT_SIGNED")); await executeSignatureWebhookReference(partial.reference, f.deps);
    expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderEvidence.count({ where: { kind: "COMPLETION" } }))).toBe(0); f.http.state.lifecycle = { status: "COMPLETED", signingStatus: "SIGNED", signedAt: at, completedAt: at }; const completed = await admitWebhook(f, await webhookBytes(f, "DOCUMENT_COMPLETED")); await executeSignatureWebhookReference(completed.reference, f.deps);
    expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderEvidence.count({ where: { kind: "COMPLETION" } }))).toBe(1); const row = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(f.signature.id)); expect(row!.events.map(event => event.state)).toEqual(["DRAFT"]); expect(row!.documentVersionId).toBe(f.complete.versionId); expect(await money(f.organizationId)).toEqual(before);
  });
  it("does not trust a claimed completed callback while the actual original remains unsigned", async () => {
    const f = await webhookFixture(); await f.http.provider.distributeSignatureRequest({ requestId: f.requestId }); const raw = JSON.parse(new TextDecoder().decode(await webhookBytes(f, "DOCUMENT_COMPLETED"))) as { payload: { status: string; completedAt: string } }; raw.payload.status = "COMPLETED"; raw.payload.completedAt = new Date().toISOString(); const { reference } = await admitWebhook(f, new TextEncoder().encode(JSON.stringify(raw))); await expect(executeSignatureWebhookReference(reference, f.deps)).rejects.toThrow("document_source_changed");
    expect(await withTenant(db, f.organizationId, tx => tx.signatureEvent.count({ where: { state: { not: "DRAFT" } } }))).toBe(0); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderEvidence.count({ where: { kind: "COMPLETION" } }))).toBe(0);
  });
  it.each(["DOCUMENT_REJECTED", "RECIPIENT_EXPIRED", "DOCUMENT_CANCELLED"] as const)("preserves actual %s facts without releasing or rewriting any financial source", async event => {
    const f = await webhookFixture(), before = await money(f.organizationId); await f.http.provider.distributeSignatureRequest({ requestId: f.requestId }); if (event === "DOCUMENT_REJECTED") f.http.state.lifecycle = { status: "REJECTED", signingStatus: "REJECTED" }; if (event === "RECIPIENT_EXPIRED") f.http.state.lifecycle.expiresAt = new Date(Date.now() - 60000).toISOString(); if (event === "DOCUMENT_CANCELLED") f.http.state.lifecycle.status = "CANCELLED";
    const { reference } = await admitWebhook(f, await webhookBytes(f, event)); await executeSignatureWebhookReference(reference, f.deps); const row = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(f.signature.id)); expect(row!.events.map(value => value.state)).toEqual(event === "DOCUMENT_REJECTED" ? ["DRAFT", "DECLINED"] : event === "RECIPIENT_EXPIRED" ? ["DRAFT", "EXPIRED"] : ["DRAFT"]); expect(await money(f.organizationId)).toEqual(before);
  });
  it("denies missing authentication, a foreign tenant and a substituted original provider parent", async () => {
    const f = await webhookFixture(), bytes = await webhookBytes(f, "DOCUMENT_CREATED"), foreign = await webhookFixture(); await expect(receiveSignatureWebhook(f.scope, "unverified", bytes, f.deps)).rejects.toThrow("signature_webhook_unauthorized"); await expect(receiveSignatureWebhook({ ...f.scope, organizationId: foreign.organizationId }, f.webhookEnv.DOCUMENSO_WEBHOOK_SECRET, bytes, f.deps)).rejects.toThrow("document_unavailable");
    const raw = JSON.parse(new TextDecoder().decode(bytes)) as { payload: { envelopeId: string; recipients: Array<{ envelopeId: string }> } }; raw.payload.envelopeId = "other_envelope_parent"; for (const recipient of raw.payload.recipients) recipient.envelopeId = raw.payload.envelopeId; await expect(receiveSignatureWebhook(f.scope, f.webhookEnv.DOCUMENSO_WEBHOOK_SECRET, new TextEncoder().encode(JSON.stringify(raw)), f.deps)).rejects.toThrow("document_source_changed"); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderWebhook.count())).toBe(0);
  });
  it("retains verified system facts after requester deactivation and disabled current provider configuration while denying private reads", async () => {
    const f = await webhookFixture(); await f.http.provider.distributeSignatureRequest({ requestId: f.requestId }); const { reference } = await admitWebhook(f, await webhookBytes(f, "DOCUMENT_SENT")); await withTenant(db, f.organizationId, async tx => { await tx.userAccount.update({ where: { id: f.ctx.actorId }, data: { status: "DEACTIVATED", deactivatedAt: new Date(), sessionVersion: { increment: 1 } } }); await new ConfigRuleRepository(tx, f.organizationId).createVersion({ key: "documents.signatures", scopeType: "organization", effectiveFrom: new Date(), reason: "Disable new effects without deleting independent historical provider facts", value: { source: "NATIVE_DOCUMENT_SIGNATURES", provider: "DOCUMENSO", enabled: false, account: null, legal: null, signing: null } }); });
    await executeSignatureWebhookReference(reference, f.deps); expect(await withTenant(db, f.organizationId, tx => tx.signatureEvent.count({ where: { state: "SENT" } }))).toBe(1); await expect(readNativeSignatureHistory(f.ctx, { signatureId: f.signature.id }, f.deps)).rejects.toThrow("document_unavailable");
  });
  it("requires native attributed inbox/audit/outbox and leaves confirmed provider history append-only", async () => {
    const f = await webhookFixture(); await f.http.provider.distributeSignatureRequest({ requestId: f.requestId }); const { receipt, reference } = await admitWebhook(f, await webhookBytes(f, "DOCUMENT_SENT")); await executeSignatureWebhookReference(reference, f.deps); const row = await withTenant(db, f.organizationId, tx => new SignatureWebhookRepository(tx, f.organizationId).webhook(receipt.id));
    await expect(withTenant(db, f.organizationId, tx => tx.signatureProviderWebhook.update({ where: { id: receipt.id }, data: { providerRequestId: "rewritten_original" } }))).rejects.toThrow("append-only"); await expect(withTenant(db, f.organizationId, tx => tx.signatureProviderWebhook.delete({ where: { id: receipt.id } }))).rejects.toThrow("append-only");
    const { id: omitted, ...copy } = row!; expect(omitted).toBe(receipt.id); await expect(withTenant(db, f.organizationId, tx => tx.signatureProviderWebhook.create({ data: { ...copy, id: randomUUID(), providerEventId: "f".repeat(64) } }))).rejects.toThrow("atomic audit/outbox");
    const foreign = randomUUID(); expect(await withTenant(db, foreign, tx => new SignatureWebhookRepository(tx, foreign).webhook(receipt.id))).toBeNull();
  });
});

describe("retained native signature discovery and history", () => {
  it("reads exact original contacts after contact changes, archival and disabled provider configuration without rewriting history", async () => {
    const f = await signatureFixture(), receipt = await admitNativeSignature(f.ctx, f.signatureCommand, { db, env }), original = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(receipt.id)), before = await money(f.organizationId);
    await withTenant(db, f.organizationId, tx => tx.owner.update({ where: { id: f.parties.owner.id }, data: { displayName: "Changed contact after original request", email: null, archivedAt: new Date() } }));
    const history = await readNativeSignatureHistory(f.ctx, { signatureId: receipt.id }, { db, env }); expect(history.signature).toMatchObject({ id: receipt.id, instanceId: f.intent.id, documentVersionId: f.complete.versionId, state: "DRAFT" }); expect(history.recipients[0]).toMatchObject({ displayName: f.parties.owner.displayName, email: f.parties.owner.email }); expect(history.events.map(event => event.state)).toEqual(["DRAFT"]);
    expect((await listNativeSignatures(f.ctx, { documentVersionId: f.complete.versionId }, { db, env })).items.map(item => item.id)).toEqual([receipt.id]);
    await expect(reviewNativeSignature(f.ctx, f.signatureDraft, { db, env })).rejects.toThrow("document_unavailable");
    expect(await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(receipt.id))).toEqual(original); expect(await money(f.organizationId)).toEqual(before);
  });
  it("retains original sent history after provider policy changes and after a later business amendment", async () => {
    const f = await distributionFixture(), admitted = await admitDistribution(f); await executeSignatureDistributionReference(admitted.reference, f.deps); const before = await money(f.organizationId), original = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(f.signature.id)), calls = f.http.calls.length, ids = await amendedTemplates(f), command = await amendmentCommand(f, f.complete, ids), amendment = await admitDocumentGeneration(f.ctx, command, f.deps); await publishDocumentGeneration(f.ctx, { instanceId: amendment.id }, f.deps);
    await withTenant(db, f.organizationId, tx => new ConfigRuleRepository(tx, f.organizationId).createVersion({ key: "documents.signatures", scopeType: "organization", effectiveFrom: new Date(), reason: "Disable future provider effects while preserving original historical evidence", value: { source: "NATIVE_DOCUMENT_SIGNATURES", provider: "DOCUMENSO", enabled: false, account: null, legal: null, signing: null } }));
    const history = await readNativeSignatureHistory(f.ctx, { signatureId: f.signature.id }, f.deps); expect(history.signature.state).toBe("SENT"); expect(history.signature.instanceId).toBe(f.intent.id); expect(history.signature.documentVersionId).toBe(f.complete.versionId); expect(history.events.map(event => event.state)).toEqual(["SENT", "DRAFT"]); expect(history.events.every(event => event.signedVersionId === null)).toBe(true); expect(history.preparation).toEqual({ id: f.prepared.receipt.id, state: "PREPARED" });
    expect(f.http.calls).toHaveLength(calls); expect(await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(f.signature.id))).toEqual(original); expect(await money(f.organizationId)).toEqual(before);
  });
  it.each(["signature:view", "owner:export", "document_instance:export", "document_template:export", "property_finance:view"])("denies retained private history after current %s revocation", async key => {
    const f = await signatureFixture(), receipt = await admitNativeSignature(f.ctx, f.signatureCommand, { db, env }); await revokeSignaturePermission(f, key); await expect(readNativeSignatureHistory(f.ctx, { signatureId: receipt.id }, { db, env })).rejects.toThrow("document_unavailable");
    expect((await withTenant(db, f.organizationId, tx => tx.auditLog.count({ where: { action: "documents.signature.history_read" } })))).toBe(0);
  });
  it("denies held-capability escalation and real foreign tenant histories", async () => {
    const f = await signatureFixture(), receipt = await admitNativeSignature(f.ctx, f.signatureCommand, { db, env }), foreign = await signatureFixture(), held = { ...f.ctx, authContext: { ...f.ctx.authContext, permissions: new Set([...f.ctx.authContext.permissions].filter(key => key !== "owner:export")) } };
    await expect(readNativeSignatureHistory(held, { signatureId: receipt.id }, { db, env })).rejects.toThrow("document_unavailable"); await expect(readNativeSignatureHistory(foreign.ctx, { signatureId: receipt.id }, { db, env })).rejects.toThrow("document_unavailable");
    await expect(listNativeSignatures(foreign.ctx, { documentVersionId: f.complete.versionId }, { db, env })).rejects.toThrow("document_unavailable");
  });
  it("authorizes a different history reader independently after the original requester is deactivated", async () => {
    const f = await signatureFixture(), receipt = await admitNativeSignature(f.ctx, f.signatureCommand, { db, env }), other = await withTenant(db, f.organizationId, async tx => {
      const person = await tx.person.create({ data: { organizationId: f.organizationId, displayName: "Independent current history operator" } }), account = await tx.userAccount.create({ data: { organizationId: f.organizationId, personId: person.id } }); await tx.roleAssignment.create({ data: { organizationId: f.organizationId, userAccountId: account.id, personId: person.id, roleId: f.assignment.roleId, scopeType: "organization", validFrom: new Date("2020-01-01") } }); await tx.userAccount.update({ where: { id: f.ctx.actorId }, data: { status: "DEACTIVATED", deactivatedAt: new Date(), sessionVersion: { increment: 1 } } }); return { person, account };
    }), ctx = { organizationId: f.organizationId, actorId: other.account.id, authContext: { ...await authContextForAccount(f.organizationId, other.account.id, { db }), personId: other.person.id } };
    expect((await readNativeSignatureHistory(ctx, { signatureId: receipt.id }, { db, env })).recipients[0].email).toBe(f.parties.owner.email); await expect(readNativeSignatureHistory(f.ctx, { signatureId: receipt.id }, { db, env })).rejects.toThrow("document_unavailable");
  });
  it.each(["documents.signature.history_read", "documents.signature.history_listed"])("discards private results and audit after late revocation at %s", async action => {
    const f = await signatureFixture(), receipt = await admitNativeSignature(f.ctx, f.signatureCommand, { db, env }), write = auditWriter.writeAuditEvent; let revoked = false;
    const spy = vi.spyOn(auditWriter, "writeAuditEvent").mockImplementation(async (tx, event) => { const result = await write(tx, event); if (!revoked && event.action === action) { revoked = true; await revokeSignaturePermission(f, "owner:export"); } return result; });
    try { if (action.endsWith("history_read")) await expect(readNativeSignatureHistory(f.ctx, { signatureId: receipt.id }, { db, env })).rejects.toThrow("document_unavailable"); else await expect(listNativeSignatures(f.ctx, { documentVersionId: f.complete.versionId }, { db, env })).rejects.toThrow("document_unavailable"); } finally { spy.mockRestore(); }
    expect(revoked).toBe(true); expect(await withTenant(db, f.organizationId, tx => tx.auditLog.count({ where: { action } }))).toBe(0);
  });
  it("discovers every immutable original through actor/version-bound pages without exposing command nonces", async () => {
    const f = await signatureFixture(), ids = []; for (let index = 0; index < 31; index++) ids.push((await admitNativeSignature(f.ctx, { ...f.signatureCommand, idempotencyKey: randomUUID() }, { db, env })).id);
    const first = await listNativeSignatures(f.ctx, { documentVersionId: f.complete.versionId }, { db, env }); expect(first.items).toHaveLength(30); expect(first.next).toBeTruthy(); const second = await listNativeSignatures(f.ctx, { documentVersionId: f.complete.versionId, cursor: first.next }, { db, env }); expect(second.items).toHaveLength(1); expect(second.next).toBeNull(); expect([...first.items, ...second.items].map(item => item.id).sort()).toEqual(ids.sort()); expect(JSON.stringify(first)).not.toContain("idempotencyKey");
    await expect(readNativeSignatureHistory(f.ctx, { signatureId: ids[0], cursor: first.next }, { db, env })).rejects.toThrow(); const foreign = await signatureFixture(); await expect(listNativeSignatures(foreign.ctx, { documentVersionId: f.complete.versionId, cursor: first.next }, { db, env })).rejects.toThrow();
  });
});

describe("explicit durable native signature distribution", () => {
  it("sends an older prepared original after a later amendment without changing business-effective ordering or financial history", async () => {
    const f = await distributionFixture(), { receipt, reference } = await admitDistribution(f), originalMoney = await money(f.organizationId), ids = await amendedTemplates(f), command = await amendmentCommand(f, f.complete, ids), amendment = await admitDocumentGeneration(f.ctx, command, f.deps), completed = await publishDocumentGeneration(f.ctx, { instanceId: amendment.id }, f.deps);
    expect((await executeSignatureDistributionReference(reference, f.deps)).state).toBe("SENT"); const row = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(f.signature.id)); expect(row!.documentVersionId).toBe(f.complete.versionId); expect(row!.instanceId).toBe(f.intent.id); expect(row!.events.find(event => event.state === "SENT")!.signedVersionId).toBeNull();
    const history = await readDocumentHistory(f.ctx, { documentId: f.complete.documentId }, f.deps); expect(history.versions[0].id).toBe(completed.versionId); expect(history.versions.some(version => version.id === f.complete.versionId)).toBe(true);
    expect((await recoverSignatureDistribution(f.ctx, { idempotencyKey: receipt.idempotencyKey }, f.deps)).state).toBe("SENT"); expect(await money(f.organizationId)).toEqual(originalMoney);
  });
  it("rejects fabricated sent or signed history without its exact verified evidence and leaves confirmed history append-only", async () => {
    const f = await distributionFixture(), { reference } = await admitDistribution(f), original = await money(f.organizationId), base = { organizationId: f.organizationId, signatureId: f.signature.id, providerIdentityHash: "a".repeat(64), providerRequestId: "unverified-original", providerEventId: "unverified-event", evidenceHash: "b".repeat(64), evidenceCipher: new Uint8Array([1, 2, 3]), occurredAt: new Date() };
    await expect(withTenant(db, f.organizationId, tx => tx.signatureEvent.create({ data: { ...base, state: "SENT" } }))).rejects.toThrow("native signature transition requires");
    await expect(withTenant(db, f.organizationId, tx => tx.signatureEvent.create({ data: { ...base, state: "SIGNED", signedVersionId: f.complete.versionId } }))).rejects.toThrow("native signature transition requires");
    await executeSignatureDistributionReference(reference, f.deps); const sent = await withTenant(db, f.organizationId, tx => tx.signatureEvent.findFirstOrThrow({ where: { signatureId: f.signature.id, state: "SENT" } }));
    await expect(withTenant(db, f.organizationId, tx => tx.signatureEvent.update({ where: { id: sent.id }, data: { providerRequestId: "rewritten-provider-identity" } }))).rejects.toThrow("append-only"); expect(await money(f.organizationId)).toEqual(original);
  });
  it("does not let read-only reconciliation issue a first distribution or create an attempt", async () => {
    const f = await distributionFixture(), { receipt } = await admitDistribution(f), before = f.http.calls.length;
    expect((await reconcileSignatureDistribution(f.ctx, { distributionId: receipt.id }, f.deps)).state).toBe("ADMITTED"); expect(f.http.calls).toHaveLength(before);
    expect(await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).distributionAttempt(f.signature.id))).toBeNull();
  });
  it("reconciles through an independently authorized operator after the original sender is deactivated without another send", async () => {
    const f = await distributionFixture(), { receipt, reference } = await admitDistribution(f); f.http.state.fault = "lost-send"; f.http.state.afterDistribute = async () => { await withTenant(db, f.organizationId, tx => tx.userAccount.update({ where: { id: f.ctx.actorId }, data: { status: "DEACTIVATED", deactivatedAt: new Date(), sessionVersion: { increment: 1 } } })); };
    expect((await executeSignatureDistributionReference(reference, f.deps)).state).toBe("UNCERTAIN"); f.http.state.fault = "none";
    const other = await withTenant(db, f.organizationId, async tx => { const person = await tx.person.create({ data: { organizationId: f.organizationId, displayName: "Independent authorized reconciliation operator" } }), account = await tx.userAccount.create({ data: { organizationId: f.organizationId, personId: person.id } }); await tx.roleAssignment.create({ data: { organizationId: f.organizationId, userAccountId: account.id, personId: person.id, roleId: f.assignment.roleId, scopeType: "organization", validFrom: new Date("2020-01-01") } }); return { person, account }; }), ctx = { organizationId: f.organizationId, actorId: other.account.id, authContext: { ...await authContextForAccount(f.organizationId, other.account.id, { db }), personId: other.person.id } };
    expect((await reconcileSignatureDistribution(ctx, { distributionId: receipt.id }, f.deps)).state).toBe("SENT"); expect(f.http.calls.filter(call => call.path.endsWith("/distribute"))).toHaveLength(1);
    expect((await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).distribution(receipt.id)))!.requestedBy).toBe(f.ctx.actorId);
    const audit = await withTenant(db, f.organizationId, tx => tx.auditLog.findFirstOrThrow({ where: { action: "documents.signature.distribution_reconciled" } })); expect(audit.actorId).toBe(ctx.actorId);
    await expect(recoverSignatureDistribution(f.ctx, { idempotencyKey: receipt.idempotencyKey }, f.deps)).rejects.toThrow("document_unavailable");
  });
  it("retains the independent provider fact but rolls back private reconciliation disclosure after late authority revocation", async () => {
    const f = await distributionFixture(), { receipt, reference } = await admitDistribution(f); f.http.state.fault = "lost-send"; await executeSignatureDistributionReference(reference, f.deps); f.http.state.fault = "none";
    const write = auditWriter.writeAuditEvent; let revoked = false; const spy = vi.spyOn(auditWriter, "writeAuditEvent").mockImplementation(async (tx, event) => { const result = await write(tx, event); if (!revoked && event.action === "documents.signature.distribution_reconciled") { revoked = true; await revokeSignaturePermission(f, "owner:export"); } return result; });
    try { await expect(reconcileSignatureDistribution(f.ctx, { distributionId: receipt.id }, f.deps)).rejects.toThrow("document_unavailable"); } finally { spy.mockRestore(); }
    expect(revoked).toBe(true); expect(await withTenant(db, f.organizationId, tx => tx.signatureEvent.count({ where: { signatureId: f.signature.id, state: "SENT" } }))).toBe(1);
    expect(await withTenant(db, f.organizationId, tx => tx.auditLog.count({ where: { action: "documents.signature.distribution_reconciled" } }))).toBe(0); expect(f.http.calls.filter(call => call.path.endsWith("/distribute"))).toHaveLength(1);
  });
  it.each(["en", "fr"] as const)("sends the exact prepared %s original once and appends audited SENT without inventing a signed archive", async locale => {
    const f = await distributionFixture(locale), originalMoney = await money(f.organizationId), originalLineage = await lineage(f.organizationId, f.complete.documentId), original = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(f.signature.id)), { receipt, reference } = await admitDistribution(f);
    expect(f.http.calls.filter(call => call.path.endsWith("/distribute"))).toHaveLength(0); expect(receipt.state).toBe("ADMITTED");
    expect(await executeSignatureDistributionReference(reference, f.deps)).toEqual({ intentId: receipt.id, state: "SENT" }); expect((await recoverSignatureDistribution(f.ctx, { idempotencyKey: receipt.idempotencyKey }, f.deps)).state).toBe("SENT");
    const row = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(f.signature.id)); expect(row!.events).toHaveLength(2); expect(row!.events.find(event => event.state === "DRAFT")).toEqual(original!.events[0]); expect(row!.events.find(event => event.state === "SENT")).toMatchObject({ signedVersionId: null }); expect(row!.recipients).toEqual(original!.recipients);
    const attempt = await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).distributionAttempt(f.signature.id)), evidence = attempt!.evidence.find(item => item.kind === "SENT")!, intent = await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).distribution(receipt.id)), payload = readNativeSignatureProviderEvidence(intent!, evidence, originalSignatureDistribution(intent!).snapshot, env);
    expect(payload).toMatchObject({ kind: "SENT", distributionProof: "POST_ACKNOWLEDGED", observation: { status: "PENDING", distributionMethod: "EMAIL", locale } }); expect(payload.distributionReceipt).not.toBeNull(); expect(row!.events.find(event => event.state === "SENT")!.providerEvidenceId).toBe(evidence.id);
    expect(await executeSignatureDistributionReference(reference, f.deps)).toEqual({ intentId: receipt.id, state: "SENT" }); expect(f.http.calls.filter(call => call.path.endsWith("/distribute"))).toHaveLength(1); expect(f.http.calls.filter(call => call.path.endsWith("/create"))).toHaveLength(1);
    const audit = await withTenant(db, f.organizationId, tx => tx.auditLog.findMany({ where: { action: { startsWith: "documents.signature" } } })); expect(JSON.stringify(audit)).not.toContain(f.http.token); expect(JSON.stringify(audit)).not.toContain(f.parties.owner.email!); expect(JSON.stringify(audit)).not.toContain(f.distributionCommand.reason);
    expect(await money(f.organizationId)).toEqual(originalMoney); expect(await lineage(f.organizationId, f.complete.documentId)).toEqual(originalLineage);
  });
  it("reconciles a lost send acknowledgement from actual authenticated readback without fabricating a POST receipt or sending again", async () => {
    const f = await distributionFixture(), { receipt, reference } = await admitDistribution(f); f.http.state.fault = "lost-send";
    expect((await executeSignatureDistributionReference(reference, f.deps)).state).toBe("UNCERTAIN"); f.http.state.fault = "none";
    expect((await executeSignatureDistributionReference(reference, f.deps)).state).toBe("SENT"); const attempt = await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).distributionAttempt(f.signature.id)), evidence = attempt!.evidence.find(item => item.kind === "SENT")!, intent = await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).distribution(receipt.id));
    expect(readNativeSignatureProviderEvidence(intent!, evidence, originalSignatureDistribution(intent!).snapshot, env)).toMatchObject({ distributionProof: "READBACK_RECONCILED", distributionReceipt: null }); expect(f.http.calls.filter(call => call.path.endsWith("/distribute"))).toHaveLength(1);
  });
  it("keeps an unconfirmed DRAFT uncertain instead of treating an HTTP failure or unsent read as proof of no effect", async () => {
    const f = await distributionFixture(), { reference } = await admitDistribution(f); f.http.state.fault = "send-no-effect";
    expect((await executeSignatureDistributionReference(reference, f.deps)).state).toBe("UNCERTAIN"); f.http.state.fault = "none";
    expect((await executeSignatureDistributionReference(reference, f.deps)).state).toBe("UNCERTAIN"); expect(f.http.calls.filter(call => call.path.endsWith("/distribute"))).toHaveLength(1); expect(await withTenant(db, f.organizationId, tx => tx.signatureEvent.count({ where: { signatureId: f.signature.id, state: { not: "DRAFT" } } }))).toBe(0);
  });
  it("retains the actual send receipt before failed dependent reads and completes through GET reconciliation", async () => {
    const f = await distributionFixture(), { reference } = await admitDistribution(f); f.http.state.fault = "fail-sent-read";
    expect((await executeSignatureDistributionReference(reference, f.deps)).state).toBe("UNCERTAIN"); f.http.state.fault = "none";
    expect((await executeSignatureDistributionReference(reference, f.deps)).state).toBe("SENT"); expect(f.http.calls.filter(call => call.path.endsWith("/distribute"))).toHaveLength(1);
  });
  it("serializes competing admissions and deliveries into one distribution effect and one native SENT history event", async () => {
    const f = await distributionFixture(), receipts = await Promise.all(Array.from({ length: 3 }, () => admitSignatureDistribution(f.ctx, f.distributionCommand, f.deps))); expect(new Set(receipts.map(receipt => receipt.id)).size).toBe(1);
    const { reference } = await admitDistribution(f); await Promise.all(Array.from({ length: 3 }, () => executeSignatureDistributionReference(reference, f.deps)));
    expect((await executeSignatureDistributionReference(reference, f.deps)).state).toBe("SENT"); expect(f.http.calls.filter(call => call.path.endsWith("/distribute"))).toHaveLength(1); expect(await withTenant(db, f.organizationId, tx => tx.signatureEvent.count({ where: { signatureId: f.signature.id, state: "SENT" } }))).toBe(1);
  });
  it.each(["signature:edit", "owner:export", "property_finance:export"])("denies revoked independent %s authority before sending", async key => {
    const f = await distributionFixture(), { receipt, reference } = await admitDistribution(f); await revokeSignaturePermission(f, key);
    await expect(executeSignatureDistributionReference(reference, f.deps)).rejects.toThrow("document_unavailable"); await expect(recoverSignatureDistribution(f.ctx, { idempotencyKey: receipt.idempotencyKey }, f.deps)).rejects.toThrow("document_unavailable"); expect(f.http.calls.filter(call => call.path.endsWith("/distribute"))).toHaveLength(0);
  });
  it("retains independently verified provider facts after sender offboarding during the effect while denying private recovery", async () => {
    const f = await distributionFixture(), { receipt, reference } = await admitDistribution(f); f.http.state.afterDistribute = async () => { await withTenant(db, f.organizationId, tx => tx.userAccount.update({ where: { id: f.ctx.actorId }, data: { status: "DEACTIVATED", deactivatedAt: new Date(), sessionVersion: { increment: 1 } } })); };
    expect((await executeSignatureDistributionReference(reference, f.deps)).state).toBe("SENT"); await expect(recoverSignatureDistribution(f.ctx, { idempotencyKey: receipt.idempotencyKey }, f.deps)).rejects.toThrow("document_unavailable"); expect(f.http.calls.filter(call => call.path.endsWith("/distribute"))).toHaveLength(1);
    expect(await withTenant(db, f.organizationId, tx => tx.signatureEvent.count({ where: { signatureId: f.signature.id, state: "SENT" } }))).toBe(1);
  });
  it.each(["documents.signature.distribution_reviewed", "documents.signature.distribution_requested", "documents.signature.preparation_started"])("rolls back after late edit revocation at %s without issuing another external effect", async action => {
    const f = await distributionFixture(), admitted = action === "documents.signature.preparation_started" ? await admitDistribution(f) : null, write = auditWriter.writeAuditEvent; let revoked = false;
    const spy = vi.spyOn(auditWriter, "writeAuditEvent").mockImplementation(async (tx, event) => { const result = await write(tx, event); if (!revoked && event.action === action) { revoked = true; await revokeSignaturePermission(f, "signature:edit"); } return result; });
    try { await expect(action === "documents.signature.distribution_reviewed" ? reviewSignatureDistribution(f.ctx, { preparationId: f.prepared.receipt.id }, f.deps) : admitted ? executeSignatureDistributionReference(admitted.reference, f.deps) : admitSignatureDistribution(f.ctx, f.distributionCommand, f.deps)).rejects.toThrow("document_unavailable"); } finally { spy.mockRestore(); }
    expect(revoked).toBe(true); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderAttempt.count({ where: { phase: "SEND" } }))).toBe(0); expect(f.http.calls.filter(call => call.path.endsWith("/distribute"))).toHaveLength(0);
  });
  it("keeps protocol nonces separate and denies a withheld edit capability, foreign actor and cross-tenant outbox reference", async () => {
    const f = await distributionFixture(), restricted = { ...f.ctx, authContext: { ...f.ctx.authContext, permissions: new Set([...f.ctx.authContext.permissions].filter(key => key !== "signature:edit")) } };
    await expect(admitSignatureDistribution(restricted, f.distributionCommand, f.deps)).rejects.toThrow("document_unavailable"); await expect(admitSignatureDistribution(f.ctx, { ...f.distributionCommand, idempotencyKey: f.prepared.receipt.idempotencyKey }, f.deps)).rejects.toThrow("document_source_changed");
    const { receipt, reference } = await admitDistribution(f), foreign = await distributionFixture(); await expect(executeSignatureDistributionReference({ ...reference, organizationId: foreign.organizationId }, f.deps)).rejects.toThrow("document_unavailable");
    const other = await withTenant(db, f.organizationId, async tx => { const person = await tx.person.create({ data: { organizationId: f.organizationId, displayName: "Another independently authorized signer operator" } }), account = await tx.userAccount.create({ data: { organizationId: f.organizationId, personId: person.id } }); await tx.roleAssignment.create({ data: { organizationId: f.organizationId, userAccountId: account.id, personId: person.id, roleId: f.assignment.roleId, scopeType: "organization", validFrom: new Date("2020-01-01") } }); return { person, account }; }), otherActor = { organizationId: f.organizationId, actorId: other.account.id, authContext: { ...await authContextForAccount(f.organizationId, other.account.id, { db }), personId: other.person.id } };
    await expect(recoverSignatureDistribution(otherActor, { idempotencyKey: receipt.idempotencyKey }, f.deps)).rejects.toThrow("document_unavailable");
    await expect(recoverSignaturePreparation(f.ctx, { idempotencyKey: receipt.idempotencyKey }, f.deps)).rejects.toThrow("document_unavailable"); await expect(recoverNativeSignature(f.ctx, { idempotencyKey: receipt.idempotencyKey }, f.deps)).rejects.toThrow("document_unavailable"); await expect(recoverDocumentGeneration(f.ctx, { idempotencyKey: receipt.idempotencyKey }, f.deps)).rejects.toThrow("document_unavailable"); expect(f.http.calls.filter(call => call.path.endsWith("/distribute"))).toHaveLength(0);
  });
});
describe("durable native signature provider preparation", () => {
  it.each(["documents.signature.preparation_target_read", "documents.signature.preparation_reviewed", "documents.signature.preparation_requested", "documents.signature.preparation_started"])("rolls back a private result or external attempt after late authority revocation at %s", async action => {
    const f = await preparationFixture(), admitted = action === "documents.signature.preparation_started" ? await admitPreparation(f) : null, auditBefore = await withTenant(db, f.organizationId, tx => tx.auditLog.count({ where: { action } })), write = auditWriter.writeAuditEvent; let revoked = false;
    const spy = vi.spyOn(auditWriter, "writeAuditEvent").mockImplementation(async (tx, event) => { const value = await write(tx, event); if (!revoked && event.action === action) { revoked = true; await revokeSignaturePermission(f, "owner:export"); } return value; });
    try { await expect(action === "documents.signature.preparation_target_read" ? readSignaturePreparationTarget(f.ctx, { signatureId: f.signature.id }, f.deps) : action === "documents.signature.preparation_reviewed" ? reviewSignaturePreparation(f.ctx, f.preparationDraft, f.deps) : admitted ? executeSignaturePreparationReference(admitted.reference, f.deps) : admitSignaturePreparation(f.ctx, f.preparationCommand, f.deps)).rejects.toThrow("document_unavailable"); }
    finally { spy.mockRestore(); }
    expect(revoked).toBe(true); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(0); expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderAttempt.count())).toBe(0);
    expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderIntent.count())).toBe(admitted ? 1 : 0); expect(await withTenant(db, f.organizationId, tx => tx.auditLog.count({ where: { action } }))).toBe(auditBefore);
  });
  it("denies a withheld original capability and a foreign durable reference before provider I/O", async () => {
    const f = await preparationFixture(), restricted = { ...f.ctx, authContext: { ...f.ctx.authContext, permissions: new Set([...f.ctx.authContext.permissions].filter(key => key !== "owner:export")) } };
    await expect(admitSignaturePreparation(restricted, f.preparationCommand, f.deps)).rejects.toThrow("document_unavailable");
    const { reference } = await admitPreparation(f), foreign = await preparationFixture();
    await expect(executeSignaturePreparationReference({ ...reference, organizationId: foreign.organizationId }, f.deps)).rejects.toThrow("document_unavailable"); expect(f.http.calls).toHaveLength(0);
  });
  it("guards native attempts, evidence, scope and outbox history under forced tenant isolation", async () => {
    const f = await preparationFixture(), { receipt, reference } = await admitPreparation(f);
    await expect(withTenant(db, f.organizationId, tx => tx.signatureProviderAttempt.create({ data: { organizationId: f.organizationId, intentId: receipt.id, signatureId: f.signature.id, phase: "PREPARE" } }))).rejects.toThrow("atomic system audit");
    expect(await withTenant(db, f.organizationId, tx => tx.signatureProviderAttempt.count())).toBe(0);
    await executeSignaturePreparationReference(reference, f.deps); const attempt = await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparationAttempt(f.signature.id));
    for (const query of [
      () => withTenant(db, f.organizationId, tx => tx.signatureProviderScope.updateMany({ data: { teamId: 18 } })),
      () => withTenant(db, f.organizationId, tx => tx.signatureProviderIntent.update({ where: { id: receipt.id }, data: { reason: "Rewritten historical command" } })),
      () => withTenant(db, f.organizationId, tx => tx.signatureProviderAttempt.delete({ where: { id: attempt!.id } })),
      () => withTenant(db, f.organizationId, tx => tx.signatureProviderEvidence.delete({ where: { id: attempt!.evidence[0].id } })),
      () => withTenant(db, f.organizationId, tx => tx.outboxEvent.delete({ where: { id: reference.outboxEventId } }))
    ]) await expect(query()).rejects.toThrow("append-only");
    const foreign = await preparationFixture(); expect(await withTenant(db, foreign.organizationId, tx => tx.signatureProviderIntent.findFirst({ where: { id: receipt.id } }))).toBeNull();
    expect(await withTenant(db, foreign.organizationId, tx => tx.signatureProviderEvidence.count({ where: { attemptId: attempt!.id } }))).toBe(0);
    const guarded = await admin.$queryRaw<Array<{ count: bigint }>>`SELECT count(*) FROM pg_class WHERE relname IN ('signature_provider_scope','signature_provider_intent','signature_provider_attempt','signature_provider_evidence') AND relrowsecurity AND relforcerowsecurity`; expect(guarded[0].count).toBe(4n);
  });
  it.each(["en", "fr"] as const)("prepares the exact %s PDF and native recipient through actual HTTP without changing Money, archive or signature history", async locale => {
    const f = await preparationFixture(locale), originalMoney = await money(f.organizationId), originalLineage = await lineage(f.organizationId, f.complete.documentId), originalSignature = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(f.signature.id)), target = await readSignaturePreparationTarget(f.ctx, { signatureId: f.signature.id }, f.deps);
    expect(target.document.pageCount).toBe(1); expect(target.recipients[0].email).toBe(f.parties.owner.email); expect(f.http.calls).toHaveLength(0);
    const { receipt, reference } = await admitPreparation(f); expect(receipt.state).toBe("ADMITTED"); expect(f.http.calls).toHaveLength(0);
    expect(await executeSignaturePreparationReference(reference, f.deps)).toEqual({ intentId: receipt.id, state: "PREPARED" });
    expect((await recoverSignaturePreparation(f.ctx, { idempotencyKey: receipt.idempotencyKey }, f.deps)).state).toBe("PREPARED");
    const attempt = await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparationAttempt(f.signature.id)), prepared = attempt!.evidence.find(evidence => evidence.kind === "PREPARED")!;
    const intent = await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparation(receipt.id));
    const privateEvidence = openSignatureProviderEvidence({ organizationId: f.organizationId, signatureId: f.signature.id, intentId: receipt.id, attemptId: attempt!.id, evidenceId: prepared.id, commandHash: intent!.commandHash,
      providerScopeHash: prepared.providerScopeHash, contractHash: prepared.contractHash, originalPdfSha256: prepared.originalPdfSha256, sha256: prepared.payloadSha256, byteSize: prepared.payloadByteSize }, prepared.payloadCipher, env);
    expect(privateEvidence.observation).toMatchObject({ reference: f.signature.id, status: "DRAFT", distributionMethod: "NONE", locale, allowDictateNextSigner: false });
    expect(Buffer.from(privateEvidence.prepareReceipt!, "base64").toString()).toContain(f.http.token);
    const publicRows = await withTenant(db, f.organizationId, async tx => ({ audit: await tx.auditLog.findMany({ where: { action: { startsWith: "documents.signature" } } }), outbox: await tx.outboxEvent.findMany() }));
    for (const secret of [f.parties.owner.email, f.http.token, f.parties.owner.displayName]) { if (typeof secret !== "string") throw Error("Actual native private text required"); expect(JSON.stringify(publicRows)).not.toContain(secret); expect(Buffer.from(prepared.payloadCipher).includes(Buffer.from(secret))).toBe(false); }
    expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(1); expect(f.http.calls.some(call => call.path.includes("distribute"))).toBe(false);
    expect(await money(f.organizationId)).toEqual(originalMoney); expect(await lineage(f.organizationId, f.complete.documentId)).toEqual(originalLineage); expect(await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(f.signature.id))).toEqual(originalSignature);
    expect(await executeSignaturePreparationReference(reference, f.deps)).toEqual({ intentId: receipt.id, state: "PREPARED" }); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(1);
  });
  it("deduplicates competing admissions and workers without a second provider creation", async () => {
    const f = await preparationFixture(), receipts = await Promise.all(Array.from({ length: 3 }, () => admitSignaturePreparation(f.ctx, f.preparationCommand, f.deps))); expect(new Set(receipts.map(receipt => receipt.id)).size).toBe(1);
    const { reference } = await admitPreparation(f), outcomes = await Promise.all(Array.from({ length: 3 }, () => executeSignaturePreparationReference(reference, f.deps)));
    expect(outcomes.some(outcome => outcome.state === "PREPARED")).toBe(true); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(1);
    const attempt = await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparationAttempt(f.signature.id)); expect(attempt!.evidence.filter(item => item.kind === "PREPARED")).toHaveLength(1);
    await expect(admitSignaturePreparation(f.ctx, { ...f.preparationCommand, reason: "A changed command cannot replace the original receipt" }, f.deps)).rejects.toThrow("document_source_changed");
  });
  it("retains a lost creation acknowledgement as uncertain and never automatically repeats POST", async () => {
    const f = await preparationFixture(), { receipt, reference } = await admitPreparation(f); f.http.state.fault = "lost-create";
    expect((await executeSignaturePreparationReference(reference, f.deps)).state).toBe("UNCERTAIN"); f.http.state.fault = "none";
    expect((await executeSignaturePreparationReference(reference, f.deps)).state).toBe("UNCERTAIN"); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(1);
    expect((await recoverSignaturePreparation(f.ctx, { idempotencyKey: receipt.idempotencyKey }, f.deps)).state).toBe("UNCERTAIN");
  });
  it.each(["fail-read", "wrong-pdf", "substituted-recipient"] as const)("retains the real creation receipt after %s and reconciles by authenticated reads without reposting", async fault => {
    const f = await preparationFixture(), { reference } = await admitPreparation(f); f.http.state.fault = fault;
    expect((await executeSignaturePreparationReference(reference, f.deps)).state).toBe("UNCERTAIN"); const first = await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparationAttempt(f.signature.id));
    expect(first!.evidence.some(evidence => evidence.providerRequestId !== null)).toBe(true); expect(first!.evidence.some(evidence => evidence.kind === "PREPARED")).toBe(false);
    f.http.state.fault = "none"; expect((await executeSignaturePreparationReference(reference, f.deps)).state).toBe("PREPARED"); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(1);
  });
  it("rejects a wrong real provider team before exporting a company PDF or admitting an attempt", async () => {
    const f = await preparationFixture(), { reference } = await admitPreparation(f); f.http.state.fault = "wrong-team";
    await expect(executeSignaturePreparationReference(reference, f.deps)).rejects.toThrow("document_configuration_unavailable"); expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(0);
    expect(await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparationAttempt(f.signature.id))).toBeNull();
  });
  it("uses global native scope ownership to prevent another tenant claiming an RLS-hidden provider account", async () => {
    const first = await preparationFixture(); await admitPreparation(first); const second = await preparationFixture("fr", first.http);
    await expect(admitPreparation(second)).rejects.toMatchObject({ code: "P2002" }); expect(await withTenant(db, second.organizationId, tx => tx.signatureProviderIntent.count())).toBe(0); expect(first.http.calls).toHaveLength(0);
  });
  it.each(["signature:create", "owner:export", "property_finance:export"])("denies revoked %s before the attempt and preserves independent financial data", async key => {
    const f = await preparationFixture(), { reference } = await admitPreparation(f), originalMoney = await money(f.organizationId); await revokeSignaturePermission(f, key);
    await expect(executeSignaturePreparationReference(reference, f.deps)).rejects.toThrow("document_unavailable"); expect(f.http.calls).toHaveLength(0); expect(await money(f.organizationId)).toEqual(originalMoney);
  });
  it("retains real provider evidence after human authority is revoked during the external effect, while denying private recovery", async () => {
    const f = await preparationFixture(), { receipt, reference } = await admitPreparation(f); f.http.state.afterCreate = () => revokeSignaturePermission(f, "owner:export");
    expect((await executeSignaturePreparationReference(reference, f.deps)).state).toBe("PREPARED");
    await expect(recoverSignaturePreparation(f.ctx, { idempotencyKey: receipt.idempotencyKey }, f.deps)).rejects.toThrow("document_unavailable");
    expect((await withTenant(db, f.organizationId, tx => new SignaturePreparationRepository(tx, f.organizationId).preparationAttempt(f.signature.id)))!.evidence.some(item => item.kind === "PREPARED")).toBe(true);
    expect(f.http.calls.filter(call => call.method === "POST")).toHaveLength(1);
  });
  it("validates page geometry against the actual archived PDF and rejects nonce reuse across native protocols", async () => {
    const f = await preparationFixture(), invalid = { ...f.preparationDraft, recipients: f.preparationDraft.recipients.map(recipient => ({ ...recipient, fields: recipient.fields.map(field => ({ ...field, page: 2 })) })) };
    await expect(reviewSignaturePreparation(f.ctx, invalid, f.deps)).rejects.toThrow("document_source_changed"); const { receipt } = await admitPreparation(f);
    await expect(recoverNativeSignature(f.ctx, { idempotencyKey: receipt.idempotencyKey }, f.deps)).rejects.toThrow("document_unavailable");
    await expect(recoverDocumentGeneration(f.ctx, { idempotencyKey: receipt.idempotencyKey }, f.deps)).rejects.toThrow("document_unavailable");
    await expect(recoverDocumentUpload(f.ctx, { idempotencyKey: receipt.idempotencyKey }, f.deps)).rejects.toThrow("document_unavailable");
    await expect(admitNativeSignature(f.ctx, { ...f.signatureCommand, idempotencyKey: receipt.idempotencyKey }, f.deps)).rejects.toThrow("document_source_changed");
    await expect(admitDocumentGeneration(f.ctx, { ...f.command, idempotencyKey: receipt.idempotencyKey }, f.deps)).rejects.toThrow("document_source_changed");
    expect(f.http.calls).toHaveLength(0);
  });
});
describe("native signature draft", () => {
  it("lists only authorized native contacts and binds pagination to the actual PDF, actor and filter", async () => {
    const f = await signatureFixture();
    await withTenant(db, f.organizationId, tx => tx.owner.createMany({ data: Array.from({ length: 32 }, (_, index) => ({ organizationId: f.organizationId, displayName: "Paged owner " + index, email: "paged-owner-" + index + "@example.test" })) }));
    const input = { documentVersionId: f.signatureDraft.documentVersionId, kind: "OWNER", query: "Paged owner " }, first = await readNativeSignatureChoices(f.ctx, input, { db, env });
    expect(first.items).toHaveLength(30); expect(first.next).not.toBeNull();
    const second = await readNativeSignatureChoices(f.ctx, { ...input, cursor: first.next }, { db, env }); expect(second.items).toHaveLength(2); expect(second.next).toBeNull();
    expect(new Set([...first.items, ...second.items].map(item => item.reference.id)).size).toBe(32);
    await expect(readNativeSignatureChoices(f.ctx, { ...input, query: "Different filter", cursor: first.next }, { db, env })).rejects.toThrow("document_source_changed");
    await revokeSignaturePermission(f, "owner:export"); expect((await readNativeSignatureChoices(f.ctx, input, { db, env })).items).toEqual([]);
  });
  it("discards all private contact results if authority is revoked after the read audit", async () => {
    const f = await signatureFixture(), before = await signatureRows(f.organizationId), write = auditWriter.writeAuditEvent; let revoked = false;
    const spy = vi.spyOn(auditWriter, "writeAuditEvent").mockImplementation(async (tx, event) => { const value = await write(tx, event);
      if (!revoked && event.action === "documents.signature_recipients_read") { revoked = true; await revokeSignaturePermission(f, "owner:export"); } return value; });
    try { await expect(readNativeSignatureChoices(f.ctx, { documentVersionId: f.signatureDraft.documentVersionId, kind: "OWNER" }, { db, env })).rejects.toThrow("document_unavailable"); }
    finally { spy.mockRestore(); } expect(revoked).toBe(true); expect(await signatureRows(f.organizationId)).toEqual(before);
  });
  it("rejects foreign PDFs, substituted archive links and missing contact data without creating a signature", async () => {
    const f = await signatureFixture(), foreign = await signatureFixture();
    await expect(reviewNativeSignature(foreign.ctx, f.signatureDraft, { db, env })).rejects.toThrow("document_unavailable");
    await expect(readNativeSignatureChoices(foreign.ctx, { documentVersionId: f.signatureDraft.documentVersionId, kind: "OWNER" }, { db, env })).rejects.toThrow("document_unavailable");
    await expect(reviewNativeSignature(f.ctx, { ...f.signatureDraft, instanceId: foreign.intent.id }, { db, env })).rejects.toThrow("document_unavailable");
    await withTenant(db, f.organizationId, tx => tx.owner.update({ where: { id: f.parties.owner.id }, data: { email: null } }));
    await expect(reviewNativeSignature(f.ctx, f.signatureDraft, { db, env })).rejects.toThrow("document_configuration_unavailable");
    expect((await readNativeSignatureChoices(f.ctx, { documentVersionId: f.signatureDraft.documentVersionId, kind: "OWNER" }, { db, env })).items).toEqual([]);
    expect(await withTenant(db, f.organizationId, tx => tx.signature.count())).toBe(0);
  });
  it.each(["en", "fr"] as const)("durably admits the actual %s archived PDF without object I/O and preserves exact financial history", async locale => {
    const f = await signatureFixture(locale), originalMoney = await money(f.organizationId), originalLineage = await lineage(f.organizationId, f.complete.documentId), before = puts,
      receipt = await admitNativeSignature(f.ctx, f.signatureCommand, { db, env });
    expect(receipt).toMatchObject({ recorded: true, state: "DRAFT", instanceId: f.intent.id, documentVersionId: f.complete.versionId }); expect(puts).toBe(before);
    const row = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(receipt.id)); expect(row).not.toBeNull();
    const snapshot = nativeSignatureSnapshotSchema.parse(row!.policySnapshot), recipient = row!.recipients[0], identity = nativeSignatureRecipientIdentitySchema.parse((recipient.sourceSnapshot as Prisma.JsonObject).identity),
      original = openNativeSignatureRecipient(identity, recipient.emailCipher, env);
    expect(snapshot.document).toMatchObject({ id: f.complete.documentId, instanceId: f.intent.id, versionId: f.complete.versionId, locale });
    expect(original).toMatchObject({ displayName: f.parties.owner.displayName, email: f.parties.owner.email, identity: { signatureId: receipt.id, recipientId: recipient.id } });
    expect(Buffer.from(recipient.emailCipher).includes(Buffer.from(f.parties.owner.email!))).toBe(false);
    expect(row!.events).toHaveLength(1); expect(row!.events[0]).toMatchObject({ state: "DRAFT", providerRequestId: null, signedVersionId: null, evidenceHash: row!.commandHash });
    const event = await withTenant(db, f.organizationId, tx => tx.outboxEvent.findUniqueOrThrow({ where: { organizationId_idempotencyKey: { organizationId: f.organizationId, idempotencyKey: signatureDraftOutboxKey(f.ctx.actorId, f.signatureCommand.idempotencyKey) } } }));
    expect(event).toMatchObject({ type: nativeSignatureDraftCreated, payload: { signatureId: receipt.id } });
    const audit = await withTenant(db, f.organizationId, tx => tx.auditLog.findMany({ where: { action: { startsWith: "documents.signature" } } }));
    for (const value of [f.parties.owner.email!, f.parties.owner.displayName, f.marker]) expect(JSON.stringify(audit)).not.toContain(value);
    expect(await recoverNativeSignature(f.ctx, { idempotencyKey: f.signatureCommand.idempotencyKey }, { db, env })).toEqual(receipt);
    expect(await money(f.organizationId)).toEqual(originalMoney); expect(await lineage(f.organizationId, f.complete.documentId)).toEqual(originalLineage);
  });
  it("resolves all four real native recipient types without caller-supplied contact details", async () => {
    const f = await signatureFixture(), draft = { ...f.signatureDraft, recipients: [{ kind: "PERSON" as const, id: f.person.id }, { kind: "OWNER" as const, id: f.parties.owner.id }, { kind: "GUEST" as const, id: f.parties.guest.id }, { kind: "SUPPLIER" as const, id: f.supplier.id }] },
      review = await reviewNativeSignature(f.ctx, draft, { db, env }), receipt = await admitNativeSignature(f.ctx, { ...draft, idempotencyKey: randomUUID(), reviewFingerprint: review.reviewFingerprint, reason: f.signatureCommand.reason }, { db, env }),
      row = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(receipt.id));
    expect(row!.recipients).toHaveLength(4);
    expect(review.recipients.map(party => party.email).sort()).toEqual(["staff-original@example.test", "owner-original@example.test", "guest-original@example.test", "supplier-original@example.test"].sort());
    expect(row!.recipients.map(recipient => [recipient.personId, recipient.ownerId, recipient.guestId, recipient.supplierId].filter(Boolean).length)).toEqual([1, 1, 1, 1]);
  });
  it("serializes concurrent original nonces and rejects a changed command on replay", async () => {
    const f = await signatureFixture(), receipts = await Promise.all(Array.from({ length: 3 }, () => admitNativeSignature(f.ctx, f.signatureCommand, { db, env })));
    expect(new Set(receipts.map(receipt => receipt.id)).size).toBe(1); expect(await withTenant(db, f.organizationId, tx => tx.signature.count())).toBe(1);
    await expect(admitNativeSignature(f.ctx, { ...f.signatureCommand, reason: "A different original command must never replace the first" }, { db, env })).rejects.toThrow("document_source_changed");
  });
  it.each(["signature:create", "owner:export", "document_instance:export", "document_template:export", "property:export", "financial_transaction:export", "property_finance:export"])("rechecks current independent %s authority before admission and recovery", async key => {
    const f = await signatureFixture(), receipt = await admitNativeSignature(f.ctx, f.signatureCommand, { db, env }), before = await signatureRows(f.organizationId); await revokeSignaturePermission(f, key);
    await expect(admitNativeSignature(f.ctx, f.signatureCommand, { db, env })).rejects.toThrow("document_unavailable");
    await expect(recoverNativeSignature(f.ctx, { idempotencyKey: f.signatureCommand.idempotencyKey }, { db, env })).rejects.toThrow("document_unavailable");
    expect(receipt.state).toBe("DRAFT"); expect(await signatureRows(f.organizationId)).toEqual(before);
  });
  it("intersects a restricted held cap with current grants rather than borrowing new authority", async () => {
    const f = await signatureFixture(), restricted = { ...f.ctx, authContext: { ...f.ctx.authContext, permissions: new Set([...f.ctx.authContext.permissions].filter(key => key !== "owner:export")),
      assignments: f.ctx.authContext.assignments?.map(assignment => ({ ...assignment, permissions: new Set([...assignment.permissions].filter(key => key !== "owner:export")) })) } };
    await expect(reviewNativeSignature(restricted, f.signatureDraft, { db, env })).rejects.toThrow("document_unavailable");
    await expect(admitNativeSignature(restricted, f.signatureCommand, { db, env })).rejects.toThrow("document_unavailable");
    expect(await withTenant(db, f.organizationId, tx => tx.signature.count())).toBe(0);
  });
  it("retains the encrypted original contact and reports a changed native source instead of replacing it", async () => {
    const f = await signatureFixture(), receipt = await admitNativeSignature(f.ctx, f.signatureCommand, { db, env }), original = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(receipt.id));
    await withTenant(db, f.organizationId, tx => tx.owner.update({ where: { id: f.parties.owner.id }, data: { email: "owner-changed@example.test" } }));
    expect((await recoverNativeSignature(f.ctx, { idempotencyKey: f.signatureCommand.idempotencyKey }, { db, env })).state).toBe("SOURCE_CHANGED");
    const retained = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(receipt.id)); expect(retained).toEqual(original);
    const identity = nativeSignatureRecipientIdentitySchema.parse((retained!.recipients[0].sourceSnapshot as Prisma.JsonObject).identity);
    expect(openNativeSignatureRecipient(identity, retained!.recipients[0].emailCipher, env).email).toBe("owner-original@example.test");
    await expect(admitNativeSignature(f.ctx, { ...f.signatureCommand, idempotencyKey: randomUUID() }, { db, env })).rejects.toThrow("document_source_changed");
  });
  it.each(["documents.signature_reviewed", "documents.signature_created"])("rolls back the private result and entire admission after late revocation at %s", async action => {
    const f = await signatureFixture(), before = await signatureRows(f.organizationId), originalMoney = await money(f.organizationId), write = auditWriter.writeAuditEvent; let revoked = false;
    const spy = vi.spyOn(auditWriter, "writeAuditEvent").mockImplementation(async (tx, event) => {
      const result = await write(tx, event); if (!revoked && event.action === action) { revoked = true; await revokeSignaturePermission(f, "owner:export"); } return result;
    });
    try { await expect(action === "documents.signature_reviewed" ? reviewNativeSignature(f.ctx, f.signatureDraft, { db, env }) : admitNativeSignature(f.ctx, f.signatureCommand, { db, env })).rejects.toThrow("document_unavailable"); }
    finally { spy.mockRestore(); }
    expect(revoked).toBe(true); expect(await signatureRows(f.organizationId)).toEqual(before); expect(await money(f.organizationId)).toEqual(originalMoney);
  });
  it("rejects nonce substitution across signature, generated instance and archive recovery protocols", async () => {
    const f = await signatureFixture();
    await expect(admitNativeSignature(f.ctx, { ...f.signatureCommand, idempotencyKey: f.intent.idempotencyKey }, { db, env })).rejects.toThrow("document_source_changed");
    await expect(recoverNativeSignature(f.ctx, { idempotencyKey: f.intent.idempotencyKey }, { db, env })).rejects.toThrow("document_unavailable");
    await admitNativeSignature(f.ctx, f.signatureCommand, { db, env });
    await expect(recoverDocumentGeneration(f.ctx, { idempotencyKey: f.signatureCommand.idempotencyKey }, { db, env })).rejects.toThrow("document_unavailable");
    await expect(recoverDocumentUpload(f.ctx, { idempotencyKey: f.signatureCommand.idempotencyKey }, { db, env })).rejects.toThrow("document_unavailable");
    await expect(admitDocumentGeneration(f.ctx, { ...f.command, idempotencyKey: f.signatureCommand.idempotencyKey }, { db, env })).rejects.toThrow("document_source_changed");
  });
  it("keeps the original signature bound to its PDF after a later business amendment", async () => {
    const f = await signatureFixture(), signature = await admitNativeSignature(f.ctx, f.signatureCommand, { db, env }), retained = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(signature.id)),
      command = await amendmentCommand(f, f.complete, await amendedTemplates(f)), intent = await admitDocumentGeneration(f.ctx, command, { db, env }), complete = await publishDocumentGeneration(f.ctx, { instanceId: intent.id }, { db, env, objects: store() });
    expect(complete.versionId).not.toBe(f.complete.versionId); expect(await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(signature.id))).toEqual(retained);
    expect(await recoverNativeSignature(f.ctx, { idempotencyKey: f.signatureCommand.idempotencyKey }, { db, env })).toMatchObject({ instanceId: f.intent.id, documentVersionId: f.complete.versionId });
    await expect(reviewNativeSignature(f.ctx, { ...f.signatureDraft, documentVersionId: complete.versionId }, { db, env })).rejects.toThrow("document_unavailable");
  });
  it("guards unproven provider transitions and immutable private outbox evidence at the database boundary", async () => {
    const f = await signatureFixture(), receipt = await admitNativeSignature(f.ctx, f.signatureCommand, { db, env }), before = await signatureRows(f.organizationId),
      row = await withTenant(db, f.organizationId, tx => new DocumentRepository(tx, f.organizationId).signature(receipt.id)), event = await withTenant(db, f.organizationId, tx => tx.outboxEvent.findUniqueOrThrow({ where: { organizationId_idempotencyKey: { organizationId: f.organizationId, idempotencyKey: signatureDraftOutboxKey(f.ctx.actorId, f.signatureCommand.idempotencyKey) } } }));
    await expect(withTenant(db, f.organizationId, tx => tx.signatureEvent.create({ data: { organizationId: f.organizationId, signatureId: receipt.id, state: "SENT", providerIdentityHash: "a".repeat(64), providerRequestId: "unverified-request", providerEventId: "unverified-event", evidenceHash: "b".repeat(64), evidenceCipher: new Uint8Array([1, 2, 3]), occurredAt: row!.requestedAt } }))).rejects.toThrow("native signature transition requires");
    await expect(withTenant(db, f.organizationId, tx => tx.outboxEvent.update({ where: { id: event.id }, data: { payload: { signatureId: receipt.id, email: f.parties.owner.email } } }))).rejects.toThrow("native signature reference identity is immutable");
    await expect(withTenant(db, f.organizationId, tx => tx.outboxEvent.delete({ where: { id: event.id } }))).rejects.toThrow("native signature references are append-only");
    expect(await signatureRows(f.organizationId)).toEqual(before);
  });
});

describe("immutable generated amendments", () => {
  it("retains a native draft signature on its original instance and rejects substitution of the amendment version", async () => {
    const f = await fixture(false, "fr", true), first = await admitDocumentGeneration(f.ctx, f.command, { db, env }),
      original = await publishDocumentGeneration(f.ctx, { instanceId: first.id }, { db, env, objects: store() });
    const signature = await withTenant(db, f.organizationId, async tx => {
      const repository = new DocumentRepository(tx, f.organizationId), instance = await repository.instance(first.id); if (!instance) throw Error("Actual original required");
      const snapshot = documentGenerationSnapshotSchema.parse(instance.sourceSnapshot), current = await documentArchiveContext(f.ctx, tx, { kind: "PROPERTY", id: f.property.id }, "view", instance.document),
        commandKey = randomUUID(), commandHash = commandFingerprint({ instanceId: first.id, versionId: original.versionId, commandKey }),
        row = await tx.signature.create({ data: { organizationId: f.organizationId, instanceId: first.id, documentVersionId: original.versionId!,
          policySnapshot: documentJson(snapshot.policySnapshot), authorizationCap: documentJson(snapshot.authorizationCap), sourceFingerprint: current.native.fingerprint,
          commandKey, commandHash, reason: "Native draft lineage guard acceptance without any provider outcome", requestedBy: f.ctx.actorId, requestedAt: current.now } });
      await tx.signatureRecipient.create({ data: { organizationId: f.organizationId, signatureId: row.id, personId: f.person.id,
        identityHash: commandFingerprint({ organizationId: f.organizationId, personId: f.person.id }),
        emailCipher: new Uint8Array(encryptBytes(Buffer.from("actual-recipient@example.test"), "native-draft-recipient:" + row.id, env)), sourceSnapshot: { personId: f.person.id } } });
      await tx.signatureEvent.create({ data: { organizationId: f.organizationId, signatureId: row.id, state: "DRAFT", evidenceHash: commandHash, occurredAt: current.now, observedAt: current.now } });
      await appendDocumentHistory(f.ctx, tx, current, original.documentId, "SIGNATURE_CREATED", commandKey, commandHash, row.reason, {}, { signatureId: row.id }, { db, env });
      return row;
    }), retained = () => withTenant(db, f.organizationId, tx => tx.$queryRaw`SELECT s.id::text,s.xmin::text,md5(to_jsonb(s)::text) AS body FROM signature s WHERE s.id=${signature.id}::uuid
      UNION ALL SELECT e.id::text,e.xmin::text,md5(to_jsonb(e)::text) FROM signature_event e WHERE e.signature_id=${signature.id}::uuid
      UNION ALL SELECT r.id::text,r.xmin::text,md5(to_jsonb(r)::text) FROM signature_recipient r WHERE r.signature_id=${signature.id}::uuid ORDER BY id`), before = await retained(),
      command = await amendmentCommand(f, original, await amendedTemplates(f)), intent = await admitDocumentGeneration(f.ctx, command, { db, env }),
      complete = await publishDocumentGeneration(f.ctx, { instanceId: intent.id }, { db, env, objects: store() });
    expect(await retained()).toEqual(before);
    await expect(withTenant(db, f.organizationId, tx => tx.signature.create({ data: { ...signature, policySnapshot: documentJson(signature.policySnapshot), authorizationCap: documentJson(signature.authorizationCap), id: randomUUID(), commandKey: randomUUID(), documentVersionId: complete.versionId! } })))
      .rejects.toThrow("signature requires original instance");
    await expect(withTenant(db, f.organizationId, tx => tx.signatureEvent.create({ data: { organizationId: f.organizationId, signatureId: signature.id,
      state: "DRAFT", evidenceHash: commandFingerprint({ attempt: randomUUID() }), signedVersionId: complete.versionId, occurredAt: signature.requestedAt } })))
      .rejects.toThrow("signature evidence cannot switch");
    expect(await retained()).toEqual(before);
  });
  it("keeps the logical root creator while admitting an amendment by a different currently authorized account", async () => {
    const f = await fixture(false, "fr", true), first = await admitDocumentGeneration(f.ctx, f.command, { db, env }),
      original = await publishDocumentGeneration(f.ctx, { instanceId: first.id }, { db, env, objects: store() }), ids = await amendedTemplates(f);
    const second = await withTenant(db, f.organizationId, async tx => {
      const person = await tx.person.create({ data: { organizationId: f.organizationId, displayName: "Actual authorized amendment author" } }),
        account = await tx.userAccount.create({ data: { organizationId: f.organizationId, personId: person.id } });
      await tx.roleAssignment.create({ data: { organizationId: f.organizationId, userAccountId: account.id, personId: person.id, roleId: f.assignment.roleId,
        scopeType: "organization", validFrom: new Date("2020-01-01") } }); return { person, account };
    }), ctx = { organizationId: f.organizationId, actorId: second.account.id, authContext: { ...await authContextForAccount(f.organizationId, second.account.id, { db }), personId: second.person.id } },
      command = await amendmentCommand({ ...f, ctx }, original, ids), intent = await admitDocumentGeneration(ctx, command, { db, env }),
      complete = await publishDocumentGeneration(ctx, { instanceId: intent.id }, { db, env, objects: store() });
    expect(complete.state).toBe("COMPLETE");
    expect(await withTenant(db, f.organizationId, tx => tx.document.findUniqueOrThrow({ where: { id: original.documentId } }))).toMatchObject({ createdBy: f.ctx.actorId });
    expect(await withTenant(db, f.organizationId, tx => tx.documentInstance.findUniqueOrThrow({ where: { id: intent.id } }))).toMatchObject({ createdBy: ctx.actorId });
    await expect(recoverDocumentGeneration(f.ctx, { idempotencyKey: command.idempotencyKey }, { db, env })).rejects.toThrow("document_unavailable");
    expect(await recoverDocumentGeneration(ctx, { idempotencyKey: command.idempotencyKey }, { db, env })).toEqual(complete);
    expect(await recoverDocumentGeneration(f.ctx, { idempotencyKey: f.command.idempotencyKey }, { db, env })).toEqual(original);
  });
  it("rejects a different template family, changed source, foreign tenant and stale predecessor", async () => {
    const f = await fixture(false, "fr", true), first = await admitDocumentGeneration(f.ctx, f.command, { db, env }),
      original = await publishDocumentGeneration(f.ctx, { instanceId: first.id }, { db, env, objects: store() }), ids = await amendedTemplates(f),
      command = await amendmentCommand(f, original, ids), draft = { ...f.draft, documentId: original.documentId, supersedesId: original.versionId, templateVersionId: ids[1], variantVersionIds: ids },
      foreign = await fixture(false, "fr", true);
    await expect(reviewDocumentGeneration(foreign.ctx, draft, { db, env })).rejects.toThrow("document_unavailable");
    const other = await withTenant(db, f.organizationId, tx => tx.property.create({ data: { organizationId: f.organizationId, name: "Different actual source", addressLine1: "Other entered address",
      city: "Marrakech", propertyType: "VILLA", bedrooms: 2, bathrooms: 2, maxGuests: 4, amenities: [], photoUrls: [] } }));
    await expect(reviewDocumentGeneration(f.ctx, { ...draft, source: { kind: "PROPERTY", id: other.id } }, { db, env })).rejects.toThrow("document_source_changed");
    const familyIds: string[] = [];
    for (const template of f.templates) {
      const authored = { documentId: null, supersedesId: null, source: template.command.source, typeKey: template.command.typeKey, title: template.command.title,
        effectiveFrom: null, definition: { ...template.command.definition, templateKey: "different_native_agreement" } }, review = await reviewDocumentTemplate(f.ctx, authored, { db }),
        admitted = await admitDocumentTemplate(f.ctx, { ...authored, idempotencyKey: randomUUID(), reviewFingerprint: review.reviewFingerprint, reason: "Retain a different actual template family" }, { db, env }),
        complete = await completeDocumentParts(f.ctx, { admissionId: admitted.id }, { db, env, objects: store() }); familyIds.push(complete.version!.id);
    }
    await expect(reviewDocumentGeneration(f.ctx, { ...draft, templateVersionId: familyIds[1], variantVersionIds: familyIds }, { db, env })).rejects.toThrow("document_source_changed");
    const intent = await admitDocumentGeneration(f.ctx, command, { db, env }); await publishDocumentGeneration(f.ctx, { instanceId: intent.id }, { db, env, objects: store() });
    await expect(admitDocumentGeneration(f.ctx, { ...command, idempotencyKey: randomUUID() }, { db, env })).rejects.toThrow("document_source_changed");
    expect(await withTenant(db, f.organizationId, tx => tx.documentInstance.count())).toBe(2);
  });
  it.each([false, true])("appends an actual amendment while preserving the original intent, PDF, nonce and financial tuple versions (financial=%s)", async financial => {
    const f = await fixture(financial, "fr", true), originalIntent = await admitDocumentGeneration(f.ctx, f.command, { db, env }),
      original = await publishDocumentGeneration(f.ctx, { instanceId: originalIntent.id }, { db, env, objects: store() }), oldRows = await lineage(f.organizationId, original.documentId),
      oldMoney = await money(f.organizationId), originalFile = await downloadDocumentVersion(f.ctx, { versionId: original.versionId }, { db, env, objects: store() });
    if (!financial) await withTenant(db, f.organizationId, tx => tx.property.update({ where: { id: f.property.id }, data: { name: "Actual revised villa name" } }));
    const ids = await amendedTemplates(f), command = await amendmentCommand(f, original, ids), intent = await admitDocumentGeneration(f.ctx, command, { db, env }),
      complete = await publishDocumentGeneration(f.ctx, { instanceId: intent.id }, { db, env, objects: store() });
    expect(complete).toMatchObject({ documentId: original.documentId, id: intent.id, state: "COMPLETE" }); expect(intent.id).not.toBe(originalIntent.id);
    expect(await withTenant(db, f.organizationId, tx => tx.documentVersion.findUniqueOrThrow({ where: { id: complete.versionId! } })))
      .toMatchObject({ number: 2, supersedesId: original.versionId, documentId: original.documentId });
    expect((await lineage(f.organizationId, original.documentId)).filter(row => oldRows.some(old => old.id === row.id))).toEqual(oldRows);
    expect(await money(f.organizationId)).toEqual(oldMoney);
    const amendedFile = await downloadDocumentVersion(f.ctx, { versionId: complete.versionId }, { db, env, objects: store() }),
      task = getDocument({ data: new Uint8Array(amendedFile.bytes), useSystemFonts: false, useWorkerFetch: false, useWasm: false, disableFontFace: true });
    try { const pdf = await task.promise, page = await pdf.getPage(1), content = await page.getTextContent(), text = content.items.map(item => "str" in item ? item.str : "").join("\n");
      expect(text).toContain(f.marker + " AMENDED");
      if (financial) expect(text.replace(/\s/gu, "")).toContain(formatCurrency("fr", Money.of("9007199254740993.07", "MAD")).replace(/\s/gu, ""));
      else expect(text).toContain("Actual revised villa name");
    } finally { await task.destroy(); }
    expect((await downloadDocumentVersion(f.ctx, { versionId: original.versionId }, { db, env, objects: store() })).bytes).toEqual(originalFile.bytes);
    expect(await admitDocumentGeneration(f.ctx, f.command, { db, env })).toEqual(original);
    expect(await recoverDocumentGeneration(f.ctx, { idempotencyKey: f.command.idempotencyKey }, { db, env })).toEqual(original);
    const before = puts, forbidden = { render: vi.fn(() => Promise.reject(Error("Historical PDFs cannot be repriced"))) };
    expect(await publishDocumentGeneration(f.ctx, { instanceId: originalIntent.id }, { db, env, objects: store(), pdf: forbidden })).toEqual(original);
    expect(forbidden.render).not.toHaveBeenCalled(); expect(puts).toBe(before);
    const binding = await withTenant(db, f.organizationId, tx => tx.$queryRaw<Array<{ original: boolean; amended: boolean; crossed: boolean }>>`
      SELECT app_document_version_matches_instance(${f.organizationId}::uuid,${original.versionId}::uuid,${originalIntent.id}::uuid) AS original,
      app_document_version_matches_instance(${f.organizationId}::uuid,${complete.versionId}::uuid,${intent.id}::uuid) AS amended,
      app_document_version_matches_instance(${f.organizationId}::uuid,${complete.versionId}::uuid,${originalIntent.id}::uuid) AS crossed`);
    expect(binding).toEqual([{ original: true, amended: true, crossed: false }]);
  });
  it("serializes competing amendments of the same predecessor and retains the losing immutable intent", async () => {
    const f = await fixture(false, "fr", true), first = await admitDocumentGeneration(f.ctx, f.command, { db, env }),
      original = await publishDocumentGeneration(f.ctx, { instanceId: first.id }, { db, env, objects: store() }), ids = await amendedTemplates(f),
      command = await amendmentCommand(f, original, ids), otherCommand = { ...command, idempotencyKey: randomUUID() },
      intents = await Promise.all([command, otherCommand].map(input => admitDocumentGeneration(f.ctx, input, { db, env }))), before = await lineage(f.organizationId, original.documentId),
      outcomes = await Promise.allSettled(intents.map(intent => publishDocumentGeneration(f.ctx, { instanceId: intent.id }, { db, env, objects: store() })));
    expect(outcomes.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1);
    const loser = outcomes.findIndex(outcome => outcome.status === "rejected"), failed = outcomes[loser];
    expect(failed).toMatchObject({ status: "rejected", reason: { message: "document_source_changed" } });
    expect(await recoverDocumentGeneration(f.ctx, { idempotencyKey: [command, otherCommand][loser].idempotencyKey }, { db, env }))
      .toMatchObject({ id: intents[loser].id, state: "SOURCE_CHANGED", versionId: null });
    expect(await withTenant(db, f.organizationId, tx => tx.documentVersion.count({ where: { documentId: original.documentId } }))).toBe(2);
    expect((await lineage(f.organizationId, original.documentId)).filter(row => before.some(old => old.id === row.id))).toEqual(before);
  });
  it("recovers the first selected amendment PDF after a lost object acknowledgement without rendering again", async () => {
    const f = await fixture(false, "fr", true), first = await admitDocumentGeneration(f.ctx, f.command, { db, env }),
      original = await publishDocumentGeneration(f.ctx, { instanceId: first.id }, { db, env, objects: store() }), command = await amendmentCommand(f, original, await amendedTemplates(f)),
      intent = await admitDocumentGeneration(f.ctx, command, { db, env }), renderer = new DocumentPdfRenderer(), render = vi.fn(renderer.render.bind(renderer)); let lost = true;
    const objects = store(async (url, init) => { const response = await fetch(url, init); if (init?.method === "PUT" && lost) { lost = false; throw Error("Lost actual amendment acknowledgement"); } return response; });
    await expect(publishDocumentGeneration(f.ctx, { instanceId: intent.id }, { db, env, objects, pdf: { render } })).rejects.toThrow("document_storage_unavailable");
    const retained = await lineage(f.organizationId, original.documentId), forbidden = { render: vi.fn(() => Promise.reject(Error("The first selected amendment must survive"))) },
      complete = await publishDocumentGeneration(f.ctx, { instanceId: intent.id }, { db, env, objects, pdf: forbidden });
    expect(complete.state).toBe("COMPLETE"); expect(render).toHaveBeenCalledTimes(1); expect(forbidden.render).not.toHaveBeenCalled();
    expect((await lineage(f.organizationId, original.documentId)).filter(row => retained.some(old => old.id === row.id))).toEqual(retained);
    expect(await recoverDocumentGeneration(f.ctx, { idempotencyKey: command.idempotencyKey }, { db, env })).toEqual(complete);
  });
  it("requires held and current document edit authority before an amendment can be admitted", async () => {
    const f = await fixture(false, "fr", true), first = await admitDocumentGeneration(f.ctx, f.command, { db, env }),
      original = await publishDocumentGeneration(f.ctx, { instanceId: first.id }, { db, env, objects: store() }), command = await amendmentCommand(f, original, await amendedTemplates(f)),
      held = { ...f.ctx, authContext: { ...f.ctx.authContext, permissions: new Set([...f.ctx.authContext.permissions].filter(key => key !== "document:edit")) } };
    await expect(admitDocumentGeneration(held, command, { db, env })).rejects.toThrow("document_unavailable");
    await withTenant(db, f.organizationId, async tx => { const permission = await tx.permission.findFirstOrThrow({ where: { organizationId: f.organizationId, key: "document:edit" } });
      await tx.rolePermission.deleteMany({ where: { roleId: f.assignment.roleId, permissionId: permission.id } }); });
    await expect(admitDocumentGeneration(f.ctx, command, { db, env })).rejects.toThrow("document_unavailable");
    expect(await withTenant(db, f.organizationId, tx => tx.documentInstance.count())).toBe(1);
    expect(await withTenant(db, f.organizationId, tx => tx.outboxEvent.count())).toBe(1);
  });
  it.each(["documents.instance_created", "documents.admitted", "documents.version_added"])("rolls back an amendment after edit authority is revoked at %s", async action => {
    const f = await fixture(true, "fr", true), first = await admitDocumentGeneration(f.ctx, f.command, { db, env }),
      original = await publishDocumentGeneration(f.ctx, { instanceId: first.id }, { db, env, objects: store() }), command = await amendmentCommand(f, original, await amendedTemplates(f)),
      intent = action === "documents.instance_created" ? null : await admitDocumentGeneration(f.ctx, command, { db, env }), before = await lineage(f.organizationId, original.documentId),
      originalMoney = await money(f.organizationId), write = auditWriter.writeAuditEvent; let revoked = false;
    const spy = vi.spyOn(auditWriter, "writeAuditEvent").mockImplementation(async (tx, event) => {
      const result = await write(tx, event);
      if (!revoked && event.action === action) { revoked = true; await withTenant(db, f.organizationId, async other => {
        const permission = await other.permission.findFirstOrThrow({ where: { organizationId: f.organizationId, key: "document:edit" } });
        await other.rolePermission.deleteMany({ where: { roleId: f.assignment.roleId, permissionId: permission.id } });
      }); } return result;
    });
    try { await expect(intent ? publishDocumentGeneration(f.ctx, { instanceId: intent.id }, { db, env, objects: store() }) : admitDocumentGeneration(f.ctx, command, { db, env })).rejects.toThrow("document_unavailable"); }
    finally { spy.mockRestore(); }
    expect(revoked).toBe(true); expect(await money(f.organizationId)).toEqual(originalMoney);
    expect((await lineage(f.organizationId, original.documentId)).filter(row => before.some(old => old.id === row.id))).toEqual(before);
    expect(await withTenant(db, f.organizationId, tx => tx.documentVersion.count({ where: { documentId: original.documentId } }))).toBe(1);
    expect(await recoverDocumentGeneration(f.ctx, { idempotencyKey: f.command.idempotencyKey }, { db, env })).toEqual(original);
  });
});
describe("durable native generation admission", () => {
  it("executes only an actual tenant outbox reference, preserves its historical PDF after source edits and hides its origin after native grant revocation", async () => {
    const f=await fixture(),receipt=await admitDocumentGeneration(f.ctx,f.command,{db,env}),event=await withTenant(db,f.organizationId,tx=>tx.outboxEvent.findFirstOrThrow({where:{organizationId:f.organizationId,type:documentGenerationRequested}})),reference={organizationId:f.organizationId,outboxEventId:event.id},complete=await executeDocumentGenerationReference(reference,{db,env,objects:store()});
    const original=await downloadDocumentVersion(f.ctx,{versionId:complete.versionId},{db,env,objects:store()});
    await withTenant(db,f.organizationId,tx=>tx.property.update({where:{id:f.property.id},data:{name:"Actual later source name"}}));
    expect((await downloadDocumentVersion(f.ctx,{versionId:complete.versionId},{db,env,objects:store()})).bytes).toEqual(original.bytes);
    await expect(executeDocumentGenerationReference({...reference,outboxEventId:randomUUID()},{db,env,objects:store()})).rejects.toThrow("document_unavailable");
    await expect(executeDocumentGenerationReference({...reference,instanceId:receipt.id},{db,env,objects:store()})).rejects.toThrow();
    await withTenant(db,f.organizationId,async tx=>{const permission=await tx.permission.findFirstOrThrow({where:{organizationId:f.organizationId,key:"document_template:view"}});await tx.rolePermission.deleteMany({where:{organizationId:f.organizationId,roleId:f.assignment.roleId,permissionId:permission.id}});});
    expect((await readDocumentSourceWorkspace(f.ctx,{source:{kind:"PROPERTY",id:f.property.id}},{db})).items.map(item=>item.id)).not.toContain(receipt.documentId);
    await expect(downloadDocumentVersion(f.ctx,{versionId:complete.versionId},{db,env,objects:store()})).rejects.toThrow("document_unavailable");
  });
  it("rolls back version publication when create authority is revoked after the actual version audit, retaining the admitted original for recovery",async()=>{
    const f=await fixture(),receipt=await admitDocumentGeneration(f.ctx,f.command,{db,env}),write=auditWriter.writeAuditEvent;let revoked=false;
    const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await write(tx,event);if(!revoked&&event.action==="documents.version_added"){revoked=true;await withTenant(db,f.organizationId,async other=>{const permission=await other.permission.findFirstOrThrow({where:{organizationId:f.organizationId,key:"document_instance:create"}});await other.rolePermission.deleteMany({where:{organizationId:f.organizationId,roleId:f.assignment.roleId,permissionId:permission.id}});});}return result;});
    try{await expect(publishDocumentGeneration(f.ctx,{instanceId:receipt.id},{db,env,objects:store()})).rejects.toThrow("document_unavailable");}finally{spy.mockRestore();}
    expect(revoked).toBe(true);expect(await withTenant(db,f.organizationId,tx=>tx.documentVersion.count({where:{documentId:receipt.documentId}}))).toBe(0);expect(await withTenant(db,f.organizationId,tx=>tx.documentAdmission.count({where:{documentId:receipt.documentId}}))).toBe(1);
    expect(await withTenant(db,f.organizationId,tx=>tx.auditLog.count({where:{action:"documents.version_added",after:{path:["documentId"],equals:receipt.documentId}}}))).toBe(0);
  });
  it("enforces original generated PDF payload and immutable reference-only outbox evidence in native PostgreSQL",async()=>{
    const f=await fixture(),receipt=await admitDocumentGeneration(f.ctx,f.command,{db,env});await publishDocumentGeneration(f.ctx,{instanceId:receipt.id},{db,env,objects:store()});
    const row=await withTenant(db,f.organizationId,tx=>tx.documentAdmission.findFirstOrThrow({where:{documentId:receipt.documentId}})),input=JSON.parse(JSON.stringify(row.input)) as Prisma.InputJsonObject;
    for(const change of ["missing-cipher","wrong-instance","wrong-original-cap","wrong-command"]){
      await expect(withTenant(db,f.organizationId,tx=>{const id=randomUUID(),nonce=change==="wrong-command"?randomUUID():row.commandKey;return tx.documentAdmission.create({data:{...row,id,commandKey:nonce,input:{...input,...change==="wrong-instance"?{generationInstanceId:randomUUID()}:{},idempotencyKey:nonce},storageKey:`organizations/${f.organizationId}/documents/${row.documentId}/admissions/${id}.encrypted`,authorizationCap:change==="wrong-original-cap"?{}:JSON.parse(JSON.stringify(row.authorizationCap)) as Prisma.InputJsonValue,policySnapshot:JSON.parse(JSON.stringify(row.policySnapshot)) as Prisma.InputJsonValue,...change==="missing-cipher"?{payloadCipher:null}:{}}});})).rejects.toThrow("generated PDF payload requires its exact original native generation and actor");
    }
    const event=await withTenant(db,f.organizationId,tx=>tx.outboxEvent.findFirstOrThrow());
    await expect(withTenant(db,f.organizationId,tx=>tx.outboxEvent.update({where:{id:event.id},data:{payload:{instanceId:receipt.id,privateText:f.marker}}}))).rejects.toThrow("native generation reference identity is immutable");
    await expect(withTenant(db,f.organizationId,tx=>tx.outboxEvent.delete({where:{id:event.id}}))).rejects.toThrow("native generation references are append-only");
    await withTenant(db,f.organizationId,tx=>tx.outboxEvent.update({where:{id:event.id},data:{attemptCount:{increment:1},lastError:"document_storage_unavailable"}}));
    expect((await withTenant(db,f.organizationId,tx=>tx.outboxEvent.findUniqueOrThrow({where:{id:event.id}}))).payload).toEqual({instanceId:receipt.id});
  });
  it("retains terminal worker failure evidence without inventing a version, leaking clauses or discarding the original instance",async()=>{
    const f=await fixture(),receipt=await admitDocumentGeneration(f.ctx,f.command,{db,env}),event=await withTenant(db,f.organizationId,tx=>tx.outboxEvent.findFirstOrThrow()),result=await failDocumentGenerationReference({organizationId:f.organizationId,outboxEventId:event.id},{db});
    expect(result.recorded).toBe(true);expect(await withTenant(db,f.organizationId,tx=>tx.documentVersion.count({where:{documentId:receipt.documentId}}))).toBe(0);
    const audit=await withTenant(db,f.organizationId,tx=>tx.auditLog.findFirstOrThrow({where:{action:"documents.generation_failed"}}));expect(JSON.stringify(audit)).not.toContain(f.marker);expect(audit.after).toEqual({instanceId:receipt.id,outboxEventId:event.id});expect((await recoverDocumentGeneration(f.ctx,{idempotencyKey:f.command.idempotencyKey},{db,env})).state).toBe("PENDING");
  });
  it.each(["en", "fr"] as const)("publishes an actual %s PDF through encrypted native archive admission and authenticated download with exact original Money", async locale => {
    const f = await fixture(true, locale), originalMoney = await money(f.organizationId), receipt = await admitDocumentGeneration(f.ctx, f.command, { db, env }), before = puts;
    const objects = store(async (url, init) => {
      if (init?.method === "PUT") {
        const retained = await withTenant(db, f.organizationId, tx => tx.documentAdmission.findFirstOrThrow({ where: { organizationId: f.organizationId, documentId: receipt.documentId } }));
        expect(retained.payloadCipher!.length).toBeGreaterThan(retained.fileSize); expect(retained.contentType).toBe("application/pdf");
      }
      return fetch(url, init);
    }), complete = await publishDocumentGeneration(f.ctx, { instanceId: receipt.id }, { db, env, objects });
    expect(complete.state).toBe("COMPLETE"); expect(puts).toBe(before + 1); expect(await money(f.organizationId)).toEqual(originalMoney);
    const original = await downloadDocumentVersion(f.ctx, { versionId: complete.versionId }, { db, env, objects }), task = getDocument({ data: new Uint8Array(original.bytes), useSystemFonts: false, useWorkerFetch: false, useWasm: false, disableFontFace: true }), pdf = await task.promise;
    try { const page = await pdf.getPage(1), content = await page.getTextContent(), text = content.items.map(item => "str" in item ? item.str : "").join("\n"); expect(text).toContain(f.marker); expect(text.replace(/\s/gu, "")).toContain(formatCurrency(locale, Money.of("9007199254740993.07", "MAD")).replace(/\s/gu, "")); } finally { await task.destroy(); }
    expect(await recoverDocumentGeneration(f.ctx, { idempotencyKey: f.command.idempotencyKey }, { db, env })).toEqual(complete); expect(await money(f.organizationId)).toEqual(originalMoney);
  });
  it("recovers the first encrypted PDF after a lost object acknowledgement without calling the provider again or rewriting history", async () => {
    const f = await fixture(), receipt = await admitDocumentGeneration(f.ctx, f.command, { db, env }), renderer = new DocumentPdfRenderer(), render = vi.fn(renderer.render.bind(renderer)); let lost = true;
    const objects = store(async (url, init) => { const response = await fetch(url, init); if (init?.method === "PUT" && lost) { lost = false; throw Error("Lost generated PDF object acknowledgement"); } return response; });
    await expect(publishDocumentGeneration(f.ctx, { instanceId: receipt.id }, { db, env, objects, pdf: { render } })).rejects.toThrow("document_storage_unavailable");
    const snapshot = () => withTenant(db, f.organizationId, tx => tx.$queryRaw`SELECT a.id::text,a.xmin::text,md5(to_jsonb(a)::text) AS body FROM document_admission a WHERE document_id=${receipt.documentId}::uuid`), original = await snapshot();
    expect(render).toHaveBeenCalledTimes(1); const forbidden = { render: vi.fn(() => Promise.reject(Error("A retained PDF must never be rerendered"))) }, completed = await publishDocumentGeneration(f.ctx, { instanceId: receipt.id }, { db, env, objects, pdf: forbidden });
    expect(completed.state).toBe("COMPLETE"); expect(forbidden.render).not.toHaveBeenCalled(); expect(await snapshot()).toEqual(original);
    const before = puts; expect(await publishDocumentGeneration(f.ctx, { instanceId: receipt.id }, { db, env, objects, pdf: forbidden })).toEqual(completed); expect(puts).toBe(before); expect(await withTenant(db, f.organizationId, tx => tx.documentVersion.count({ where: { documentId: receipt.documentId } }))).toBe(1);
  });
  it("denies PDF admission and object I/O after actual authority is revoked while the provider renders", async () => {
    const f = await fixture(), receipt = await admitDocumentGeneration(f.ctx, f.command, { db, env }), renderer = new DocumentPdfRenderer(), before = puts;
    const pdf = { async render(input: Parameters<DocumentPdfRenderer["render"]>[0]) { const bytes = await renderer.render(input); await withTenant(db, f.organizationId, tx => tx.roleAssignment.update({ where: { id: f.assignment.id }, data: { validTo: new Date("2020-01-02") } })); return bytes; } };
    await expect(publishDocumentGeneration(f.ctx, { instanceId: receipt.id }, { db, env, objects: store(), pdf })).rejects.toThrow("document_unavailable"); expect(puts).toBe(before);
    expect(await withTenant(db, f.organizationId, tx => tx.documentAdmission.count({ where: { documentId: receipt.documentId } }))).toBe(0); expect(await withTenant(db, f.organizationId, tx => tx.documentVersion.count({ where: { documentId: receipt.documentId } }))).toBe(0);
  });
  it("rolls back the instance, root, history and outbox when actual authority is revoked after its final admission audit", async () => {
    const f = await fixture(true), originalMoney = await money(f.organizationId), write = auditWriter.writeAuditEvent; let revoked = false;
    const spy = vi.spyOn(auditWriter, "writeAuditEvent").mockImplementation(async (tx, event) => {
      const result = await write(tx, event);
      if (!revoked && event.action === "documents.instance_created") {
        revoked = true; await withTenant(db, f.organizationId, other => other.roleAssignment.update({ where: { id: f.assignment.id }, data: { validTo: new Date("2020-01-02") } }));
      }
      return result;
    });
    try { await expect(admitDocumentGeneration(f.ctx, f.command, { db, env })).rejects.toThrow("document_unavailable"); } finally { spy.mockRestore(); }
    expect(revoked).toBe(true); expect(await withTenant(db, f.organizationId, tx => tx.document.count())).toBe(2);
    expect(await withTenant(db, f.organizationId, tx => tx.documentInstance.count())).toBe(0); expect(await withTenant(db, f.organizationId, tx => tx.outboxEvent.count())).toBe(0);
    expect(await withTenant(db, f.organizationId, tx => tx.auditLog.count({ where: { action: "documents.instance_created" } }))).toBe(0); expect(await money(f.organizationId)).toEqual(originalMoney);
  });
  it("requires both current and held original-template export authority when recovering a pending native instance", async () => {
    const f = await fixture(); await admitDocumentGeneration(f.ctx, f.command, { db, env });
    const held = { ...f.ctx, authContext: { ...f.ctx.authContext, permissions: new Set([...f.ctx.authContext.permissions].filter(key => key !== "document_template:export")) } };
    await expect(recoverDocumentGeneration(held, { idempotencyKey: f.command.idempotencyKey }, { db, env })).rejects.toThrow("document_unavailable");
    await withTenant(db, f.organizationId, async tx => { const permission = await tx.permission.findFirstOrThrow({ where: { organizationId: f.organizationId, key: "document_template:export" } }); await tx.rolePermission.deleteMany({ where: { organizationId: f.organizationId, roleId: f.assignment.roleId, permissionId: permission.id } }); });
    await expect(recoverDocumentGeneration(f.ctx, { idempotencyKey: f.command.idempotencyKey }, { db, env })).rejects.toThrow("document_unavailable"); expect(await withTenant(db, f.organizationId, tx => tx.documentInstance.count())).toBe(1);
  });
  it("isolates actual actor and tenant nonce ownership without disclosing another tenant's recorded work", async () => {
    const f = await fixture(), foreign = await fixture(); await admitDocumentGeneration(f.ctx, f.command, { db, env });
    const account = await withTenant(db, f.organizationId, async tx => { const person = await tx.person.create({ data: { organizationId: f.organizationId, displayName: "Different actual account" } }); return tx.userAccount.create({ data: { organizationId: f.organizationId, personId: person.id } }); }), other = { organizationId: f.organizationId, actorId: account.id, authContext: await authContextForAccount(f.organizationId, account.id, { db }) };
    await expect(recoverDocumentGeneration(other, { idempotencyKey: f.command.idempotencyKey }, { db, env })).rejects.toThrow("document_unavailable");
    expect(await recoverDocumentGeneration(foreign.ctx, { idempotencyKey: f.command.idempotencyKey }, { db, env })).toMatchObject({ recorded: false, id: null });
    await expect(admitDocumentGeneration(foreign.ctx, f.command, { db, env })).rejects.toThrow("document_unavailable"); expect(await withTenant(db, foreign.organizationId, tx => tx.documentInstance.count())).toBe(0);
  });
  it("captures the original command before a caller can mutate its source, title or native language selection", async () => {
    const f = await fixture(), mutable = structuredClone(f.command), pending = admitDocumentGeneration(f.ctx, mutable, { db, env });
    mutable.title = "Later caller mutation"; mutable.source.id = randomUUID(); mutable.variantVersionIds.reverse(); mutable.templateVersionId = randomUUID();
    const receipt = await pending, row = await withTenant(db, f.organizationId, tx => tx.documentInstance.findUniqueOrThrow({ where: { id: receipt.id } })), snapshot = documentGenerationSnapshotSchema.parse(row.sourceSnapshot);
    expect(snapshot.command.title).toBe(f.command.title); expect(snapshot.command.source).toEqual(f.command.source); expect(snapshot.command.templateVersionId).toBe(f.command.templateVersionId); expect(receipt.state).toBe("PENDING");
  });
  it("commits the authenticated original, actual instance and reference-only outbox before PDF or object I/O", async () => {
    const f = await fixture(), before = puts, receipt = await admitDocumentGeneration(f.ctx, f.command, { db, env }), row = await withTenant(db, f.organizationId, tx => tx.documentInstance.findUniqueOrThrow({ where: { id: receipt.id } })), snapshot = documentGenerationSnapshotSchema.parse(row.sourceSnapshot), input = openDocumentGenerationInput(snapshot.identity, Buffer.from(snapshot.payloadCipher, "base64"), env);
    expect(receipt.state).toBe("PENDING"); expect(input.source.title).toBe("Convention Actual original generated villa"); expect(JSON.stringify(snapshot)).not.toContain(f.marker); expect(puts).toBe(before); expect(await recoverDocumentGeneration(f.ctx, { idempotencyKey: f.command.idempotencyKey }, { db, env })).toEqual(receipt);
    const events = await withTenant(db, f.organizationId, tx => tx.outboxEvent.findMany()); expect(events).toHaveLength(1); expect(events[0]).toMatchObject({ type: documentGenerationRequested, payload: { instanceId: row.id }, idempotencyKey: documentGenerationOutboxKey(f.ctx.actorId, f.command.idempotencyKey) });
    expect(await withTenant(db, f.organizationId, tx => tx.documentVersion.count())).toBe(2); expect(JSON.stringify(await withTenant(db, f.organizationId, tx => tx.auditLog.findMany({ where: { resourceType: "document" } })))).not.toContain(f.marker);
  });
  it("serializes concurrent original nonces into one immutable native instance and one outbox reference", async () => {
    const f = await fixture(), receipts = await Promise.all([1, 2, 3].map(() => admitDocumentGeneration(f.ctx, f.command, { db, env })));
    expect(receipts[1]).toEqual(receipts[0]); expect(receipts[2]).toEqual(receipts[0]); expect(await withTenant(db, f.organizationId, tx => tx.documentInstance.count())).toBe(1); expect(await withTenant(db, f.organizationId, tx => tx.outboxEvent.count())).toBe(1);
    const snapshot = () => withTenant(db, f.organizationId, tx => tx.$queryRaw`SELECT id::text,xmin::text,md5(to_jsonb(i)::text) AS body FROM document_instance i WHERE id=${receipts[0].id}::uuid`), original = await snapshot(); await admitDocumentGeneration(f.ctx, f.command, { db, env }); expect(await snapshot()).toEqual(original);
    await expect(admitDocumentGeneration(f.ctx, { ...f.command, title: "Different original intent" }, { db, env })).rejects.toThrow("document_source_changed");
  });
  it("retains exact original financial Money and every original financial row and tuple version", async () => {
    const f = await fixture(true), before = await money(f.organizationId), receipt = await admitDocumentGeneration(f.ctx, f.command, { db, env }), row = await withTenant(db, f.organizationId, tx => tx.documentInstance.findUniqueOrThrow({ where: { id: receipt.id } })), snapshot = documentGenerationSnapshotSchema.parse(row.sourceSnapshot), input = openDocumentGenerationInput(snapshot.identity, Buffer.from(snapshot.payloadCipher, "base64"), env);
    expect(input.source.blocks[0].text).toBe(f.marker + " " + formatCurrency("fr", Money.of("9007199254740993.07", "MAD"))); expect(input.source.privacy).toEqual(["financial"]); expect(await money(f.organizationId)).toEqual(before);
    await expect(admitDocumentGeneration(f.ctx, { ...f.command, values: { transaction_amount: "0.00" } }, { db, env })).rejects.toThrow(); expect(await money(f.organizationId)).toEqual(before);
  });
  it("reports a changed native source without repricing or replacing the original encrypted intent", async () => {
    const f = await fixture(), receipt = await admitDocumentGeneration(f.ctx, f.command, { db, env }), before = await withTenant(db, f.organizationId, tx => tx.documentInstance.findUniqueOrThrow({ where: { id: receipt.id } }));
    await withTenant(db, f.organizationId, tx => tx.property.update({ where: { id: f.property.id }, data: { name: "Actual later property name" } }));
    expect(await recoverDocumentGeneration(f.ctx, { idempotencyKey: f.command.idempotencyKey }, { db, env })).toMatchObject({ id: receipt.id, state: "SOURCE_CHANGED", versionId: null }); expect((await withTenant(db, f.organizationId, tx => tx.documentInstance.findUniqueOrThrow({ where: { id: receipt.id } })))).toEqual(before);
  });
  it("prevents a pending generation nonce from being claimed or falsely dismissed by the ordinary upload protocol", async () => {
    const f = await fixture(), receipt = await admitDocumentGeneration(f.ctx, f.command, { db, env }), original = f.templates[0].command, draft = { documentId: original.documentId, source: original.source, typeKey: original.typeKey, title: original.title,
      supersedesId: original.supersedesId, effectiveFrom: original.effectiveFrom, definition: { ...original.definition, templateKey: "independent_original" } }, reviewed = await reviewDocumentTemplate(f.ctx, draft, { db });
    await expect(admitDocumentTemplate(f.ctx, { ...draft, idempotencyKey: f.command.idempotencyKey, reviewFingerprint: reviewed.reviewFingerprint, reason: original.reason }, { db, env })).rejects.toThrow("document_source_changed");
    await expect(recoverDocumentUpload(f.ctx, { idempotencyKey: f.command.idempotencyKey }, { db })).rejects.toThrow("document_unavailable");
    await expect(admitDocumentGeneration(f.ctx, { ...f.command, idempotencyKey: original.idempotencyKey }, { db, env })).rejects.toThrow("document_source_changed");
    expect(await recoverDocumentGeneration(f.ctx, { idempotencyKey: f.command.idempotencyKey }, { db, env })).toEqual(receipt); expect(await withTenant(db, f.organizationId, tx => tx.document.count())).toBe(3);
  });
});

async function retentionForGenerated(f:Awaited<ReturnType<typeof fixture>>){
 await withTenant(db,f.organizationId,tx=>new ConfigRuleRepository(tx,f.organizationId).createVersion({key:"documents.retention",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:f.account.id,reason:"Explicit generated original retention policy",value:{source:"NATIVE_DOCUMENT_VERSIONS",artifact_inheritance:"ORIGINAL_SIGNED_VERSION",archive_tagging:"ALLOW",type_keys:["generated_agreement"],change_admission:{window_seconds:3600,max_requests:100},tags:[{key:"hold",labels:{en:"Retain original",fr:"Conserver l’original",ar:"الاحتفاظ بالأصل"},blocks_disposition:true,policy_references:["Entered original version policy reference"]}]}}));
}
describe("native document retention inheritance",()=>{
 it("inherits one original-version hold through both actual signed PDFs without editing their system-owned rows",async()=>{
  const f=await signedArchiveFixture();await executeSignedArchiveReference(f.archiveReference,f.deps);await retentionForGenerated(f);
  await withTenant(db,f.organizationId,async tx=>{const permission=await tx.permission.findFirstOrThrow({where:{organizationId:f.organizationId,key:"document_instance:edit"}});await tx.rolePermission.create({data:{organizationId:f.organizationId,roleId:f.assignment.roleId,permissionId:permission.id}});});
  const ctx={...f.ctx,authContext:{...await authContextForAccount(f.organizationId,f.ctx.actorId,{db}),personId:f.person.id}},before=await money(f.organizationId),original=await lineage(f.organizationId,f.complete.documentId),draft={versionId:f.complete.versionId,previousRevisionId:null,tagKeys:["hold"]},review=await reviewDocumentRetention(ctx,draft,f.deps),saved=await admitDocumentRetention(ctx,{...draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Retain the actual signed original governance context"},f.deps);
  const archive=(await withTenant(db,f.organizationId,tx=>new SignedSignatureRepository(tx,f.organizationId).signedArchive(f.archive.id)))!;
  for(const asset of archive.artifacts){const versionId=asset.admission.version!.id,history=await readDocumentRetention(ctx,{versionId},f.deps),hook=await readDocumentRetentionPolicyContext(ctx,{versionId},f.deps);expect(history.versionId).toBe(versionId);expect(history.governedVersion.id).toBe(f.complete.versionId);expect(history.current).toEqual(saved.revision);expect(history.canEdit).toBe(false);expect(hook).toMatchObject({governedVersionId:f.complete.versionId,revisionId:saved.revision.id,blocksDisposition:true});await expect(reviewDocumentRetention(ctx,{versionId,previousRevisionId:saved.revision.id,tagKeys:[]},f.deps)).rejects.toThrow("document_unavailable");expect(await withTenant(db,f.organizationId,tx=>tx.documentRetentionRevision.count({where:{versionId}}))).toBe(0);}
  expect(await money(f.organizationId)).toEqual(before);expect(await lineage(f.organizationId,f.complete.documentId)).toEqual(original);expect(await withTenant(db,f.organizationId,tx=>tx.documentRetentionRevision.count())).toBe(1);
  await withTenant(db,f.organizationId,async tx=>{const permission=await tx.permission.findFirstOrThrow({where:{organizationId:f.organizationId,key:"owner:view"}});await tx.rolePermission.deleteMany({where:{organizationId:f.organizationId,roleId:f.assignment.roleId,permissionId:permission.id}});});
  for(const asset of archive.artifacts)await expect(readDocumentRetentionPolicyContext(ctx,{versionId:asset.admission.version!.id},f.deps)).rejects.toThrow("document_unavailable");
 });
 it("requires independent current and held template authority when tagging an authored original",async()=>{
  const f=await fixture(false,"fr",true);await retentionForGenerated(f);const draft={versionId:f.templates[0].versionId,previousRevisionId:null,tagKeys:["hold"]},before=await money(f.organizationId);
  const held={...f.ctx,authContext:{...f.ctx.authContext,permissions:new Set([...f.ctx.authContext.permissions].filter(k=>k!=="document_template:edit")),assignments:f.ctx.authContext.assignments?.map(a=>({...a,permissions:new Set([...a.permissions].filter(k=>k!=="document_template:edit"))}))}};
  await expect(reviewDocumentRetention(held,draft,{db,env})).rejects.toThrow("document_unavailable");const review=await reviewDocumentRetention(f.ctx,draft,{db,env});await admitDocumentRetention(f.ctx,{...draft,idempotencyKey:randomUUID(),reviewFingerprint:review.reviewFingerprint,reason:"Retain the actual authored template policy context"},{db,env});
  await withTenant(db,f.organizationId,async tx=>{const permission=await tx.permission.findFirstOrThrow({where:{organizationId:f.organizationId,key:"document_template:view"}});await tx.rolePermission.deleteMany({where:{organizationId:f.organizationId,roleId:f.assignment.roleId,permissionId:permission.id}});});
  expect((await authContextForAccount(f.organizationId,f.ctx.actorId,{db})).permissions.has("document:view")).toBe(true);await expect(readDocumentRetention(f.ctx,{versionId:draft.versionId},{db,env})).rejects.toThrow("document_unavailable");expect(await money(f.organizationId)).toEqual(before);
 });
});

describe("native document search original authority",()=>{
 it("searches both actual signed artifacts through their original financial, template and counterparty checks",async()=>{
  const f=await signedArchiveFixture();await executeSignedArchiveReference(f.archiveReference,f.deps);const archive=(await withTenant(db,f.organizationId,tx=>new SignedSignatureRepository(tx,f.organizationId).signedArchive(f.archive.id)))!,before=await money(f.organizationId);
  for(const artifact of archive.artifacts){const query=artifact.admission.fileName,input={query,kind:"FILE",versionSelection:"ALL",includeArchived:false},result=await searchDocuments(f.ctx,input,f.deps);expect(result.items.some(item=>item.version.id===artifact.admission.version!.id&&item.document.signedArtifact?.originalVersionId===f.complete.versionId)).toBe(true);}
  await withTenant(db,f.organizationId,async tx=>{const permission=await tx.permission.findFirstOrThrow({where:{organizationId:f.organizationId,key:"owner:view"}});await tx.rolePermission.deleteMany({where:{organizationId:f.organizationId,roleId:f.assignment.roleId,permissionId:permission.id}});});
  for(const artifact of archive.artifacts){const result=await searchDocuments(f.ctx,{query:artifact.admission.fileName,kind:"FILE",versionSelection:"ALL",includeArchived:false},f.deps);expect(result.items).toEqual([]);expect(result.next).toBeNull();}expect(await money(f.organizationId)).toEqual(before);
 });
 it("keeps language-variant template metadata behind independent held and current template view grants",async()=>{
  const f=await fixture(false,"fr",true),input={query:"Original",kind:"TEMPLATE",versionSelection:"ALL",includeArchived:false},found=await searchDocuments(f.ctx,input,{db,env});expect(found.items.map(item=>item.version.id).sort()).toEqual(f.templates.map(t=>t.versionId).sort());
  const held={...f.ctx,authContext:{...f.ctx.authContext,permissions:new Set([...f.ctx.authContext.permissions].filter(k=>k!=="document_template:view")),assignments:f.ctx.authContext.assignments?.map(a=>({...a,permissions:new Set([...a.permissions].filter(k=>k!=="document_template:view"))}))}};expect((await searchDocuments(held,input,{db,env})).items).toEqual([]);
  await withTenant(db,f.organizationId,async tx=>{const permission=await tx.permission.findFirstOrThrow({where:{organizationId:f.organizationId,key:"document_template:view"}});await tx.rolePermission.deleteMany({where:{organizationId:f.organizationId,roleId:f.assignment.roleId,permissionId:permission.id}});});expect((await searchDocuments(f.ctx,input,{db,env})).items).toEqual([]);
 });
});
