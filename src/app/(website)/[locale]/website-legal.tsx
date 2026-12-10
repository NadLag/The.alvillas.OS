import Link from "next/link";
import { unstable_cache } from "next/cache";
import { connection } from "next/server";
import { getTranslations } from "next-intl/server";
import { cache } from "react";
import type { AppLocale } from "@/i18n/routing";
import { prisma } from "@/platform/db/client";
import { captureException } from "@/platform/observability/sentry";
import { readWebsiteLegalPublication } from "@/platform/website/legal-publication";
import { configuredWebsiteOrganization } from "@/platform/website/website-environment";
import styles from "./website.module.css";

export const websiteLegalPublication = cache(async () => {
  if (!configuredWebsiteOrganization()) return [];
  await connection();
  return readWebsiteLegalPublication(prisma);
});

const websiteLegalLinkTitles = unstable_cache(async (organizationId: string) => {
  const pages = await readWebsiteLegalPublication(prisma, { env: { ALVILLAS_PUBLIC_ORGANIZATION_ID: organizationId } });
  return pages.map(page => ({ document: page.document, en: page.en.title, fr: page.fr.title, ar: page.ar.title }));
}, ["public-legal-footer"], { revalidate: 60 });

export async function WebsiteLegalLinks({ locale }: { locale: AppLocale }) {
  const organizationId = configuredWebsiteOrganization();
  if (!organizationId) return null;

  const pages = await websiteLegalLinkTitles(organizationId).catch(async () => {
    await captureException(new Error("Public legal publication could not be read"), { source: "next" });
    return [];
  });
  if (!pages.length) return null;

  const t = await getTranslations({ locale, namespace: "Website" });
  return <nav className={styles.legalNavigation} aria-label={t("legalPages")}>
    {pages.map(page => <Link key={page.document} href={`/${locale}/legal/${page.document}`} prefetch={false}>
      {page[locale]}
    </Link>)}
  </nav>;
}
