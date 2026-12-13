import Link from "next/link";
import { Suspense } from "react";
import { getTranslations, setRequestLocale } from "next-intl/server";
import "../../design-foundation.css";
import styles from "./website.module.css";
import { notFound } from "next/navigation";
import { appLocales, localeDirection } from "@/i18n/routing";
import { publicWebsiteBrand } from "@/platform/website/site";
import { publicAnalyticsEnabled } from "@/platform/website/website-environment";
import { PageViewCounter } from "./page-view-counter";
import { WebsiteLegalLinks } from "./website-legal";

// Even when the public tenant is only bound at runtime the marketing pages
// need to revisit the footer. Keep the landing pages statically generated.
export const revalidate = 60;

export function generateStaticParams() {
  return appLocales.map(locale => ({ locale }));
}

export default async function WebsiteLayout({ children, params }: {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale: requestedLocale } = await params;
  const locale = appLocales.find(language => language === requestedLocale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const t = await getTranslations({ locale, namespace: "Website" });
  const home = `/${locale}`;

  return (
    <html lang={locale} dir={localeDirection(locale)}>
      <body className={styles.site}>
        <a className={styles.skipLink} href="#website-main">{t("skipToContent")}</a>
        <header className={styles.header}>
          <div className={styles.frame}>
            <Link className={styles.brand} href={home} lang="en" prefetch={false}>
              <span className={styles.brandMark} aria-hidden="true" />
              {publicWebsiteBrand}
            </Link>
            <nav aria-label={t("navigation")} className={styles.navigation}>
              <Link href={`${home}/management`} prefetch={false}>{t("management")}</Link>
              <Link href={`${home}/services`} prefetch={false}>{t("services")}</Link>
              <Link href={`${home}/about`} prefetch={false}>{t("about")}</Link>
              <Link className={styles.assessmentNav} href={`${home}/assessment`} prefetch={false}>{t("assessment")}</Link>
            </nav>
            <a className={styles.signIn} data-testid="home-sign-in" href={`${home}/login`}>
              <span data-testid="home-sign-in-nav">{t("signIn")}</span>
            </a>
          </div>
        </header>
        <main id="website-main" tabIndex={-1}>{children}</main>
        {publicAnalyticsEnabled() && <PageViewCounter locale={locale} />}
        <footer className={styles.footer}>
          <div className={styles.frame}>
            <Link className={styles.brand} href={home} lang="en" prefetch={false}>{publicWebsiteBrand}</Link>
            <p>{t("location")}</p>
            <Link href={`${home}/assessment`} prefetch={false}>{t("assessment")}</Link>
            <Suspense fallback={null}>
              <WebsiteLegalLinks locale={locale} />
            </Suspense>
          </div>
        </footer>
      </body>
    </html>
  );
}
