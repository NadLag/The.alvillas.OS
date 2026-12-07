import { randomUUID } from "node:crypto";
import { z } from "zod";
import { writeAuditEvent } from "@/platform/audit/audit-writer";
import { authContextForAccountInTransaction } from "@/platform/authz/account-context";
import { authorize } from "@/platform/authz/authorize";
import { assertAccountAuthorization } from "@/platform/authz/current-authority";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { withTenant, type TenantTransaction, type TenantTransactionRunner } from "@/platform/db/tenant";
import { commandFingerprint, jsonbFingerprint } from "@/platform/http/command-fingerprint";
import { legacyDirectOwnerIds, ownerPropertyAccessRows } from "@/platform/authz/owner-property-access-repository";
import { ownerPortalPermissions } from "@/platform/owner-portal/capabilities";
import type { DocumentActorContext } from "./document-archive";
import { DocumentAccessError, DocumentConflictError, documentUploadInput } from "../domain/document-command";
import { allowsOwnerPortalDocumentAudience, documentArchivePolicyKey, documentArchivePolicySchema, retainDocumentPrivacy, type DocumentTypePolicy } from "../domain/document-policy";
import { DocumentRepository, documentSourceRuleScopes } from "../infrastructure/document-repository";

type OwnerFile = Pick<NonNullable<Awaited<ReturnType<DocumentRepository["document"]>>>,
  "id" | "sourceKind" | "sourceId" | "kind" | "archivedAt" | "typeKey" | "privacy" | "revision">;
type OwnerFileVersion = { id: string; admission: { input: unknown; fileName: string; policySnapshot: unknown } };
type OwnerSource = {
  kind: "PROPERTY" | "OWNER";
  id: string;
  directOwner: boolean;
  canViewFinances: boolean;
  types: DocumentTypePolicy[];
  ttl: number;
  fingerprint: string;
};
const pageSize = 40;
const savedPolicySchema = z.object({ value: documentArchivePolicySchema });

function permitsOwner(type: DocumentTypePolicy, directOwner: boolean) {
  return type.owner_portal_visibility === "OWNER_AND_REPRESENTATIVES" ||
    directOwner && type.owner_portal_visibility === "OWNER";
}

async function ownerDocumentSources(actor: DocumentActorContext, tx: TenantTransaction, propertyId: string) {
  const repository = new DocumentRepository(tx, actor.organizationId);
  const [now, stored, links, legacy] = await Promise.all([
    repository.clock(),
    authContextForAccountInTransaction(tx, actor.organizationId, actor.actorId),
    ownerPropertyAccessRows(tx, actor.organizationId, actor.actorId, propertyId),
    legacyDirectOwnerIds(tx, actor.organizationId, actor.actorId)
  ]);
  if (actor.authContext.organizationId !== actor.organizationId || actor.authContext.userAccountId !== actor.actorId) throw new DocumentAccessError();
  function canRead(link: (typeof links)[number], type: "owner_portal_property" | "owner_statement") {
    const resource = { type, organizationId: actor.organizationId, id: propertyId, propertyId, ownerId: link.ownerId };
    // Earlier direct grants carry the portal capabilities through the active
    // owner link. They never confer general archive access or delegate rights.
    if (link.canViewFinances && legacy.has(link.ownerId)) {
      return authorize({ organizationId: actor.organizationId, permissions: ownerPortalPermissions,
        scopes: [{ organizationId: actor.organizationId, resourceType: type, resourceId: propertyId }] }, "view", resource, now);
    }
    try {
      assertAccountAuthorization(actor, stored, now, [{ action: "view", resource }], new DocumentAccessError());
      return true;
    } catch (error) {
      if (error instanceof DocumentAccessError) return false;
      throw error;
    }
  }
  const owners = links.filter(link => canRead(link, "owner_portal_property"));
  if (owners.length === 0) throw new DocumentAccessError();
  const directOwner = owners.some(owner => owner.canViewFinances);
  const references = [
    { kind: "PROPERTY" as const, id: propertyId, directOwner, canViewFinances: false },
    ...owners.map(owner => ({ kind: "OWNER" as const, id: owner.ownerId, directOwner: owner.canViewFinances,
      canViewFinances: owner.canViewFinances && canRead(owner, "owner_statement") }))
  ];
  const rules = new ConfigRuleRepository(tx, actor.organizationId);
  const sources: OwnerSource[] = [];
  for (const { kind, id, directOwner, canViewFinances } of references) {
    const native = await repository.documentSource({ kind, id });
    if (!native || native.archived) continue;
    const rule = await rules.resolve({ key: documentArchivePolicyKey, scopes: documentSourceRuleScopes(native.resource), asOf: now });
    const value = documentArchivePolicySchema.safeParse(rule?.value);
    if (!rule || !value.success) continue;
    const types = value.data.types.filter(type => type.sources.includes(kind) && permitsOwner(type, directOwner));
    if (types.length) sources.push({ kind, id, directOwner, canViewFinances, types,
      ttl: value.data.storage_url_seconds, fingerprint: commandFingerprint({ native: native.fingerprint, rule: rule.id, types, directOwner, canViewFinances }) });
  }
  return { repository, now, sources, directOwner, propertyName: owners[0].propertyName };
}

function shareMatches(source: OwnerSource, root: OwnerFile, version: OwnerFileVersion) {
  if (root.kind !== "FILE" || root.archivedAt || root.sourceKind !== source.kind || root.sourceId !== source.id) return false;
  const original = savedPolicySchema.safeParse(version.admission.policySnapshot);
  const recorded = original.success ? original.data.value.types.find(type => type.key === root.typeKey) : undefined;
  const current = source.types.find(type => type.key === root.typeKey);
  if (!recorded || !recorded.sources.includes(source.kind) || !current) return false;
  const admission = documentUploadInput.safeParse(version.admission.input);
  if (!admission.success || admission.data.kind !== "FILE" ||
      admission.data.source.kind !== source.kind || admission.data.source.id !== source.id || admission.data.typeKey !== root.typeKey) return false;
  const audience = admission.data.ownerPortalAudience;
  if (!audience || (!source.directOwner && audience !== "OWNER_AND_REPRESENTATIVES") ||
      !allowsOwnerPortalDocumentAudience(recorded.owner_portal_visibility, audience) ||
      !allowsOwnerPortalDocumentAudience(current.owner_portal_visibility, source.directOwner ? "OWNER" : audience)) return false;
  const privacy = retainDocumentPrivacy(root.privacy, [...recorded.privacy, ...current.privacy], source.kind);
  if ((source.kind === "PROPERTY" || audience === "OWNER_AND_REPRESENTATIVES") && privacy.some(value => value !== "operational")) return false;
  return source.canViewFinances || !privacy.includes("financial");
}

export async function checkOwnerPortalDocumentDownload(actor: DocumentActorContext, tx: TenantTransaction,
  propertyId: string, root: OwnerFile, version: OwnerFileVersion) {
  const access = await ownerDocumentSources(actor, tx, propertyId);
  const source = access.sources.find(row => row.kind === root.sourceKind && row.id === root.sourceId);
  if (!source || !shareMatches(source, root, version) ||
      (await access.repository.effectiveVersion(root.id, access.now))?.id !== version.id) throw new DocumentAccessError();
  return { now: access.now, ttl: source.ttl, fingerprint: commandFingerprint({
    propertyId, source: source.fingerprint, versionId: version.id, rootRevision: root.revision.toString(), privacy: root.privacy
  }) };
}

async function ownerArchivePage(actor: DocumentActorContext, tx: TenantTransaction, propertyId: string, before?: string) {
  const { repository, now, sources, directOwner, propertyName } = await ownerDocumentSources(actor, tx, propertyId);
  const rows = sources.length ? await repository.ownerPortalFiles(sources, now, pageSize + 1, before) : [];
  const items = rows.slice(0, pageSize).flatMap(root => {
    const source = sources.find(row => row.kind === root.sourceKind && row.id === root.sourceId);
    const version = root.version;
    return source && version && shareMatches(source, root, version)
      ? [{ id: root.id, title: version.title, versionId: version.id, fileName: version.admission.fileName }] : [];
  });
  return { now, data: { propertyName, directOwner, items, next: rows.length > pageSize ? rows[pageSize - 1].id : null } };
}

export async function readOwnerPortalDocuments(actor: DocumentActorContext, raw: unknown,
  deps: { db: TenantTransactionRunner; requestId?: string }) {
  const { propertyId, before } = z.object({ propertyId: z.uuid(), before: z.uuid().optional() }).strict().parse(raw);
  return withTenant(deps.db, actor.organizationId, async tx => {
    const result = await ownerArchivePage(actor, tx, propertyId, before);
    await writeAuditEvent(tx, { organizationId: actor.organizationId, actorId: actor.actorId, action: "documents.owner_portal_read",
      resourceType: "property", resourceId: propertyId, propertyScopeId: propertyId, after: { count: result.data.items.length },
      requestId: deps.requestId ?? randomUUID(), occurredAt: result.now });
    const final = await ownerArchivePage(actor, tx, propertyId, before);
    if (jsonbFingerprint(final.data) !== jsonbFingerprint(result.data)) throw new DocumentConflictError();
    return final.data;
  });
}
