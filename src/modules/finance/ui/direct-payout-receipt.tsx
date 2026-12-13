"use client";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import type { z } from "zod";
import type { FinancialAttachmentItem } from "../domain/financial-attachment-read-model";
import { directEvidenceInput, directEvidenceView } from "../domain/direct-payout-evidence";

export function DirectPayoutReceipt({ file, disabled }: { file: FinancialAttachmentItem; disabled: boolean }) {
  const t = useTranslations("DirectPayoutReceipt");
  const [review, setReview] = useState<z.infer<typeof directEvidenceView> | null>(null);
  const [status, setStatus] = useState<"ready" | "pending" | "invalid" | "unavailable">("ready");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => { pending.current?.abort(); }, []);
  const busy = disabled || status === "pending";
  const send = async (operation: "REVIEW" | "VERIFY" | "WITHDRAW", data?: FormData) => {
    if (busy || pending.current) return;
    const parsed = directEvidenceInput.safeParse({ receiptId: file.id, transactionId: file.transactionId,
      sha256: file.sha256, operation, ...(operation !== "REVIEW" && { commandId: crypto.randomUUID(), previous: review?.previous }),
      ...(operation === "VERIFY" && { confirmed: data?.has("confirmed"), amount: data?.get("amount"),
        currency: data?.get("currency"), paymentReference: data?.get("paymentReference") }),
      ...(operation === "WITHDRAW" && { reason: data?.get("reason") }) });
    if (!parsed.success) { setStatus("invalid"); return; }
    const controller = new AbortController();
    pending.current = controller;
    setStatus("pending");
    try {
      const response = await fetch("/api/finance/attachments/direct-payout", { method: "POST", signal: controller.signal,
        credentials: "same-origin", cache: "no-store", redirect: "error", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(parsed.data) });
      if (!response.ok) throw new Error();
      const value = directEvidenceView.parse(await response.json());
      if (!controller.signal.aborted) { setReview(value); setStatus("ready"); }
    } catch {
      if (!controller.signal.aborted) { setReview(null); setStatus("unavailable"); }
    } finally { pending.current = null; }
  };
  const verify = review && review.state !== "VERIFIED";
  return <div className="subsection-block" data-testid="direct-payout">
    <button type="button" disabled={busy} className="secondary-button" data-testid="direct-review"
      onClick={() => { void send("REVIEW"); }}>{t("review")}</button>
    {status !== "ready" && <p role={status === "pending" ? "status" : "alert"}>{t(status)}</p>}
    {review && <>
      <p role="status" data-testid="direct-status">{t(review.state)}</p>
      {!review.downloaded && <p>{t("download")}</p>}
      {review.downloaded && (verify || review.verifiedHere) && <form className="resource-form" method="post"
        key={review.previous ?? "first"} onSubmit={event => {
          event.preventDefault();
          void send(verify ? "VERIFY" : "WITHDRAW", new FormData(event.currentTarget));
        }}>
        <fieldset disabled={busy}>
          <legend>{t(verify ? "verify" : "withdraw")}</legend>
          {verify ? <>
            <p>{t("instructions")}</p>
            <label className="field"><span>{t("reference")}</span><input name="paymentReference" autoComplete="off" required minLength={3} maxLength={160} /></label>
            <label className="field"><span>{t("amount")}</span><input name="amount" inputMode="decimal" maxLength={19} required /></label>
            <label className="field"><span>{t("currency")}</span><input name="currency" minLength={3} maxLength={3} required /></label>
            <label><input type="checkbox" name="confirmed" required /> {t("confirmed")}</label>
          </> : <label className="field"><span>{t("reason")}</span><textarea required minLength={6} maxLength={500} name="reason" /></label>}
          <button type="submit" className="secondary-button" data-testid="direct-submit">{t(verify ? "verify" : "withdraw")}</button>
        </fieldset>
      </form>}
    </>}
  </div>;
}
