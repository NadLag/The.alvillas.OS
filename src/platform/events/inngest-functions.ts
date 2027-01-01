import { tickSupplierAlerts } from "@/platform/notifications/supplier-alerts";
import { withAuditOrigin } from "@/platform/audit/audit-origin";
import { kpiCalendarNeedsRefresh, refreshKpiCalendar } from "@/modules/finance/application/kpi-materialization-job";
import { tickScheduledReports } from "@/modules/finance/application/scheduled-report-job";
import { tickAssetWarrantyReminders } from "@/modules/assets/application/warranty-alerts";
import {tickLeadWorkReminders} from "@/modules/crm/application/lead-work-reminders";
import {inventoryReorderConfigurationRequested} from "@/platform/config/inventory-reorder-reference";
import {consumeInventoryReorderConfiguration} from "@/platform/inventory/reorder-configuration";
import {executeOnboardingActivationJob,recoverOnboardingActivationJobs} from "@/modules/onboarding/application/onboarding-activation-jobs";
import {onboardingActivationRequested} from "@/modules/onboarding/domain/onboarding-activation-payload";
import {onboardingActivationContinuationRequested} from "@/modules/onboarding/domain/onboarding-activation-job";
import {tickDocumentExpiryReminders} from "@/modules/documents/application/document-expiry-reminders";
import {tickRecurringPayoutDrafts} from "@/modules/finance/application/recurring-payout-draft-service";
import { parsePreviewFeedOccurrence, previewFeedEvent } from "@/modules/reservations/domain/preview-feed";
import { scheduleReservationSyncs, syncPreviewFeedOccurrence } from "@/modules/reservations/application/reservation-management-service";
import { cleanupFieldUploadParts } from "@/modules/reservations/application/field-upload-cleanup";
import {tickRecurringPayouts} from "@/modules/finance/application/recurring-payout-service";
import { Inngest, NonRetriableError } from "inngest";
import { z } from "zod";
import { prisma } from "@/platform/db/client";
import { ReservationRepository } from "@/modules/reservations/infrastructure/reservation-repository";
import { eventOnlyPreview, inngestDispatchCadence, hostedInngestTarget, inngestRuntime, inngestSchedulesEnabled, localInngestOrigin } from "./inngest-runtime";
import { withTenant } from "@/platform/db/tenant";
import { readEnv } from "@/platform/env/env";
import { createInngestOutboxHandlers } from "./inngest";
import { dispatchOutboxBatch, type DispatchOutboxResult } from "./outbox-dispatcher";
import { OutboxRepository, type OutboxDatabase } from "./outbox-repository";
import { outboxDispatchEvent } from "./outbox";
import { automationEvents } from "@/platform/automation/events";
import { automationTick, enqueueAutomationEvent, executeAutomationRun } from "@/platform/automation/service";
import { executeSupplierInvoiceRecognitionReference, failSupplierInvoiceRecognitionReference, supplierInvoiceRecognitionRequested, supplierInvoiceReversalRequested } from "@/modules/finance/application/supplier-invoice-recognition-requests";
import { employeeCompensationSubmissionRequested,executeEmployeeCompensationSubmissionReference,failEmployeeCompensationSubmissionReference } from "@/modules/finance/application/employee-compensation-submission-requests";
import { employeeMonthlyRunRequested,executeEmployeeMonthlyRunReference,failEmployeeMonthlyRunReference } from "@/modules/finance/application/employee-monthly-run-requests";
import { employeeEarningRunRequested,executeEmployeeEarningRunReference,failEmployeeEarningRunReference } from "@/modules/finance/application/employee-earning-run-requests";
import { employeeCompensationRecognitionRequested,executeEmployeeCompensationFinancialReference,failEmployeeCompensationFinancialReference } from "@/modules/finance/application/employee-compensation-recognition-requests";

import { scheduleDigests } from "@/platform/notifications/digest-service";
import { scheduleTeamDocumentReminders } from "@/modules/identity/application/team-documents";
import { scheduleOperationTasks,operationSchedulerProperties } from "@/modules/reservations/application/operation-automation";
import {tickReceivableReminders} from "@/modules/finance/application/receivable-reminder-service";
import {tickRecurringExpenses} from "@/modules/finance/application/recurring-expense-service";
import {tickRecurringCompanyExpenses} from "@/modules/finance/application/recurring-company-expense-service";
import {tickLedgerIntegrity} from "@/modules/finance/application/ledger-integrity-service";
import {externalPaymentCaptureRequested,executeExternalPaymentCaptureReference,failExternalPaymentCaptureReference} from "@/modules/finance/application/external-payment-service";
import {externalPaymentRefundRequested,executeExternalPaymentRefundReference,failExternalPaymentRefundReference} from "@/modules/finance/application/external-payment-refund-service";
import {documentGenerationRequested} from "@/modules/documents/domain/document-generation";
import {signaturePreparationRequested} from "@/modules/documents/domain/document-signature-preparation";
import {executeSignaturePreparationReference} from "@/modules/documents/application/document-signature-preparation-worker";
import {signatureDistributionRequested} from "@/modules/documents/domain/document-signature-distribution";
import {signatureWebhookReceived} from "@/modules/documents/domain/document-signature-webhook";
import {executeSignatureWebhookReference} from "@/modules/documents/application/document-signature-webhook-worker";
import {signatureIdentityRecoveryRequested} from "@/modules/documents/domain/document-signature-identity-recovery";
import {executeSignatureIdentityRecoveryReference} from "@/modules/documents/application/document-signature-identity-worker";
import {signedArchiveRequested} from "@/modules/documents/domain/document-signed-archive";
import {executeSignedArchiveReference} from "@/modules/documents/application/document-signed-archive-worker";
import {executeComposedSignatureDistributionReference,admitGuestAgreementSignatureReference} from "@/app/api/guest-hub/agreement/native-signature-distribution";
import {guestHubAgreementSignatureRequested} from "@/modules/guest-hub/application/guest-hub-agreement-requests";
import {executeDocumentGenerationReference,failDocumentGenerationReference} from "@/modules/documents/application/document-generation-worker";

export { outboxDispatchEvent };
export const outboxDispatchInput = z.object({ organizationId: z.string().uuid(), outboxEventId: z.string().uuid() }).strict();
function fromOutbox<T>(reference: unknown, execute: () => T): T {
  const source = outboxDispatchInput.safeParse(reference);
  if (!source.success) throw new NonRetriableError("outbox_reference_invalid");
  return withAuditOrigin(source.data, execute);
}

const runtime = inngestRuntime();
const schedulesEnabled = inngestSchedulesEnabled();
const dispatchCadence = inngestDispatchCadence();
export const inngest = new Inngest({
  id: "alvillas-os",
  isDev: runtime === "local" && (process.env.NODE_ENV === "development" || process.env.INNGEST_DEV === "1"),
  ...(runtime === "hosted" ? { env: process.env.INNGEST_ENV, baseUrl: hostedInngestTarget(process.env)?.baseUrl } : {
    baseUrl: localInngestOrigin() ?? "http://127.0.0.1:8288",
    eventKey: "local"
  })
});

export async function dispatchRequestOrganization(input: unknown, db: OutboxDatabase = prisma) {
  const parsed = outboxDispatchInput.safeParse(input);
  if (!parsed.success) throw new NonRetriableError("invalid_outbox_dispatch_reference");
  const { organizationId, outboxEventId } = parsed.data;
  const event = await withTenant(db, organizationId, tx => new OutboxRepository(tx, organizationId).event(outboxEventId));
  if (!event || event.type !== outboxDispatchEvent || event.status === "FAILED") throw new NonRetriableError("outbox_dispatch_reference_denied");
  return organizationId;
}

const outboxBatchSize = 25;
const operationsBatchSize = 100;
const wakeRetry = { concurrency: { limit: 1 }, retries: 3 } as const;

export async function dispatchOrganization(organizationId: string, db: OutboxDatabase = prisma) {
  // A dispatch marker names a whole tenant. It cannot select a new approved source.
  if (eventOnlyPreview()) throw new NonRetriableError("outbox_batch_disabled");
  const handlers = createInngestOutboxHandlers(readEnv(), undefined, undefined, { db });
  const total: DispatchOutboxResult = { dispatched: 0, failed: 0, skipped: 0 };
  for (let batch = 0; batch < 4; batch++) {
    const result = await dispatchOutboxBatch(db, organizationId, handlers, { limit: outboxBatchSize, timeBudgetMs: 15_000 });
    total.dispatched += result.dispatched;
    total.failed += result.failed;
    total.skipped += result.skipped;
    if (result.dispatched + result.failed + result.skipped < outboxBatchSize) break;
  }
  return total;
}

type RecoveryWork = {
  id: string; outbox: boolean; feeds: boolean; calendar: boolean; dueThrough: number;
  firstPage?: Awaited<ReturnType<typeof scheduleReservationSyncs>>;
};
const feedPageLimit = 20;

export async function startFeedRecovery(due: RecoveryWork[]): Promise<RecoveryWork[]> {
  // Only share the discovery checkpoint when nothing else depends on it.
  // A failed page still gets its own durable retries alongside any other work.
  const only = due.length === 1 ? due[0] : null;
  if (!only?.feeds || only.outbox || only.calendar) return due;
  try {
    const first = await scheduleReservationSyncs(only.id, { dueThrough: new Date(only.dueThrough) });
    return [{ ...only, feeds: first.more, firstPage: first }];
  } catch {
    return due;
  }
}

async function dueOrganizations(includeSchedules: boolean) {
  const now = new Date();
  const organizations = await OutboxRepository.organizations(prisma);
  const due: RecoveryWork[] = [];
  for (const { id } of organizations) {
    const [outbox, feeds] = await withTenant(prisma, id, tx => Promise.all([
      new OutboxRepository(tx, id).hasDue(now),
      includeSchedules ? new ReservationRepository(tx, id).hasDueFeeds(now) : false
    ]));
    // Retry an unavailable reporting probe in its own step so it cannot block outbox recovery.
    const calendar = includeSchedules && await withTenant(prisma, id, tx => kpiCalendarNeedsRefresh(tx, id)).catch(() => true);
    if (outbox || feeds || calendar) due.push({ id, outbox, feeds, calendar, dueThrough: now.getTime() });
  }
  return startFeedRecovery(due);
}

export const dispatchOutbox = inngest.createFunction({
  id: "dispatch-outbox", name: "ALVILLAS OS outbox dispatcher", ...wakeRetry,
  triggers: [{ event: outboxDispatchEvent }]
}, async ({ event, step }) => {
  const id = await step.run("validate-dispatch-reference", () => dispatchRequestOrganization(event.data));
  return { organizations: 1, ...await step.run(`dispatch-${id}`, () => dispatchOrganization(id)) };
});

// Event-only Preview has no tenant dispatcher. The only replacement accepts
// an identified connection, never an outbox wake-up, URL or calendar payload.
export const previewFeedSync = inngest.createFunction({
  id: "preview-feed-occurrence", name: "Synchronize one reviewed Preview calendar",
  concurrency: { limit: 1 }, retries: 0, triggers: [{ event: previewFeedEvent }]
}, async ({ event, step }) => {
  if (inngestRuntime() !== "hosted" || !eventOnlyPreview() || !hostedInngestTarget(process.env)?.baseUrl) {
    throw new NonRetriableError("preview_feed_unavailable");
  }
  return step.run("sync-reviewed-calendar", async () => {
    try {
      const occurrence = parsePreviewFeedOccurrence(event.data, process.env);
      const result = await syncPreviewFeedOccurrence(occurrence);
      if (result.status !== "SUCCESS") throw new Error("preview_feed_unavailable");
      return { ...result, connectionAuditId: occurrence.connectionAuditId };
    } catch {
      throw new NonRetriableError("preview_feed_unavailable");
    }
  });
});

export const outboxRecovery = dispatchCadence ? inngest.createFunction({
  id: "recover-due-outbox", name: "ALVILLAS OS due outbox and reservation feed recovery", ...wakeRetry,
  triggers: [{ cron: dispatchCadence }]
}, async ({ step }) => {
  const organizations = await step.run("find-due-organizations", () => dueOrganizations(schedulesEnabled));
  const total = { organizations: organizations.length, dispatched: 0, failed: 0, skipped: 0 };
  const failures = new Set<string>();
  const feedTotals = { pages: 0, attempted: 0, failed: 0, deferred: 0 };
  const recordPage = (page: Awaited<ReturnType<typeof scheduleReservationSyncs>>) => {
    feedTotals.pages++;
    feedTotals.attempted += page.attempted;
    feedTotals.failed += page.failed;
  };
  for (const work of organizations) {
    const { id, outbox, feeds, calendar, dueThrough } = work;
    if (outbox) {
      try {
        const dispatch = await step.run(`drain-due-outbox-${id}`, () => dispatchOrganization(id));
        total.dispatched += dispatch.dispatched;
        total.failed += dispatch.failed;
        total.skipped += dispatch.skipped;
      } catch { failures.add("outbox"); }
    }
    const first = work.firstPage;
    if (first) recordPage(first);
    if (feeds) {
      try {
        let more = true;
        for (let page = first ? 1 : 0; more && page < feedPageLimit; page++) {
          const name = `sync-reservation-feeds-${id}${page ? `-${page}` : ""}`;
          const result = await step.run(name, () => scheduleReservationSyncs(id, {
            dueThrough: dueThrough === undefined ? undefined : new Date(dueThrough)
          }));
          recordPage(result);
          more = result.more;
        }
        if (more) feedTotals.deferred++;
      } catch { failures.add("feeds"); }
    }
    if (calendar) {
      try { await step.run(`refresh-calendar-${id}`, () => refreshKpiCalendar(id)); }
      catch { failures.add("calendar"); }
    }
  }
  if (failures.size) throw new Error(`Scheduled recovery failed: ${[...failures].join(", ")}`);
  return { ...total, feeds: feedTotals };
}) : null;

// These services commit independently and use their existing database claims,
// policy checks and occurrence keys. A failing service does not skip its peers.
async function runScheduledServices(services: Record<string, () => Promise<unknown>>) {
  const entries = Object.entries(services);
  const outcomes = await Promise.allSettled(entries.map(([, run]) => run()));
  const failed = entries.filter((_, index) => outcomes[index].status === "rejected").map(([name]) => name);
  if (failed.length) throw new Error(`Scheduled service failed: ${failed.join(", ")}`);
}

async function scheduleOperationsBatch(organizationId: string, properties: string[]) {
  const started = performance.now();
  const retry: string[] = [];
  let processed = 0;
  for (const propertyId of properties) {
    try { await scheduleOperationTasks(organizationId, { propertyId }); }
    catch { retry.push(propertyId); }
    processed++;
    if (performance.now() - started >= 90_000) break;
  }
  return { processed, retry };
}

export function scheduledBusinessWorkTick(timestamp: number) {
  const minute = new Date(timestamp).getUTCMinutes();
  return { operations: minute % 30 === 29, temporaryUploads: minute === 14 };
}

export const scheduledBusinessWork = inngest.createFunction({
  id: "scheduled-business-work", name: "ALVILLAS OS scheduled business work", ...wakeRetry,
  // Include the final minute of the local day for quarter-hour UTC offsets.
  triggers: [{ cron: "14-59/15 * * * *" }]
}, async ({ event, step }) => {
  const tick = scheduledBusinessWorkTick(event.ts ?? Date.now());
  const organizations = await step.run("list-organizations", async () => {
    const tenants = await OutboxRepository.organizations(prisma);
    // Capture the property list with discovery only when it is one bounded
    // lookup. If unavailable, retain its separate step and all retries.
    if (tick.operations && tenants.length === 1) {
      const { id } = tenants[0];
      try { return [{ id, properties: await operationSchedulerProperties(id) }]; }
      catch { /* Leave discovery to the independent tenant step below. */ }
    }
    return tenants.map(({ id }) => ({ id, properties: null }));
  });
  const failures: string[] = [];
  for (const { id, properties: discovered } of organizations) {
    const completed = await Promise.allSettled([
      step.run(`schedule-reminders-${id}`, () => runScheduledServices({
        onboarding: () => recoverOnboardingActivationJobs(id, { db: prisma }),
        automation: () => automationTick(id),
        staffDocuments: () => scheduleTeamDocumentReminders(id),
        documentExpiry: () => tickDocumentExpiryReminders(id),
        leadWork: () => tickLeadWorkReminders(id),
        assetWarranty: () => tickAssetWarrantyReminders(id),
        supplierAlerts: () => tickSupplierAlerts(id),
        receivables: () => tickReceivableReminders(id),
        digests: () => scheduleDigests(id),
        ...(tick.temporaryUploads && { temporaryUploads: () => cleanupFieldUploadParts(id, { limit: 100 }) })
      })),
      step.run(`schedule-finance-${id}`, () => runScheduledServices({
        propertyExpenses: () => tickRecurringExpenses(id),
        companyExpenses: () => tickRecurringCompanyExpenses(id),
        payouts: async () => { await tickRecurringPayouts(id); await tickRecurringPayoutDrafts(id); },
        reports: () => tickScheduledReports(id),
        ledgerIntegrity: () => tickLedgerIntegrity(id)
      }))
    ]);
    if (completed.some(result => result.status === "rejected")) failures.push("organization-services");

    if (!tick.operations) continue;
    try {
      const properties = discovered ?? await step.run(`operations-properties-${id}`, () => operationSchedulerProperties(id));
      const pages = await Promise.allSettled(Array.from({ length: Math.ceil(properties.length / operationsBatchSize) }, async (_, index) => {
        const limit = Math.min((index + 1) * operationsBatchSize, properties.length);
        const retry: string[] = [];
        let offset = index * operationsBatchSize;
        while (offset < limit) {
          const batch = properties.slice(offset, limit);
          const result = await step.run(`schedule-operations-${id}-${offset}`, () => scheduleOperationsBatch(id, batch));
          offset += result.processed;
          retry.push(...result.retry);
        }
        await Promise.all(retry.map(propertyId => step.run(`retry-operations-${id}-${propertyId}`, () => scheduleOperationTasks(id, { propertyId }))));
      }));
      if (pages.some(result => result.status === "rejected")) failures.push("operations");
    } catch { failures.push("operations"); }
  }
  if (failures.length) throw new Error(`Scheduled work failed: ${[...new Set(failures)].join(", ")}`);
  return { organizations: organizations.length };
});

export async function consumeAutomationReference(input: unknown, eventType: string, db: OutboxDatabase = prisma) {
  const parsed = outboxDispatchInput.safeParse(input);
  if (!parsed.success) throw new NonRetriableError("automation_reference_invalid");
  const { organizationId, outboxEventId } = parsed.data;
  const event = await withTenant(db, organizationId, tx => new OutboxRepository(tx,organizationId).event(outboxEventId));
  if (!event || event.type !== eventType || !(automationEvents as readonly string[]).includes(eventType)) throw new NonRetriableError("automation_reference_denied");
  return withAuditOrigin(parsed.data, () => enqueueAutomationEvent(organizationId,outboxEventId,{db}));
}
const triggerGroups = Array.from({length:Math.ceil(automationEvents.length/10)},(_,index)=>automationEvents.slice(index*10,index*10+10));
const inventoryMinimumEvent = "InventoryBelowMinimum";
type AutomationSource = { name: string; data: unknown };

export async function resolveAutomationBatch(events: readonly AutomationSource[], allowed: readonly string[], db: OutboxDatabase = prisma) {
  let organizationId: string | null = null;
  let rejected = 0;
  const seen = new Set<string>();
  const runs = new Set<string>();
  const retry: number[] = [];
  for (const [index, event] of events.entries()) {
    const source = outboxDispatchInput.safeParse(event.data);
    if (!source.success || !allowed.includes(event.name) ||
        (organizationId && source.data.organizationId !== organizationId)) {
      rejected++;
      continue;
    }
    organizationId = source.data.organizationId;
    // A forged name for a real ID must not suppress the authentic source.
    const key = event.name + ":" + source.data.outboxEventId;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const admitted = await consumeAutomationReference(source.data, event.name, db);
      for (const id of admitted) runs.add(id);
    } catch (error) {
      if (error instanceof NonRetriableError) rejected++;
      else retry.push(index);
    }
  }
  return { organizationId, runs: [...runs], rejected, retry };
}

export async function resolveInventoryMinimumBatch(events: readonly AutomationSource[], db: OutboxDatabase = prisma) {
  const { retry, ...result } = await resolveAutomationBatch(events, [inventoryMinimumEvent], db);
  if (retry.length) throw new Error("inventory_admission_unavailable");
  return result;
}

const automationConsumer = (id: string, name: string, allowed: readonly string[]) => inngest.createFunction({
  id, name,
  triggers: allowed.map(event => ({ event })),
  batchEvents: { maxSize: 5, timeout: "5s", key: "event.data.organizationId" },
  retries: 3, concurrency: { limit: 5 }
}, async ({ events, step }) => {
  const batch = await step.run("resolve-durable-sources", () => resolveAutomationBatch(events, allowed));
  const { organizationId, rejected } = batch;
  if (!organizationId) return { runs: 0, rejected };
  const runs = new Set(batch.runs);
  let failed = false;
  // Older inventory checkpoints have no retry list.
  for (const index of batch.retry ?? []) {
    const source = events[index];
    try {
      const recovered = await step.run(`retry-source-${index}`, () => consumeAutomationReference(source.data, source.name));
      for (const run of recovered) runs.add(run);
    } catch { failed = true; }
  }
  for (const run of runs) {
    try { await step.run(`execute-${run}`, () => executeAutomationRun(organizationId, run)); }
    catch { failed = true; }
  }
  if (failed) throw new Error("automation_batch_incomplete");
  return { runs: runs.size, rejected };
});

export const consumeAutomations = triggerGroups.map((triggers, index) => automationConsumer(
  `automation-events-${index + 1}`, `ALVILLAS OS automation events ${index + 1}`,
  triggers.filter(event => event !== inventoryMinimumEvent)
));
export const consumeInventoryMinimums = automationConsumer(
  "automation-inventory-minimums", "ALVILLAS OS inventory minimum automation", [inventoryMinimumEvent]
);

export const recognizeSupplierInvoices = inngest.createFunction({ id: "supplier-invoice-recognition", name: "ALVILLAS OS financial commands",
  triggers: [{ event: supplierInvoiceRecognitionRequested }, { event: supplierInvoiceReversalRequested },{event:employeeCompensationSubmissionRequested},{event:employeeCompensationRecognitionRequested},{event:employeeMonthlyRunRequested},{event:employeeEarningRunRequested},{event:externalPaymentCaptureRequested},{event:externalPaymentRefundRequested}], concurrency: { limit: 1 }, retries: 3
}, async ({ event, step }) => event.name===externalPaymentRefundRequested?
  step.run("refund-original-provider-capture",()=>fromOutbox(event.data, () => executeExternalPaymentRefundReference(event.data))):
  event.name===externalPaymentCaptureRequested?
  step.run("capture-original-external-order",()=>fromOutbox(event.data, () => executeExternalPaymentCaptureReference(event.data))):
  event.name===employeeEarningRunRequested?
  step.run("create-reviewed-actual-earning-run",()=>fromOutbox(event.data, () => executeEmployeeEarningRunReference(event.data,{eventType:event.name}))):
  event.name===employeeMonthlyRunRequested?
  step.run("create-reviewed-monthly-contractual-run",()=>fromOutbox(event.data, () => executeEmployeeMonthlyRunReference(event.data,{eventType:event.name}))):
  event.name===employeeCompensationRecognitionRequested?
  step.run("recognize-actual-approved-employee-claim",()=>fromOutbox(event.data, () => executeEmployeeCompensationFinancialReference(event.data,{eventType:event.name}))):
  event.name===employeeCompensationSubmissionRequested?
  step.run("submit-actual-completed-employee-work",()=>fromOutbox(event.data, () => executeEmployeeCompensationSubmissionReference(event.data,{eventType:event.name}))):
  step.run(event.name === supplierInvoiceReversalRequested ? "reverse-actual-recognized-invoice" : "recognize-actual-approved-invoice",
  () => fromOutbox(event.data, () => executeSupplierInvoiceRecognitionReference(event.data, { eventType: event.name }))));
const failedInvoiceExecution = z.object({ function_id: z.literal("alvillas-os-supplier-invoice-recognition"),
  event: z.object({ name: z.enum([supplierInvoiceRecognitionRequested, supplierInvoiceReversalRequested,employeeCompensationSubmissionRequested,employeeCompensationRecognitionRequested,employeeMonthlyRunRequested,employeeEarningRunRequested,externalPaymentCaptureRequested,externalPaymentRefundRequested]), data: outboxDispatchInput }) });
// The SDK's automatic onFailure registration omits concurrency. An explicit consumer
// keeps both workers within the existing plan's checked admission limits.
export const failSupplierInvoiceRecognitions = inngest.createFunction({ id: "supplier-invoice-recognition-failure", name: "ALVILLAS OS supplier recognition failure receipt",
  triggers: [{ event: "inngest/function.failed", if: "event.data.function_id == 'alvillas-os-supplier-invoice-recognition'" }], concurrency: { limit: 1 }, retries: 3
}, async ({ event, step }) => {
  const failure = failedInvoiceExecution.safeParse(event.data);
  if (!failure.success) throw new NonRetriableError("supplier_invoice_failure_reference_denied");
  if(failure.data.event.name===externalPaymentRefundRequested)return step.run("retain-unconfirmed-original-refund-outcome",()=>fromOutbox(failure.data.event.data, () => failExternalPaymentRefundReference(failure.data.event.data)));
  if(failure.data.event.name===externalPaymentCaptureRequested)return step.run("retain-unconfirmed-original-provider-outcome",()=>fromOutbox(failure.data.event.data, () => failExternalPaymentCaptureReference(failure.data.event.data)));
  if(failure.data.event.name===employeeEarningRunRequested)return step.run("record-terminal-earning-run-failure",()=>fromOutbox(failure.data.event.data, () => failEmployeeEarningRunReference(failure.data.event.data,{eventType:employeeEarningRunRequested})));
  if(failure.data.event.name===employeeMonthlyRunRequested)return step.run("record-terminal-monthly-run-failure",()=>fromOutbox(failure.data.event.data, () => failEmployeeMonthlyRunReference(failure.data.event.data,{eventType:employeeMonthlyRunRequested})));
  if(failure.data.event.name===employeeCompensationRecognitionRequested)return step.run("record-terminal-employee-recognition-failure",()=>fromOutbox(failure.data.event.data, () => failEmployeeCompensationFinancialReference(failure.data.event.data,{eventType:employeeCompensationRecognitionRequested})));
  if(failure.data.event.name===employeeCompensationSubmissionRequested)return step.run("record-terminal-employee-submission-failure",()=>fromOutbox(failure.data.event.data, () => failEmployeeCompensationSubmissionReference(failure.data.event.data,{eventType:employeeCompensationSubmissionRequested})));
  return step.run(failure.data.event.name === supplierInvoiceReversalRequested ? "record-terminal-reversal-failure" : "record-terminal-recognition-failure",
    () => fromOutbox(failure.data.event.data, () => failSupplierInvoiceRecognitionReference(failure.data.event.data, { eventType: failure.data.event.name })));
});
export const generateDocuments=inngest.createFunction({id:"native-document-generation",name:"ALVILLAS OS document generation",triggers:[{event:documentGenerationRequested}],concurrency:{limit:1},retries:3},
  async({event,step})=>step.run("publish-original-native-document",()=>fromOutbox(event.data, () => executeDocumentGenerationReference(event.data))));
const failedDocumentExecution=z.object({function_id:z.literal("alvillas-os-native-document-generation"),event:z.object({name:z.literal(documentGenerationRequested),data:outboxDispatchInput})});
export const failDocumentGenerations=inngest.createFunction({id:"native-document-generation-failure",name:"ALVILLAS OS retained document generation failures",triggers:[{event:"inngest/function.failed",if:"event.data.function_id == 'alvillas-os-native-document-generation'"}],concurrency:{limit:1},retries:3},
  async({event,step})=>{const failure=failedDocumentExecution.safeParse(event.data);if(!failure.success)throw new NonRetriableError("document_generation_failure_reference_denied");return step.run("retain-original-generation-failure",()=>fromOutbox(failure.data.event.data, () => failDocumentGenerationReference(failure.data.event.data)));});
export const prepareSignatures=inngest.createFunction({id:"native-signature-preparation",name:"ALVILLAS OS private signature preparation",triggers:[{event:signaturePreparationRequested}],concurrency:{limit:1},retries:3},
  async({event,step})=>step.run("prepare-original-private-signature-once",()=>fromOutbox(event.data, () => executeSignaturePreparationReference(event.data))));
export const distributeSignatures=inngest.createFunction({id:"native-signature-distribution",name:"ALVILLAS OS explicit signature distribution",triggers:[{event:signatureDistributionRequested}],concurrency:{limit:1},retries:3},
  async({event,step})=>step.run("distribute-original-private-signature-once",()=>fromOutbox(event.data, () => executeComposedSignatureDistributionReference(event.data))));
export const admitGuestAgreementSignatures=inngest.createFunction({id:"native-guest-agreement-signature-admission",name:"ALVILLAS OS released guest agreement signature admission",triggers:[{event:guestHubAgreementSignatureRequested}],concurrency:{limit:1},retries:3},
 async({event,step})=>step.run("admit-original-guest-agreement-distribution",()=>fromOutbox(event.data, () => admitGuestAgreementSignatureReference(event.data))));
export const observeSignatureWebhooks=inngest.createFunction({id:"native-signature-webhook-observation",name:"ALVILLAS OS authenticated original signature observations",triggers:[{event:signatureWebhookReceived}],concurrency:{limit:1},retries:3},
  async({event,step})=>step.run("verify-original-authenticated-signature-observation",()=>fromOutbox(event.data, () => executeSignatureWebhookReference(event.data))));
export const recoverSignatureIdentities=inngest.createFunction({id:"native-signature-identity-recovery",name:"ALVILLAS OS reviewed original signature identity recovery",triggers:[{event:signatureIdentityRecoveryRequested}],concurrency:{limit:1},retries:3},
  async({event,step})=>step.run("bind-reviewed-original-signature-through-readback",()=>fromOutbox(event.data, () => executeSignatureIdentityRecoveryReference(event.data))));
export const archiveSignedDocuments=inngest.createFunction({id:"native-signed-document-archive",name:"ALVILLAS OS original signed document archive",triggers:[{event:signedArchiveRequested}],concurrency:{limit:1},retries:3},
  async({event,step})=>step.run("retain-original-signed-pdf-and-certificate",()=>fromOutbox(event.data, () => executeSignedArchiveReference(event.data))));
export const advanceNativeOnboarding=inngest.createFunction({id:"native-onboarding-activation",name:"ALVILLAS OS native onboarding activation",triggers:[{event:onboardingActivationRequested},{event:onboardingActivationContinuationRequested}],concurrency:{limit:1},retries:3},async({event,step})=>step.run("advance-original-native-activation",()=>fromOutbox(event.data, () => executeOnboardingActivationJob(event.data,{db:prisma}))));
export const reconcileInventoryMinimums=inngest.createFunction({id:"native-inventory-minimum-reconciliation",name:"ALVILLAS OS original inventory minimum reconciliation",triggers:[{event:inventoryReorderConfigurationRequested}],concurrency:{limit:1},retries:3},async({event,step})=>{
 const source=outboxDispatchInput.safeParse(event.data);if(!source.success)throw new NonRetriableError("inventory_reorder_reference_invalid");return step.run("reconcile-original-configured-inventory",()=>fromOutbox(source.data, () => consumeInventoryReorderConfiguration(source.data.organizationId,source.data.outboxEventId)));
});
export const inngestFunctions = [eventOnlyPreview() ? previewFeedSync : dispatchOutbox,...consumeAutomations,consumeInventoryMinimums,...(outboxRecovery ? [outboxRecovery] : []),...(schedulesEnabled ? [scheduledBusinessWork] : []),recognizeSupplierInvoices,failSupplierInvoiceRecognitions,generateDocuments,failDocumentGenerations,prepareSignatures,distributeSignatures,admitGuestAgreementSignatures,observeSignatureWebhooks,recoverSignatureIdentities,archiveSignedDocuments,advanceNativeOnboarding,reconcileInventoryMinimums];
