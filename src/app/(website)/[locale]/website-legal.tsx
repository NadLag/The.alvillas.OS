import Link from "next/link";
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
  await connection();
  if (!configuredWebsiteOrganization()) return [];
  return readWebsiteLegalPublication(prisma);
});

export async function WebsiteLegalLinks({ locale }: { locale: AppLocale }) {
  if (!configuredWebsiteOrganization()) return null;

  // The marketing layout owns the single revalidation interval. A second
  // stale cache here could republish withdrawn titles during regeneration.
  const pages = await readWebsiteLegalPublication(prisma).catch(async () => {
    await captureException(new Error("Public legal publication could not be read"), { source: "next" });
    return [];
  });
  if (!pages.length) return null;

  const t = await getTranslations({ locale, namespace: "Website" });
  return <nav className={styles.legalNavigation} aria-label={t("legalPages")}>
    {pages.map(page => <Link key={page.document} href={`/${locale}/legal/${page.document}`} prefetch={false}>
      {page[locale].title}
    </Link>)}
  </nav>;
}
