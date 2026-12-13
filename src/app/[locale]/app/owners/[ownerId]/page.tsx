import { getTranslations, setRequestLocale } from "next-intl/server";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { AdminShell, ShellHeader } from "@/design-system/shells";
import { coreActorContextFromSession } from "@/modules/core/application/core-access";
import { OwnerDestinationForm } from "@/modules/core/ui/core-forms";
import { canRegisterOwnerPayoutMethod, CoreAuthorizationError, CoreNotFoundError, getOwner } from "@/modules/core/application/core-service";
import { revokeOwnerRepresentativeAction } from "@/modules/core/application/core-actions";
import { authorize } from "@/platform/authz/authorize";
import { auth } from "@/platform/auth/session";
import { routing, type AppLocale } from "@/i18n/routing";

export const dynamic = "force-dynamic";

const idSchema = z.string().uuid();

function safeLocale(locale: string): AppLocale {
  return routing.locales.includes(locale as AppLocale) ? (locale as AppLocale) : routing.defaultLocale;
}

export default async function OwnerDetailPage({
  params
}: Readonly<{
  params: Promise<{ locale: string; ownerId: string }>;
}>) {
  const { locale, ownerId } = await params;
  const appLocale = safeLocale(locale);
  setRequestLocale(appLocale);

  const parsedId = idSchema.safeParse(ownerId);

  if (!parsedId.success) {
    notFound();
  }

  const session = await auth();
  const ctx = await coreActorContextFromSession(session);

  if (!ctx) {
    redirect(`/${appLocale}/login`);
  }

  const t = await getTranslations("Core");
  let owner;

  try {
    owner = await getOwner(ctx, parsedId.data);
  } catch (error) {
    if (error instanceof CoreNotFoundError || error instanceof CoreAuthorizationError) {
      notFound();
    }

    throw error;
  }

  const canInvite = authorize(ctx.authContext, "create", { type: "identity", organizationId: ctx.organizationId });
  const canRevoke = authorize(ctx.authContext, "edit", { type: "owner", organizationId: ctx.organizationId,
    id: owner.id, ownerId: owner.id });

  return (
    <AdminShell className="resource-page" testId="owner-detail-page">
      <ShellHeader
        actions={
          <>
            <Link className="secondary-button" href={`/${appLocale}/app/owners`}>
              {t("owners.backToOwners")}
            </Link>
            {canInvite && owner.email ? (
              <Link className="secondary-button" href={`/${appLocale}/app/identity?ownerId=${owner.id}`}>
                {t("owners.inviteOwner")}
              </Link>
            ) : null}
          </>
        }
        eyebrow={t("owners.detailEyebrow")}
        subtitle={owner.legalName ?? t("owners.noLegalName")}
        title={owner.displayName}
      />

      <section className="detail-panel">
        <dl className="detail-grid">
          <div>
            <dt>{t("owners.form.email")}</dt>
            <dd data-testid="owner-detail-email">{owner.email ?? t("common.notProvided")}</dd>
          </div>
          <div>
            <dt>{t("owners.form.phone")}</dt>
            <dd>{owner.phone ?? t("common.notProvided")}</dd>
          </div>
          <div>
            <dt>{t("owners.form.preferredLocale")}</dt>
            <dd>{owner.preferredLocale.toUpperCase()}</dd>
          </div>
          <div>
            <dt>{t("owners.properties")}</dt>
            <dd>{t("owners.propertyCount", { count: owner.propertyCount })}</dd>
          </div>
          <div className="wide">
            <dt>{t("owners.form.notes")}</dt>
            <dd>{owner.notes ?? t("common.notProvided")}</dd>
          </div>
        </dl>
      </section>

      <section className="detail-panel">
        <div className="subsection-block">
          <p className="panel-label">{t("owners.representatives")}</p>
          {owner.representatives.length > 0 ? (
            <dl className="detail-grid" data-testid="owner-representatives">
              {owner.representatives.map((representative) => (
                <div key={representative.id} className="wide">
                  <dt>
                    {representative.displayName}
                    {representative.relationship ? ` - ${representative.relationship}` : ""}
                  </dt>
                  <dd>
                    {[representative.email, representative.phone, representative.status]
                      .filter(Boolean)
                      .join(" | ")}
                    {canInvite && representative.email && representative.status === "ACTIVE" ? (
                      <Link className="secondary-button" href={`/${appLocale}/app/identity?ownerId=${owner.id}&representativeId=${representative.id}`}>
                        {t("owners.inviteRepresentative")}
                      </Link>
                    ) : null}
                    {canRevoke && representative.status !== "REVOKED" ? (
                      <form action={revokeOwnerRepresentativeAction.bind(null, appLocale, owner.id, representative.id)}>
                        <button className="secondary-button" type="submit">{t("owners.revokeRepresentative")}</button>
                      </form>
                    ) : null}
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="field-hint">{t("owners.noRepresentatives")}</p>
          )}
        </div>

        <div className="subsection-block">
          <p className="panel-label">{t("owners.payoutMethods")}</p>
          {owner.payoutMethods.length > 0 ? (
            <dl className="detail-grid" data-testid="owner-payout-methods">
              {owner.payoutMethods.map((method) => (
                <div key={method.id} className="wide">
                  <dt>
                    {method.label}
                    {method.isDefault ? ` - ${t("owners.defaultPayout")}` : ""}
                  </dt>
                  <dd>
                    {t("owners.maskedPayout", {
                      method: t(`owners.destination.types.${method.methodType}`),
                      account: method.maskedAccount,
                      currency: method.currency
                    })}
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="field-hint">{t("owners.noPayoutMethods")}</p>
          )}
          {canRegisterOwnerPayoutMethod(ctx, owner.id) && (
            <OwnerDestinationForm locale={appLocale} ownerId={owner.id} commandId={crypto.randomUUID()}
              labels={{
                saving: t("common.saving"), validation: t("owners.destination.validation"),
                unauthorized: t("forms.unauthorized"), forbidden: t("forms.forbidden"),
                notFound: t("forms.notFound"), generic: t("forms.generic"),
                payoutLabel: t("owners.form.payoutLabel"), payoutMethodType: t("owners.form.payoutMethodType"),
                payoutAccountHolderName: t("owners.form.payoutAccountHolderName"),
                payoutCurrency: t("owners.form.payoutCurrency"), payoutCountryCode: t("owners.form.payoutCountryCode"),
                payoutDetails: t("owners.form.payoutDetails"), add: t("owners.destination.add"),
                hint: t("owners.destination.hint"), verified: t("owners.destination.verified"),
                saved: t("owners.destination.saved"),
                types: {
                  BANK_TRANSFER: t("owners.destination.types.BANK_TRANSFER"), WISE: t("owners.destination.types.WISE"),
                  CASH: t("owners.destination.types.CASH"), CHEQUE: t("owners.destination.types.CHEQUE"),
                  OTHER: t("owners.destination.types.OTHER")
                }
              }}
            />
          )}
        </div>
      </section>
    </AdminShell>
  );
}
