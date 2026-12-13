import Link from "next/link";
import { notFound } from "next/navigation";
import { useTranslations } from "next-intl";
import { EmptyState, OwnerShell, ShellHeader } from "@/design-system/shells";
import { LocaleSwitch } from "@/i18n/locale-switch";
import type { AppLocale } from "@/i18n/routing";
import { OwnerPortalAuthorizationError, OwnerPortalNotFoundError } from "@/modules/owner-portal/application/owner-portal-service";
import { LedgerCalendarConfigurationError } from "@/platform/ledger/ledger-calendar-repository";

export function handleStatementError(error: unknown): null {
  if (error instanceof OwnerPortalAuthorizationError || error instanceof OwnerPortalNotFoundError) notFound();
  if (error instanceof LedgerCalendarConfigurationError) return null;
  throw error;
}

export function StatementUnavailable({ locale, propertyId }: { locale: AppLocale; propertyId: string }) {
  const t = useTranslations("OwnerPortal");
  return (
    <OwnerShell className="resource-page" testId="owner-statement-unavailable">
      <ShellHeader
        eyebrow={t("eyebrow")}
        title={t("statementUnavailable")}
        actions={<>
          <Link className="secondary-button" href={`/${locale}/app/owner-portal`}>{t("backToProperties")}</Link>
          <LocaleSwitch compact currentLocale={locale} label={t("language")} path={`/app/owner-portal/properties/${propertyId}`} />
        </>}
      />
      <EmptyState tone="motif">
        <span role="status">{t("statementDatesUnavailable")}</span>
      </EmptyState>
    </OwnerShell>
  );
}
