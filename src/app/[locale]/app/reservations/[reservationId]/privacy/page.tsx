import Link from "next/link";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { notFound, redirect } from "next/navigation";
import { ManagerShell, ShellHeader } from "@/design-system/shells";
import { safeLocale } from "@/i18n/routing";
import { auth } from "@/platform/auth/session";
import { accountActorContextFromSession } from "@/platform/authz/session-context";
import { guestPrivacyQuery } from "@/modules/reservations/domain/guest-privacy";
import { GuestPrivacyDenied } from "@/modules/reservations/application/guest-privacy-access";
import { reviewGuestPrivacy } from "@/modules/reservations/application/guest-privacy-review";
import { GuestPrivacyPanel } from "@/modules/reservations/ui/guest-privacy-panel";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ locale: string; reservationId: string }> }) {
  const values = await params, locale = safeLocale(values.locale);
  setRequestLocale(locale);
  const actor = await accountActorContextFromSession(await auth());
  if (!actor) redirect(`/${locale}/login`);
  const query = guestPrivacyQuery.safeParse({ reservationId: values.reservationId });
  if (!query.success) notFound();
  const { reservationId } = query.data;
  const summary = await reviewGuestPrivacy(actor, query.data).catch(error => {
    if (error instanceof GuestPrivacyDenied) notFound();
    throw error;
  });
  const t = await getTranslations("GuestPrivacy");
  return <ManagerShell className="resource-page reservation-management-page" testId="guest-privacy">
    <ShellHeader eyebrow={t("area")} title={t("title")} subtitle={t("scope")}
      actions={<Link className="secondary-button" href={`/${locale}/app/reservations/${reservationId}`}>{t("back")}</Link>} />
    {summary ? <GuestPrivacyPanel reservationId={reservationId} summary={summary} /> : <p role="status">{t("disabled")}</p>}
  </ManagerShell>;
}
