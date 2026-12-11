"use client";

import { startTransition, useActionState, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { localizedText } from "@/i18n/content";
import { safeLocale } from "@/i18n/routing";
import { completeFieldTaskAction, type FieldTaskFormState } from "@/modules/reservations/application/reservation-actions";
import { operationAction, type OperationFormState } from "../application/operation-actions";
import { fieldQueue, syncFieldQueue } from "@/platform/offline/field-queue";
import { resolveFieldScope } from "@/platform/offline/field-session";
import { refreshFieldCache } from "@/platform/offline/field-pull";
import { messageForState, type FormLabels } from "./reservation-form-messages";

type ChecklistItemOption = {
  id: string;
  label: Record<string, string>;
  completed: boolean;
};

const initialFieldTaskFormState: FieldTaskFormState = { status: "idle" };

type FieldTaskLabels = FormLabels & {
  complete: string;
  completing: string;
  note: string;
  offlineQueued: string;
  offlineSyncing: string;
  offlineSynced: string;
  offlineConflict: string;
  offlineRejected: string;
  offlineStorageError: string;
};

export function FieldTaskCompletionForm({
  locale,
  taskId,
  idempotencyKey,
  userId,
  organizationId,
  checklistItems,
  labels,
  mode = "connected",
  readOnly = false,
  beforeComplete
}: {
  locale: string;
  taskId: string;
  idempotencyKey: string;
  userId: string;
  organizationId: string;
  checklistItems: ChecklistItemOption[];
  labels: FieldTaskLabels;
  mode?: "connected" | "cached";
  readOnly?: boolean;
  beforeComplete?: ReactNode;
}) {
  const progressText=useTranslations('Operations.manage');
  const fieldText = useTranslations("Field");
  const photoText = useTranslations("FieldPhoto"), issueText = useTranslations("FieldIssue");
  const linenText = useTranslations("FieldLinen");
  const inventoryText = useTranslations("FieldInventory");
  const cashText = useTranslations("FieldCash");
  const [cashBlocked, setCashBlocked] = useState(false);
  const [photoBlocked, setPhotoBlocked] = useState(false);
  const [issueBlocked, setIssueBlocked] = useState(false);
  const [linenBlocked, setLinenBlocked] = useState(false);
  const [inventoryBlocked, setInventoryBlocked] = useState(false);
  const [progress,progressAction,progressPending]=useActionState(operationAction.bind(null,locale,'progress'),{status:'idle'} as OperationFormState);
  const [checked,setChecked]=useState(()=>new Set(checklistItems.filter(i=>i.completed).map(i=>i.id)));
  const [state, formAction, pending] = useActionState(
    completeFieldTaskAction.bind(null, locale),
    initialFieldTaskFormState
  );
  const [queueStatus, setQueueStatus] = useState<
    "idle" | "queued" | "syncing" | "synced" | "conflict" | "rejected" | "storageError"
  >("idle");
  const syncing = useRef(false);
  const completing = useRef(false);
  const [note, setNote] = useState("");
  const [offline, setOffline] = useState(false);
  const [controlsReady, setControlsReady] = useState(false);
  const [draftReady, setDraftReady] = useState(false);
  const [draftSaved, setDraftSaved] = useState(false);
  const [cacheRevision, setCacheRevision] = useState(0);
  const edited = useRef(false);
  const draftIncarnation = useRef<string | null>(null);
  const message = messageForState(state, labels);
  const queued = queueStatus === "queued" || queueStatus === "syncing";
  const checkedCount = checklistItems.filter(item => checked.has(item.id)).length;
  const counterId = `field-checklist-progress-${taskId}`;

  useEffect(() => {
    let cancelled = false;
    const scope = { organizationId, userId };
    const ready = (async () => {
      const queue = fieldQueue();
      if (!await resolveFieldScope(queue, navigator.onLine, scope)) throw new Error("FIELD_SESSION_CHANGED");
      draftIncarnation.current = (await queue.readCache(scope)).state?.incarnation ?? null;
      await queue.migrateLegacy(scope, localStorage);
      const current = (await queue.entries(scope)).find(item => item.operation.type === "field_task.complete" && item.operation.payload.taskId === taskId);
      if (current && current.operation.type === "field_task.complete" && !cancelled) {
        setQueueStatus(current.syncStatus === "pending" ? "queued" : current.syncStatus);
        setChecked(new Set(current.operation.payload.checklistItemIds));
        setNote(current.operation.payload.note ?? "");
      } else {
        const draft = await queue.readDraft(scope, taskId);
        if (draft && !cancelled && !edited.current) {
          setChecked(new Set(draft.checklistItemIds)); setNote(draft.note);
        }
      }
      if (!cancelled) setDraftReady(true);
      return queue;
    })();
    async function sync(): Promise<void> {
      if (syncing.current) return;
      syncing.current = true;
      try {
        const queue = await ready;
        if (cancelled || !navigator.onLine) return;
        const hadCurrent = (await queue.entries(scope)).some(item => item.operation.type === "field_task.complete" && item.operation.payload.taskId === taskId && item.syncStatus === "pending");
        if (hadCurrent) setQueueStatus("syncing");
        let result = await syncFieldQueue(queue, scope);
        let current = (await queue.entries(scope)).find(item => item.operation.type === "field_task.complete" && item.operation.payload.taskId === taskId);
        // A completion can be appended while a photo-only drain is in flight.
        if (current?.syncStatus === "pending" && (result === "synced" || result === "idle")) {
          result = await syncFieldQueue(queue, scope);
          current = (await queue.entries(scope)).find(item => item.operation.type === "field_task.complete" && item.operation.payload.taskId === taskId);
        }
        if (cancelled || result === "idle" || (!hadCurrent && !current)) return;
        setQueueStatus(current?.syncStatus === "pending" && result === "synced" ? "queued" : result);
      } catch {
        if (!cancelled) setQueueStatus("storageError");
      } finally { syncing.current = false; }
    }
    const handleSync = () => { if (!cancelled) { setOffline(!navigator.onLine); void sync(); } };
    queueMicrotask(() => {
      if (!cancelled) setControlsReady(true);
      handleSync();
    });
    const retry = window.setInterval(handleSync, 30_000);
    window.addEventListener("online", handleSync);
    window.addEventListener("offline", handleSync);
    window.addEventListener("focus", handleSync);
    return () => {
      cancelled = true;
      window.clearInterval(retry);
      window.removeEventListener("online", handleSync);
      window.removeEventListener("offline", handleSync);
      window.removeEventListener("focus", handleSync);
    };
  }, [locale, organizationId, userId, taskId]);

  useEffect(() => {
    const refreshed = () => setCacheRevision(value => value + 1);
    window.addEventListener("alvillas-field-cache-ready", refreshed);
    return () => window.removeEventListener("alvillas-field-cache-ready", refreshed);
  }, []);

  useEffect(() => {
    if (!draftReady || queued || readOnly || !draftIncarnation.current) return;
    const incarnation = draftIncarnation.current;
    const scope = { organizationId, userId }; let cancelled = false;
    void fieldQueue().saveDraft(scope, taskId, [...checked], note, incarnation)
      .then(saved => { if (!cancelled) setDraftSaved(saved); })
      .catch(() => { if (!cancelled) setQueueStatus("storageError"); });
    return () => { cancelled = true; };
  }, [checked, note, draftReady, queued, organizationId, userId, taskId, readOnly, cacheRevision]);

  useEffect(() => {
    if (mode !== "cached" || progress.status !== "saved") return;
    const scope = { organizationId, userId };
    void refreshFieldCache(fieldQueue(), scope)
      .then(() => window.dispatchEvent(new Event("alvillas-field-cache-ready")))
      .catch(() => { /* The saved server progress and local draft remain available for the next refresh. */ });
  }, [mode, progress, organizationId, userId]);

  async function queueCompletion(formData: FormData): Promise<void> {
    const checklistItemIds = formData.getAll("checklistItemIds").map(String);
    const noteValue = formData.get("note");
    const note = typeof noteValue === "string" ? noteValue.trim() : "";
    if (checklistItemIds.length !== checklistItems.length) { setQueueStatus("conflict"); return; }
    try {
      const review = (await fieldQueue().entries({ organizationId, userId })).find(entry => entry.operation.payload.taskId === taskId &&
        (entry.operation.type === "field_photo.prepare" || entry.operation.type === "field_task.evidence.attach" || entry.operation.type === "field_stocktake.record" || entry.operation.type === "field_task.issue.report" || entry.operation.type === "field_cash.collect" || entry.operation.type === "field_cash.confirm_existing") &&
        entry.syncStatus !== "pending" && !entry.resolvedByClientOpId);
      if (review) { setQueueStatus(review.syncStatus === "conflict" ? "conflict" : "rejected"); return; }
      await fieldQueue().enqueue({ organizationId, userId }, { client_op_id: idempotencyKey,
        type: "field_task.complete", client_created_at: new Date().toISOString(),
        payload: { taskId, checklistItemIds, note: note || undefined } });
      setQueueStatus("queued");
      if (navigator.onLine) window.dispatchEvent(new Event("online"));
    } catch { setQueueStatus("storageError"); }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    if (readOnly) { event.preventDefault(); return; }
    if ((event.nativeEvent as SubmitEvent).submitter?.getAttribute("data-progress") === "true") {
      if (!navigator.onLine) event.preventDefault();
      return;
    }
    if (document.querySelector('[data-field-issue-dirty="true"]')) { event.preventDefault(); setIssueBlocked(true); return; }
    setIssueBlocked(false);
    if (document.querySelector('[data-field-photo-dirty="true"]')) { event.preventDefault(); setPhotoBlocked(true); return; }
    setPhotoBlocked(false);
    if (document.querySelector('[data-field-linen-dirty="true"]')) { event.preventDefault(); setLinenBlocked(true); return; }
    setLinenBlocked(false);
    if (document.querySelector('[data-field-inventory-dirty="true"]')) { event.preventDefault(); setInventoryBlocked(true); return; }
    setInventoryBlocked(false);
    if (document.querySelector('[data-field-cash-dirty="true"]')) { event.preventDefault(); setCashBlocked(true); return; }
    setCashBlocked(false);
    event.preventDefault();
    if (completing.current || pending || queued) return;
    completing.current = true;
    const formData = new FormData(event.currentTarget);
    void (async () => {
      if (mode === "cached" || !navigator.onLine) { await queueCompletion(formData); return; }
      const entries = await fieldQueue().entries({ organizationId, userId });
      const photo = entries.find(entry => entry.operation.payload.taskId === taskId &&
        (entry.operation.type === "field_photo.prepare" || entry.operation.type === "field_task.evidence.attach" || entry.operation.type === "field_stocktake.record" || entry.operation.type === "field_task.issue.report" || entry.operation.type === "field_cash.collect" || entry.operation.type === "field_cash.confirm_existing") && !entry.resolvedByClientOpId);
      if (photo?.syncStatus === "conflict" || photo?.syncStatus === "rejected") { setQueueStatus(photo.syncStatus); return; }
      if (photo) await queueCompletion(formData);
      else startTransition(() => formAction(formData));
    })().catch(() => setQueueStatus("storageError")).finally(() => { completing.current = false; });
  }

  const queueMessage =
    queueStatus === "queued"
      ? labels.offlineQueued
      : queueStatus === "syncing"
        ? labels.offlineSyncing
        : queueStatus === "synced"
          ? labels.offlineSynced
          : queueStatus === "conflict"
            ? labels.offlineConflict
            : queueStatus === "rejected"
              ? labels.offlineRejected
              : queueStatus === "storageError" ? labels.offlineStorageError : null;

  return (
    <form
      className="field-checklist"
      action={formAction}
      data-testid="field-task-complete-form"
      onReset={event => event.preventDefault()}
      data-field-dirty={!queued && (note.trim().length > 0 || checklistItems.some(item => item.completed !== checked.has(item.id))) ? "true" : undefined}
      onSubmit={handleSubmit}
    >
      <input name="taskId" type="hidden" value={taskId} />
      <input name="idempotencyKey" type="hidden" value={idempotencyKey} />
      {issueBlocked ? <p role="status" data-testid="field-issue-completion-blocked">{issueText("unsaved")}</p> : null}
      {photoBlocked ? <p role="status" data-testid="field-photo-completion-blocked">{photoText("unsaved")}</p> : null}
      <div className="field-checklist-progress">
        <p id={counterId} aria-live="polite" data-testid="field-checklist-progress">{progressText("progress", { done: checkedCount, total: checklistItems.length })}</p>
        {checklistItems.length ? <progress aria-labelledby={counterId} max={checklistItems.length} value={checkedCount} /> : null}
      </div>
      <div className="field-checklist-items">
        {checklistItems.map((item) => (
          <label className="field-checklist-item" key={item.id}>
            <input
              data-testid="field-checklist-item"
              checked={checked.has(item.id)}
              disabled={!controlsReady || queued || pending || readOnly}
              onChange={event=>{edited.current=true;setDraftSaved(false);setChecked(before=>{const next=new Set(before);if(event.target.checked)next.add(item.id);else next.delete(item.id);return next;});}}
              name="checklistItemIds"
              type="checkbox"
              value={item.id}
            />
            <span>{localizedText(item.label, safeLocale(locale))}</span>
          </label>
        ))}
      </div>
      <label className="field">
        <span>{labels.note}</span>
        <textarea name="note" rows={3} maxLength={1000} disabled={!controlsReady || queued || pending || readOnly} value={note} onChange={event => { edited.current=true;setDraftSaved(false);setNote(event.target.value); }} />
      </label>
      {message ? (
        <p className="form-error" data-testid="field-task-form-error" role="alert">
          {message}
        </p>
      ) : null}
      {queueMessage ? (
        <p
          className={queueStatus === "conflict" || queueStatus === "rejected" || queueStatus === "storageError" ? "form-error" : "form-status"}
          data-testid="field-task-sync-status"
          role={queueStatus === "conflict" || queueStatus === "rejected" || queueStatus === "storageError" ? "alert" : "status"}
        >
          {queueMessage}
        </p>
      ) : null}
      {beforeComplete}
      {linenBlocked ? <p role="status" data-testid="field-linen-completion-blocked">{linenText("saveBeforeComplete")}</p> : null}
      {inventoryBlocked ? <p role="status" data-testid="field-inventory-completion-blocked">{inventoryText("saveBeforeComplete")}</p> : null}
      {cashBlocked ? <p role="status" data-testid="field-cash-completion-blocked">{cashText("saveBeforeComplete")}</p> : null}
      <button
        className="primary-button field-complete-button"
        data-testid="field-task-complete"
        disabled={!controlsReady || readOnly || pending || queued || progressPending || checkedCount!==checklistItems.length}
        type="submit"
      >
        {pending || queueStatus === "syncing" ? labels.completing : labels.complete}
      </button>
      <button className="secondary-button field-complete-button" type="submit" data-progress="true" formAction={progressAction} disabled={!controlsReady||readOnly||pending||queued||progressPending||offline}>{progressText('saveProgress')}</button>
      {offline && !queued ? <p>{fieldText("offlineProgress")}</p> : null}
      {draftSaved && !queued ? <p aria-live="polite" data-testid="field-draft-saved">{fieldText("draftSaved")}</p> : null}
      {progress.status==='saved'?<p role="status" data-testid="field-task-progress-status">{progressText('saved')}</p>:progress.status==='error'?<p role="alert">{progressText(`errors.${progress.message??'generic'}`)}</p>:null}
    </form>
  );
}
