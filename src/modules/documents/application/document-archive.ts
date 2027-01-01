import type { DocumentArchiveReadPhase } from "./document-archive-read-phase";
import type { NativeGuestIdentityArchiveBoundary } from "./document-guest-identity-boundary";
import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import type { Action, AuthContext, DataClass } from "@/platform/authz/authorize";
import { captureAuthorizationCap, restoreAuthorizationCap } from "@/platform/authz/authorization-cap";
import { recheckAccountAuthorization, type CurrentAuthorityCheck } from "@/platform/authz/current-authority";
import { authContextForAccountInTransaction } from "@/platform/authz/account-context";
import { present } from "@/platform/authz/present";
import { withTenant, type TenantTransaction, type TenantTransactionRunner } from "@/platform/db/tenant";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { writeAuditEvent } from "@/platform/audit/audit-writer";
import { consumeRateLimit } from "@/platform/rate-limit/postgres-rate-limiter";
import { commandFingerprint,jsonbFingerprint } from "@/platform/http/command-fingerprint";
import { DocumentRepository, documentSourceRuleScopes, type DocumentSourceFacts } from "../infrastructure/document-repository";
import type { DocumentObjectStore } from "../infrastructure/document-object-store";
import { documentObjectKey } from "../domain/document-object";
import { documentPartContract,documentUploadChunkBytes } from "../domain/document-upload-parts";
import { allowsOwnerPortalDocumentAudience, documentArchivePolicyKey, documentArchivePolicySchema, retainDocumentPrivacy, retainedDocumentCategory, type DocumentTypePolicy, type OwnerPortalDocumentAudience } from "../domain/document-policy";
import { documentUploadReviewInput, documentUploadInput, documentRecoveryInput, documentSourceReferenceSchema,documentSourceForeignKeys,
  DocumentAccessError, DocumentConfigurationError, DocumentConflictError,DocumentRateLimitError } from "../domain/document-command";
import { documentItemSchema, documentVersionItemSchema, documentHistorySchema, documentUploadAdmissionSchema,documentPartReceiptSchema } from "../domain/document-read-model";
import { documentTemplateMediaType } from "../domain/document-template-format";
import { decodeDocumentTemplate } from "../domain/document-template";
import { documentGenerationProtocol, documentGenerationSnapshotSchema } from "../domain/document-generation";
import { DocumentTemplateSourceRepository } from "../infrastructure/document-template-source-repository";
import { validateDocumentTemplateBytes, sealDocumentTemplatePayload, openDocumentTemplatePayload } from "../infrastructure/document-template-payload";
import { storedDocumentUploadInput, generatedDocumentUploadInput, signedDocumentUploadInput } from "../domain/document-generated-upload";
import { nativeGuestIdentityDocumentUploadInput, nativeGuestIdentityDocumentProvenanceSchema, assertNativeGuestIdentityMediaFraming, assertNativeGuestIdentityMediaPart } from "../domain/document-guest-identity-upload";
import { signedArchiveAccess } from "./document-signed-archive-access";
import { checkOwnerPortalDocumentDownload } from "./owner-portal-document-access";
import { openGeneratedDocumentPayload } from "../infrastructure/document-generated-payload";
import {documentEffectiveHistoryFormat} from "../domain/document-effective-version";
import {documentEffectiveHistorySchema} from "../domain/document-read-model";

export type DocumentActorContext = { organizationId: string; actorId: string; authContext: AuthContext };
type Dependencies = { db: TenantTransactionRunner; objects?: DocumentObjectStore; requestId?: string; preparedTemplate?:Uint8Array; env?:NodeJS.ProcessEnv; nativeGuestIdentity?:NativeGuestIdentityArchiveBoundary };
type Root = NonNullable<Awaited<ReturnType<DocumentRepository["document"]>>>;
type Admission = NonNullable<Awaited<ReturnType<DocumentRepository["admission"]>>>;
type Version = NonNullable<Awaited<ReturnType<DocumentRepository["version"]>>>;
type ReviewInput = z.infer<typeof documentUploadReviewInput>;
const savedPolicy = z.object({ id: z.uuid(), version: z.number().int().positive(), value: documentArchivePolicySchema }).strict();
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
function actorContext(actor: DocumentActorContext): DocumentActorContext {
  if (actor.organizationId !== actor.authContext.organizationId || actor.actorId !== actor.authContext.userAccountId) throw new DocumentAccessError();
  return { ...actor, authContext: restoreAuthorizationCap(captureAuthorizationCap(actor.authContext)) };
}
export { actorContext as documentActorContext };
function sourceOf(root: Root) { return documentSourceReferenceSchema.parse({ kind: root.sourceKind, id: root.sourceId }); }
export function documentAuthorityChecks(native: DocumentSourceFacts, privacy: readonly string[], action: Action, root?: Pick<Root, "kind"> & { id?: string; createdBy?: string }): CurrentAuthorityCheck[] {
  const checks = [...native.checks], source = native.resource;
  for (const dataClass of privacy) {
    const resource = { ...source, type: "document", id: root?.id, documentId: root?.id, assignedUserAccountId: root?.createdBy ?? source.assignedUserAccountId, dataClass: dataClass as DataClass };
    checks.push({ action: "view", resource }, ...(action === "view" ? [] : [{ action, resource }]));
    if (root?.kind === "TEMPLATE") checks.push({ action: "view", resource: { ...resource, type: "document_template" } }, ...(action === "view" ? [] : [{ action, resource: { ...resource, type: "document_template" } }]));
    if (root?.kind === "INSTANCE") checks.push({ action: "view", resource: { ...resource, type: "document_instance" } }, ...(action === "view" ? [] : [{ action, resource: { ...resource, type: "document_instance" } }]));
    if (dataClass === "financial" && native.reference.kind !== "FINANCIAL_TRANSACTION") {
      if(native.reference.kind==="ONBOARDING"&&!source.propertyId)throw new DocumentAccessError();
      const type = native.reference.kind === "ONBOARDING" ? "owner_statement" : native.reference.kind === "PERSON" ? "staff_compensation" : source.propertyId ? "property_finance" : source.ownerId ? "owner_statement" : "company_ledger";
      const financial = { ...source, type, ...native.reference.kind==="ONBOARDING"?{id:source.propertyId??undefined}: {}, dataClass: "financial" as const };
      checks.push({ action: "view", resource: financial, organizationOnly: !source.propertyId && !source.ownerId },
        ...(action === "export" ? [{ action, resource: financial, organizationOnly: !source.propertyId && !source.ownerId }] : []));
    }
  }
  return checks;
}
export async function documentSourceContext(ctx: DocumentActorContext, tx: TenantTransaction, reference: z.infer<typeof documentSourceReferenceSchema>, action: "view" | "create" | "export", readPhase?:DocumentArchiveReadPhase) {
  if(readPhase&&action!=="view")throw new DocumentAccessError();
  const repository = readPhase?readPhase.repository(ctx,tx):new DocumentRepository(tx, ctx.organizationId), now = readPhase?readPhase.instant(ctx,tx):await repository.clock(), native = await repository.documentSource(reference, action === "export" ? "export" : "view");
  if (!native) throw new DocumentAccessError();
  if(readPhase)readPhase.check(ctx,tx,native.checks);else await recheckAccountAuthorization(ctx, tx, now, native.checks, new DocumentAccessError());
  const rule = readPhase?await readPhase.archiveRule(ctx,tx,native):await new ConfigRuleRepository(tx,ctx.organizationId).resolve({key:documentArchivePolicyKey,asOf:now,scopes:documentSourceRuleScopes(native.resource)});
  const value = documentArchivePolicySchema.safeParse(rule?.value); if (!rule || !value.success) throw new DocumentConfigurationError();
  const policy = { id: rule.id, version: rule.version, value: value.data };
  return { repository, now, native, policy };
}
type ArchiveContext = Awaited<ReturnType<typeof documentSourceContext>> & { type: DocumentTypePolicy | undefined; privacy: ReturnType<typeof retainDocumentPrivacy>; checks: CurrentAuthorityCheck[]; fingerprint: string; signedArtifact?: z.infer<typeof documentItemSchema>["signedArtifact"] };
type CreationIntent = { typeKey: string; kind: "FILE" | "TEMPLATE" | "INSTANCE"; privacy?: readonly string[];newInstance?:boolean };
async function context(ctx: DocumentActorContext, tx: TenantTransaction, reference: z.infer<typeof documentSourceReferenceSchema>, action: "view" | "create" | "export", root?: Root, prospective?: CreationIntent, env?: NodeJS.ProcessEnv, readPhase?:DocumentArchiveReadPhase): Promise<ArchiveContext> {
  if(readPhase&&action!=="view")throw new DocumentAccessError();
  const generating = action === "create" && (root?.kind ?? prospective?.kind) === "INSTANCE";
  const base = await documentSourceContext(ctx, tx, reference, generating ? "export" : action,readPhase), { repository, now, native, policy } = base;
  const type = policy.value.types.find(type => type.key === (prospective?.typeKey ?? root?.typeKey));
  if (action === "create" && (!type || !type.sources.includes(reference.kind) || native.archived || root?.archivedAt)) throw new DocumentConfigurationError();
  const originPrivacy: string[] = [], originChecks: CurrentAuthorityCheck[] = [], origins: { versionId: string; fingerprint: string }[] = [];
  const signed = root?.kind === "FILE" ? await signedArchiveAccess(ctx, tx, root, action, env,readPhase?.knownAbsentSignedArtifact(ctx,tx,root.id)??false) : null;
  if (signed) { originPrivacy.push(...signed.privacy); originChecks.push(...signed.checks); origins.push({ versionId: root!.id, fingerprint: signed.fingerprint }); }
  const parsed = root?.kind === "INSTANCE" && root.instance ? documentGenerationSnapshotSchema.safeParse(root.instance.sourceSnapshot) : null,
    generation = parsed?.success ? parsed.data : null;
  if (root?.kind === "INSTANCE") {
    if (!root.instance) throw new DocumentAccessError();
    const snapshot = root.instance.sourceSnapshot;
    if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot) && snapshot.protocol === documentGenerationProtocol && !generation) throw new DocumentConflictError();
    if (generation && (generation.identity.organizationId !== ctx.organizationId || generation.identity.documentId !== root.id || generation.identity.instanceId !== root.instance.id || generation.authorizationCap.userAccountId !== root.instance.createdBy)) throw new DocumentConflictError();
    const references = generation?.variants ?? [{ versionId: root.instance.templateVersionId }];
    for (const reference of references) {
      const version = await repository.version(reference.versionId), template = version ? await repository.document(version.documentId) : null;
      if (!version || !template || template.kind !== "TEMPLATE") throw new DocumentAccessError();
      const origin = await context(ctx, tx, sourceOf(template), action === "view" ? "view" : "export", template, undefined, env,readPhase);
      originPrivacy.push(...origin.privacy); originChecks.push(...origin.checks); origins.push({ versionId: version.id, fingerprint: origin.fingerprint });
      if (generation && action === "create"&&!prospective?.newInstance) {
        const original = generation.variants.find(item => item.versionId === version.id);
        if (!original || original.documentId !== template.id || original.sha256 !== version.admission.sha256 || original.fingerprint !== origin.fingerprint || template.archivedAt || origin.native.archived) throw new DocumentConflictError();
      }
    }
  }
  const privacy = retainDocumentPrivacy(root?.privacy ?? [], [...type?.privacy ?? [], ...prospective?.privacy ?? [], ...originPrivacy], reference.kind);
  if (!privacy.length) throw new DocumentAccessError();
  const checks = [...documentAuthorityChecks(native, privacy, action, root ?? (prospective ? { kind: prospective.kind, createdBy: ctx.actorId } : undefined)), ...originChecks];
  if (generating) checks.push(...documentAuthorityChecks(native, privacy, "export", root ?? (prospective ? { kind: prospective.kind, createdBy: ctx.actorId } : undefined)));
  if(root&&generating&&(prospective?.newInstance||generation?.command.documentId))checks.push(...documentAuthorityChecks(native,privacy,"edit",{...root,kind:"FILE"}));
  if(readPhase)readPhase.check(ctx,tx,checks);else await recheckAccountAuthorization(ctx, tx, now, checks, new DocumentAccessError());
  if (generation && action === "create"&&!prospective?.newInstance) {
    if(!root?.instance)throw new DocumentAccessError();
    const locale=generation.variants.find(variant=>variant.versionId===generation.command.templateVersionId)?.locale;if(!locale)throw new DocumentConflictError();
    const values = await new DocumentTemplateSourceRepository(tx, ctx.organizationId).templateSourceValues(native, generation.sourceKeys,locale,env,ctx);
    if (values.fingerprint !== generation.identity.sourceFingerprint || native.fingerprint !== generation.nativeSourceFingerprint || commandFingerprint(policy) !== commandFingerprint(generation.policySnapshot)||root?.revision.toString()!==(generation.documentRevision??"1")) throw new DocumentConflictError();
    const latest=await repository.latest(root.id),expected=generation.command.supersedesId??null,own=latest?generatedDocumentUploadInput.safeParse(latest.admission.input):null;
    if((latest?.id??null)!==expected&&!(own?.success&&own.data.generationInstanceId===root.instance?.id&&latest?.supersedesId===expected))throw new DocumentConflictError();
  }
  if(origins.length){if(readPhase)readPhase.check(ctx,tx,checks);else await recheckAccountAuthorization(ctx, tx, await repository.clock(), checks, new DocumentAccessError());}
  return { repository, now, native, policy, type, privacy, checks, ...signed ? { signedArtifact: signed.artifact } : {},
    fingerprint: commandFingerprint({ source: native.fingerprint, policy, privacy, revision: root?.revision.toString() ?? null, archivedAt: root?.archivedAt ?? null, ...origins.length ? { origins } : {} }) };
}
export { context as documentArchiveContext, historyAction as appendDocumentHistory, json as documentJson, publicVersion as presentDocumentVersion };
async function review(ctx: DocumentActorContext, tx: TenantTransaction, input: ReviewInput,env?:NodeJS.ProcessEnv,boundary?:NativeGuestIdentityArchiveBoundary) {
  const repository = new DocumentRepository(tx, ctx.organizationId), root = input.documentId ? await repository.document(input.documentId) : null;
  if(boundary){if(boundary.access!=="UPLOAD"||root||input.documentId!==boundary.documentId)throw new DocumentAccessError();nativeHistoryOrigin(ctx,boundary.documentId,boundary);await boundary.prepareAdmission(ctx,tx,input);}
  if (input.documentId && !root&&!boundary) throw new DocumentAccessError();
  if(root&&await repository.nativeIdentityAdmissionForDocument(root.id))throw new DocumentAccessError();
  if (root && (root.sourceKind !== input.source.kind || root.sourceId !== input.source.id || root.typeKey !== input.typeKey || root.kind !== input.kind || root.locale !== input.locale || (root.template?.key ?? null) !== input.templateKey)) throw new DocumentConflictError();
  const current = await context(ctx, tx, input.source, "create", root ?? undefined, {...input,...boundary?{privacy:boundary.privacy}:{}},env), previous = root ? await repository.latest(root.id) : null;
  if (!current.type?.content_types.includes(input.contentType) || input.fileSize > current.type.max_bytes || (previous?.id ?? null) !== input.supersedesId) throw new DocumentConflictError();
  if(input.parts&&!current.policy.value.upload_transport)throw new DocumentConfigurationError();
  if (input.ownerPortalAudience) {
    await assertCanShareWithOwnerPortal(ctx, tx, current, input.ownerPortalAudience, root ?? undefined);
  }
  return { ...current, root, previous, reviewFingerprint: commandFingerprint({ actorId: ctx.actorId, input, source: current.fingerprint, latest: previous?.id ?? null, cap: captureAuthorizationCap(ctx.authContext) }) };
}

async function assertCanShareWithOwnerPortal(ctx: DocumentActorContext, tx: TenantTransaction,
  current: Awaited<ReturnType<typeof context>>, audience: OwnerPortalDocumentAudience, root?: Root) {
  if (!allowsOwnerPortalDocumentAudience(current.type?.owner_portal_visibility, audience) ||
      (current.native.resource.type === "property" || audience === "OWNER_AND_REPRESENTATIVES") &&
      current.privacy.some(value => value !== "operational")) throw new DocumentAccessError();
  await recheckAccountAuthorization(ctx, tx, current.now,
    documentAuthorityChecks(current.native, current.privacy, "export", root ?? { kind: "FILE", createdBy: ctx.actorId }),
    new DocumentAccessError());
}
type PresentedVersion=Pick<Version,"id"|"documentId"|"number"|"title"|"next"|"supersedesId"|"effectiveFrom"|"createdAt"|"createdBy">&{admission:Pick<Version["admission"],"fileName"|"contentType"|"fileSize"|"sha256"|"reason">};
function publicVersion(ctx: DocumentActorContext, current: Awaited<ReturnType<typeof context>>, root: Root, row: PresentedVersion) {
  const data = { id: row.id, documentId: row.documentId, number: row.number, title: row.title, fileName: row.admission.fileName,
    contentType: row.admission.contentType, fileSize: row.admission.fileSize, sha256: row.admission.sha256,
    supersedesId: row.supersedesId, supersededById: row.next[0]?.id ?? null, effectiveFrom: row.effectiveFrom?.toISOString() ?? null, createdAt: row.createdAt.toISOString(), createdBy: row.createdBy, reason: row.admission.reason };
  return documentVersionItemSchema.parse(present({ ...ctx.authContext, visibleDataClasses: new Set<DataClass>(current.privacy) }, "view",
    { ...current.native.resource, type: "document", id: root.id, documentId: root.id, assignedUserAccountId: root.createdBy, data }, Object.fromEntries(Object.keys(data).map(key => [key, { dataClass: current.privacy[0] }])), current.now));
}
async function historyAction(ctx: DocumentActorContext, tx: TenantTransaction, current: Awaited<ReturnType<typeof context>>, rootId: string,
  action: string, commandKey: string, commandHash: string, reason: string, before: Prisma.InputJsonValue, after: Prisma.InputJsonValue, deps: Dependencies) {
  const origin=deps.nativeGuestIdentity?nativeHistoryOrigin(ctx,rootId,deps.nativeGuestIdentity):undefined;
  if(origin){if(!after||typeof after!=="object"||Array.isArray(after))throw new DocumentConflictError();after=json({...after,guestIdentityOrigin:origin});}
  const row = await current.repository.appendAction({ documentId: rootId, action, commandKey, commandHash, reason, before, after,
    sourceFingerprint: current.native.fingerprint, actorId: ctx.actorId, occurredAt: current.now });
  await writeAuditEvent(tx, { organizationId: ctx.organizationId, actorId: origin?null:ctx.actorId,...origin?{propertyScopeId:current.native.resource.propertyId}:{}, action: "documents." + action.toLowerCase(), resourceType: "document", resourceId: row.id,
    after: json({ documentId: rootId, commandHash,...origin?{guestIdentityOrigin:origin}:{},
      ...typeof after === "object" && after !== null && "ownerPortalAudience" in after ? { ownerPortalAudience: after.ownerPortalAudience } : {}
    }), reason: "Private document reason retained in the authorized document history", requestId: deps.requestId ?? randomUUID(), occurredAt: current.now });
}
function nativeHistoryOrigin(ctx:DocumentActorContext,documentId:string,boundary:NativeGuestIdentityArchiveBoundary){
  const origin=nativeGuestIdentityDocumentProvenanceSchema.parse(boundary.provenance);
  if(boundary.documentId!==documentId||origin.organizationId!==ctx.organizationId||origin.delegatedBy!==ctx.actorId)throw new DocumentAccessError();return origin;
}
function identity(ctx: DocumentActorContext, row: Pick<Admission, "id" | "documentId" | "contentType" | "fileSize" | "sha256">) {
  return { organizationId: ctx.organizationId, documentId: row.documentId, admissionId: row.id, contentType: row.contentType as z.infer<typeof documentUploadInput>["contentType"], fileSize: row.fileSize, sha256: row.sha256 };
}
function generationInstanceOf(row:Pick<Admission,"input">){const parsed=generatedDocumentUploadInput.safeParse(row.input);return parsed.success?parsed.data.generationInstanceId:undefined;}
async function admittedContext(ctx: DocumentActorContext, tx: TenantTransaction, row: Admission, justAppendedVersionId?: string,env?:NodeJS.ProcessEnv,boundary?:NativeGuestIdentityArchiveBoundary) {
  if (signedDocumentUploadInput.safeParse(row.input).success) throw new DocumentAccessError();
  const native=nativeGuestIdentityDocumentUploadInput.safeParse(row.input);
  if(native.success){if(!boundary)throw new DocumentAccessError();const origin=nativeHistoryOrigin(ctx,row.documentId,boundary);if(origin.captureId!==native.data.guestIdentity.captureId||origin.fileId!==native.data.guestIdentity.fileId)throw new DocumentAccessError();await boundary.assertAdmission(ctx,tx,row);}else if(boundary)throw new DocumentAccessError();
  if (row.createdBy !== ctx.actorId) throw new DocumentAccessError();
  const generated=generatedDocumentUploadInput.safeParse(row.input),root = await new DocumentRepository(tx, ctx.organizationId).document(row.documentId,generated.success?generated.data.generationInstanceId:undefined); if (!root) throw new DocumentAccessError();
  const latest = row.version ? null : await new DocumentRepository(tx,ctx.organizationId).latest(root.id);
  const superseded = !row.version && (((latest?.id ?? null) !== row.supersedesId && latest?.id !== justAppendedVersionId) || root.revision !== row.expectedRevision);
  const original = { ...ctx, authContext: restoreAuthorizationCap(row.authorizationCap) }, action = row.version || superseded ? "view" : "create";
  const current = await context(ctx, tx, sourceOf(root), action, root,undefined,env), held = await context(original, tx, sourceOf(root), action, root,undefined,env);
  if (!row.version && !superseded && (row.sourceFingerprint !== current.native.fingerprint || commandFingerprint(savedPolicy.parse(row.policySnapshot)) !== commandFingerprint(current.policy))) throw new DocumentConflictError();
  const upload = documentUploadInput.safeParse(row.input);
  if (action === "create" && upload.success && upload.data.ownerPortalAudience) {
    await assertCanShareWithOwnerPortal(ctx, tx, current, upload.data.ownerPortalAudience, root);
    await assertCanShareWithOwnerPortal(original, tx, held, upload.data.ownerPortalAudience, root);
  }
  if (current.fingerprint !== held.fingerprint) throw new DocumentConflictError(); return { ...current, root, superseded };
}
async function admissionResult(ctx: DocumentActorContext, tx: TenantTransaction, row: Admission,env?:NodeJS.ProcessEnv,boundary?:NativeGuestIdentityArchiveBoundary) {
  const current = await admittedContext(ctx, tx, row,undefined,env,boundary);
  return documentUploadAdmissionSchema.parse({ recorded: true, id: row.id, documentId: row.documentId, idempotencyKey: row.commandKey, state: row.version ? "COMPLETE" : current.superseded ? "SUPERSEDED" : "ADMITTED", complete: Boolean(row.version), version: row.version ? publicVersion(ctx, current, current.root, row.version) : null,
    expected: { fileName: row.fileName, contentType: row.contentType, fileSize: row.fileSize, sha256: row.sha256,parts:storedDocumentUploadInput.parse(row.input).parts??null } });
}

/** Server composition may recover only the exact native file under independent
 * canonical source/document read authority and the original delegated cap. */
export async function readNativeGuestIdentityAdmission(actor:DocumentActorContext,tx:TenantTransaction,reference:{admissionId:string;documentId:string;captureId:string;fileId:string},env?:NodeJS.ProcessEnv){
  const ctx=actorContext(actor),repository=new DocumentRepository(tx,ctx.organizationId),row=await repository.admission(reference.admissionId);if(!row)throw new DocumentAccessError();
  const input=nativeGuestIdentityDocumentUploadInput.safeParse(row.input),root=await repository.document(row.documentId);
  if(!input.success||!root||row.documentId!==reference.documentId||input.data.guestIdentity.captureId!==reference.captureId||input.data.guestIdentity.fileId!==reference.fileId||row.createdBy!==ctx.actorId||jsonbFingerprint(row.authorizationCap)!==jsonbFingerprint(captureAuthorizationCap(ctx.authContext)))throw new DocumentAccessError();
  await context(ctx,tx,sourceOf(root),"view",root,undefined,env);return row;
}

export async function reviewDocumentUpload(actor: DocumentActorContext, raw: unknown, deps: Dependencies) {
  const ctx = actorContext(actor), input = documentUploadReviewInput.parse(raw);
  return withTenant(deps.db, ctx.organizationId, async tx => { const current = await review(ctx, tx, input,deps.env);
    return { reviewFingerprint: current.reviewFingerprint, privacy: current.privacy, number: (current.previous?.number ?? 0) + 1 }; });
}

/** Durable admission commits before any object I/O; the browser retains only its nonce. */
export async function admitDocumentUpload(actor: DocumentActorContext, raw: unknown, deps: Dependencies):Promise<z.infer<typeof documentUploadAdmissionSchema>> {
  if(deps.nativeGuestIdentity)throw new DocumentAccessError();return admitUpload(actor,documentUploadInput.parse(raw),deps);
}
/** The application supplies a real native file lease; the browser never supplies
 * a staff review fingerprint or selects the canonical document metadata. */
export async function admitNativeGuestIdentityDocumentUpload(actor:DocumentActorContext,raw:unknown,deps:Dependencies){
  const ctx=actorContext(actor),boundary=deps.nativeGuestIdentity;if(!boundary||boundary.access!=="UPLOAD")throw new DocumentAccessError();
  const input=nativeGuestIdentityDocumentUploadInput.parse(raw),draft=documentUploadReviewInput.parse(Object.fromEntries(Object.entries(input).filter(([key])=>!["idempotencyKey","reviewFingerprint","reason","guestIdentity"].includes(key))));
  const checked=await withTenant(deps.db,ctx.organizationId,async tx=>{const existing=await new DocumentRepository(tx,ctx.organizationId).byNonce(ctx.actorId,input.idempotencyKey);if(existing)return nativeGuestIdentityDocumentUploadInput.parse(existing.input).reviewFingerprint;return(await review(ctx,tx,draft,deps.env,boundary)).reviewFingerprint;});
  return admitUpload(ctx,nativeGuestIdentityDocumentUploadInput.parse({...input,reviewFingerprint:checked}),deps);
}
async function admitUpload(actor:DocumentActorContext,input:z.infer<typeof documentUploadInput>|z.infer<typeof nativeGuestIdentityDocumentUploadInput>,deps:Dependencies):Promise<z.infer<typeof documentUploadAdmissionSchema>>{
  const ctx = actorContext(actor), inputReview = documentUploadReviewInput.parse(Object.fromEntries(Object.entries(input).filter(([key]) => !["idempotencyKey", "reviewFingerprint", "reason","guestIdentity"].includes(key)))), commandHash = commandFingerprint(input);
  const prepared=deps.preparedTemplate?Buffer.from(deps.preparedTemplate):null;
  if(prepared){if(input.contentType!==documentTemplateMediaType||!input.templateKey)throw new DocumentConflictError();validateDocumentTemplateBytes({...input,templateKey:input.templateKey},prepared);}
  const rate = await withTenant(deps.db, ctx.organizationId, async tx => {
    const repository = new DocumentRepository(tx, ctx.organizationId), existing = await repository.byNonce(ctx.actorId, input.idempotencyKey);
    if (await repository.instanceByNonce(ctx.actorId, input.idempotencyKey) || await repository.signatureByNonce(ctx.actorId, input.idempotencyKey) || await repository.providerPreparationByNonce(ctx.actorId, input.idempotencyKey)) throw new DocumentConflictError();
    if (existing) { if (existing.commandHash !== commandHash) throw new DocumentConflictError(); return { kind:"recovered" as const,receipt:await admissionResult(ctx, tx, existing,deps.env,deps.nativeGuestIdentity) }; }
    if(input.contentType===documentTemplateMediaType&&!prepared)throw new DocumentConfigurationError();
    const current = await review(ctx, tx, inputReview,deps.env,deps.nativeGuestIdentity); if (current.reviewFingerprint !== input.reviewFingerprint) throw new DocumentConflictError();
    const budget = current.policy.value.upload_admission;
    const decision = await consumeRateLimit(tx, ctx.organizationId, { key: "document-archive:" + ctx.actorId, limit: budget.max_requests, windowSeconds: budget.window_seconds, now: current.now });
    return { kind:"rate" as const,allowed: decision.allowed,resetAt:decision.resetAt };
  });
  if (rate.kind==="recovered") return rate.receipt;
  if (!rate.allowed) throw new DocumentRateLimitError(rate.resetAt);
  return withTenant(deps.db, ctx.organizationId, async tx => {
    const repository = new DocumentRepository(tx, ctx.organizationId); await repository.lock("nonce:" + ctx.actorId + ":" + input.idempotencyKey);
    if (await repository.instanceByNonce(ctx.actorId, input.idempotencyKey) || await repository.signatureByNonce(ctx.actorId, input.idempotencyKey) || await repository.providerPreparationByNonce(ctx.actorId, input.idempotencyKey)) throw new DocumentConflictError();
    const existing = await repository.byNonce(ctx.actorId, input.idempotencyKey); if (existing) { if (existing.commandHash !== commandHash) throw new DocumentConflictError(); return admissionResult(ctx, tx, existing,deps.env,deps.nativeGuestIdentity); }
    if (input.documentId) await repository.lock("root:" + input.documentId);
    const current = await review(ctx, tx, inputReview,deps.env,deps.nativeGuestIdentity); if (current.reviewFingerprint !== input.reviewFingerprint) throw new DocumentConflictError();
    let root = current.root;
    if (!root) {
      root = await repository.appendDocument({ ...deps.nativeGuestIdentity?{id:deps.nativeGuestIdentity.documentId}:{},sourceKind: input.source.kind, sourceId: input.source.id,...documentSourceForeignKeys(input.source),
        typeKey: input.typeKey, kind: input.kind, locale: input.locale, title: input.title, privacy: current.privacy, sourceSnapshot: json(current.native.snapshot), policySnapshot: json(current.policy),
        commandKey: input.idempotencyKey, commandHash, createdBy: ctx.actorId, createdAt: current.now });
      await historyAction(ctx, tx, current, root.id, "CREATED", input.idempotencyKey, commandHash, input.reason, {}, { document: await repository.snapshot(root.id) }, deps);
      if (input.kind === "TEMPLATE" && input.templateKey) {
        await repository.appendTemplate({ documentId: root.id, key: input.templateKey, locale: input.locale, createdBy: ctx.actorId, createdAt: current.now });
        await historyAction(ctx, tx, current, root.id, "TEMPLATE_CREATED", input.idempotencyKey, commandHash, input.reason, {}, { documentId: root.id }, deps);
      }
    }
    const before = await repository.snapshot(root.id), changed = root.privacy.join("\0") !== current.privacy.join("\0");
    if (changed) root = await repository.protect(root.id, root.revision, current.privacy);
    const id = randomUUID(), objectIdentity = identity(ctx, { ...input, id, documentId: root.id });
    const payloadCipher=prepared&&input.templateKey?sealDocumentTemplatePayload({...objectIdentity,templateKey:input.templateKey,locale:input.locale},prepared,deps.env):null;
    await repository.appendAdmission({ id, documentId: root.id, supersedesId: input.supersedesId, expectedRevision: root.revision,
      authorizationCap: json(captureAuthorizationCap(ctx.authContext)), policySnapshot: json(current.policy), sourceFingerprint: current.native.fingerprint,
      input: json(input), commandKey: input.idempotencyKey, commandHash, fileName: input.fileName, contentType: input.contentType, fileSize: input.fileSize, sha256: input.sha256,
      storageKey: documentObjectKey(objectIdentity), payloadCipher, reason: input.reason, createdBy: ctx.actorId, createdAt: current.now });
    await historyAction(ctx, tx, current, root.id, "ADMITTED", input.idempotencyKey, commandHash, input.reason, changed ? json(before) : {},
      json({ admissionId: id, document: await repository.snapshot(root.id) }), deps);
    const final = await context(ctx, tx, input.source, "create", await repository.document(root.id) ?? undefined, inputReview,deps.env);
    if (current.native.fingerprint !== final.native.fingerprint || commandFingerprint(current.policy) !== commandFingerprint(final.policy)) throw new DocumentConflictError();
    const row = await repository.admission(id); if (!row) throw new DocumentConflictError();if(deps.nativeGuestIdentity)await deps.nativeGuestIdentity.recordAdmission(ctx,tx,row);return admissionResult(ctx, tx, row,deps.env,deps.nativeGuestIdentity);
  });
}

export async function recoverDocumentUpload(actor: DocumentActorContext, raw: unknown, deps: Dependencies) {
  const ctx = actorContext(actor), input = documentRecoveryInput.parse(raw);
  return withTenant(deps.db, ctx.organizationId, async tx => {
    const repository = new DocumentRepository(tx, ctx.organizationId); await repository.lock("nonce:" + ctx.actorId + ":" + input.idempotencyKey);
    if (await repository.instanceNonceOwner(input.idempotencyKey) || await repository.signatureNonceOwner(input.idempotencyKey) || await repository.providerPreparationNonceOwner(input.idempotencyKey)) throw new DocumentAccessError();
    const row = await repository.byNonce(ctx.actorId, input.idempotencyKey); if (row) return admissionResult(ctx, tx, row,deps.env,deps.nativeGuestIdentity);
    if (await repository.nonceOwner(input.idempotencyKey)) throw new DocumentAccessError();
    const current = await authContextForAccountInTransaction(tx,ctx.organizationId,ctx.actorId);
    if ([ctx.authContext,current].some(authority => ["document:view","document:create"].some(key => !authority.permissions.has(key)))) throw new DocumentAccessError();
    return { recorded: false as const, id: null, documentId: null, idempotencyKey: input.idempotencyKey, complete: false as const, version: null, expected: null };
  });
}

const uploadReference = z.object({ admissionId: z.uuid() }).strict();
// Guest publication seals the version, retention and audit together after object I/O.
const guestIdentityPublicationTransaction = { timeout: 75_000 };
export async function uploadDocumentBytes(actor: DocumentActorContext, raw: unknown, bytes: Uint8Array, deps: Dependencies) {
  if(deps.nativeGuestIdentity&&deps.nativeGuestIdentity.access!=="UPLOAD")throw new DocumentAccessError();
  const ctx = actorContext(actor), input = uploadReference.parse(raw);
  const captured = await withTenant(deps.db, ctx.organizationId, async tx => {
    const row = await new DocumentRepository(tx, ctx.organizationId).admission(input.admissionId); if (!row) throw new DocumentAccessError();
    const current = await admittedContext(ctx, tx, row, undefined,deps.env,deps.nativeGuestIdentity);
    if (current.superseded) throw new DocumentConflictError();
    if (bytes.length !== row.fileSize || createHash("sha256").update(bytes).digest("hex") !== row.sha256) throw new DocumentConflictError();
    const parts=storedDocumentUploadInput.parse(row.input).parts;
    if(row.contentType===documentTemplateMediaType){const original=storedDocumentUploadInput.parse(row.input);if(!original.templateKey||!row.payloadCipher)throw new DocumentConflictError();validateDocumentTemplateBytes({...identity(ctx,row),templateKey:original.templateKey,locale:original.locale},bytes);}
    if(parts&&parts.hashes.some((hash,index)=>createHash("sha256").update(bytes.subarray(index*documentUploadChunkBytes,(index+1)*documentUploadChunkBytes)).digest("hex")!==hash))throw new DocumentConflictError();
    if(nativeGuestIdentityDocumentUploadInput.safeParse(row.input).success)assertNativeGuestIdentityMediaFraming(row.contentType,bytes,row.fileSize);
    const retention=deps.nativeGuestIdentity&&!row.version?await deps.nativeGuestIdentity.reserveRetention(ctx,tx,row):null;
    return { row, retention, ttl: current.policy.value.storage_url_seconds, result: row.version ? await admissionResult(ctx, tx, row,deps.env,deps.nativeGuestIdentity) : null };
  });
  if (captured.result) return captured.result;
  if(captured.retention&&!captured.retention.allowed)throw new DocumentRateLimitError(captured.retention.resetAt);
  if (!deps.objects) throw new DocumentConfigurationError();
  const stored = await deps.objects.put(identity(ctx, captured.row), bytes, captured.ttl);
  return withTenant(deps.db, ctx.organizationId, async tx => {
    const repository = new DocumentRepository(tx, ctx.organizationId); await repository.lock("root:" + captured.row.documentId);
    const row = await repository.admission(input.admissionId); if (!row) throw new DocumentAccessError();
    const current = await admittedContext(ctx, tx, row, undefined,deps.env,deps.nativeGuestIdentity);
    if (current.superseded) throw new DocumentConflictError();
    if (!row.version) {
      const previous = await repository.latest(row.documentId); if ((previous?.id ?? null) !== row.supersedesId) throw new DocumentConflictError();
      const originalInput = storedDocumentUploadInput.parse(row.input), version = await repository.appendVersion({ documentId: row.documentId, admissionId: row.id, number: (previous?.number ?? 0) + 1,
        title: originalInput.title, supersedesId: row.supersedesId, effectiveFrom: originalInput.effectiveFrom ? new Date(originalInput.effectiveFrom) : null,
        cipherSize: stored.cipherSize, cipherSha256: stored.cipherSha256, keyVersion: stored.keyVersion, createdBy: ctx.actorId, createdAt: current.now });
      if(deps.nativeGuestIdentity){if(!captured.retention)throw new DocumentAccessError();await deps.nativeGuestIdentity.publishVersion(ctx,tx,row,version,captured.retention);}
      const priorPublication = previous ? documentUploadInput.safeParse(previous.admission.input).data?.ownerPortalAudience : undefined;
      await historyAction(ctx, tx, current, row.documentId, "VERSION_ADDED", row.commandKey, row.commandHash, row.reason, {}, {
        versionId: version.id, admissionId: row.id,
        ...originalInput.ownerPortalAudience || priorPublication ? { ownerPortalAudience: originalInput.ownerPortalAudience ?? null } : {}
      }, deps);
      const final = await admittedContext(ctx, tx, row, version.id,deps.env,deps.nativeGuestIdentity); if (current.fingerprint !== final.fingerprint) throw new DocumentConflictError();
    }
    const complete = await repository.admission(row.id); if (!complete?.version) throw new DocumentConflictError(); return admissionResult(ctx, tx, complete,deps.env,deps.nativeGuestIdentity);
  }, deps.nativeGuestIdentity ? guestIdentityPublicationTransaction : undefined);
}

const partReference=z.object({admissionId:z.uuid(),index:z.number().int().min(0)}).strict();
export async function uploadDocumentPart(actor:DocumentActorContext,raw:unknown,bytes:Uint8Array,deps:Dependencies){
  if(deps.nativeGuestIdentity&&deps.nativeGuestIdentity.access!=="UPLOAD")throw new DocumentAccessError();
  const ctx=actorContext(actor),input=partReference.parse(raw);
  const captured=await withTenant(deps.db,ctx.organizationId,async tx=>{
    const repository=new DocumentRepository(tx,ctx.organizationId),row=await repository.admission(input.admissionId);if(!row)throw new DocumentAccessError();
    const current=await admittedContext(ctx, tx, row, undefined,deps.env,deps.nativeGuestIdentity),parts=storedDocumentUploadInput.parse(row.input).parts;if(!parts||current.superseded)throw new DocumentConflictError();
    const contract=documentPartContract(identity(ctx,row),input.index,parts);
    if(bytes.length!==contract.size||createHash("sha256").update(bytes).digest("hex")!==contract.sha256)throw new DocumentConflictError();
    if(nativeGuestIdentityDocumentUploadInput.safeParse(row.input).success)assertNativeGuestIdentityMediaPart(row.contentType,bytes,input.index,parts);
    const budget=current.policy.value.upload_transport;if(!budget)throw new DocumentConfigurationError();
    const decision=await consumeRateLimit(tx,ctx.organizationId,{key:"document-parts:"+ctx.actorId,limit:budget.max_requests,windowSeconds:budget.window_seconds,now:current.now});
    return{row,parts,sha256:contract.sha256,fingerprint:current.fingerprint,ttl:current.policy.value.storage_url_seconds,allowed:decision.allowed,resetAt:decision.resetAt};
  });
  if(!captured.allowed)throw new DocumentRateLimitError(captured.resetAt);
  if(!captured.row.version){if(!deps.objects)throw new DocumentConfigurationError();await deps.objects.putPart(identity(ctx,captured.row),input.index,captured.parts,bytes,captured.ttl);}
  return withTenant(deps.db,ctx.organizationId,async tx=>{
    const repository=new DocumentRepository(tx,ctx.organizationId),row=await repository.admission(input.admissionId);if(!row)throw new DocumentAccessError();
    const current=await admittedContext(ctx, tx, row, undefined,deps.env,deps.nativeGuestIdentity);if(current.superseded||current.fingerprint!==captured.fingerprint)throw new DocumentConflictError();
    const origin=deps.nativeGuestIdentity?nativeHistoryOrigin(ctx,row.documentId,deps.nativeGuestIdentity):undefined;
    await writeAuditEvent(tx,{organizationId:ctx.organizationId,actorId:origin?null:ctx.actorId,...origin?{propertyScopeId:current.native.resource.propertyId}:{},action:"documents.upload_part_saved",resourceType:"document",resourceId:row.documentId,
      after:json({documentId:row.documentId,admissionId:row.id,index:input.index,...origin?{guestIdentityOrigin:origin}:{}}),requestId:deps.requestId??randomUUID(),occurredAt:current.now});
    const final=await admittedContext(ctx, tx, row, undefined,deps.env,deps.nativeGuestIdentity);if(final.superseded||current.fingerprint!==final.fingerprint)throw new DocumentConflictError();
    return documentPartReceiptSchema.parse({admissionId:row.id,idempotencyKey:row.commandKey,index:input.index,sha256:captured.sha256});
  });
}

export async function completeDocumentParts(actor:DocumentActorContext,raw:unknown,deps:Dependencies){
  if(deps.nativeGuestIdentity&&deps.nativeGuestIdentity.access!=="UPLOAD")throw new DocumentAccessError();
  const ctx=actorContext(actor),input=uploadReference.parse(raw),captured=await withTenant(deps.db,ctx.organizationId,async tx=>{
    const row=await new DocumentRepository(tx,ctx.organizationId).admission(input.admissionId);if(!row)throw new DocumentAccessError();
    const current=await admittedContext(ctx, tx, row, undefined,deps.env,deps.nativeGuestIdentity),original=storedDocumentUploadInput.parse(row.input),parts=original.parts??null;
    const generated=original.kind==="INSTANCE"?generatedDocumentUploadInput.parse(original):null;
    if(current.superseded||!parts&&row.contentType!==documentTemplateMediaType&&!generated)throw new DocumentConflictError();
    if(generated&&(!row.payloadCipher||current.root.instance?.id!==generated.generationInstanceId))throw new DocumentConflictError();
    if(row.contentType===documentTemplateMediaType&&(!original.templateKey||!row.payloadCipher))throw new DocumentConflictError();
    const template=row.contentType===documentTemplateMediaType&&original.templateKey?{...identity(ctx,row),templateKey:original.templateKey,locale:original.locale}:null;
    const result=row.version?await admissionResult(ctx, tx, row,deps.env,deps.nativeGuestIdentity):null;if(result)return{row,parts,template,generated,ttl:current.policy.value.storage_url_seconds,result,decision:null};
    const budget=current.policy.value.upload_transport;if(!budget)throw new DocumentConfigurationError();
    const decision=await consumeRateLimit(tx,ctx.organizationId,{key:"document-parts:"+ctx.actorId,limit:budget.max_requests,windowSeconds:budget.window_seconds,now:current.now});
    return{row,parts,template,generated,ttl:current.policy.value.storage_url_seconds,result:null,decision};
  });
  if(captured.result)return captured.result;if(captured.decision&&!captured.decision.allowed)throw new DocumentRateLimitError(captured.decision.resetAt);
  if(captured.template&&captured.row.payloadCipher)return uploadDocumentBytes(ctx,input,openDocumentTemplatePayload(captured.template,captured.row.payloadCipher,deps.env),deps);
  if(captured.generated&&captured.row.payloadCipher)return uploadDocumentBytes(ctx,input,openGeneratedDocumentPayload(identity(ctx,captured.row),captured.row.payloadCipher,deps.env),deps);
  const parts=captured.parts;if(!parts)throw new DocumentConflictError();
  if(!deps.objects)throw new DocumentConfigurationError();const objects=deps.objects,chunks:Buffer[]=[];
  for(let offset=0;offset<parts.hashes.length;offset+=4){const indices=Array.from({length:Math.min(4,parts.hashes.length-offset)},(_,index)=>offset+index);
    chunks.push(...await Promise.all(indices.map(index=>objects.readPart(identity(ctx,captured.row),index,parts,captured.ttl))));}
  return uploadDocumentBytes(ctx,input,Buffer.concat(chunks),deps);
}

const historyInput = z.object({ documentId: z.uuid(), before: z.number().int().positive().optional(),format:z.literal(documentEffectiveHistoryFormat).optional() }).strict();
export async function readDocumentHistory(actor: DocumentActorContext, raw: unknown, deps: Dependencies) {
  const ctx = actorContext(actor), input = historyInput.parse(raw);
  return withTenant(deps.db, ctx.organizationId, async tx => {
    const repository = new DocumentRepository(tx, ctx.organizationId), root = await repository.document(input.documentId); if (!root) throw new DocumentAccessError();
    const current = await context(ctx, tx, sourceOf(root), "view", root, undefined, deps.env);
    await repository.lock("root:"+root.id);
    const observedAt=await repository.clock(),rows = await repository.versions(root.id, input.before),effective=input.format?await repository.effectiveVersion(root.id,observedAt):null,data = { id: root.id, source: sourceOf(root), typeKey: root.typeKey, ...retainedDocumentCategory(root.policySnapshot,root.typeKey), kind: root.kind, locale: root.locale,
      title: root.title, privacy: current.privacy, revision: root.revision.toString(), createdAt: root.createdAt.toISOString(), archivedAt: root.archivedAt?.toISOString() ?? null, templateKey: root.template?.key ?? null, ...current.signedArtifact ? { signedArtifact: current.signedArtifact } : {} };
    const document = documentItemSchema.parse(present({ ...ctx.authContext, visibleDataClasses: new Set<DataClass>(current.privacy) }, "view",
      { ...current.native.resource, type: "document", id: root.id, documentId: root.id, assignedUserAccountId: root.createdBy, data }, {}, current.now));
    const history={ document, versions: rows.slice(0,50).map(row => publicVersion(ctx, current, root, row)), next: rows.length>50 ? rows[49].number : null },result=input.format?documentEffectiveHistorySchema.parse({...history,observedAt:observedAt.toISOString(),effectiveVersion:effective?{id:effective.id,number:effective.number,effectiveAt:(effective.effectiveFrom??effective.createdAt).toISOString()}:null}):documentHistorySchema.parse(history);
    await writeAuditEvent(tx, { organizationId: ctx.organizationId, actorId: ctx.actorId, action: "documents.history_read", reason: "Retrieve authorized document versions and archive evidence.", resourceType: "document", resourceId: root.id,
      after: { documentId: root.id, count: result.versions.length }, requestId: deps.requestId ?? randomUUID(), occurredAt: current.now });
    const finalRoot = await repository.document(root.id); if (!finalRoot) throw new DocumentAccessError();
    const final = await context(ctx, tx, sourceOf(finalRoot), "view", finalRoot, undefined, deps.env); if (final.fingerprint !== current.fingerprint) throw new DocumentConflictError(); return result;
  });
}

export async function downloadDocumentVersion(actor: DocumentActorContext, raw: unknown, deps: Dependencies) {
  const ctx = actorContext(actor);
  const input = z.object({ versionId: z.uuid(), ownerPortalPropertyId: z.uuid().optional() }).strict().parse(raw);
  const authorizeDownload = async (tx: TenantTransaction, root: Root, row: Version) => {
    if (input.ownerPortalPropertyId) return checkOwnerPortalDocumentDownload(ctx, tx, input.ownerPortalPropertyId, root, row);
    const current = await context(ctx, tx, sourceOf(root), "export", root, undefined, deps.env);
    return { fingerprint: current.fingerprint, now: current.now, ttl: current.policy.value.storage_url_seconds };
  };
  const captured = await withTenant(deps.db, ctx.organizationId, async tx => {
    const repository = new DocumentRepository(tx, ctx.organizationId), row = await repository.version(input.versionId); if (!row) throw new DocumentAccessError();
    const root = await repository.document(row.documentId,generationInstanceOf(row.admission)); if (!root) throw new DocumentAccessError();
    return { row, root, ...await authorizeDownload(tx, root, row) };
  });
  if (!deps.objects) throw new DocumentConfigurationError();
  const bytes = await deps.objects.read(identity(ctx, captured.row.admission), captured.row, captured.ttl);
  return withTenant(deps.db, ctx.organizationId, async tx => {
    const repository = new DocumentRepository(tx, ctx.organizationId), root = await repository.document(captured.root.id,generationInstanceOf(captured.row.admission)); if (!root) throw new DocumentAccessError();
    const current = await authorizeDownload(tx, root, captured.row); if (current.fingerprint !== captured.fingerprint) throw new DocumentConflictError();
    await writeAuditEvent(tx, { organizationId: ctx.organizationId, actorId: ctx.actorId, action: "documents.version_downloaded", resourceType: "document", resourceId: root.id,
      propertyScopeId: input.ownerPortalPropertyId,
      after: { documentId: root.id, versionId: captured.row.id }, requestId: deps.requestId ?? randomUUID(), occurredAt: current.now });
    const finalRoot = await repository.document(root.id,generationInstanceOf(captured.row.admission)); if (!finalRoot) throw new DocumentAccessError();
    const final = await authorizeDownload(tx, finalRoot, captured.row); if (final.fingerprint !== captured.fingerprint) throw new DocumentConflictError();
    return { bytes, fileName: captured.row.admission.fileName, contentType: captured.row.admission.contentType };
  });
}

/** Generation reads the same authenticated original retained before object I/O, after complete archive/source export authorization. */
export async function readDocumentTemplateDefinition(actor: DocumentActorContext, raw: unknown, deps: Dependencies) {
  const ctx = actorContext(actor), input = z.object({ versionId: z.uuid() }).strict().parse(raw);
  return withTenant(deps.db, ctx.organizationId, async tx => {
    const repository = new DocumentRepository(tx, ctx.organizationId), row = await repository.version(input.versionId);
    if (!row) throw new DocumentAccessError();
    const root = await repository.document(row.documentId); if (!root || root.kind !== "TEMPLATE" || !root.template) throw new DocumentAccessError();
    const current = await context(ctx, tx, sourceOf(root), "export", root,undefined,deps.env);
    if (root.archivedAt || current.native.archived || row.admission.contentType !== documentTemplateMediaType || !row.admission.payloadCipher) throw new DocumentConflictError();
    const locale = z.enum(["en", "fr", "ar"]).parse(root.locale), bytes = openDocumentTemplatePayload({ ...identity(ctx, row.admission), templateKey: root.template.key, locale }, row.admission.payloadCipher, deps.env), definition = decodeDocumentTemplate(bytes);
    await writeAuditEvent(tx, { organizationId: ctx.organizationId, actorId: ctx.actorId, action: "documents.template_read_for_generation", reason: "Retrieve the authorized template version for document generation.", resourceType: "document", resourceId: root.id,
      after: { documentId: root.id, versionId: row.id }, requestId: deps.requestId ?? randomUUID(), occurredAt: current.now });
    const latest = await repository.document(root.id); if (!latest) throw new DocumentAccessError();
    const final = await context(ctx, tx, sourceOf(latest), "export", latest,undefined,deps.env); if (final.fingerprint !== current.fingerprint) throw new DocumentConflictError();
    return { definition, versionId: row.id, documentId: root.id, sha256: row.admission.sha256, typeKey: root.typeKey, templateKey: root.template.key, locale,
      rootRevision: root.revision.toString(), sourceFingerprint: current.native.fingerprint, policyFingerprint: commandFingerprint(current.policy), privacy: current.privacy, fingerprint: current.fingerprint };
  });
}
