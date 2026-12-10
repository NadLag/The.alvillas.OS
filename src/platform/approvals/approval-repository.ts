import { Prisma } from "@prisma/client";
import type { TenantTransaction } from "@/platform/db/tenant";
import type { z } from "zod";
import type { approvalRequestSchema } from "./approval";
import { SupplierPayableRepository } from "@/modules/finance/infrastructure/supplier-payable-repository";

export const approvalInclude = { property: true, recipients: true, expense: true, payout: true,
  invoiceSubmission: { include: { invoice: true } }, employeeSubmission: { include: { withdrawal: true } },
  maintenanceEstimate: { select: { id: true, taskId: true, actorId: true, estimateRevision: true, snapshot: true,
    workOrder: { select: { task: { select: {
    archivedAt: true, propertyId: true, reservationId: true
  } } } } } },
  financialStages: { orderBy: { position: "asc" as const }, include: { recipients: true, employeeCost:true, property: { select: { name: true, cityId: true, regionId: true } } } } } satisfies Prisma.ApprovalRequestInclude;
const include=approvalInclude;

export type FinancialApprovalStageDraft = { kind: string; ownerId: string | null; amount: string; currency: string; routing: Prisma.InputJsonObject; recipients: string[];
  lineId?: string; employeeCostId?:string; propertyId?: string | null; reservationId?: string | null; sourceSnapshot?: Prisma.InputJsonObject };
type FinancialApprovalInput = { requestedBy: string; title: string; details: string; stages: FinancialApprovalStageDraft[] } &
  ({ expenseId: string; propertyId: string; invoiceSubmissionId?: never; employeeSubmissionId?: never; maintenanceEstimateId?: never; payoutId?: never } |
   { invoiceSubmissionId: string; propertyId: null; expenseId?: never; employeeSubmissionId?: never; maintenanceEstimateId?: never; payoutId?: never } |
   { employeeSubmissionId: string; propertyId: null; expenseId?: never; invoiceSubmissionId?: never; maintenanceEstimateId?: never; payoutId?: never } |
   { maintenanceEstimateId: string; propertyId: string; expenseId?: never; invoiceSubmissionId?: never; employeeSubmissionId?: never; payoutId?: never } |
   { payoutId: string; propertyId: string; expenseId?: never; invoiceSubmissionId?: never; employeeSubmissionId?: never; maintenanceEstimateId?: never });

export class ApprovalRepository {
  constructor(private readonly tx: TenantTransaction, private readonly organizationId: string) {}
  pendingForAccount(accountId: string, after?: string) {
    return this.tx.approvalRequest.findMany({ where: { organizationId: this.organizationId, state: "PENDING",
      recipients: { some: { organizationId: this.organizationId, userAccountId: accountId } },
      ...(after ? { id: { lt: after } } : {}) }, select: { id: true }, orderBy: { id: "desc" }, take: 21 });
  }
  property(id: string) {
    return this.tx.property.findFirst({ where: { organizationId: this.organizationId, id, archivedAt: null }, select: { id: true, name: true, regionId: true, cityId: true } });
  }
  async lockKey(key: string) {
    await this.tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${this.organizationId + ":approval:" + key}, 0))::text`);
  }
  byKey(key: string) { return this.tx.approvalRequest.findFirst({ where: { organizationId: this.organizationId, idempotencyKey: key }, include }); }
  async find(id: string, lock = false) {
    if (lock) await this.tx.$queryRaw(Prisma.sql`SELECT id FROM approval_request WHERE organization_id = ${this.organizationId}::uuid AND id = ${id}::uuid FOR UPDATE`);
    return this.tx.approvalRequest.findFirst({ where: { organizationId: this.organizationId, id,
      OR: [{ invoiceSubmissionId: { not: null } }, {employeeSubmissionId:{not:null}}, { invoiceSubmissionId: null, property: { archivedAt: null } }] }, include });
  }
  async clock() {
    const [row] = await this.tx.$queryRaw<Array<{ now: Date }>>(Prisma.sql`SELECT date_trunc('milliseconds',clock_timestamp()) AS now`); return row.now;
  }
  async lockExpense(id: string) {
    await this.tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${this.organizationId + ":expense:" + id},0))::text`);
  }
  lockInvoice(id: string) { return new SupplierPayableRepository(this.tx, this.organizationId).lockInvoice(id); }
  async createFinancial(input: FinancialApprovalInput) {
    const sources = [
      ["expense", input.expenseId],
      ["payout", input.payoutId],
      ["supplier-invoice-submission", input.invoiceSubmissionId],
      ["employee-submission", input.employeeSubmissionId],
      ["maintenance-estimate", input.maintenanceEstimateId],
    ].filter(([, id]) => Boolean(id));
    if (!input.stages.length || sources.length !== 1) {
      throw Error("Financial approval requires one source and its configured stages");
    }
    const [[namespace, sourceId]] = sources;
    const row = await this.tx.approvalRequest.create({ data: { organizationId: this.organizationId, expenseId: input.expenseId, payoutId: input.payoutId, invoiceSubmissionId: input.invoiceSubmissionId,
      employeeSubmissionId: input.employeeSubmissionId, maintenanceEstimateId: input.maintenanceEstimateId,
      propertyId: input.propertyId, requestedBy: input.requestedBy, title: input.title, details: input.details,
      idempotencyKey: `${namespace}:${sourceId}:approval`,
      routingSnapshot: input.stages[0].routing } });
    await this.tx.approvalRecipient.createMany({ data: [...new Set(input.stages.flatMap(stage => stage.recipients))].map(userAccountId =>
      ({ organizationId: this.organizationId, approvalId: row.id, userAccountId })) });
    for (const [index, stage] of input.stages.entries()) {
      const saved = await this.tx.approvalStage.create({ data: {
      organizationId: this.organizationId, approvalId: row.id, position: index + 1, kind: stage.kind, ownerId: stage.ownerId,
      amount: stage.amount, currency: stage.currency, routingSnapshot: stage.routing, invoiceLineId: stage.lineId,employeeCostId:stage.employeeCostId,
      propertyId: stage.propertyId, reservationId: stage.reservationId, sourceSnapshot: stage.sourceSnapshot } });
      await this.tx.approvalStageRecipient.createMany({ data: stage.recipients.map(userAccountId => ({ organizationId: this.organizationId, stageId: saved.id, userAccountId })) });
    }
    return this.find(row.id);
  }
  async maintenanceReviews(estimateIds: string[]) {
    if (!estimateIds.length) return new Map<string, { id: string; state: string }>();
    const reviews = await this.tx.approvalRequest.findMany({
      where: { organizationId: this.organizationId, maintenanceEstimateId: { in: estimateIds } },
      select: { id: true, maintenanceEstimateId: true, state: true }
    });
    return new Map(reviews.map(review => [review.maintenanceEstimateId!, { id: review.id, state: review.state }]));
  }

  decideStage(id: string, state: "APPROVED" | "REJECTED" | "CANCELLED", decidedBy: string, decisionReason: string, decidedAt: Date) {
    return this.tx.approvalStage.updateMany({ where: { id, organizationId: this.organizationId, state: "PENDING" }, data: { state, decidedBy, decisionReason, decidedAt } });
  }
  async create(input: z.infer<typeof approvalRequestSchema>, requestedBy: string, routing: Prisma.InputJsonObject, recipients: string[]) {
    const row = await this.tx.approvalRequest.create({ data: { organizationId: this.organizationId, ...input, requestedBy, routingSnapshot: routing }, include: { property: true } });
    await this.tx.approvalRecipient.createMany({ data: recipients.map((userAccountId) => ({ organizationId: this.organizationId, approvalId: row.id, userAccountId })) });
    return row;
  }
  decide(id: string, state: "APPROVED" | "REJECTED" | "CANCELLED", decidedBy: string, decisionReason: string, decidedAt: Date) {
    return this.tx.approvalRequest.update({ where: { id, organizationId: this.organizationId }, data: { state, decidedBy, decisionReason, decidedAt } });
  }
  event(type: "ApprovalRequested" | "ApprovalDecided", approvalId: string, propertyId: string | null) {
    const key=`approval:${approvalId}:${type}`;
    return this.tx.outboxEvent.upsert({where:{organizationId_idempotencyKey:{organizationId:this.organizationId,idempotencyKey:key}},update:{},create:{organizationId:this.organizationId,type,payload:{approvalId,...(propertyId?{propertyId}:{})},idempotencyKey:key}});
  }
  async resolveNotifications(id: string, resolution: string, resolvedAt: Date) {
    let instant: Date | string = resolvedAt;
    if (resolution === "CANCELLED") {
      // Retain database microseconds: a JavaScript Date can precede its actual
      // withdrawal source after precision loss or a backwards wall-clock step.
      const [source] = await this.tx.$queryRaw<Array<{ at: string }>>(Prisma.sql`
        SELECT to_char(GREATEST(${resolvedAt}::timestamptz,w.created_at) AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
        FROM public.approval_request a JOIN public.employee_compensation_withdrawal w
          ON w.organization_id=a.organization_id AND w.submission_id=a.employee_submission_id
        WHERE a.organization_id=${this.organizationId}::uuid AND a.id=${id}::uuid`);
      instant = source?.at ?? resolvedAt;
    }
    await this.tx.notification.updateMany({ where: { organizationId: this.organizationId, targetId: id, kind: "approval_requested", resolvedAt: null }, data: { resolution, resolvedAt: instant } });
    await this.tx.notification.updateMany({ where: { organizationId: this.organizationId, targetId: id, kind: "approval_requested", readAt: null }, data: { readAt: instant } });
  }
}
