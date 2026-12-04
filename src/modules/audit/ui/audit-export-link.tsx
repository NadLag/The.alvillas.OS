"use client";

import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type MouseEvent } from "react";

type ExportState = "ready" | "loading" | "rateLimited" | "forbidden" | "offline" | "unavailable";

export function AuditExportLink({ href }: { href: string }) {
  const t = useTranslations("Audit");
  const router = useRouter();
  const [state, setState] = useState<ExportState>("ready");
  const pending = useRef<AbortController | null>(null);

  useEffect(() => () => pending.current?.abort(), []);

  async function download(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (pending.current) return;
    if (!navigator.onLine) {
      setState("offline");
      return;
    }

    const request = new AbortController();
    pending.current = request;
    setState("loading");
    try {
      const response = await fetch(href, { credentials: "same-origin", cache: "no-store", redirect: "error", signal: request.signal });
      if (request.signal.aborted) return;
      if (response.status === 429) {
        const failure: unknown = await response.json();
        if (request.signal.aborted) return;
        const limited = failure && typeof failure === "object" && "error" in failure && failure.error === "rate_limited";
        setState(limited ? "rateLimited" : "unavailable");
        return;
      }
      if (response.status === 401 || response.status === 403) {
        setState("forbidden");
        router.refresh();
        return;
      }
      const disposition = response.headers.get("content-disposition") ?? "";
      const fileName = /^attachment; filename="(audit-history-\d{4}-\d{2}-\d{2}\.csv)"$/u.exec(disposition)?.[1];
      if (!response.ok || !fileName || !response.headers.get("content-type")?.startsWith("text/csv")) {
        setState("unavailable");
        return;
      }
      const csv = await response.blob();
      if (request.signal.aborted) return;

      const url = URL.createObjectURL(csv);
      const link = document.createElement("a");
      link.href = url;
      link.download = fileName;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setState("ready");
    } catch {
      if (!request.signal.aborted) setState(navigator.onLine ? "unavailable" : "offline");
    } finally {
      pending.current = null;
    }
  }

  return (
    <div>
      <a className="secondary-button" data-testid="audit-export-link" href={href} aria-disabled={state === "loading"} onClick={event => { void download(event); }}>
        {t("export")}
      </a>
      {state !== "ready" ? (
        <p role={state === "loading" ? "status" : "alert"} data-testid="audit-export-feedback">{t(`exportFeedback.${state}`)}</p>
      ) : null}
    </div>
  );
}
