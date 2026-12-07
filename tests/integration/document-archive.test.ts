import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { PrismaClient, type Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withTenant } from "@/platform/db/tenant";
import { authContextForAccount } from "@/platform/authz/account-context";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { ensureStandardIdentitySetup } from "@/modules/identity/application/identity-service";
import { DocumentObjectStore } from "@/modules/documents/infrastructure/document-object-store";
import { DocumentRepository } from "@/modules/documents/infrastructure/document-repository";
import { documentArchivePolicyKey, documentCategories } from "@/modules/documents/domain/document-policy";
import { createSupplier, setSupplierArchived } from "@/modules/finance/application/supplier-service";
import { DocumentTemplateSourceRepository } from "@/modules/documents/infrastructure/document-template-source-repository";
import { reviewDocumentTemplate, admitDocumentTemplate } from "@/modules/documents/application/document-template-authoring";
import { reviewDocumentGeneration } from "@/modules/documents/application/document-generation-review";
import { admitDocumentGeneration } from "@/modules/documents/application/document-generation-admission";
import { publishDocumentGeneration } from "@/modules/documents/application/document-generation-publication";
import { documentTemplateMediaType } from "@/modules/documents/domain/document-template-format";
import { documentPdfPageCount } from "@/modules/documents/infrastructure/document-pdf-metadata";
import { reviewDocumentUpload, admitDocumentUpload, recoverDocumentUpload, uploadDocumentBytes, readDocumentHistory, downloadDocumentVersion,uploadDocumentPart,completeDocumentParts } from "@/modules/documents/application/document-archive";
import { readOwnerPortalDocuments } from "@/modules/documents/application/owner-portal-document-access";
import * as auditWriter from "@/platform/audit/audit-writer";
import { provisionIntegrationRole } from "./support/database-role";
import { FinanceRepository } from "@/modules/finance/infrastructure/finance-repository";
import { Money } from "@/platform/money/money";
import { listAuditHistory, exportAuditHistoryCsv } from "@/modules/audit/application/audit-service";
import { readDocumentSources, readDocumentSourceWorkspace } from "@/modules/documents/application/document-workspace";
import { documentUploadChunkBytes } from "@/modules/documents/domain/document-upload-parts";
import {documentEffectiveHistoryFormat} from "@/modules/documents/domain/document-effective-version";
import {documentHistorySchema,documentEffectiveHistorySchema} from "@/modules/documents/domain/document-read-model";
import { R2StorageProvider } from "@/platform/providers/real";

let admin: PrismaClient, db: PrismaClient, server: Server, storageUrl: string;
const objects = new Map<string, Buffer>(), encryption = { NODE_ENV: "test" as const, ENCRYPTION_KEYS: "documents-native:" + randomBytes(32).toString("base64") };
const content = (title = "Original owner agreement") => Buffer.from("%PDF-1.7\n" + title + "\n%%EOF\n");
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const inputJson=(value:Prisma.JsonValue):Prisma.InputJsonValue=>{if(value===null)throw Error("Original non-null JSON provenance required");return value;};
const objectStore = (transport: typeof fetch = fetch) => new DocumentObjectStore({ createSignedUploadUrl: ({ key }) => Promise.resolve({ url: storageUrl + "/" + key }),
  createSignedDownloadUrl: ({ key }) => Promise.resolve({ url: storageUrl + "/" + key }) }, transport, encryption);
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL; if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) throw Error("Owned local PostgreSQL required");
  admin = new PrismaClient({ datasourceUrl: url }); await provisionIntegrationRole(admin, "alvillas_ops_tests");
  const scoped = new URL(url); scoped.username = scoped.password = "alvillas_ops_tests"; db = new PrismaClient({ datasourceUrl: scoped.toString() });
  server = createServer((request, response) => { void (async () => {
    const key = request.url!;
    if (request.method === "PUT") { if (request.headers["if-none-match"] !== "*") { response.writeHead(400).end(); return; }
      const chunks: Buffer[] = []; for await (const chunk of request as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk));
      if (objects.has(key)) response.writeHead(412).end(); else { objects.set(key, Buffer.concat(chunks)); response.writeHead(200).end(); } return; }
    const value = objects.get(key); if (value) response.writeHead(200, { "content-length": value.length }).end(value); else response.writeHead(404).end();
  })().catch(() => response.destroy()); });
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve)); const address = server.address(); if (!address || typeof address === "string") throw Error("Owned object transport required"); storageUrl = "http://127.0.0.1:" + address.port;
});
afterAll(async () => { vi.restoreAllMocks(); await db?.$disconnect(); await admin?.$disconnect(); if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } });

const policy = (privacy = ["operational"]) => ({ source: "NATIVE_DOCUMENT_ARCHIVE", encryption: "APP_MANAGED_AEAD", history: "APPEND_ONLY", downloads: "AUTHORIZED_SERVER_PROXY",
  types: [{ key: "agreement", labels: { en: "Agreement", fr: "Convention", ar: "اتفاقية" }, sources: ["PROPERTY", "ORGANIZATION"], privacy, content_types: ["application/pdf"], max_bytes: 1048576 }],
  upload_admission: { window_seconds: 3600, max_requests: 200 }, storage_url_seconds: 30 });
async function fixture() {
  const org = randomUUID(); await admin.organization.create({ data: { id: org, name: "Dedicated versioned archive acceptance", baseCurrency: "MAD" } }); await ensureStandardIdentitySetup(org, { db });
  const source = await withTenant(db, org, async tx => {
    const property = await tx.property.create({ data: { organizationId: org, name: "Dedicated agreement villa", addressLine1: "Owned acceptance", city: "Marrakech", propertyType: "VILLA", bedrooms: 1, bathrooms: 1, maxGuests: 2, amenities: [], photoUrls: [] } });
    await new ConfigRuleRepository(tx, org).createVersion({ key: documentArchivePolicyKey, scopeType: "organization", value: policy(), effectiveFrom: new Date("2020-01-01"), reason: "Explicit document classification and upload policy" }); return { org, property };
  }); return source;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function actor(f: Fixture, keys = ["document:view","document:create","document:export","document_template:view","document_template:create","document_template:export","property:view","property:export","organization:view","organization:export","property_finance:view","property_finance:export"], propertyOnly = false, cap?: string) {
  const identity = await withTenant(db, f.org, async tx => {
    const person = await tx.person.create({ data: { organizationId: f.org, displayName: "Dedicated archive actor" } }), account = await tx.userAccount.create({ data: { organizationId: f.org, personId: person.id } }), role = await tx.role.create({ data: { organizationId: f.org, key: "archive_" + randomUUID(), name: "Explicit document grants" } });
    const permissions = await tx.permission.findMany({ where: { organizationId: f.org, key: { in: keys } } }); expect(permissions).toHaveLength(keys.length);
    await tx.rolePermission.createMany({ data: permissions.map(permission => ({ organizationId: f.org, roleId: role.id, permissionId: permission.id })) });
    const assignment = await tx.roleAssignment.create({ data: { organizationId: f.org, userAccountId: account.id, personId: person.id, roleId: role.id, scopeType: propertyOnly ? "property" : "organization", scopeId: propertyOnly ? f.property.id : null, validFrom: new Date("2020-01-01"), ...(cap ? { conditions: { maxAmount: cap } } : {}) } });
    return { account, person, assignment, role };
  }); return { organizationId: f.org, actorId: identity.account.id, personId: identity.person.id, authContext: { ...await authContextForAccount(f.org,identity.account.id,{db}), personId: identity.person.id }, ...identity };
}
type Actor = Awaited<ReturnType<typeof actor>>;
const input = (f: Fixture, bytes = content(), overrides = {}) => ({ documentId: null, source: { kind: "PROPERTY", id: f.property.id }, typeKey: "agreement", kind: "FILE", locale: "fr", title: "Convention propriétaire", fileName: "اتفاقية-original.pdf",
  contentType: "application/pdf", fileSize: bytes.length, sha256: hash(bytes), supersedesId: null, effectiveFrom: null, templateKey: null, ...overrides });
async function admit(f: Fixture, ctx: Actor, bytes = content(), overrides = {}, nonce = randomUUID()) {
  const metadata = input(f,bytes,overrides), reviewed = await reviewDocumentUpload(ctx,metadata,{db}), command = { ...metadata, idempotencyKey: nonce, reviewFingerprint: reviewed.reviewFingerprint, reason: "Retain the exact original document and provenance" };
  return { admission: await admitDocumentUpload(ctx,command,{db}), command };
}
async function uploaded(f: Fixture, ctx: Actor, bytes = content(), overrides = {}) { const prepared = await admit(f,ctx,bytes,overrides), completed = await uploadDocumentBytes(ctx,{admissionId:prepared.admission.id},bytes,{db,objects:objectStore()}); if (!completed.version) throw Error("Completed archive version required"); return { ...prepared, ...completed, version: completed.version }; }
const revoke = (f: Fixture, ctx: Actor) => withTenant(db,f.org,tx => tx.roleAssignment.update({ where: { id: ctx.assignment.id }, data: { validTo: new Date("2020-01-02") } }));

async function portalAccounts(f: Fixture) {
  const people = await withTenant(db, f.org, async tx => {
    const owner = await tx.owner.create({ data: { organizationId: f.org, displayName: "Document owner" } });
    await tx.propertyOwner.create({ data: { organizationId: f.org, propertyId: f.property.id, ownerId: owner.id, shareBps: 10000, isPrimary: true } });
    const delegateEmail = randomUUID() + "@example.test";
    const representative = await tx.ownerRepresentative.create({ data: { organizationId: f.org, ownerId: owner.id,
      displayName: "Document representative", email: delegateEmail } });
    const accounts = [];
    for (const roleKey of ["owner", "owner_representative", "legacy_owner"]) {
      const delegated = roleKey === "owner_representative";
      const role = roleKey === "legacy_owner" ? null : await tx.role.findFirstOrThrow({ where: { organizationId: f.org, key: roleKey } });
      const person = await tx.person.create({ data: { organizationId: f.org, displayName: roleKey } });
      const account = await tx.userAccount.create({ data: { organizationId: f.org, personId: person.id, status: "ACTIVE",
        email: delegated ? delegateEmail : randomUUID() + "@example.test" } });
      const assignment = role ? await tx.roleAssignment.create({ data: { organizationId: f.org, userAccountId: account.id,
        personId: person.id, roleId: role.id, scopeType: "owner", scopeId: owner.id, validFrom: new Date("2020-01-01") } }) : null;
      await tx.ownerPortalAccess.create({ data: { organizationId: f.org, userAccountId: account.id, ownerId: owner.id,
        roleAssignmentId: assignment?.id ?? null, representativeId: delegated ? representative.id : null } });
      accounts.push({ actorId: account.id, assignment, person });
    }
    return accounts;
  });
  return Promise.all(people.map(async account => ({ ...account, organizationId: f.org,
    authContext: await authContextForAccount(f.org, account.actorId, { db }) })));
}
async function multipart(f:Fixture,ctx:Actor,bytes=Buffer.alloc(documentUploadChunkBytes+17,65),budget=200,source={kind:"PROPERTY",id:f.property.id}){
  const configured=policy(["financial"]);await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:documentArchivePolicyKey,scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:ctx.actorId,
    value:{...configured,upload_transport:{window_seconds:3600,max_requests:budget},types:[{...configured.types[0],sources:["PROPERTY","FINANCIAL_TRANSACTION"],content_types:["text/plain"],max_bytes:6*1024*1024}]},reason:"Explicit bounded financial document transport policy"}));
  const parts={schemaVersion:1 as const,chunkBytes:documentUploadChunkBytes,hashes:Array.from({length:Math.ceil(bytes.length/documentUploadChunkBytes)},(_,index)=>hash(bytes.subarray(index*documentUploadChunkBytes,(index+1)*documentUploadChunkBytes)))};
  return{...await admit(f,ctx,bytes,{source,parts,fileName:"original-financial-evidence.txt",contentType:"text/plain"}),parts,bytes};
}

describe("native private document archive", () => {
  it("shares only the explicitly published effective archive version with current owners and permitted delegates", async () => {
    const f = await fixture(), publisher = await actor(f), [owner, representative, legacy] = await portalAccounts(f);
    const privateFile = await uploaded(f, publisher);
    const sharedPolicy = policy();
    await withTenant(db, f.org, tx => new ConfigRuleRepository(tx, f.org).createVersion({
      key: documentArchivePolicyKey, scopeType: "organization", effectiveFrom: new Date("2020-01-01"),
      reason: "Configure explicit sharing for an operational property document",
      value: { ...sharedPolicy, types: [{ ...sharedPolicy.types[0], sources: ["PROPERTY"], owner_portal_visibility: "OWNER_AND_REPRESENTATIVES" }] }
    }));
    const bytes = content("Original operational file shared through the archive");
    const shared = await uploaded(f, publisher, bytes, { ownerPortalAudience: "OWNER_AND_REPRESENTATIVES" });
    const restricted = await uploaded(f, publisher, content("Only the owner can see this file"), { ownerPortalAudience: "OWNER" });
    const propertyId = f.property.id;
    const list = (viewer: typeof owner) => readOwnerPortalDocuments(viewer, { propertyId }, { db });
    const download = (viewer: typeof owner, versionId: string, objects = objectStore()) =>
      downloadDocumentVersion(viewer, { ownerPortalPropertyId: propertyId, versionId }, { db, objects });

    expect(owner.authContext.permissions.has("document:view")).toBe(false);
    expect((await list(owner)).items.map(file => file.versionId)).toEqual([restricted.version.id, shared.version.id]);
    expect((await list(representative)).items.map(file => file.versionId)).toEqual([shared.version.id]);
    expect((await download(owner, shared.version.id)).bytes).toEqual(bytes);
    expect((await download(representative, shared.version.id)).bytes).toEqual(bytes);
    await expect(download(owner, privateFile.version.id)).rejects.toThrow("document_unavailable");
    await expect(download(representative, restricted.version.id)).rejects.toThrow("document_unavailable");
    await expect(downloadDocumentVersion(owner, { versionId: shared.version.id }, { db })).rejects.toThrow("document_unavailable");
    await expect(readOwnerPortalDocuments(owner, { propertyId: randomUUID() }, { db })).rejects.toThrow("document_unavailable");
    const outsider = await fixture(), [foreign] = await portalAccounts(outsider);
    await expect(download(foreign, shared.version.id)).rejects.toThrow("document_unavailable");

    const audit = await withTenant(db, f.org, tx => tx.auditLog.findMany({ where: { propertyScopeId: propertyId,
      action: { in: ["documents.owner_portal_read", "documents.version_downloaded"] } } }));
    expect(audit.map(row => row.action).sort()).toEqual([
      "documents.owner_portal_read", "documents.owner_portal_read", "documents.version_downloaded", "documents.version_downloaded"
    ]);
    expect(legacy.authContext.permissions.has("owner_portal_property:view")).toBe(false);
    expect((await list(legacy)).items.map(file => file.versionId)).toEqual([restricted.version.id, shared.version.id]);
    expect((await download(legacy, shared.version.id)).bytes).toEqual(bytes);
    await expect(download(legacy, privateFile.version.id)).rejects.toThrow("document_unavailable");
    await withTenant(db, f.org, tx => tx.ownerPortalAccess.updateMany({
      where: { userAccountId: legacy.actorId }, data: { archivedAt: new Date() }
    }));
    await expect(download(legacy, shared.version.id)).rejects.toThrow("document_unavailable");
    await expect(list(legacy)).rejects.toThrow("document_unavailable");
    const future = await uploaded(f, publisher, content("Private future version"), { documentId: shared.documentId,
      supersedesId: shared.version.id, effectiveFrom: "2099-01-01T00:00:00Z" });
    expect((await list(representative)).items.map(file => file.versionId)).toEqual([shared.version.id]);
    await expect(download(owner, future.version.id)).rejects.toThrow("document_unavailable");

    let reads = 0;
    const revokeDuringRead = objectStore(async (request, options) => {
      reads++;
      const response = await fetch(request, options);
      await withTenant(db, f.org, tx => tx.ownerPortalAccess.updateMany({
        where: { userAccountId: representative.actorId }, data: { archivedAt: new Date() }
      }));
      return response;
    });
    await expect(download(representative, shared.version.id, revokeDuringRead)).rejects.toThrow("document_unavailable");
    expect(reads).toBe(1);
    await expect(list(representative)).rejects.toThrow("document_unavailable");

    await uploaded(f, publisher, content("Immediate private successor"), { documentId: shared.documentId, supersedesId: future.version.id });
    expect((await list(owner)).items.map(file => file.versionId)).toEqual([restricted.version.id]);
    await expect(download(owner, shared.version.id)).rejects.toThrow("document_unavailable");
  });

  it.each([1, 29, 300])("uses the actual %s second R2 download contract behind current private archive authority", async seconds => {
    const f = await fixture(), ctx = await actor(f);
    await withTenant(db, f.org, async tx => {
      await new ConfigRuleRepository(tx, f.org).createVersion({ key: documentArchivePolicyKey, scopeType: "organization", value: { ...policy(["financial"]), storage_url_seconds: seconds },
        effectiveFrom: new Date("2020-01-01"), reason: "Explicit native short-lived private document download policy" });
      const finance = new FinanceRepository(tx, f.org), bank = await finance.ensureLedgerAccount({ code: "PRIVATE_LINK_BANK", name: "Original custody", accountType: "ASSET_LOCATION", normalSide: "DEBIT" }),
        claim = await finance.ensureLedgerAccount({ code: "PRIVATE_LINK_OWNER", name: "Original ownership", accountType: "CLAIM_OWNERSHIP", normalSide: "CREDIT" }), amount = Money.of("9007199254740993.07", "MAD");
      await finance.createFinancialTransaction({ reference: "PRIVATE_LINK:" + randomUUID(), description: "Actual private-link financial preservation evidence", idempotencyKey: randomUUID(), createdBy: ctx.actorId, occurredAt: await finance.clock(),
        postings: [{ ledgerAccountId: bank.id, side: "DEBIT", amount, bucket: "OWNER_REVENUE", dimensions: { property_id: f.property.id } }, { ledgerAccountId: claim.id, side: "CREDIT", amount, bucket: "OWNER_REVENUE", dimensions: { property_id: f.property.id } }] });
    });
    const original = await uploaded(f, ctx), snapshot = () => withTenant(db, f.org, tx => tx.$queryRaw`SELECT t.id::text,t.xmin::text,md5(to_jsonb(t)::text) AS body FROM financial_transaction t WHERE organization_id=${f.org}::uuid
      UNION ALL SELECT p.id::text,p.xmin::text,md5(to_jsonb(p)::text) FROM posting p WHERE organization_id=${f.org}::uuid ORDER BY id`), before = await snapshot(), signed: URL[] = [],
      storage = new R2StorageProvider({ R2_ACCOUNT_ID: "owned-native-link", R2_ACCESS_KEY_ID: "owned-test-access", R2_SECRET_ACCESS_KEY: "owned-test-signing", R2_BUCKET: "private-documents" }),
      objects = new DocumentObjectStore(storage, (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url); signed.push(url);
        expect(url.hostname).toBe("owned-native-link.r2.cloudflarestorage.com"); expect(url.searchParams.get("X-Amz-Expires")).toBe(String(seconds));
        expect(init?.cache).toBe("no-store"); expect(init?.redirect).toBe("error");
        return fetch(storageUrl + url.pathname.slice("/private-documents".length), init);
      }, encryption), result = await downloadDocumentVersion(ctx, { versionId: original.version.id }, { db, objects });
    expect(result.bytes).toEqual(content()); expect(signed).toHaveLength(1); expect(Object.keys(result).sort()).toEqual(["bytes", "contentType", "fileName"]);
    expect(await snapshot()).toEqual(before);
    const audit = await withTenant(db, f.org, tx => tx.auditLog.findFirstOrThrow({ where: { action: "documents.version_downloaded", resourceId: original.documentId } }));
    expect(audit.after).toEqual({ documentId: original.documentId, versionId: original.version.id }); expect(JSON.stringify(audit)).not.toContain("X-Amz");
    const held = { ...ctx, authContext: { ...ctx.authContext, permissions: new Set([...ctx.authContext.permissions].filter(key => key !== "property_finance:export")) } };
    await expect(downloadDocumentVersion(held, { versionId: original.version.id }, { db, objects })).rejects.toThrow("document_unavailable"); expect(signed).toHaveLength(1);
    const foreign = await fixture(), stranger = await actor(foreign); await expect(downloadDocumentVersion(stranger, { versionId: original.version.id }, { db, objects })).rejects.toThrow("document_unavailable"); expect(signed).toHaveLength(1);
    await revoke(f, ctx); await expect(downloadDocumentVersion(ctx, { versionId: original.version.id }, { db, objects })).rejects.toThrow("document_unavailable"); expect(signed).toHaveLength(1); expect(await snapshot()).toEqual(before);
  });
  it("discards a privately signed object response after source authority is revoked during transport", async () => {
    const f = await fixture(), ctx = await actor(f), original = await uploaded(f, ctx), storage = new R2StorageProvider({ R2_ACCOUNT_ID: "owned-native-revocation", R2_ACCESS_KEY_ID: "owned-test-access", R2_SECRET_ACCESS_KEY: "owned-test-signing", R2_BUCKET: "private-documents" }); let reads = 0;
    const objects = new DocumentObjectStore(storage, async (input, init) => {
      reads++; const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const response = await fetch(storageUrl + url.pathname.slice("/private-documents".length), init); await revoke(f, ctx); return response;
    }, encryption);
    await expect(downloadDocumentVersion(ctx, { versionId: original.version.id }, { db, objects })).rejects.toThrow("document_unavailable"); expect(reads).toBe(1);
    expect(await withTenant(db, f.org, tx => tx.auditLog.count({ where: { action: "documents.version_downloaded", resourceId: original.documentId } }))).toBe(0);
    expect(await withTenant(db, f.org, tx => tx.documentVersion.count({ where: { documentId: original.documentId } }))).toBe(1);
  });
  it("retains the effective original while a future amendment is recorded and preserves the original history protocol",async()=>{
    const f=await fixture(),ctx=await actor(f),original=await uploaded(f,ctx),future=new Date(Date.now()+86400000).toISOString(),before=await withTenant(db,f.org,tx=>tx.$queryRaw`SELECT v.id::text,v.xmin::text,md5(to_jsonb(v)::text) AS body FROM document_version v WHERE id=${original.version.id}::uuid`),amendment=await uploaded(f,ctx,content("Scheduled amendment"),{documentId:original.documentId,supersedesId:original.version.id,effectiveFrom:future});
    const legacy=await readDocumentHistory(ctx,{documentId:original.documentId},{db});expect(documentHistorySchema.parse(legacy)).toEqual(legacy);expect(Object.keys(legacy).sort()).toEqual(["document","next","versions"]);
    const current=documentEffectiveHistorySchema.parse(await readDocumentHistory(ctx,{documentId:original.documentId,format:documentEffectiveHistoryFormat},{db}));expect(current.effectiveVersion?.id).toBe(original.version.id);expect(current.versions[0].effectiveFrom).toBe(future);expect(current.versions[1].supersededById).toBe(amendment.version.id);
    expect(await withTenant(db,f.org,tx=>new DocumentRepository(tx,f.org).effectiveVersion(original.documentId,new Date(new Date(future).getTime()-1)))).toMatchObject({id:original.version.id});expect(await withTenant(db,f.org,tx=>new DocumentRepository(tx,f.org).effectiveVersion(original.documentId,new Date(future)))).toMatchObject({id:amendment.version.id});
    expect(await withTenant(db,f.org,tx=>tx.$queryRaw`SELECT v.id::text,v.xmin::text,md5(to_jsonb(v)::text) AS body FROM document_version v WHERE id=${original.version.id}::uuid`)).toEqual(before);
  });
  it("reports no currently effective version when the first immutable original is scheduled",async()=>{
    const f=await fixture(),ctx=await actor(f),future=new Date(Date.now()+86400000).toISOString(),original=await uploaded(f,ctx,content(),{effectiveFrom:future}),history=documentEffectiveHistorySchema.parse(await readDocumentHistory(ctx,{documentId:original.documentId,format:documentEffectiveHistoryFormat},{db}));expect(history.effectiveVersion).toBeNull();expect(history.versions[0].effectiveFrom).toBe(future);expect((await downloadDocumentVersion(ctx,{versionId:original.version.id},{db,objects:objectStore()})).bytes).toEqual(content());
  });
  it("keeps a later recorded corrective amendment effective without allowing a superseded future amendment to replace it",async()=>{
    const f=await fixture(),ctx=await actor(f),original=await uploaded(f,ctx,content(),{effectiveFrom:"2020-01-01T00:00:00.000Z"}),future=new Date(Date.now()+86400000).toISOString(),scheduled=await uploaded(f,ctx,content("Scheduled original"),{documentId:original.documentId,supersedesId:original.version.id,effectiveFrom:future}),before=await withTenant(db,f.org,tx=>tx.$queryRaw`SELECT v.id::text,v.xmin::text,md5(to_jsonb(v)::text) AS body FROM document_version v WHERE document_id=${original.documentId}::uuid ORDER BY number`),correction=await uploaded(f,ctx,content("Corrective original"),{documentId:original.documentId,supersedesId:scheduled.version.id,effectiveFrom:"2020-02-01T00:00:00.000Z"}),history=documentEffectiveHistorySchema.parse(await readDocumentHistory(ctx,{documentId:original.documentId,format:documentEffectiveHistoryFormat},{db}));
    expect(history.effectiveVersion).toMatchObject({id:correction.version.id,number:3});expect(await withTenant(db,f.org,tx=>new DocumentRepository(tx,f.org).effectiveVersion(original.documentId,new Date(future)))).toMatchObject({id:correction.version.id});expect(await withTenant(db,f.org,tx=>tx.$queryRaw`SELECT v.id::text,v.xmin::text,md5(to_jsonb(v)::text) AS body FROM document_version v WHERE document_id=${original.documentId}::uuid AND number<3 ORDER BY number`)).toEqual(before);
  });
  it("finds the actual effective original beyond a full page of scheduled amendments without losing any immutable version",async()=>{
    const f=await fixture(),ctx=await actor(f),original=await uploaded(f,ctx),future=new Date(Date.now()+86400000).toISOString();let previous=original.version.id;
    for(let number=2;number<=51;number++){const next=await uploaded(f,ctx,content("Scheduled "+number),{documentId:original.documentId,supersedesId:previous,effectiveFrom:future});previous=next.version.id;}
    const first=documentEffectiveHistorySchema.parse(await readDocumentHistory(ctx,{documentId:original.documentId,format:documentEffectiveHistoryFormat},{db}));expect(first.versions).toHaveLength(50);expect(first.versions.some(version=>version.id===original.version.id)).toBe(false);expect(first.effectiveVersion).toMatchObject({id:original.version.id,number:1});expect(first.next).toBe(2);
    const actual=documentEffectiveHistorySchema.parse(await readDocumentHistory(ctx,{documentId:original.documentId,before:first.effectiveVersion!.number+1,format:documentEffectiveHistoryFormat},{db}));expect(actual.versions.map(version=>version.id)).toEqual([original.version.id]);expect(actual.effectiveVersion).toEqual(first.effectiveVersion);expect(await withTenant(db,f.org,tx=>tx.documentVersion.count({where:{documentId:original.documentId}}))).toBe(51);
  });
  it("retains native effective-date equality, the original nonce and recorded bytes when a conflicting date is submitted",async()=>{
    const f=await fixture(),ctx=await actor(f),original=await uploaded(f,ctx),future=new Date(Date.now()+86400000).toISOString(),bytes=content("Dated amendment"),prepared=await admit(f,ctx,bytes,{documentId:original.documentId,supersedesId:original.version.id,effectiveFrom:future});
    await expect(admitDocumentUpload(ctx,{...prepared.command,effectiveFrom:new Date(Date.now()+172800000).toISOString()},{db})).rejects.toThrow("document_source_changed");
    await expect(withTenant(db,f.org,async tx=>{const row=await tx.documentVersion.findUniqueOrThrow({where:{id:original.version.id}}),now=await new DocumentRepository(tx,f.org).clock();return tx.documentVersion.create({data:{...row,id:randomUUID(),number:2,admissionId:prepared.admission.id,supersedesId:original.version.id,title:prepared.command.title,createdAt:now,effectiveFrom:null}});})).rejects.toThrow("document version requires its exact admitted object and linear original history");
    const complete=await uploadDocumentBytes(ctx,{admissionId:prepared.admission.id},bytes,{db,objects:objectStore()});expect(complete.version?.effectiveFrom).toBe(future);expect(await recoverDocumentUpload(ctx,{idempotencyKey:prepared.command.idempotencyKey},{db})).toEqual(complete);expect((await downloadDocumentVersion(ctx,{versionId:complete.version!.id},{db,objects:objectStore()})).bytes).toEqual(bytes);
  });
  it("rechecks actual current and held source authority before exposing effective history metadata",async()=>{
    const f=await fixture(),ctx=await actor(f),original=await uploaded(f,ctx),held={...ctx,authContext:{...ctx.authContext,permissions:new Set([...ctx.authContext.permissions].filter(key=>key!=="document:view"))}};
    await expect(readDocumentHistory(held,{documentId:original.documentId,format:documentEffectiveHistoryFormat},{db})).rejects.toThrow("document_unavailable");const foreign=await fixture(),other=await actor(foreign);await expect(readDocumentHistory(other,{documentId:original.documentId,format:documentEffectiveHistoryFormat},{db})).rejects.toThrow("document_unavailable");
    const write=auditWriter.writeAuditEvent;let revoked=false;const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await write(tx,event);if(!revoked&&event.action==="documents.history_read"){revoked=true;await revoke(f,ctx);}return result;});try{await expect(readDocumentHistory(ctx,{documentId:original.documentId,format:documentEffectiveHistoryFormat},{db})).rejects.toThrow("document_unavailable");}finally{spy.mockRestore();}expect(revoked).toBe(true);expect(await withTenant(db,f.org,tx=>tx.auditLog.count({where:{action:"documents.history_read"}}))).toBe(0);
  });
  it("durably recovers a lost admission response and appends only one encrypted original version", async () => {
    const f = await fixture(), ctx = await actor(f), prepared = await admit(f,ctx);
    expect(await recoverDocumentUpload(ctx,{idempotencyKey:prepared.command.idempotencyKey},{db})).toEqual(prepared.admission);
    expect(await admitDocumentUpload(ctx,prepared.command,{db})).toEqual(prepared.admission);
    expect(await withTenant(db,f.org,tx=>tx.documentVersion.count())).toBe(0);
    const completed = await uploadDocumentBytes(ctx,{admissionId:prepared.admission.id},content(),{db,objects:objectStore()}); expect(completed.complete).toBe(true); expect(completed.version?.number).toBe(1);
    expect(await recoverDocumentUpload(ctx,{idempotencyKey:prepared.command.idempotencyKey},{db})).toEqual(completed);
    expect(await withTenant(db,f.org,tx=>tx.documentAdmission.count())).toBe(1); expect(await withTenant(db,f.org,tx=>tx.documentVersion.count())).toBe(1);
    const history = await readDocumentHistory(ctx,{documentId:completed.documentId},{db}); expect(history.versions).toEqual([completed.version]); expect(history.document.locale).toBe("fr");
    expect((await downloadDocumentVersion(ctx,{versionId:completed.version!.id},{db,objects:objectStore()})).bytes).toEqual(content());
    expect([...objects.values()].some(value=>value.includes(content()))).toBe(false);
    const audits = await withTenant(db,f.org,tx=>tx.auditLog.findMany({where:{resourceType:"document"}})); expect(JSON.stringify(audits)).not.toContain("Convention propriétaire"); expect(JSON.stringify(audits)).not.toContain(prepared.command.reason);
  });
  it("does not retry a lost object acknowledgement and reuses its immutable ciphertext on explicit recovery", async () => {
    const f = await fixture(), ctx = await actor(f), prepared = await admit(f,ctx); let calls = 0;
    const transport: typeof fetch = async (url,init)=>{const response=await fetch(url,init); if(init?.method==="PUT"&&++calls===1)throw Error("lost owned PUT acknowledgement");return response;};
    await expect(uploadDocumentBytes(ctx,{admissionId:prepared.admission.id},content(),{db,objects:objectStore(transport)})).rejects.toThrow("document_storage_unavailable"); expect(calls).toBe(1);
    const retained = [...objects.values()].map(value=>Buffer.from(value)); const completed = await uploadDocumentBytes(ctx,{admissionId:prepared.admission.id},content(),{db,objects:objectStore(transport)});
    expect(calls).toBe(2); expect([...objects.values()]).toEqual(retained); expect(completed.version?.number).toBe(1); expect(await withTenant(db,f.org,tx=>tx.documentVersion.count())).toBe(1);
  });
  it("retains original file bodies and tuple versions when an amendment supersedes version one", async () => {
    const f = await fixture(), ctx = await actor(f), original = await uploaded(f,ctx), retained = await withTenant(db,f.org,tx=>tx.$queryRaw`SELECT to_jsonb(v) AS body,xmin::text FROM document_version v WHERE organization_id=${f.org}::uuid`);
    const amendment = await uploaded(f,ctx,content("Amendment version two"),{documentId:original.documentId,supersedesId:original.version.id,title:"Avenant conservé"}); expect(amendment.version.number).toBe(2);
    expect(await withTenant(db,f.org,tx=>tx.$queryRaw`SELECT to_jsonb(v) AS body,xmin::text FROM document_version v WHERE organization_id=${f.org}::uuid AND id=${original.version.id}::uuid`)).toEqual(retained);
    const history = await readDocumentHistory(ctx,{documentId:original.documentId},{db}); expect(history.versions.map(version=>version.number)).toEqual([2,1]); expect(history.versions[1].supersededById).toBe(amendment.version.id);
    expect((await downloadDocumentVersion(ctx,{versionId:original.version.id},{db,objects:objectStore()})).bytes).toEqual(content()); expect((await downloadDocumentVersion(ctx,{versionId:amendment.version.id},{db,objects:objectStore()})).bytes).toEqual(content("Amendment version two"));
  });
  it("serializes concurrent amendments and preserves the losing admission without a branched history", async () => {
    const f=await fixture(),ctx=await actor(f),original=await uploaded(f,ctx),a=await admit(f,ctx,content("Concurrent A"),{documentId:original.documentId,supersedesId:original.version.id}),b=await admit(f,ctx,content("Concurrent B"),{documentId:original.documentId,supersedesId:original.version.id});
    const results=await Promise.allSettled([uploadDocumentBytes(ctx,{admissionId:a.admission.id},content("Concurrent A"),{db,objects:objectStore()}),uploadDocumentBytes(ctx,{admissionId:b.admission.id},content("Concurrent B"),{db,objects:objectStore()})]);
    expect(results.filter(result=>result.status==="fulfilled")).toHaveLength(1);expect(results.filter(result=>result.status==="rejected")).toHaveLength(1);expect(await withTenant(db,f.org,tx=>tx.documentAdmission.count())).toBe(3);expect(await withTenant(db,f.org,tx=>tx.documentVersion.count())).toBe(2);
    const loser=results[0].status==="rejected"?a:b,recovery=await recoverDocumentUpload(ctx,{idempotencyKey:loser.command.idempotencyKey},{db});
    expect(recovery.recorded).toBe(true);if(!recovery.recorded)throw Error("Original losing admission required");expect(recovery.state).toBe("SUPERSEDED");expect(recovery.complete).toBe(false);expect(recovery.version).toBe(null);
    let transported=false;const transport:typeof fetch=(url,init)=>{transported=true;return fetch(url,init);};
    await expect(uploadDocumentBytes(ctx,{admissionId:loser.admission.id},content(loser===a?"Concurrent A":"Concurrent B"),{db,objects:objectStore(transport)})).rejects.toThrow("document_source_changed");expect(transported).toBe(false);
  });
  it("rejects nonce substitution, another actor's recovery and foreign-tenant document reads",async()=>{
    const f=await fixture(),ctx=await actor(f),original=await uploaded(f,ctx),other=await actor(f),foreign=await fixture(),foreignActor=await actor(foreign);
    await expect(admitDocumentUpload(ctx,{...original.command,reason:"Substituted original document reason"},{db})).rejects.toThrow("document_source_changed");
    await expect(recoverDocumentUpload(other,{idempotencyKey:original.command.idempotencyKey},{db})).rejects.toThrow("document_unavailable");
    await expect(readDocumentHistory(foreignActor,{documentId:original.documentId},{db})).rejects.toThrow("document_unavailable");
    expect(await withTenant(db,foreign.org,tx=>tx.document.findMany())).toEqual([]);expect(await withTenant(db,foreign.org,tx=>tx.documentVersion.findMany())).toEqual([]);
  });
  it("requires independent document grants in addition to operational property access",async()=>{
    const f=await fixture(),ctx=await actor(f),original=await uploaded(f,ctx),operations=await actor(f,["property:view","property:export"]);
    await expect(readDocumentHistory(operations,{documentId:original.documentId},{db})).rejects.toThrow("document_unavailable");
    await expect(reviewDocumentUpload(operations,input(f),{db})).rejects.toThrow("document_unavailable");
  });
  it("rolls version admission back when current authority is revoked after object transport",async()=>{
    const f=await fixture(),ctx=await actor(f),prepared=await admit(f,ctx);let changed=false;
    const transport:typeof fetch=async(url,init)=>{const response=await fetch(url,init);if(!changed&&init?.method==="PUT"){changed=true;await revoke(f,ctx);}return response;};
    await expect(uploadDocumentBytes(ctx,{admissionId:prepared.admission.id},content(),{db,objects:objectStore(transport)})).rejects.toThrow("document_unavailable");
    expect(changed).toBe(true);expect(await withTenant(db,f.org,tx=>tx.documentVersion.count())).toBe(0);expect(await withTenant(db,f.org,tx=>tx.documentAdmission.count())).toBe(1);
  });
  it("rechecks authority after the actual final append audit and retains its durable original admission",async()=>{
    const f=await fixture(),ctx=await actor(f),prepared=await admit(f,ctx),original=auditWriter.writeAuditEvent;let changed=false;
    const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await original(tx,event);if(!changed&&event.action==="documents.version_added"){changed=true;await revoke(f,ctx);}return result;});
    try{await expect(uploadDocumentBytes(ctx,{admissionId:prepared.admission.id},content(),{db,objects:objectStore()})).rejects.toThrow("document_unavailable");}finally{spy.mockRestore();}
    expect(changed).toBe(true);expect(await withTenant(db,f.org,tx=>tx.documentVersion.count())).toBe(0);expect(await withTenant(db,f.org,tx=>tx.auditLog.count({where:{action:"documents.version_added"}}))).toBe(0);
  });
  it("retains completed versions and recovers their original nonce after a later classification policy is replaced",async()=>{
    const f=await fixture(),ctx=await actor(f),original=await uploaded(f,ctx);
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:documentArchivePolicyKey,scopeType:"organization",effectiveFrom:new Date("2020-01-01"),value:{...policy(),types:[{...policy().types[0],key:"new_agreement"}]},reason:"Explicit new classification without rewriting original versions"}));
    expect((await recoverDocumentUpload(ctx,{idempotencyKey:original.command.idempotencyKey},{db})).version?.id).toBe(original.version.id);expect((await readDocumentHistory(ctx,{documentId:original.documentId},{db})).versions[0].id).toBe(original.version.id);
    expect((await downloadDocumentVersion(ctx,{versionId:original.version.id},{db,objects:objectStore()})).bytes).toEqual(content());
  });
  it("rejects native history rewrites, hard deletion, changed sources and unaudited document creation",async()=>{
    const f=await fixture(),ctx=await actor(f),original=await uploaded(f,ctx);
    await expect(withTenant(db,f.org,tx=>tx.documentVersion.update({where:{id:original.version.id},data:{title:"Rewrite original"}}))).rejects.toThrow("append-only");
    await expect(withTenant(db,f.org,tx=>tx.documentAdmission.update({where:{id:original.admission.id},data:{reason:"Rewrite original provenance"}}))).rejects.toThrow("append-only");
    await expect(withTenant(db,f.org,tx=>tx.document.delete({where:{id:original.documentId}}))).rejects.toThrow("hard-deleted");
    await expect(withTenant(db,f.org,tx=>tx.document.update({where:{id:original.documentId},data:{sourceKind:"ORGANIZATION",sourceId:f.org,propertyId:null}}))).rejects.toThrow("cannot be rewritten");
    await expect(withTenant(db,f.org,async tx=>{const source=await new DocumentRepository(tx,f.org).document(original.documentId);if(!source)throw Error("Original source required");const{id,template,instance,...copy}=source;if(id!==original.documentId||template||instance)throw Error("Original file identity required");return tx.document.create({data:{...copy,sourceSnapshot:inputJson(copy.sourceSnapshot),policySnapshot:inputJson(copy.policySnapshot),id:randomUUID(),commandKey:randomUUID()}});})).rejects.toThrow("atomic private history");
    expect((await readDocumentHistory(ctx,{documentId:original.documentId},{db})).versions[0].title).toBe("Convention propriétaire");
  });
  it("archives a template as a separate native document identity without inventing a signed instance",async()=>{
    const f=await fixture(),ctx=await actor(f),template=await uploaded(f,ctx,content("Agreement template"),{source:{kind:"ORGANIZATION",id:f.org},kind:"TEMPLATE",templateKey:"owner_agreement"});
    const root=await withTenant(db,f.org,tx=>new DocumentRepository(tx,f.org).document(template.documentId));expect(root?.template).toMatchObject({key:"owner_agreement",locale:"fr"});expect(root?.instance).toBe(null);
    expect(await withTenant(db,f.org,tx=>tx.signature.count())).toBe(0);expect(await withTenant(db,f.org,tx=>tx.documentInstance.count())).toBe(0);
  });
  it("requires original financial journal authority with exact amount limits and leaves every Money row unchanged",async()=>{
    const f=await fixture(),keys=["document:view","document:create","document:export","financial_transaction:view","financial_transaction:export"],ctx=await actor(f,keys,true),limited=await actor(f,keys,true,"9007199254740993.06"),operational=await actor(f,["document:view","document:create","document:export","property:view"],true);
    const source=await withTenant(db,f.org,async tx=>{
      await tx.currency.upsert({where:{code:"MAD"},update:{},create:{code:"MAD",name:"MAD",minorUnit:2}});
      const finance=new FinanceRepository(tx,f.org),bank=await finance.ensureLedgerAccount({code:"ARCHIVE_BANK",name:"Dedicated archive source bank",accountType:"ASSET_LOCATION",normalSide:"DEBIT"}),claim=await finance.ensureLedgerAccount({code:"ARCHIVE_OWNER",name:"Dedicated archive owner claim",accountType:"CLAIM_OWNERSHIP",normalSide:"CREDIT"});
      const journal=await finance.createFinancialTransaction({reference:"ARCHIVE:"+randomUUID(),description:"Actual original native archive journal",idempotencyKey:randomUUID(),createdBy:ctx.actorId,occurredAt:await finance.clock(),postings:[{ledgerAccountId:bank.id,side:"DEBIT",amount:Money.of("9007199254740993.07","MAD"),bucket:"OWNER_REVENUE",dimensions:{property_id:f.property.id}},{ledgerAccountId:claim.id,side:"CREDIT",amount:Money.of("9007199254740993.07","MAD"),bucket:"OWNER_REVENUE",dimensions:{property_id:f.property.id}}]});
      const configured=policy(["financial"]);await new ConfigRuleRepository(tx,f.org).createVersion({key:documentArchivePolicyKey,scopeType:"organization",effectiveFrom:new Date("2020-01-01"),value:{...configured,types:[{...configured.types[0],sources:["FINANCIAL_TRANSACTION"]}]},createdBy:ctx.actorId,reason:"Explicit financial native-journal archive classification"});return journal;
    });
    const retained=await withTenant(db,f.org,tx=>tx.$queryRaw`SELECT 'journal' AS kind,to_jsonb(t) AS body,xmin::text FROM financial_transaction t WHERE organization_id=${f.org}::uuid UNION ALL SELECT 'posting',to_jsonb(p),xmin::text FROM posting p WHERE organization_id=${f.org}::uuid ORDER BY kind,body`);
    const metadata={source:{kind:"FINANCIAL_TRANSACTION",id:source.id}};await expect(reviewDocumentUpload(limited,input(f,content(),metadata),{db})).rejects.toThrow("document_unavailable");await expect(reviewDocumentUpload(operational,input(f,content(),metadata),{db})).rejects.toThrow("document_unavailable");
    const original=await uploaded(f,ctx,content(),metadata);expect((await readDocumentHistory(ctx,{documentId:original.documentId},{db})).document.privacy).toContain("financial");
    expect((await downloadDocumentVersion(ctx,{versionId:original.version.id},{db,objects:objectStore()})).bytes).toEqual(content());await expect(readDocumentHistory(limited,{documentId:original.documentId},{db})).rejects.toThrow("document_unavailable");
    expect(await withTenant(db,f.org,tx=>tx.$queryRaw`SELECT 'journal' AS kind,to_jsonb(t) AS body,xmin::text FROM financial_transaction t WHERE organization_id=${f.org}::uuid UNION ALL SELECT 'posting',to_jsonb(p),xmin::text FROM posting p WHERE organization_id=${f.org}::uuid ORDER BY kind,body`)).toEqual(retained);
  });
  it("adds financial protection across all retained versions and never removes it on a later policy downgrade",async()=>{
    const f=await fixture(),ctx=await actor(f),reader=await actor(f,["document:view","property:view"],true),original=await uploaded(f,ctx);
    expect((await readDocumentHistory(reader,{documentId:original.documentId},{db})).versions).toHaveLength(1);
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:documentArchivePolicyKey,scopeType:"organization",effectiveFrom:new Date("2020-01-01"),value:policy(["financial"]),reason:"Protect the actual document as financial material"}));
    await expect(readDocumentHistory(reader,{documentId:original.documentId},{db})).rejects.toThrow("document_unavailable");
    const amendment=await uploaded(f,ctx,content("Protected amendment"),{documentId:original.documentId,supersedesId:original.version.id});
    expect((await readDocumentHistory(ctx,{documentId:original.documentId},{db})).document.privacy).toEqual(["financial","operational"]);
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:documentArchivePolicyKey,scopeType:"organization",effectiveFrom:new Date("2020-01-01"),value:policy(),reason:"Later operational default cannot rewrite original protection"}));
    await expect(readDocumentHistory(reader,{documentId:original.documentId},{db})).rejects.toThrow("document_unavailable");
    expect((await readDocumentHistory(ctx,{documentId:original.documentId},{db})).versions.map(version=>version.id)).toEqual([amendment.version.id,original.version.id]);
  });
  it.each(["documents.history_read","documents.version_downloaded"])("rechecks current disclosure after the actual %s audit",async action=>{
    const f=await fixture(),ctx=await actor(f),original=await uploaded(f,ctx),write=auditWriter.writeAuditEvent;let changed=false;
    const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await write(tx,event);if(!changed&&event.action===action){changed=true;await revoke(f,ctx);}return result;});
    try{await expect(action.endsWith("history_read")?readDocumentHistory(ctx,{documentId:original.documentId},{db}):downloadDocumentVersion(ctx,{versionId:original.version.id},{db,objects:objectStore()})).rejects.toThrow("document_unavailable");}finally{spy.mockRestore();}expect(changed).toBe(true);
    expect(await withTenant(db,f.org,tx=>tx.auditLog.count({where:{action}}))).toBe(0);
  });
  it("retains private business reasons outside generic audit disclosure and CSV export",async()=>{
    const f=await fixture(),ctx=await actor(f),original=await uploaded(f,ctx),auditor=await actor(f,["audit_log:view","audit_log:export"]);
    const history=await listAuditHistory(auditor,{resourceType:"document"},{db}),csv=await exportAuditHistoryCsv(auditor,{resourceType:"document"},{db});
    for(const disclosed of [JSON.stringify(history),csv]){expect(disclosed).not.toContain(original.command.title);expect(disclosed).not.toContain(original.command.fileName);expect(disclosed).not.toContain(original.command.reason);expect(disclosed).not.toContain("ENCRYPTION_KEYS");}
    const actions=await withTenant(db,f.org,tx=>tx.documentAction.findMany());expect(actions.map(action=>action.reason)).toContain(original.command.reason);
  });
  it("enforces all nine forced tenant policies and null-safe native source identity",async()=>{
    const f=await fixture(),ctx=await actor(f),original=await uploaded(f,ctx);
    const tables=["document","document_admission","document_version","document_template","document_instance","signature","signature_recipient","signature_event","document_action"];
    const policies=await admin.$queryRaw<{relname:string;relrowsecurity:boolean;relforcerowsecurity:boolean}[]>`SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class WHERE relnamespace='public'::regnamespace AND relname=ANY(${tables}::text[])`;
    expect(policies).toHaveLength(9);expect(policies.every(row=>row.relrowsecurity&&row.relforcerowsecurity)).toBe(true);expect(await db.document.count()).toBe(0);expect(await db.documentVersion.count()).toBe(0);
    await expect(withTenant(db,f.org,async tx=>{const source=await new DocumentRepository(tx,f.org).document(original.documentId);if(!source)throw Error("Original source required");const{id,template,instance,...copy}=source;if(id!==original.documentId||template||instance)throw Error("Original file identity required");return tx.document.create({data:{...copy,sourceSnapshot:inputJson(copy.sourceSnapshot),policySnapshot:inputJson(copy.policySnapshot),id:randomUUID(),commandKey:randomUUID(),propertyId:null,personId:ctx.person.id}});})).rejects.toThrow("document_source_shape");
  });
  it("paginates past denied source rows with encrypted actor-and-filter-bound cursors",async()=>{
    const f=await fixture(),ctx=await actor(f,["document:view","property:view"],true),other=await actor(f,["document:view","property:view"],true);
    await withTenant(db,f.org,tx=>tx.property.createMany({data:Array.from({length:32},(_,index)=>({organizationId:f.org,name:"Other archive villa "+index,addressLine1:"Owned other source",city:"Marrakech",propertyType:"VILLA",bedrooms:1,bathrooms:1,maxGuests:2,amenities:[],photoUrls:[]}))}));
    const first=await readDocumentSources(ctx,{kind:"PROPERTY"},{db});expect(first.items).toEqual([]);expect(first.next).toBeTruthy();expect(first.next).not.toContain(f.property.id);
    const second=await readDocumentSources(ctx,{kind:"PROPERTY",cursor:first.next},{db});expect(second.items).toEqual([{source:{kind:"PROPERTY",id:f.property.id},label:f.property.name}]);expect(second.next).toBe(null);
    await expect(readDocumentSources(other,{kind:"PROPERTY",cursor:first.next},{db})).rejects.toThrow("document_source_changed");
    await expect(readDocumentSources(ctx,{kind:"PROPERTY",query:"changed",cursor:first.next},{db})).rejects.toThrow("document_source_changed");
  });
  it("keeps all source-linked document pages reachable and discloses only independently allowed upload types",async()=>{
    const f=await fixture(),ctx=await actor(f),reader=await actor(f,["document:view","property:view"],true),ids=[];
    for(let index=0;index<52;index++){const prepared=await admit(f,ctx,content(),{title:"Original archive record "+index});ids.push(prepared.admission.documentId);}
    const source={kind:"PROPERTY",id:f.property.id},first=await readDocumentSourceWorkspace(reader,{source},{db});expect(first.items).toHaveLength(50);expect(first.types).toEqual([]);expect(first.next).toBeTruthy();
    const second=await readDocumentSourceWorkspace(reader,{source,cursor:first.next},{db});expect(second.items).toHaveLength(2);expect(second.next).toBe(null);expect(new Set([...first.items,...second.items].map(item=>item.id))).toEqual(new Set(ids));
    await expect(readDocumentSourceWorkspace(ctx,{source,cursor:first.next},{db})).rejects.toThrow("document_source_changed");
    expect((await readDocumentSourceWorkspace(ctx,{source},{db})).types).toEqual([{key:"agreement",labels:{en:"Agreement",fr:"Convention",ar:"اتفاقية"},contentTypes:["application/pdf"],maxBytes:1048576}]);
    const operations=await actor(f,["property:view"]);await expect(readDocumentSourceWorkspace(operations,{source},{db})).rejects.toThrow("document_unavailable");
  });
  it.each(["documents.sources_read","documents.source_read"])("rechecks current source authority after the actual %s audit",async action=>{
    const f=await fixture(),ctx=await actor(f),original=await uploaded(f,ctx),write=auditWriter.writeAuditEvent;let changed=false;
    const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await write(tx,event);if(!changed&&event.action===action){changed=true;await revoke(f,ctx);}return result;});
    try{await expect(action==="documents.sources_read"?readDocumentSources(ctx,{kind:"PROPERTY"},{db}):readDocumentSourceWorkspace(ctx,{source:{kind:"PROPERTY",id:f.property.id}},{db})).rejects.toThrow("document_unavailable");}finally{spy.mockRestore();}expect(changed).toBe(true);
    expect(await withTenant(db,f.org,tx=>tx.documentVersion.count({where:{documentId:original.documentId}}))).toBe(1);expect(await withTenant(db,f.org,tx=>tx.auditLog.count({where:{action}}))).toBe(0);
  });
  it("keeps an unrecorded nonce reusable without creating a second command identity",async()=>{
    const f=await fixture(),ctx=await actor(f),idempotencyKey=randomUUID(),recovered=await recoverDocumentUpload(ctx,{idempotencyKey},{db});
    expect(recovered).toEqual({recorded:false,id:null,documentId:null,idempotencyKey,complete:false,version:null,expected:null});
    const original=await admit(f,ctx,content(),{},idempotencyKey);expect(original.admission.idempotencyKey).toBe(idempotencyKey);expect(await recoverDocumentUpload(ctx,{idempotencyKey},{db})).toEqual(original.admission);
    expect(original.admission.expected).toEqual({fileName:original.command.fileName,contentType:"application/pdf",fileSize:content().length,sha256:hash(content()),parts:null});expect(await withTenant(db,f.org,tx=>tx.document.count())).toBe(1);
  });
  it("serializes an unrecorded recovery against competing original admissions using the same retained nonce",async()=>{
    const f=await fixture(),ctx=await actor(f),idempotencyKey=randomUUID(),a=input(f,content(),{title:"Original candidate A"}),b=input(f,content(),{title:"Original candidate B"});
    const command=async(metadata:ReturnType<typeof input>)=>({...metadata,idempotencyKey,reviewFingerprint:(await reviewDocumentUpload(ctx,metadata,{db})).reviewFingerprint,reason:"Retain one actual original document command"});
    const[one,two]=await Promise.all([command(a),command(b)]),pending=recoverDocumentUpload(ctx,{idempotencyKey},{db});
    const results=await Promise.allSettled([admitDocumentUpload(ctx,one,{db}),admitDocumentUpload(ctx,two,{db})]);await pending;
    expect(results.filter(result=>result.status==="fulfilled")).toHaveLength(1);expect(results.filter(result=>result.status==="rejected")).toHaveLength(1);
    const recovered=await recoverDocumentUpload(ctx,{idempotencyKey},{db});expect(recovered.recorded).toBe(true);expect(recovered.idempotencyKey).toBe(idempotencyKey);expect(await withTenant(db,f.org,tx=>tx.documentAdmission.count())).toBe(1);expect(await withTenant(db,f.org,tx=>tx.document.count())).toBe(1);
  });
  it("applies document creator conditions independently of the native property source grant",async()=>{
    const f=await fixture(),ctx=await actor(f),other=await actor(f);
    await revoke(f,ctx);await withTenant(db,f.org,async tx=>{
      for(const[key,keys,conditions]of [["native",["property:view","property:export"],undefined],["own",["document:view","document:create","document:export"],{assignedToMe:true}]] as const){
        const role=await tx.role.create({data:{organizationId:f.org,key:"archive_condition_"+key+randomUUID(),name:"Explicit independent archive condition"}}),permissions=await tx.permission.findMany({where:{organizationId:f.org,key:{in:[...keys]}}});
        await tx.rolePermission.createMany({data:permissions.map(permission=>({organizationId:f.org,roleId:role.id,permissionId:permission.id}))});await tx.roleAssignment.create({data:{organizationId:f.org,roleId:role.id,userAccountId:ctx.actorId,personId:ctx.personId,scopeType:"organization",validFrom:new Date("2020-01-01"),conditions}});
      }
    });
    const restricted={...ctx,authContext:{...await authContextForAccount(f.org,ctx.actorId,{db}),personId:ctx.personId}},own=await uploaded(f,restricted),foreign=await uploaded(f,other);
    expect(own.version.createdBy).toBe(ctx.actorId);expect((await readDocumentHistory(restricted,{documentId:own.documentId},{db})).versions[0].id).toBe(own.version.id);
    await expect(readDocumentHistory(restricted,{documentId:foreign.documentId},{db})).rejects.toThrow("document_unavailable");
    expect((await readDocumentSourceWorkspace(restricted,{source:{kind:"PROPERTY",id:f.property.id}},{db})).items.map(item=>item.id)).toEqual([own.documentId]);
  });
  it("rejects a different reselected file before any object transport and retains original admission metadata",async()=>{
    const f=await fixture(),ctx=await actor(f),original=await admit(f,ctx),before=objects.size;let transported=false;
    const transport:typeof fetch=(url,init)=>{transported=true;return fetch(url,init);};
    await expect(uploadDocumentBytes(ctx,{admissionId:original.admission.id},content("Different original"),{db,objects:objectStore(transport)})).rejects.toThrow("document_source_changed");
    expect(transported).toBe(false);expect(objects.size).toBe(before);expect((await recoverDocumentUpload(ctx,{idempotencyKey:original.command.idempotencyKey},{db})).expected).toEqual(original.admission.expected);
  });
  it("assembles a file above the hosting payload limit without changing its original exact Money source",async()=>{
    const f=await fixture(),ctx=await actor(f,["document:view","document:create","document:export","financial_transaction:view","financial_transaction:export"]);
    const journal=await withTenant(db,f.org,async tx=>{const finance=new FinanceRepository(tx,f.org),bank=await finance.ensureLedgerAccount({code:"PARTS_BANK",name:"Original upload source bank",accountType:"ASSET_LOCATION",normalSide:"DEBIT"}),claim=await finance.ensureLedgerAccount({code:"PARTS_OWNER",name:"Original upload ownership",accountType:"CLAIM_OWNERSHIP",normalSide:"CREDIT"});
      return finance.createFinancialTransaction({reference:"PARTS:"+randomUUID(),description:"Actual original financial upload source",idempotencyKey:randomUUID(),createdBy:ctx.actorId,occurredAt:await finance.clock(),postings:[{ledgerAccountId:bank.id,side:"DEBIT",amount:Money.of("9007199254740993.07","MAD"),bucket:"OWNER_REVENUE",dimensions:{property_id:f.property.id}},{ledgerAccountId:claim.id,side:"CREDIT",amount:Money.of("9007199254740993.07","MAD"),bucket:"OWNER_REVENUE",dimensions:{property_id:f.property.id}}]});});
    const original=await multipart(f,ctx,Buffer.alloc(5*1024*1024+73,65),200,{kind:"FINANCIAL_TRANSACTION",id:journal.id}),before=await withTenant(db,f.org,tx=>tx.$queryRaw`SELECT 'journal' AS kind,to_jsonb(t) AS body,xmin::text FROM financial_transaction t WHERE organization_id=${f.org}::uuid UNION ALL SELECT 'posting',to_jsonb(p),xmin::text FROM posting p WHERE organization_id=${f.org}::uuid ORDER BY kind,body`);
    for(let index=0;index<original.parts.hashes.length;index++){const receipt=await uploadDocumentPart(ctx,{admissionId:original.admission.id,index},original.bytes.subarray(index*documentUploadChunkBytes,(index+1)*documentUploadChunkBytes),{db,objects:objectStore()});expect(receipt).toEqual({admissionId:original.admission.id,idempotencyKey:original.command.idempotencyKey,index,sha256:original.parts.hashes[index]});}
    expect(await withTenant(db,f.org,tx=>tx.documentVersion.count())).toBe(0);const completed=await completeDocumentParts(ctx,{admissionId:original.admission.id},{db,objects:objectStore()});expect(completed.state).toBe("COMPLETE");if(!completed.version)throw Error("Original complete version required");
    expect((await downloadDocumentVersion(ctx,{versionId:completed.version.id},{db,objects:objectStore()})).bytes).toEqual(original.bytes);expect((await completeDocumentParts(ctx,{admissionId:original.admission.id},{db,objects:objectStore()})).version?.id).toBe(completed.version.id);expect(await withTenant(db,f.org,tx=>tx.documentVersion.count())).toBe(1);
    expect(await withTenant(db,f.org,tx=>tx.$queryRaw`SELECT 'journal' AS kind,to_jsonb(t) AS body,xmin::text FROM financial_transaction t WHERE organization_id=${f.org}::uuid UNION ALL SELECT 'posting',to_jsonb(p),xmin::text FROM posting p WHERE organization_id=${f.org}::uuid ORDER BY kind,body`)).toEqual(before);
  });
  it("recovers an exact encrypted part after a lost acknowledgement without replacing its original bytes",async()=>{
    const f=await fixture(),ctx=await actor(f),original=await multipart(f,ctx);let lost=true,puts=0;
    const transport:typeof fetch=async(url,init)=>{const response=await fetch(url,init);if(init?.method==="PUT"){puts++;if(lost){lost=false;throw Error("Lost original part acknowledgement");}}return response;};
    const first=original.bytes.subarray(0,documentUploadChunkBytes);await expect(uploadDocumentPart(ctx,{admissionId:original.admission.id,index:0},first,{db,objects:objectStore(transport)})).rejects.toThrow("document_storage_unavailable");expect(puts).toBe(1);
    const key=[...objects.keys()].find(key=>key.includes(original.admission.id+"/parts/0.encrypted"));if(!key)throw Error("Retained original part required");const retained=Buffer.from(objects.get(key)!);
    await uploadDocumentPart(ctx,{admissionId:original.admission.id,index:0},first,{db,objects:objectStore(transport)});expect(puts).toBe(2);expect(objects.get(key)).toEqual(retained);
    await uploadDocumentPart(ctx,{admissionId:original.admission.id,index:1},original.bytes.subarray(documentUploadChunkBytes),{db,objects:objectStore()});expect((await completeDocumentParts(ctx,{admissionId:original.admission.id},{db,objects:objectStore()})).state).toBe("COMPLETE");
  });
  it("rejects missing, substituted and foreign-actor parts without creating a financial document version",async()=>{
    const f=await fixture(),ctx=await actor(f),other=await actor(f),original=await multipart(f,ctx);let transported=false;const transport:typeof fetch=(url,init)=>{transported=true;return fetch(url,init);};
    await expect(uploadDocumentPart(ctx,{admissionId:original.admission.id,index:0},Buffer.alloc(documentUploadChunkBytes,66),{db,objects:objectStore(transport)})).rejects.toThrow("document_source_changed");expect(transported).toBe(false);
    await expect(uploadDocumentPart(other,{admissionId:original.admission.id,index:0},original.bytes.subarray(0,documentUploadChunkBytes),{db,objects:objectStore(transport)})).rejects.toThrow("document_unavailable");expect(transported).toBe(false);
    await expect(completeDocumentParts(ctx,{admissionId:original.admission.id},{db,objects:objectStore()})).rejects.toThrow("document_storage_unavailable");expect(await withTenant(db,f.org,tx=>tx.documentVersion.count())).toBe(0);expect(await withTenant(db,f.org,tx=>tx.documentAdmission.count())).toBe(1);
  });
  it("fences a late source revocation after the actual part audit while retaining its durable original admission",async()=>{
    const f=await fixture(),ctx=await actor(f),original=await multipart(f,ctx),write=auditWriter.writeAuditEvent;let changed=false;
    const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await write(tx,event);if(!changed&&event.action==="documents.upload_part_saved"){changed=true;await revoke(f,ctx);}return result;});
    try{await expect(uploadDocumentPart(ctx,{admissionId:original.admission.id,index:0},original.bytes.subarray(0,documentUploadChunkBytes),{db,objects:objectStore()})).rejects.toThrow("document_unavailable");}finally{spy.mockRestore();}
    expect(changed).toBe(true);expect(await withTenant(db,f.org,tx=>tx.documentVersion.count())).toBe(0);expect(await withTenant(db,f.org,tx=>tx.auditLog.count({where:{action:"documents.upload_part_saved"}}))).toBe(0);expect(await withTenant(db,f.org,tx=>tx.documentAdmission.count())).toBe(1);
  });
  it("keeps the configured transport budget spent across successful parts and reports an explicit rate limit",async()=>{
    const f=await fixture(),ctx=await actor(f),original=await multipart(f,ctx,undefined,1);await uploadDocumentPart(ctx,{admissionId:original.admission.id,index:0},original.bytes.subarray(0,documentUploadChunkBytes),{db,objects:objectStore()});
    await expect(uploadDocumentPart(ctx,{admissionId:original.admission.id,index:1},original.bytes.subarray(documentUploadChunkBytes),{db,objects:objectStore()})).rejects.toThrow("document_rate_limited");expect(await withTenant(db,f.org,tx=>tx.documentVersion.count())).toBe(0);expect(await withTenant(db,f.org,tx=>tx.documentAdmission.count())).toBe(1);
  });
  it("rejects malformed manifests natively while preserving legacy admissions and all original constraints",async()=>{
    const f=await fixture(),ctx=await actor(f),original=await multipart(f,ctx),malformed={...original.parts,hashes:[]};
    const valid=await withTenant(db,f.org,tx=>tx.$queryRaw<{valid:boolean;legacy:boolean}[]>`SELECT app_document_parts_valid(${JSON.stringify(original.command)}::jsonb) AS valid,app_document_parts_valid('{}'::jsonb) AS legacy`);expect(valid).toEqual([{valid:true,legacy:true}]);
    await expect(withTenant(db,f.org,async tx=>{const row=await tx.documentAdmission.findUniqueOrThrow({where:{id:original.admission.id}}),id=randomUUID(),commandKey=randomUUID();return tx.documentAdmission.create({data:{...row,authorizationCap:inputJson(row.authorizationCap),policySnapshot:inputJson(row.policySnapshot),id,commandKey,storageKey:`organizations/${f.org}/documents/${row.documentId}/admissions/${id}.encrypted`,input:{...original.command,idempotencyKey:commandKey,parts:malformed}}});})).rejects.toThrow("document_admission_parts_shape");
    expect(await withTenant(db,f.org,tx=>tx.documentAdmission.count())).toBe(1);
  });
});


describe("approved document types and native party sources", () => {
  it.each(documentCategories)("retains the configured %s classification, real bytes and original rule after replacement", async category => {
    const f=await fixture(),ctx=await actor(f),configured={...policy(["financial","sensitive"]),types:[{...policy().types[0],category,privacy:["financial","sensitive"]}]};
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:documentArchivePolicyKey,scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:ctx.actorId,reason:"Explicit approved original document type classification",value:configured}));
    const original=await uploaded(f,ctx,content(category));
    expect((await readDocumentHistory(ctx,{documentId:original.documentId},{db})).document.category).toBe(category);
    expect((await readDocumentSourceWorkspace(ctx,{source:{kind:"PROPERTY",id:f.property.id}},{db})).items[0].category).toBe(category);
    expect((await downloadDocumentVersion(ctx,{versionId:original.version.id},{db,objects:objectStore()})).bytes).toEqual(content(category));
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:documentArchivePolicyKey,scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:ctx.actorId,reason:"Replace current classification without rewriting the original",value:{...configured,types:[{...configured.types[0],category:category==="REPORT"?"HOUSE_RULES":"REPORT"}]}}));
    expect((await readDocumentHistory(ctx,{documentId:original.documentId},{db})).document.category).toBe(category);
    expect(await withTenant(db,f.org,tx=>tx.documentVersion.count({where:{documentId:original.documentId}}))).toBe(1);
  });
  async function partyFixture(kind:"SUPPLIER"|"GUEST"){
    const f=await fixture(),ctx=await actor(f),keys=kind==="SUPPLIER"?["supplier:view","supplier:create","supplier:export","supplier:edit"]:["guest:view","guest:export"],partyAssignment=await withTenant(db,f.org,async tx=>{
      const role=await tx.role.create({data:{organizationId:f.org,key:"document_party_"+randomUUID(),name:"Independent document party access"}}),permissions=await tx.permission.findMany({where:{organizationId:f.org,key:{in:keys}}});expect(permissions).toHaveLength(keys.length);
      await tx.rolePermission.createMany({data:permissions.map(permission=>({organizationId:f.org,roleId:role.id,permissionId:permission.id}))});return tx.roleAssignment.create({data:{organizationId:f.org,userAccountId:ctx.actorId,personId:ctx.personId,roleId:role.id,scopeType:"organization",validFrom:new Date("2020-01-01")}});
    }),full={...ctx,authContext:{...await authContextForAccount(f.org,ctx.actorId,{db}),personId:ctx.personId}},party=kind==="SUPPLIER"?await createSupplier(full,{displayName:"Original supplier document source",category:"Contract services",idempotencyKey:randomUUID(),reason:"Create independently authorized native supplier document source"},{db}):await withTenant(db,f.org,tx=>tx.guestRecord.create({data:{organizationId:f.org,displayName:"Original guest document source"}})),source={kind,id:party.id};
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:documentArchivePolicyKey,scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:ctx.actorId,reason:"Explicit protected native party document policy",value:{...policy(["sensitive"]),types:[{...policy().types[0],category:kind==="SUPPLIER"?"SUPPLIER":"GUEST_AGREEMENT",sources:[kind],privacy:["sensitive"]}]}}));
    return{...f,ctx:full,source,partyAssignment};
  }
  it.each(["SUPPLIER","GUEST"] as const)("archives a real tenant %s source and resolves only its authorized native template values",async kind=>{
    const f=await partyFixture(kind),original=await uploaded(f,f.ctx,content(kind),{source:f.source});
    expect((await readDocumentSources(f.ctx,{kind},{db})).items.map(item=>item.source)).toEqual([f.source]);
    expect((await readDocumentSourceWorkspace(f.ctx, { source: f.source, kind: "FILE" }, { db })).items)
      .toMatchObject([{ id: original.documentId, source: f.source, privacy: ["sensitive"] }]);
    const root=await withTenant(db,f.org,tx=>tx.document.findFirstOrThrow({where:{id:original.documentId}}));expect(root.supplierId).toBe(kind==="SUPPLIER"?f.source.id:null);expect(root.guestId).toBe(kind==="GUEST"?f.source.id:null);expect(root.privacy).toContain("sensitive");
    const values=await withTenant(db,f.org,async tx=>{const repository=new DocumentTemplateSourceRepository(tx,f.org),native=await repository.documentSource(f.source);if(!native)throw Error("Actual native source required");return repository.templateSourceValues(native,[kind==="SUPPLIER"?"supplier_name":"guest_name"]);});
    expect([...values.bindings.values()][0]).toMatchObject({kind:"TEXT",privacy:["sensitive"],value:kind==="SUPPLIER"?"Original supplier document source":"Original guest document source"});
    expect((await downloadDocumentVersion(f.ctx,{versionId:original.version.id},{db,objects:objectStore()})).bytes).toEqual(content(kind));
  });
  it.each(["SUPPLIER","GUEST"] as const)("denies a %s source after its independent grant expires while document grants remain",async kind=>{
    const f=await partyFixture(kind),original=await uploaded(f,f.ctx,content(kind),{source:f.source});
    await withTenant(db,f.org,tx=>tx.roleAssignment.update({where:{id:f.partyAssignment.id},data:{validTo:new Date("2020-01-02")}}));
    expect((await authContextForAccount(f.org,f.ctx.actorId,{db})).permissions.has("document:view")).toBe(true);
    await expect(readDocumentHistory(f.ctx,{documentId:original.documentId},{db})).rejects.toThrow("document_unavailable");
    await expect(readDocumentSourceWorkspace(f.ctx, { source: f.source, kind: "FILE" }, { db })).rejects.toThrow("document_unavailable");
    await expect(downloadDocumentVersion(f.ctx,{versionId:original.version.id},{db,objects:objectStore()})).rejects.toThrow("document_unavailable");
    expect((await readDocumentSources(f.ctx,{kind},{db})).items).toEqual([]);
  });
  it.each(["SUPPLIER","GUEST"] as const)("rejects a late %s grant withdrawal at the final download audit without returning private bytes",async kind=>{
    const f=await partyFixture(kind),original=await uploaded(f,f.ctx,content(kind),{source:f.source}),write=auditWriter.writeAuditEvent;let changed=false;
    const spy=vi.spyOn(auditWriter,"writeAuditEvent").mockImplementation(async(tx,event)=>{const result=await write(tx,event);if(!changed&&event.action==="documents.version_downloaded"){changed=true;await withTenant(db,f.org,inner=>inner.roleAssignment.update({where:{id:f.partyAssignment.id},data:{validTo:new Date("2020-01-02")}}));}return result;});
    try{await expect(downloadDocumentVersion(f.ctx,{versionId:original.version.id},{db,objects:objectStore()})).rejects.toThrow("document_unavailable");}finally{spy.mockRestore();}expect(changed).toBe(true);
  });
  it.each(["SUPPLIER","GUEST"] as const)("denies cross-tenant %s source references and property-only grants before admitting a document",async kind=>{
    const f=await partyFixture(kind),other=await fixture(),restricted=await actor(f,["document:view","document:create",kind.toLowerCase()+":view"],true);
    expect((await readDocumentSources(restricted,{kind},{db})).items).toEqual([]);
    await expect(reviewDocumentUpload(restricted,input(f,content(),{source:f.source}),{db})).rejects.toThrow("document_unavailable");
    await expect(reviewDocumentUpload(f.ctx,input(f,content(),{source:{kind,id:other.property.id}}),{db})).rejects.toThrow("document_unavailable");
    expect(await withTenant(db,f.org,tx=>tx.documentAdmission.count())).toBe(0);
  });
  it.each(["SUPPLIER","GUEST"] as const)("generates a real EN/FR PDF from independently authorized native %s values through retained templates",async kind=>{
    const f=await partyFixture(kind),keys=["document_instance:view","document_instance:create","document_instance:export"];
    await withTenant(db,f.org,async tx=>{const permissions=await tx.permission.findMany({where:{organizationId:f.org,key:{in:keys}}});expect(permissions).toHaveLength(keys.length);await tx.rolePermission.createMany({data:permissions.map(permission=>({organizationId:f.org,roleId:f.ctx.role.id,permissionId:permission.id}))});
      await new ConfigRuleRepository(tx,f.org).createVersion({key:documentArchivePolicyKey,scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:f.ctx.actorId,reason:"Explicit bilingual authored native party document policy",value:{...policy(["sensitive"]),upload_transport:{window_seconds:3600,max_requests:100},types:[{...policy().types[0],category:kind==="SUPPLIER"?"SUPPLIER":"GUEST_AGREEMENT",sources:[kind],privacy:["sensitive"],content_types:["application/pdf",documentTemplateMediaType]}]}});});
    const ctx={...f.ctx,authContext:{...await authContextForAccount(f.org,f.ctx.actorId,{db}),personId:f.ctx.personId}},key=kind==="SUPPLIER"?"supplier_name":"guest_name",versions:string[]=[];
    for(const locale of ["en","fr"] as const){const definition={schemaVersion:1,templateKey:"native_party_original",locale,title:locale==="en"?"Original agreement":"Convention originale",variables:[{key,kind:"TEXT"}],blocks:[{kind:"PARAGRAPH",text:"{{"+key+"}}"}]},draft={documentId:null,source:f.source,typeKey:"agreement",title:definition.title,supersedesId:null,effectiveFrom:null,definition},reviewed=await reviewDocumentTemplate(ctx,draft,{db,env:encryption}),admission=await admitDocumentTemplate(ctx,{...draft,idempotencyKey:randomUUID(),reviewFingerprint:reviewed.reviewFingerprint,reason:"Retain independently authorized native language variant"},{db,env:encryption}),complete=await completeDocumentParts(ctx,{admissionId:admission.id},{db,env:encryption,objects:objectStore()});expect(complete.version).not.toBeNull();versions.push(complete.version!.id);}
    for(const versionId of versions){const draft={templateVersionId:versionId,variantVersionIds:versions,source:f.source,title:"Original native party PDF",effectiveFrom:null},reviewed=await reviewDocumentGeneration(ctx,draft,{db,env:encryption}),admitted=await admitDocumentGeneration(ctx,{...draft,idempotencyKey:randomUUID(),reviewFingerprint:reviewed.reviewFingerprint,reason:"Generate from retained independently authorized native party"},{db,env:encryption}),published=await publishDocumentGeneration(ctx,{instanceId:admitted.id},{db,env:encryption,objects:objectStore()});expect(published.versionId).toBeTruthy();const downloaded=await downloadDocumentVersion(ctx,{versionId:published.versionId!},{db,objects:objectStore()});expect(await documentPdfPageCount(downloaded.bytes)).toBeGreaterThan(0);const history=await readDocumentHistory(ctx,{documentId:published.documentId},{db});expect(history.document.category).toBe(kind==="SUPPLIER"?"SUPPLIER":"GUEST_AGREEMENT");expect(history.versions).toHaveLength(1);}
  });
  it.each(["SUPPLIER","GUEST"] as const)("retains archived or merged %s party history while denying new document admission",async kind=>{
    const f=await partyFixture(kind),original=await uploaded(f,f.ctx,content(kind),{source:f.source});
    if(kind==="SUPPLIER")await setSupplierArchived(f.ctx,{id:f.source.id,expectedVersion:(await withTenant(db,f.org,tx=>tx.supplier.findFirstOrThrow({where:{id:f.source.id},select:{version:true}}))).version,archived:true,reason:"Archive actual native supplier while preserving document history"},{db});
    else await withTenant(db,f.org,async tx=>{const target=await tx.guestRecord.create({data:{organizationId:f.org,displayName:"Actual retained merged guest"}});await tx.guestRecord.update({where:{id:f.source.id},data:{mergedIntoId:target.id}});});
    expect((await readDocumentHistory(f.ctx,{documentId:original.documentId},{db})).versions[0].id).toBe(original.version.id);
    await expect(reviewDocumentUpload(f.ctx,input(f,content(),{source:f.source}),{db})).rejects.toThrow("document_configuration_unavailable");
  });
  it("enforces financial category protection natively without rewriting any prior document",async()=>{
    const f=await fixture(),ctx=await actor(f),configured={...policy(["financial"]),types:[{...policy().types[0],category:"INVOICE",privacy:["financial"]}]};
    await withTenant(db,f.org,tx=>new ConfigRuleRepository(tx,f.org).createVersion({key:documentArchivePolicyKey,scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:ctx.actorId,reason:"Explicit private invoice category protection",value:configured}));
    const original=await uploaded(f,ctx);
    await expect(withTenant(db,f.org,tx=>tx.$executeRaw`UPDATE document SET privacy=ARRAY['operational'] WHERE id=${original.documentId}::uuid`)).rejects.toThrow("document_captured_category_protection");
    expect((await readDocumentHistory(ctx,{documentId:original.documentId},{db})).document.privacy).toEqual(["financial"]);
    expect(await withTenant(db,f.org,tx=>tx.documentVersion.count({where:{documentId:original.documentId}}))).toBe(1);
  });
  it.each(["value","version","foreign-rule"] as const)("rejects a substituted original classification %s natively before accepting another root",async fault=>{
    const f=await fixture(),ctx=await actor(f),original=await uploaded(f,ctx),row=await withTenant(db,f.org,tx=>tx.document.findFirstOrThrow({where:{id:original.documentId}})),snapshot=JSON.parse(JSON.stringify(row.policySnapshot)) as {id:string;version:number;value:ReturnType<typeof policy>};
    let forged:Prisma.InputJsonObject;
    if(fault==="foreign-rule"){const other=await fixture(),rule=await withTenant(db,other.org,tx=>tx.configRule.findFirstOrThrow({where:{key:documentArchivePolicyKey},select:{id:true,version:true,value:true}}));forged={id:rule.id,version:rule.version,value:inputJson(rule.value)};}
    else forged=fault==="version"?{...snapshot,version:snapshot.version+1}:{...snapshot,value:{...snapshot.value,types:[{...snapshot.value.types[0],labels:{en:"Substituted retained classification",fr:"Classification substituée",ar:"تصنيف مستبدل"}}]}};
    await expect(withTenant(db,f.org,async tx=>{await tx.document.create({data:{...row,id:randomUUID(),commandKey:randomUUID(),sourceSnapshot:inputJson(row.sourceSnapshot),policySnapshot:forged}});await tx.$executeRawUnsafe("SET CONSTRAINTS document_captured_classification_guard IMMEDIATE");})).rejects.toThrow("document original classification requires its exact tenant rule");
    expect(await withTenant(db,f.org,tx=>tx.document.count())).toBe(1);expect((await readDocumentHistory(ctx,{documentId:original.documentId},{db})).versions[0].id).toBe(original.version.id);
  });
});
