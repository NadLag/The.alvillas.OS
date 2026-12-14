"use client";

import { useRouter } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { useRef, useState, useSyncExternalStore, useTransition, type FormEvent } from "react";
import type { PrivacyReview } from "../application/guest-privacy-review";
import { readBoundedResponseBytes } from "@/platform/http/read-exact-response";
import { approvedContacts, guestPrivacyDecision, guestPrivacyExport, guestPrivacyIntent } from "../domain/guest-privacy";

const subscribe = () => () => {};

export function GuestPrivacyPanel({ reservationId, summary }: { reservationId: string; summary: PrivacyReview }) {
  const t = useTranslations("GuestPrivacy"), format = useFormatter(), router = useRouter();
  const hydrated = useSyncExternalStore(subscribe, () => true, () => false);
  const [pending, start] = useTransition(), busy = useRef(false);
  const [message, setMessage] = useState<"invalid" | "failed" | "saved" | "downloaded" | null>(null);
  const fieldNames = (fields: PrivacyReview["exportFields"]) => format.list(fields.map(field => t(field)));
  const disabled = !hydrated || pending;
  function send(mode: "request" | "decision" | "download", values: Record<string, unknown>) {
    if (disabled || busy.current) return;
    const input = { ...values, reservationId, review: summary.review };
    const approval = mode === "download" ? summary.cases.find(item => item.caseId === values.caseId &&
      item.operation === "EXPORT" && item.canDownload) : null;
    if ((mode === "download" && (!approval || !guestPrivacyExport.safeParse(input).success)) ||
        (mode === "request" && !guestPrivacyIntent.safeParse(input).success) ||
        (mode === "decision" && !guestPrivacyDecision.safeParse(input).success)) {
      setMessage("invalid");
      return;
    }
    setMessage(null);
    busy.current = true;
    start(async () => {
      try {
        const response = await fetch("/api/reservations/guest-privacy/" + mode, {
          method: "POST", cache: "no-store", redirect: "error", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input)
        });
        if (!response.ok) throw new Error();
        if (mode === "download") {
          const cache = response.headers.get("cache-control")?.split(",").map(part => part.trim().toLowerCase());
          if (!approval || response.status !== 200 || !cache?.includes("private") || !cache.includes("no-store") ||
              response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" ||
              response.headers.get("content-disposition") !== 'attachment; filename="guest-contact.json"') throw new Error();
          const bytes = await readBoundedResponseBytes(response, 64 * 1024);
          const contacts = approvedContacts(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), approval.fields);
          if (!contacts) throw new Error();
          const url = URL.createObjectURL(new Blob([JSON.stringify(contacts)], { type: "application/json" }));
          const link = document.createElement("a");
          link.download = "guest-contact.json";
          link.href = url;
          try { link.click(); }
          finally { window.setTimeout(() => URL.revokeObjectURL(url), 1000); }
          setMessage("downloaded");
        } else setMessage("saved");
      } catch { setMessage("failed"); }
      finally { busy.current = false; router.refresh(); }
    });
  }
  function request(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    send("request", { operation: data.get("operation"), caseId: data.get("caseId"), identityChecked: data.has("identityChecked") });
  }
  const available = summary.exportFields.length + summary.eraseFields.length > 0;
  return <section className="workspace-main guest-privacy-panel">
    <h2>{t("policy", { version: summary.policyVersion })}</h2>
    <p>{t("instructions")}</p>
    {summary.retained && <p>{t("retained")}</p>}
    {available && <form method="post" onSubmit={request} className="resource-form" data-testid="privacy-request">
      <fieldset disabled={disabled}>
        <legend>{t("newCase")}</legend>
        <label className="field"><span>{t("caseId")}</span><input required maxLength={36} autoComplete="off" name="caseId" /></label>
        <label className="field"><span>{t("operation")}</span><select name="operation" required defaultValue="">
          <option value="" disabled>{t("select")}</option>
          {!!summary.exportFields.length && <option value="EXPORT">{t("EXPORT")}</option>}
          {!!summary.eraseFields.length && <option value="ERASE">{t("ERASE")}</option>}
        </select></label>
        {!!summary.exportFields.length && <p>{t("exportFields", { fields: fieldNames(summary.exportFields) })}</p>}
        {!!summary.eraseFields.length && <p>{t("eraseFields", { fields: fieldNames(summary.eraseFields) })}</p>}
        <label><input name="identityChecked" type="checkbox" required /> {t("confirmed")}</label>
        <button type="submit" className="primary-button">{t("submit")}</button>
      </fieldset>
    </form>}
    <p role="status" aria-live="polite">{pending ? t("busy") : message && t(message)}</p>
    <h2>{t("history")}</h2>
    {!summary.cases.length && <p>{t("empty")}</p>}
    {summary.cases.map(item => <article key={item.caseId} data-testid="privacy-case" className="subsection-block">
      <h3>{t(item.operation)} · {t(item.status)}</h3>
      <p><bdi>{item.caseId}</bdi></p>
      <p>{fieldNames(item.fields)}</p>
      <p>{t("expires", { date: format.dateTime(new Date(item.expiresAt), { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) })}</p>
      {(item.canApprove || item.canDecline) && <form method="post" className="resource-form" onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        send("decision", { caseId: item.caseId, decision: data.get("decision"), reference: data.get("reference") });
      }}>
        <fieldset disabled={disabled}>
          <legend>{t("review")}</legend>
          <label className="field"><span>{t("reference")}</span><input name="reference" required maxLength={36} autoComplete="off" /></label>
          <label className="field"><span>{t("decision")}</span><select name="decision" required defaultValue="">
            <option value="" disabled>{t("select")}</option>
            {item.canApprove && <option value="APPROVE">{item.operation === "ERASE" ? t("erase") : t("approve")}</option>}
            {item.canDecline && <option value="DECLINE">{t("decline")}</option>}
          </select></label>
          <button type="submit" className="secondary-button">{t("record")}</button>
        </fieldset>
      </form>}
      {item.canDownload && <button disabled={disabled} type="button" className="secondary-button"
        onClick={() => send("download", { caseId: item.caseId })}>{t("download")}</button>}
    </article>)}
  </section>;
}
