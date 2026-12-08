import { z } from "zod";
import { authorize,type Action,type AuthContext,type Resource } from "@/platform/authz/authorize";
import { authorizeOrganizationSource } from "@/platform/authz/organization-authority";
import { expenseResource } from "@/platform/authz/expense-resource";
import { calendarDateStart } from "@/platform/time/calendar";
import { employeeCompensationCostResource } from "@/modules/finance/domain/employee-compensation-cost-resource";
import { ownerPayoutResource } from "@/platform/authz/financial-resource";

export const approvalRequestSchema = z.object({
  propertyId: z.string().uuid(), title: z.string().trim().min(3).max(160),
  details: z.string().trim().min(6).max(2000), idempotencyKey: z.string().uuid()
}).strict();
export const approvalDecisionSchema = z.object({
  id: z.string().uuid(), stageId: z.uuid().optional(), decision: z.enum(["APPROVED", "REJECTED"]), reason: z.string().trim().min(6).max(500)
}).strict();
export class ApprovalAccessError extends Error {}
export class ApprovalConflictError extends Error {}
/** Company employee costs have no narrower property source; routing, reads and decisions share this authority. */
export function authorizeApprovalResource(ctx:AuthContext,action:Action,resource:Resource,now:Date=new Date()){
  return(resource.type==="expense"&&resource.propertyId===null?authorizeOrganizationSource:authorize)(ctx,action,resource,now);
}
export const invoiceApprovalSourceSnapshotSchema = z.object({ lineId: z.uuid(), note: z.string().trim().min(6).max(1000), category: z.string(),
  occurredOn: z.iso.date(), timezone: z.string().min(1), createdBy: z.uuid() }).strict();
export type InvoiceApprovalStageSource = { invoiceLineId: string | null; propertyId: string | null; reservationId: string | null; ownerId: string | null;
  amount: { toString(): string }; currency: string; sourceSnapshot: unknown; property?: { cityId: string | null; regionId: string | null } | null;
  employeeCostId?:string|null;employeeCost?:{id:string;submissionId:string;propertyId:string|null;reservationId:string|null;category:string;note:string;timezone:string;currency:string}|null };
export const maintenanceApprovalSnapshotSchema = z.object({
  detail: z.object({ fields: z.object({ purpose: z.string(), category: z.string(), occurredOn: z.iso.date() }) }),
  policy: z.object({ timezone: z.string().min(1), reservationId: z.uuid().nullable() })
});

type ApprovalSource = { id: string; organizationId: string; propertyId: string | null; state: string;
  property: { regionId: string | null; cityId: string | null; timezone?: string } | null; expenseId?: string | null; payoutId?: string | null;
  payout?: Parameters<typeof ownerPayoutResource>[1] | null;
  invoiceSubmissionId?: string | null; invoiceSubmission?: { id: string; invoice: { id: string; state: string; currentSubmissionId: string | null } } | null;
  employeeSubmissionId?:string|null;employeeSubmission?:{id:string;submittedBy:string;costOn:Date;withdrawal:{id:string}|null}|null;
  maintenanceEstimateId?: string | null;
  maintenanceEstimate?: { id: string; taskId: string; actorId: string; snapshot: unknown; estimateRevision: number | null;
    workOrder: { task: { archivedAt: Date | null; propertyId: string; reservationId: string | null } } } | null;
  expense?: { id: string; state: string; amount: { toString(): string }; reservationId: string | null; occurredOn: Date; createdBy: string } | null };
export function approvalResource(row: ApprovalSource, ownerId?: string | null, stage?: InvoiceApprovalStageSource): Resource {
  if (row.maintenanceEstimateId) {
    const estimate = row.maintenanceEstimate;
    const snapshot = maintenanceApprovalSnapshotSchema.safeParse(estimate?.snapshot);
    if (!estimate?.estimateRevision || estimate.workOrder.task.archivedAt || !row.propertyId || !row.property || !stage ||
        row.propertyId !== estimate.workOrder.task.propertyId || !snapshot.success ||
        snapshot.data.policy.reservationId !== estimate.workOrder.task.reservationId) throw new ApprovalAccessError();
    const resource = expenseResource(row.organizationId, {
      id: row.propertyId, cityId: row.property.cityId, regionId: row.property.regionId, timezone: snapshot.data.policy.timezone
    }, {
      id: estimate.id, amount: stage.amount.toString(), reservationId: snapshot.data.policy.reservationId,
      state: row.state === "PENDING" ? "PENDING_APPROVAL" : row.state,
      occurredOn: new Date(snapshot.data.detail.fields.occurredOn), createdBy: estimate.actorId
    }, stage.ownerId);
    return { ...resource, approvalId: row.id };
  }
  if(row.employeeSubmissionId){
    const source=stage&&invoiceApprovalSourceSnapshotSchema.safeParse(stage.sourceSnapshot),cost=stage?.employeeCost,submission=row.employeeSubmission;
    if(!submission||!stage?.employeeCostId||!cost||cost.id!==stage.employeeCostId||cost.submissionId!==submission.id||!source?.success||source.data.lineId!==cost.id||
      source.data.note!==cost.note||source.data.category!==cost.category||source.data.timezone!==cost.timezone||source.data.createdBy!==submission.submittedBy||
      source.data.occurredOn!==submission.costOn.toISOString().slice(0,10)||stage.propertyId!==cost.propertyId||stage.reservationId!==cost.reservationId||stage.currency!==cost.currency)throw new ApprovalAccessError();
    return employeeCompensationCostResource(row.organizationId,submission,cost,{ownerId:stage.ownerId,amount:stage.amount,approvalId:row.id,
      status:submission.withdrawal?"CANCELLED":row.state==="PENDING"?"PENDING_APPROVAL":row.state},stage.property);
  }
  if (row.payoutId) {
    if (!row.payout || !row.property) throw new ApprovalAccessError();
    return { ...ownerPayoutResource(row.organizationId, row.payout, row.property), approvalId: row.id };
  }
  if (row.invoiceSubmissionId) {
    const source = stage && invoiceApprovalSourceSnapshotSchema.safeParse(stage.sourceSnapshot);
    if (!row.invoiceSubmission || !stage?.invoiceLineId || !source || !source.success || source.data.lineId !== stage.invoiceLineId) throw new ApprovalAccessError();
    return { type: "supplier_invoice", organizationId: row.organizationId, id: row.invoiceSubmission.invoice.id, financialRecordId: row.invoiceSubmission.invoice.id,
      approvalId: row.id, propertyId: stage.propertyId, reservationId: stage.reservationId, ownerId: stage.ownerId,
      amount: stage.amount.toString(), occurredAt: calendarDateStart(source.data.occurredOn, source.data.timezone), assignedUserAccountId: source.data.createdBy,
      dataClass: "financial", city: stage.property?.cityId, region: stage.property?.regionId,
      status: row.invoiceSubmission.invoice.currentSubmissionId === row.invoiceSubmissionId ? row.invoiceSubmission.invoice.state : row.state };
  }
  if (row.expenseId) {
    if (!row.expense || !row.property?.timezone || !row.propertyId) throw new ApprovalAccessError();
    return { type: "expense", id: row.expense.id, financialRecordId: row.expense.id, approvalId: row.id, organizationId: row.organizationId,
      propertyId: row.propertyId, ownerId, reservationId: row.expense.reservationId, amount: row.expense.amount.toString(),
      occurredAt: calendarDateStart(row.expense.occurredOn.toISOString().slice(0,10), row.property.timezone),
      assignedUserAccountId: row.expense.createdBy, dataClass: "financial", region: row.property.regionId, city: row.property.cityId, status: row.expense.state };
  }
  if (!row.property || !row.propertyId) throw new ApprovalAccessError();
  return { type: "property", id: row.id, approvalId: row.id, organizationId: row.organizationId, propertyId: row.propertyId,
    region: row.property.regionId, city: row.property.cityId, status: row.state };
}
