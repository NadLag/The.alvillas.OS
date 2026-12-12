"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { formatCurrencyAmount, formatDateTime } from "@/i18n/format";
import type { AppLocale } from "@/i18n/routing";
import type { ConfigAdminModel } from "@/modules/config/application/config-service";
import { ConfigPropertySelect } from "@/modules/config/ui/config-property-select";
import { taxHookInputSchema, taxHookLookupResultSchema, type TaxHookContext } from "@/modules/finance/domain/tax-hook-read";
import { useCompensationRead } from "@/modules/finance/ui/use-compensation-read";

const subscribeReady = () => () => {};
const clientReady = () => true;
const serverReady = () => false;

function TaxHookLookupResult({ body, locale }: { body: string; locale: AppLocale }) {
  const t = useTranslations("TaxHookLookup");
  const { data, error, pending } = useCompensationRead("/api/finance/tax-hooks/read", taxHookLookupResultSchema, undefined, body);
  if (pending) return <p role="status">{t("loading")}</p>;
  if (error || !data) return <p role="alert">{t(`errors.${error ?? "unavailable"}`)}</p>;
  const { source, status, rules, rates, categories } = data;
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const date = (iso: string) => <time dateTime={iso}>{formatDateTime(locale, new Date(iso), { timeZone: "UTC", timeStyle: "medium" })}</time>;

  return <section data-testid="tax-hook-result">
    <p role="status">{t(`states.${status}`)}</p>
    {source ? <dl className="detail-list">
      <div><dt>{t("policyVersion")}</dt><dd>{t("sourceVersion", { version: source.version })}</dd></div>
      <div><dt>{t("effectiveFrom")}</dt><dd>{date(source.effectiveFrom)}</dd></div>
      <div><dt>{t("effectiveTo")}</dt><dd>{source.effectiveTo ? date(source.effectiveTo) : t("noEnd")}</dd></div>
    </dl> : null}
    {rules.length ? <ul className="resource-list">{rules.map(rule => {
      const rate = rates.find(item => item.key === rule.rateKey);
      const label = categories.find(category => category.key === rule.categoryKey)?.labels[locale];
      if (!rate || !label) return null;
      return <li className="resource-card" key={rule.rateKey}>
        <h3>{label}</h3>
        <dl className="detail-list">
          <div><dt>{t("taxKey")}</dt><dd><bdi>{rule.rateKey}</bdi></dd></div>
          {rate.amount !== null ? <div><dt>{t("amount")}</dt><dd><bdi>{rate.currency ? formatCurrencyAmount(locale, rate.amount, rate.currency) : rate.amount}</bdi></dd></div> : null}
          {rate.rateBps !== null ? <div><dt>{t("rate")}</dt><dd><bdi>{percent.format(rate.rateBps / 10000)}</bdi></dd></div> : null}
          {rate.amount === null && rate.rateBps === null ? <div><dt>{t("rate")}</dt><dd>{t("rateUnset")}</dd></div> : null}
        </dl>
      </li>;
    })}</ul> : null}
  </section>;
}

export function TaxHookLookup({ locale, properties }: { locale: AppLocale; properties: ConfigAdminModel["properties"] }) {
  const t = useTranslations("TaxHookLookup");
  const ready = useSyncExternalStore(subscribeReady, clientReady, serverReady);
  const [kind, setKind] = useState<TaxHookContext["kind"]>("PROPERTY");
  const [submission, setSubmission] = useState<{ body: string; sequence: number } | null>(null);
  const [invalid, setInvalid] = useState(false);
  const sequence = useRef(0);

  useEffect(() => {
    const clear = () => setSubmission(null);
    const hidden = () => { if (document.hidden) clear(); };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", clear);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", clear);
    };
  }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const dateField = form.get("occurredAt");
    const at = typeof dateField === "string" ? dateField : "";
    const occurredAt = `${at}${at.length === 16 ? ":00" : ""}Z`;
    const propertyId = form.get("propertyId") || null;
    const key = form.get("selector");
    const selector = kind === "SERVICE" ? { serviceKey: key } : kind === "TRANSACTION" ? { transactionType: key } : {};
    const result = taxHookInputSchema.safeParse({ kind, propertyId, occurredAt, ...selector });
    setInvalid(!result.success);
    setSubmission(result.success ? { body: JSON.stringify(result.data), sequence: ++sequence.current } : null);
  }

  return <section className="resource-form config-tax-lookup" data-testid="tax-hook-lookup">
    <h2>{t("title")}</h2>
    <p>{t("guidance")}</p>
    <form className="audit-filter-form" method="post" onSubmit={submit} onChange={() => { setSubmission(null); setInvalid(false); }}>
      <label className="field"><span>{t("context")}</span>
        <select name="kind" value={kind} onChange={event => setKind(event.target.value as TaxHookContext["kind"])}>
          <option value="PROPERTY">{t("property")}</option>
          <option value="SERVICE">{t("service")}</option>
          <option value="TRANSACTION">{t("transaction")}</option>
        </select>
      </label>
      <ConfigPropertySelect properties={properties} name="propertyId" label={t("property")} initialValue=""
        emptyLabel={kind === "PROPERTY" ? undefined : t("company")} required={kind === "PROPERTY"} testId="tax-hook-property" />
      {kind !== "PROPERTY" ? <label className="field"><span>{t(kind === "SERVICE" ? "serviceKey" : "transactionType")}</span>
        <input key={kind} name="selector" maxLength={120} required dir="ltr" />
      </label> : null}
      <label className="field"><span>{t("asOf")}</span><input name="occurredAt" type="datetime-local" step="1" required /></label>
      <button className="primary-button" type="submit" disabled={!ready}>{t("lookup")}</button>
    </form>
    {invalid ? <p role="alert">{t("errors.validation")}</p> : null}
    {submission ? <TaxHookLookupResult key={submission.sequence} body={submission.body} locale={locale} /> : null}
  </section>;
}
