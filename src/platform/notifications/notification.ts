import { canReadScheduledReport, scheduledReportHref } from "@/modules/finance/domain/scheduled-report";
import { canReadSupplierAlert } from "@/modules/finance/domain/supplier-alert";
import { canReadAssetWarrantyAlert } from "@/modules/assets/domain/warranty-alerts";
import { z } from "zod";
import { authorize, type AuthContext, type Resource } from "@/platform/authz/authorize";
import { authorizeApprovalResource } from "@/platform/approvals/approval";
import { laundryPricingSupplierId } from "@/platform/config/laundry-pricing-policy";
import {receivableReminderNoticeSchema} from "@/modules/finance/domain/receivable-reminder-notice";
import {canReadReceivableReminder} from "@/modules/finance/domain/receivable-reminder-notification";
import {canReadLedgerIntegrityFailure,ledgerIntegrityNoticeSchema} from "@/modules/finance/domain/ledger-integrity-notification";
import {canReadDocumentExpiryNotice,type DocumentExpiryNoticeResource} from "@/modules/documents/domain/document-expiry-notification";

export const notificationEventType = "notification.requested";
export class NotificationAudienceUnavailableError extends Error{}
export const notificationInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("report_ready"), recipientId: z.uuid(), targetId: z.uuid() }),
  z.object({ kind: z.literal("supplier_prices_changed"), recipientId: z.uuid(), targetId: z.uuid() }).strict(),
  z.object({ kind: z.literal("supplier_performance_alert"), recipientId: z.uuid(), targetId: z.uuid() }).strict(),
  z.object({ kind: z.literal("asset_warranty_expiring"), recipientId: z.uuid(), targetId: z.uuid() }).strict(),
  z.object({kind:z.literal("lead_reminder"),recipientId:z.uuid(),targetId:z.uuid()}).strict(),
  z.object({kind:z.literal("document_expiring"),recipientId:z.uuid(),targetId:z.uuid()}).strict(),
  z.object({kind:z.literal("ledger_integrity_failed"),recipientId:z.uuid(),targetId:z.uuid(),integrityNotice:ledgerIntegrityNoticeSchema.optional()}).strict(),
  z.object({kind:z.literal("receivable_reminder"),recipientId:z.uuid(),targetId:z.uuid(),receivableNotice:receivableReminderNoticeSchema.optional()}).strict(),
  z.object({kind:z.literal("employee_cost_emergency"),recipientId:z.uuid(),targetId:z.uuid(),employeeNotice:z.object({submissionId:z.uuid(),costId:z.uuid(),ownerId:z.uuid()}).strict().optional()}).strict(),
  z.object({ kind: z.literal("supplier_invoice_emergency"), recipientId: z.uuid(), targetId: z.uuid(),
    invoiceNotice: z.object({ submissionId: z.uuid(), lineId: z.uuid(), ownerId: z.uuid() }).strict().optional() }).strict(),
  z.object({ kind:z.literal("expense_emergency"),recipientId:z.uuid(),targetId:z.uuid() }).strict(),
  z.object({ kind: z.literal("staff_document_expiring"), recipientId: z.string().uuid(), targetId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal("approval_requested"), recipientId: z.string().uuid(), targetId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal("approval_decided"), recipientId: z.string().uuid(), targetId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal("language_updated"), recipientId: z.string().uuid(), targetId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal("task_assigned"), recipientId: z.string().uuid(), targetId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal("reservation_created"), recipientId: z.string().uuid(), targetId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal("task_completed"), recipientId: z.string().uuid(), targetId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal("task_overdue"), recipientId: z.string().uuid(), targetId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal("security_session_revoked"), recipientId: z.string().uuid(), targetId: z.string().uuid() }).strict()
]);
export type NotificationInput = z.infer<typeof notificationInputSchema>;
export const notificationPageSchema = z.object({
  cursor: z.object({ createdAt: z.iso.datetime(), id: z.string().uuid() }).strict().nullable().optional()
}).strict();
export type NotificationCursor = NonNullable<z.infer<typeof notificationPageSchema>["cursor"]>;
export type NotificationItem = {
  id: string;
  kind: NotificationInput["kind"];
  createdAt: string;
  readAt: string | null;
  available: boolean;
  resolution?: string | null;
};
export type NotificationPage = { items: NotificationItem[]; unreadCount: number; nextCursor: NotificationCursor | null };

// Like own-factor configuration, an inbox is a capability over this account only.
// Business permissions are still checked independently before returning a destination.
export function ownNotificationContext(ctx: AuthContext, accountId: string): AuthContext {
  const scope = { organizationId: ctx.organizationId, resourceType: "notification", resourceId: accountId };
  const permissions = new Set(["notification:view", "notification:edit"]);
  return { ...ctx, userAccountId: accountId,
    permissions: new Set([...ctx.permissions, ...permissions]),
    scopes: [...ctx.scopes, scope],
    assignments: [...(ctx.assignments ?? ctx.scopes.map((scope) => ({ scope, permissions: ctx.permissions }))), { scope, permissions }]
  };
}

export function notificationDestination(
  ctx: AuthContext, input: NotificationInput, target: Resource | null, locale: "en" | "fr" | "ar"
): string | null {
  const referenceId = input.kind === "asset_warranty_expiring" || input.kind === "supplier_prices_changed" || input.kind === "supplier_performance_alert" || input.kind === "lead_reminder"||input.kind === "document_expiring"||input.kind === "supplier_invoice_emergency"||input.kind==="employee_cost_emergency"||input.kind==="receivable_reminder"||input.kind==="ledger_integrity_failed" ? target?.notificationEventId : input.kind === "staff_document_expiring" ? target?.documentId :
    input.kind === "approval_requested" || input.kind === "approval_decided" ? target?.approvalId ?? target?.id : target?.id;
  if (input.recipientId !== ctx.userAccountId || !target || referenceId !== input.targetId) return null;
  if (input.kind === "report_ready") return canReadScheduledReport(ctx, target, new Date()) ? scheduledReportHref(target, locale) : null;
  if(input.kind==="lead_reminder")return target.type==="lead"&&(target as Resource&{leadWorkRecipientId?:string}).leadWorkRecipientId===input.recipientId&&authorize(ctx,"view",target)?`/${locale}/app/crm?lead=${target.id}`:null;
  if(input.kind==="document_expiring")return canReadDocumentExpiryNotice(ctx,target,new Date())?`/${locale}/app/documents?document=${target.documentId}&version=${(target as DocumentExpiryNoticeResource).documentExpiryVersionNumber}`:null;
  if (input.kind === "language_updated" || input.kind === "security_session_revoked") {
    if (target.type !== "identity" || target.id !== ctx.userAccountId || target.organizationId !== ctx.organizationId) return null;
    const self = { organizationId: ctx.organizationId, resourceType: "identity", resourceId: ctx.userAccountId };
    const permissions = new Set(["identity:configure"]);
    const selfContext = { ...ctx, permissions: new Set([...ctx.permissions, ...permissions]),
      assignments: [{ scope: self, permissions }] };
    return authorize(selfContext, "configure", target) ? `/${locale}/app${input.kind === "security_session_revoked" ? "/security" : ""}` : null;
  }
  if(input.kind==="receivable_reminder")return canReadReceivableReminder(ctx,target,new Date())?`/${locale}/app/finance/receivables`:null;
  if(input.kind==="ledger_integrity_failed")return canReadLedgerIntegrityFailure(ctx,target,new Date())?`/${locale}/app/audit`:null;
  if (!(input.kind==="approval_requested"||input.kind==="approval_decided"?authorizeApprovalResource:authorize)(ctx, "view", target)) return null;
  if (input.kind === "supplier_prices_changed" || input.kind === "supplier_performance_alert") {
    if (!canReadSupplierAlert(ctx, input.kind, target)) return null;
    if (input.kind === "supplier_prices_changed" && target.ruleKey && laundryPricingSupplierId(target.ruleKey) === target.id)
      return `/${locale}/app/inventory/supplier-prices?version=${input.targetId}`;
    return `/${locale}/app/finance/suppliers/${target.id}`;
  }
  if (input.kind === "asset_warranty_expiring") return canReadAssetWarrantyAlert(ctx, target) ? `/${locale}/app/assets/${target.id}` : null;
  if (input.kind === "expense_emergency") return target.type === "expense" ? `/${locale}/app/expenses/${target.id}` : null;
  if (input.kind === "supplier_invoice_emergency") return target.type === "supplier_invoice" ? `/${locale}/app/finance/supplier-invoice-notices/${input.targetId}` : null;
  if(input.kind==="employee_cost_emergency")return target.type==="expense"?`/${locale}/app/finance/employee-cost-notices/${input.targetId}`:null;
  if (input.kind === "staff_document_expiring") return target.type === "staff_document" && target.assignedPersonId && target.id === target.assignedPersonId ? `/${locale}/app/team/${target.assignedPersonId}` : null;
  if (input.kind === "approval_requested" || input.kind === "approval_decided") return target.type === "property" || (target.type === "expense" || target.type === "supplier_invoice") && target.approvalId ? `/${locale}/app/approvals/${referenceId}` : null;
  if (input.kind === "reservation_created") return target.type === "reservation" ? `/${locale}/app/reservations` : null;
  if (target.type !== "task") return null;
  return target.assignedUserAccountId === ctx.userAccountId ? `/${locale}/app/field/${target.id}` : `/${locale}/app/operations`;
}
