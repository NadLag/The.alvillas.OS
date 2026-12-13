"use client";

import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { formatCurrencyAmount, formatDate } from "@/i18n/format";
import type { AppLocale } from "@/i18n/routing";
import type { readShareholderPrincipalWorkspace } from "@/modules/finance/application/shareholder-principal-service";
import { useFinanceFormReady } from "./use-finance-form-ready";
import { shareholderPrincipalAction, type ShareholderPrincipalFormState } from "./shareholder-principal-action";

export function ShareholderPrincipalForm({ locale, selected }: {
  locale: AppLocale;
  selected: NonNullable<Awaited<ReturnType<typeof readShareholderPrincipalWorkspace>>["selected"]>;
}) {
  const t = useTranslations("ShareholderPrincipal");
  const ready = useFinanceFormReady();
  const action = shareholderPrincipalAction.bind(null, selected.category);
  const [state, submit, pending] = useActionState(action, { status: "idle" } satisfies ShareholderPrincipalFormState);
  const currency = (amount: string) => formatCurrencyAmount(locale, amount, "MAD");
  const day = (value: string) => formatDate(locale, new Date(`${value}T12:00:00Z`), { timeZone: "UTC" });

  if (state.status === "approved") return <div className="detail-panel">
    <p role="status">{t("approved")}</p>
    <a className="secondary-button" href={`/${locale}/app/finance/shareholder-principal?category=${encodeURIComponent(selected.category)}`}>{t("another")}</a>
  </div>;
  if (state.status === "review") {
    return <form action={submit} className="detail-panel">
      <dl className="resource-details">
        <div><dt>{t("direction")}</dt><dd>{t(state.review.direction === "TO_BUSINESS" ? "advance" : "repayment")}</dd></div>
        <div><dt>{t("amount")}</dt><dd>{currency(state.review.amount.amount)}</dd></div>
        <div><dt>{t("date")}</dt><dd>{day(state.review.effectiveOn)}</dd></div>
        <div><dt>{t("available")}</dt><dd>{currency(state.review.availablePrincipal.amount)}</dd></div>
      </dl>
      <p>{state.input.reason}</p>
      <div className="form-actions"><button className="primary-button" name="command" value="approve" disabled={!ready || pending}>{t("approve")}</button></div>
    </form>;
  }

  return <form action={submit} className="detail-panel">
    <p>{t("available")} <strong>{currency(selected.balance.amount)}</strong></p>
    {state.status === "error" ? <p role="alert">{t(state.error)}</p> : null}
    <label className="field"><span>{t("bankLine")}</span><select name="bankLineId" defaultValue="" required>
      <option value="" disabled>{t("chooseLine")}</option>
      {selected.bankLines.map(line => <option key={line.id} value={line.id}>
        {[day(line.postedOn), currency(line.amount), line.reference].filter(Boolean).join(" · ")}
      </option>)}
    </select></label>
    <label className="field"><span>{t("reversal")}</span><select name="reversesBankLineId" defaultValue="">
      <option value="">{t("noReversal")}</option>
      {selected.originals.map(original => <option key={original.id} value={original.id}>
        {[day(original.postedOn), t(original.side === "CREDIT" ? "advance" : "repayment"), currency(original.amount)].join(" · ")}
      </option>)}
    </select></label>
    <label className="field"><span>{t("reason")}</span><textarea name="reason" required minLength={8} maxLength={2000} /></label>
    <div className="form-actions"><button className="primary-button" name="command" value="review" disabled={!ready || pending || !selected.bankLines.length}>{t("review")}</button></div>
  </form>;
}
