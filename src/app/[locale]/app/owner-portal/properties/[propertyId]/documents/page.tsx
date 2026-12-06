import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { z } from "zod";
import { EmptyState, OwnerShell, ShellHeader } from "@/design-system/shells";
import { safeLocale } from "@/i18n/routing";
import { auth } from "@/platform/auth/session";
import { accountActorContextFromSession } from "@/platform/authz/session-context";
import { prisma } from "@/platform/db/client";
import { readOwnerPortalDocuments } from "@/modules/documents/application/owner-portal-document-access";
import { DocumentAccessError, DocumentConflictError } from "@/modules/documents/domain/document-command";
import { OwnerDocumentDownload } from "@/modules/documents/ui/owner-document-download";

export default async function OwnerDocumentsPage({ params, searchParams }: {
  params: Promise<{ locale: string; propertyId: string }>;
  searchParams: Promise<{ before?: string | string[] }>;
}) {
  const [{ locale: requested, propertyId }, query, session] = await Promise.all([params, searchParams, auth()]);
  const locale = safeLocale(requested);
  setRequestLocale(locale);
  if (!session) redirect(`/${locale}/login`);
  const input = z.object({ propertyId: z.uuid(), before: z.uuid().optional() }).safeParse({ propertyId, before: query.before });
  if (!input.success) notFound();

  const [actor, t] = await Promise.all([accountActorContextFromSession(session), getTranslations("OwnerPortal")]);
  if (!actor) notFound();
  const archive = await readOwnerPortalDocuments(actor, input.data, { db: prisma }).catch((error: unknown) => {
    if (error instanceof DocumentAccessError) notFound();
    if (error instanceof DocumentConflictError) return null;
    throw error;
  });
  const propertyPath = `/${locale}/app/owner-portal/properties/${propertyId}`;
  const documentsPath = `${propertyPath}/documents`;
  const backPath = archive?.directOwner ? propertyPath : `${propertyPath}/reservations`;
  const scope = `${actor.organizationId}.${actor.actorId}`;

  return <OwnerShell className="resource-page" testId="owner-documents">
    <ShellHeader title={t("documents.title")} eyebrow={archive?.propertyName ?? t("eyebrow")}
      actions={archive ? <Link className="secondary-button" href={backPath}>{t("documents.back")}</Link> : undefined} />
    {!archive ? <EmptyState>
      <Link href={documentsPath}>{t("documents.reload")}</Link>
    </EmptyState> : <>
      {archive.items.length ? <ul className="resource-list">
        {archive.items.map(item => <li key={item.id} className="resource-row">
          <div><strong dir="auto">{item.title}</strong><p dir="auto">{item.fileName}</p></div>
          <OwnerDocumentDownload key={`${scope}:${propertyId}:${item.versionId}`} scope={scope}
            propertyId={propertyId} versionId={item.versionId} fileName={item.fileName} />
        </li>)}
      </ul> : <EmptyState tone="motif">{t("documents.empty")}</EmptyState>}
      {archive.next ? <Link className="secondary-button" href={`${documentsPath}?before=${archive.next}`}>{t("documents.more")}</Link> : null}
    </>}
  </OwnerShell>;
}
