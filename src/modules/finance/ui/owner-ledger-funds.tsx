import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { localizedText } from "@/i18n/content";
import { formatCurrencyAmount, formatDateTime } from "@/i18n/format";
import type { AppLocale } from "@/i18n/routing";
import type { getOwnerLedger } from "../application/owner-ledger-service";

type Funds = NonNullable<Awaited<ReturnType<typeof getOwnerLedger>>["funds"]>;
type Props = { value: Funds; locale: AppLocale; periodPath: string; currency: string; timezone: string };

export async function OwnerLedgerFunds({ value, locale, periodPath, currency, timezone }: Props) {
  const [ledger, t, activity] = await Promise.all([
    getTranslations("OwnerLedger"), getTranslations("OwnerPortal.funds"), getTranslations("OwnerPortal.activity")
  ]);
  const money = (amount: string) => formatCurrencyAmount(locale, amount, currency);
  const page = (number: number) => periodPath + "&fundsPage=" + number;
  return <div data-testid="owner-funds-summary">
    <section className="panel">
      <h2>{t("collected")}</h2>
      <p>{t("attribution")}</p>
      {value.collected.length ? <dl className="detail-grid">
        {value.collected.map(({ rail, amount }) => <div key={rail}>
          <dt>{t("rails." + rail)}</dt><dd className="money-value" dir="auto">{money(amount)}</dd>
        </div>)}
      </dl> : <p>{t("empty")}</p>}
      <dl className="detail-grid">
        <div><dt>{ledger("allocated")}</dt><dd data-testid="owner-funds-allocated" className="money-value" dir="auto">{money(value.allocated)}</dd></div>
        <div><dt>{ledger("charges")}</dt><dd data-testid="owner-funds-charges" className="money-value" dir="auto">{money(value.charges)}</dd></div>
        <div><dt>{t("transferred")}</dt><dd data-testid="owner-funds-paid" className="money-value" dir="auto">{money(value.payments)}</dd></div>
        <div><dt>{t("direct")}</dt><dd data-testid="owner-funds-direct">{value.direct === null ? t("directUnavailable") : money(value.direct)}</dd></div>
        {value.unverified !== null && <div><dt>{t("rails.PLATFORM_PENDING")}</dt><dd>{money(value.unverified)}</dd></div>}
        <div><dt>{ledger("held")}</dt><dd data-testid="owner-funds-custody">
          {value.heldFieldCash === null ? ledger("custodyUnknown") : <bdi className="money-value">{money(value.heldFieldCash)}</bdi>}
        </dd></div>
      </dl>
      <p className="field-hint">{ledger("locationBasis")}</p>
    </section>
    <section>
      <h2>{t("history")}</h2>
      {value.movements.length ? <ol className="owner-ledger-lines">{value.movements.map(row =>
        <li key={row.id} className="resource-card" data-testid="owner-funds-movement">
          <h3>{t("rails." + row.rail)} {row.reversal ? <span className="status-badge">{activity("reversal")}</span> : null}</h3>
          <p className="money-value" dir="auto">{money(row.amount)}</p>
          <time dateTime={row.occurredAt}>{formatDateTime(locale, new Date(row.occurredAt), { timeZone: timezone })}</time>
          {row.reservationReference ? <p>{t.rich("reservationSource", { reference: () => <bdi>{row.reservationReference}</bdi> })}</p> : null}
          {row.serviceTitle ? <p dir="auto">{localizedText(row.serviceTitle, locale)}</p> : null}
          {row.location ? <p>{t("movementLocation", { location: t("locations." + row.location) })}</p> : null}
        </li>
      )}</ol> : <p>{t("empty")}</p>}
      <div className="form-actions">
        {value.page > 1 ? <Link className="secondary-button" href={page(value.page - 1)} prefetch={false}>{activity("previous")}</Link> : null}
        {value.more ? <Link className="secondary-button" href={page(value.page + 1)} prefetch={false}>{activity("next")}</Link> : null}
      </div>
    </section>
  </div>;
}
