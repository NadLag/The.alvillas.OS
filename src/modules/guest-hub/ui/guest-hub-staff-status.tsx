"use client";

import { useTranslations } from "next-intl";
import type { z } from "zod";
import type { guestHubLinkSummarySchema, guestHubWorkspaceSchema } from "../domain/guest-hub-contract";

export function GuestHubStaffReadiness({ readiness }: { readiness: NonNullable<z.infer<typeof guestHubWorkspaceSchema>["checkIn"]> }) {
  const t = useTranslations("GuestLinkManagement.progress");
  const forms = useTranslations("GuestStay.checkIn");
  return <section data-testid="guest-link-check-in-progress" aria-labelledby="guest-link-check-in-title">
    <h3 id="guest-link-check-in-title">{forms("title")}</h3>
    {readiness.ready !== undefined && <p>{t(readiness.ready ? "ready" : "pending")}</p>}
    <dl>{readiness.requirements.map(({ form, complete }) => <div key={form}>
      <dt>{forms(`forms.${form}`)}</dt><dd>{forms(complete ? "complete" : "required")}</dd>
    </div>)}</dl>
  </section>;
}

export function GuestHubStaffLinkActivity({ lastOpenedAt, emailStatus, stamp }: Pick<z.infer<typeof guestHubLinkSummarySchema>,
  "lastOpenedAt" | "emailStatus"> & { stamp: (iso: string) => string }) {
  const t = useTranslations("GuestLinkManagement.progress");
  return <>
    {lastOpenedAt !== undefined && <p data-testid="guest-link-last-opened">
      {lastOpenedAt ? t("lastOpened", { date: stamp(lastOpenedAt) }) : t("neverOpened")}
    </p>}
    {emailStatus && <p data-testid="guest-link-email-status">{t(`email.${emailStatus}`)}</p>}
  </>;
}
