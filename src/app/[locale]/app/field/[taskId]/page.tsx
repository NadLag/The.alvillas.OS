import {TransferTask} from "@/modules/services/ui/transfer-task";
import {GroceryTask} from "@/modules/services/ui/grocery-task";
import { ChefTaskRecipe } from "@/modules/services/ui/chef-task-recipe";
import { OperationEvidencePanel } from "@/modules/reservations/ui/operation-evidence-panel";
import { FieldPwa } from "@/platform/offline/field-pwa";
import { FieldLanguage } from "@/platform/offline/field-language";
import { FieldIssueCapture } from "@/platform/offline/field-issue-capture";
import { FieldPhotoCapture } from "@/platform/offline/field-photo-capture";
import { FieldInventory, FieldLinen } from "@/platform/offline/field-linen";
import { FieldCash } from "@/platform/offline/field-cash";
import { OperationForm } from "@/modules/reservations/ui/operation-form";
import { getTranslations, setRequestLocale } from "next-intl/server";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { randomUUID } from "node:crypto";
import { FieldShell, ShellHeader } from "@/design-system/shells";
import { reservationActorContextFromSession } from "@/modules/reservations/application/reservation-access";
import {
  ReservationNotFoundError,
  getAssignedFieldTask
} from "@/modules/reservations/application/reservation-service";
import { localizedTaskTitle } from "@/modules/reservations/domain/reservation-task";
import { FieldTaskCompletionForm } from "@/modules/reservations/ui/reservation-forms";
import { auth } from "@/platform/auth/session";
import { formatDate } from "@/i18n/format";
import { routing, type AppLocale } from "@/i18n/routing";
import { whatsappComposerPath } from "@/platform/notifications/whatsapp-path";

export const dynamic = "force-dynamic";

function safeLocale(locale: string): AppLocale {
  return routing.locales.includes(locale as AppLocale) ? (locale as AppLocale) : routing.defaultLocale;
}

export default async function FieldTaskPage({
  params
}: Readonly<{
  params: Promise<{ locale: string; taskId: string }>;
}>) {
  const { locale, taskId } = await params;
  const appLocale = safeLocale(locale);
  setRequestLocale(appLocale);

  const session = await auth();
  if (session?.user?.id && session.user.securitySetupRequired) redirect(`/${appLocale}/app/security`);
  const ctx = await reservationActorContextFromSession(session);

  if (!ctx) {
    redirect(`/${appLocale}/login?surface=field`);
  }

  const t = await getTranslations({locale,namespace:"Field"});
  const cache = await getTranslations({ locale, namespace: "FieldCache" });
  const whatsapp = await getTranslations({locale,namespace:"Whatsapp"});
  const photo = await getTranslations({locale,namespace:"FieldPhoto"});
  let task;

  try {
    task = await getAssignedFieldTask(ctx, taskId);
  } catch (error) {
    if (error instanceof ReservationNotFoundError) {
      notFound();
    }

    throw error;
  }

  return (
    <FieldShell className="field-page field-detail" testId="field-task-page">
      <ShellHeader
        actions={
        <Link className="secondary-button" href={`/${appLocale}/app/field`}>
          {t("backToJobs")}
        </Link>
        }
        eyebrow={task.propertyName}
        subtitle={t("detailMeta", {
          reservation: task.reservationReference ?? t("noReservation"),
          guest: task.guestName ?? t("noGuest")
        })}
        title={localizedTaskTitle(task.title, appLocale)}
        titleTestId="field-task-title"
      />

      <p className="field-task-address" data-testid="field-task-address" dir="auto">{task.propertyAddress}</p>
      <p data-testid="field-task-due">{cache("dueDate", { date: formatDate(appLocale, task.dueDate, { timeZone: "UTC" }), timezone: task.propertyTimezone })}</p>
      <FieldLanguage locale={appLocale} path={`/app/field/${task.id}`} />
      <TransferTask locale={appLocale} taskId={task.id} scope={`${ctx.organizationId}.${ctx.actorId}`}/><GroceryTask locale={appLocale} taskId={task.id} scope={`${ctx.organizationId}.${ctx.actorId}`}/><FieldPwa organizationId={ctx.organizationId} userId={ctx.actorId} />
      {task.type === "CHEF" ? <ChefTaskRecipe locale={appLocale} taskId={task.id} scope={`${ctx.organizationId}.${ctx.actorId}`} /> : null}
      <FieldTaskCompletionForm
        checklistItems={task.checklistItems.map((item) => ({
          id: item.id,
          label: item.label,
          completed: Boolean(item.completedAt)
        }))}
        labels={{
          saving: t("saving"),
          validation: t("forms.validation"),
          unauthorized: t("forms.unauthorized"),
          forbidden: t("forms.forbidden"),
          notFound: t("forms.notFound"),
          config: t("forms.generic"),
          conflict: t("forms.conflict"),
          generic: t("forms.generic"),
          complete: t("complete"),
          completing: t("completing"),
          note: t("note"),
          offlineQueued: t("offlineQueued"),
          offlineSyncing: t("offlineSyncing"),
          offlineSynced: t("offlineSynced"),
          offlineConflict: t("offlineConflict"),
          offlineRejected: t("offlineRejected"),
          offlineStorageError: t("offlineStorageError")
        }}
        locale={appLocale}
        idempotencyKey={randomUUID()}
        userId={ctx.actorId}
        organizationId={ctx.organizationId}
        taskId={task.id}
        beforeComplete={<><FieldLinen scope={{ organizationId: ctx.organizationId, userId: ctx.actorId }} taskId={task.id} locale={appLocale} />
          <FieldInventory scope={{ organizationId: ctx.organizationId, userId: ctx.actorId }} taskId={task.id} locale={appLocale} />
          <FieldCash scope={{ organizationId: ctx.organizationId, userId: ctx.actorId }} taskId={task.id} locale={appLocale} />
          <FieldIssueCapture scope={{ organizationId: ctx.organizationId, userId: ctx.actorId }} taskId={task.id} />
          <FieldPhotoCapture key={`${ctx.organizationId}:${ctx.actorId}:${task.id}`} scope={{ organizationId: ctx.organizationId, userId: ctx.actorId }} taskId={task.id} /></>}
      />
      <Link className="secondary-button whatsapp-entry" data-testid="task-whatsapp" href={whatsappComposerPath(appLocale, { type: "task", id: task.id })}>{whatsapp("title")}</Link>
      <OperationEvidencePanel issueForm={false} ctx={ctx} taskId={task.id} locale={appLocale} attachmentForm={<OperationForm operation="evidence" locale={appLocale}
        taskId={task.id} idempotencyKey={randomUUID()} submit={photo("saveNote")}>{null}</OperationForm>} />
    </FieldShell>
  );
}
