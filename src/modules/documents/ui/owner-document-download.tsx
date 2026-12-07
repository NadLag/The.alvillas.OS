"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { DocumentBrowserError, documentRequest, saveDocumentBlob, type DocumentBrowserState } from "./document-browser";

export function OwnerDocumentDownload({ scope, propertyId, versionId, fileName }: {
  scope: string;
  propertyId: string;
  versionId: string;
  fileName: string;
}) {
  const t = useTranslations("DocumentArchive");
  const owner = useTranslations("OwnerPortal.documents");
  const request = useRef<AbortController>(null);
  const [state, setState] = useState<DocumentBrowserState>("ready");
  useEffect(() => () => request.current?.abort(), []);

  async function download() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setState("loading");
    try {
      const response = await documentRequest(scope, "download", { versionId, ownerPortalPropertyId: propertyId }, controller.signal);
      const bytes = await response.blob();
      if (!controller.signal.aborted) {
        saveDocumentBlob(bytes, fileName);
        setState("ready");
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setState(!navigator.onLine ? "offline" : error instanceof DocumentBrowserError ? error.state : "unavailable");
      }
    } finally {
      request.current = null;
    }
  }

  return <div>
    <button type="button" className="secondary-button" onClick={() => { void download(); }} disabled={state === "loading"}
      aria-label={owner("download", { fileName })}>{t("download")}</button>
    <span role="status">{state === "ready" ? "" : t(state)}</span>
  </div>;
}
