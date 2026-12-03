import { Prisma } from "@prisma/client";
import type {
  TenantTransaction,
  TenantTransactionRunner,
} from "@/platform/db/tenant";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { ReservationConfigScopeRepository } from "@/platform/config/reservation-scope-repository";
import {
  automationRuleSchema,
  referencedConfigs,
  type EvaluationContext,
} from "./rule";
import { z } from "zod";
import { stocktakeEventDataSchema } from "@/modules/inventory/domain/events";
import type { Resource } from "@/platform/authz/authorize";
import { calendarDateStart } from "@/platform/time/calendar";
import { ownerPayoutResource } from "@/platform/authz/financial-resource";
import { SupplierInvoiceRepository } from "@/modules/finance/infrastructure/supplier-invoice-repository";
import { invoiceAutomationSource, type InvoiceAutomationSource } from "./invoice-source";
import {inventoryReorderSignalSchema,inventoryReorderSignalKey,type InventoryReorderSignal} from "@/modules/inventory/domain/reorder-event";
import {inventoryMinimumsForLocation} from "@/modules/inventory/domain/reorder";
import {nativeInventoryCountEventSource,type NativeInventoryCountEventSource} from "@/platform/inventory/stocktake-event-source";

export const json = (v: unknown) =>
  JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue;
const uuid = z.string().uuid();
const frozenConfig = z.object({key:z.string(),config_rule_id:z.uuid(),config_rule_version:z.number().int().positive(),value:z.unknown()});
const payoutSnapshot = z.object({payout:z.object({cadence:z.string()}),payoutRule:frozenConfig,approvalRule:frozenConfig,configReferences:z.array(frozenConfig)});
const inventory = z
  .object({
    item: z.string().regex(/^[a-z0-9_.-]{1,120}$/u),
    quantity: z.string().regex(/^-?\d+(\.\d{1,2})?$/u),
  })
  .strict();
const amounts = z
  .object({
    expected: z.string().regex(/^-?\d+(\.\d{1,2})?$/u),
    actual: z.string().regex(/^-?\d+(\.\d{1,2})?$/u),
    currency: z.string().regex(/^[A-Z]{3}$/u),
  })
  .strict();
export class AutomationRepository {
  constructor(
    readonly tx: TenantTransaction,
    readonly organizationId: string,
  ) {}
  runner(): TenantTransactionRunner {
    return { $transaction: async (work) => work(this.tx) };
  }
  async lock(key: string) {
    await this.tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`automation:${this.organizationId}:${key}`},0))`,
    );
  }
  savepoint() {
    return this.tx.$executeRawUnsafe("SAVEPOINT automation_actions");
  }
  rollback() {
    return this.tx.$executeRawUnsafe(
      "ROLLBACK TO SAVEPOINT automation_actions",
    );
  }
  release() {
    return this.tx.$executeRawUnsafe("RELEASE SAVEPOINT automation_actions");
  }
  async causation(payload: unknown, ruleKey: string) {
    const chain =
      z
        .object({ automationPath: z.array(z.string()).max(16).optional() })
        .passthrough()
        .parse(payload).automationPath ?? [];
    if (chain.includes(ruleKey) || chain.length >= 16)
      throw new Error("automation_cycle_detected");
    await this.tx.$executeRaw(
      Prisma.sql`SELECT set_config('app.automation_path',${JSON.stringify([...chain, ruleKey])},true)`,
    );
  }
  event(id: string) {
    return this.tx.outboxEvent.findFirst({
      where: { organizationId: this.organizationId, id },
    });
  }
  rule(id: string) {
    return new ConfigRuleRepository(this.tx, this.organizationId).findById(id);
  }
  latestVersion(
    key: string,
    scopeType: string,
    scopeId: string | null,
    draft: boolean,
  ) {
    return this.tx.configRule.findFirst({
      where: {
        organizationId: this.organizationId,
        key,
        scopeType,
        scopeId,
        archivedAt: null,
        ...(draft ? {} : { lifecycle: { not: "DRAFT" } }),
      },
      orderBy: { version: "desc" },
      select: { id: true },
    });
  }
  account(id: string) {
    return this.tx.userAccount.findFirst({
      where: { organizationId: this.organizationId, id, status: "ACTIVE" },
      select: { personId: true },
    });
  }
  async activeReservation(id: string, propertyId: string) {
    await this.tx.$queryRaw(
      Prisma.sql`SELECT id FROM reservation WHERE organization_id=${this.organizationId}::uuid AND id=${id}::uuid FOR SHARE`,
    );
    return this.tx.reservation.findFirst({
      where: {
        organizationId: this.organizationId,
        id,
        propertyId,
        archivedAt: null,
        status: { notIn: ["CANCELLED", "NO_SHOW", "CLOSED"] },
      },
      select: { id: true },
    });
  }
  async keys() {
    return this.tx.configRule.findMany({
      where: {
        organizationId: this.organizationId,
        key: { startsWith: "automation.rule." },
        archivedAt: null,
      },
      distinct: ["key"],
      select: { key: true },
      orderBy: { key: "asc" },
    });
  }
  scheduleCandidates(now: Date) {
    return this.tx.configRule.findMany({
      where: {
        organizationId: this.organizationId,
        key: { startsWith: "automation.rule." },
        archivedAt: null,
        lifecycle: { in: ["ACTIVE", "RETIRED"] },
        effectiveFrom: { lte: now },
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
      },
      orderBy: { key: "asc" },
    });
  }
  propertyScopes(ids: string[], asOf: Date) {
    return new ReservationConfigScopeRepository(
      this.tx,
      this.organizationId,
    ).propertyScopes(ids, asOf);
  }
  async context(
    eventId: string,
    propertyOverride?: string | null,
  ): Promise<{
    event: NonNullable<Awaited<ReturnType<AutomationRepository["event"]>>>;
    property: NonNullable<
      Awaited<ReturnType<AutomationRepository["property"]>>
    > | null;
    evaluation: EvaluationContext;
    scopes: Awaited<ReturnType<ReservationConfigScopeRepository["scopes"]>>;
    expense?: { resource: Resource; approvalId: string | null; submissionId: string };
    payout?: {resource:Resource;approvalId:string|null;configs:Array<{key:string;id:string;version:number;value:unknown}>};
    invoice?: InvoiceAutomationSource;
    inventorySource?: InventoryReorderSignal;
    inventoryCountSource?: NativeInventoryCountEventSource;
  }> {
    const event = await this.event(eventId);
    if (!event) throw new Error("automation_source_missing");
    const p = event.payload as Record<string, unknown>;
    const inventoryCountSource=await nativeInventoryCountEventSource(this.tx,this.organizationId,event);
    if(inventoryCountSource){
      if(propertyOverride&&propertyOverride!==inventoryCountSource.propertyId)throw Error("automation_scope_mismatch");const property=inventoryCountSource.propertyId?await this.property(inventoryCountSource.propertyId):null;if(inventoryCountSource.propertyId&&!property)throw Error("automation_source_missing");
      const scopes=property?await new ReservationConfigScopeRepository(this.tx,this.organizationId).scopes({propertyId:property.id,asOf:event.occurredAt}):[{scopeType:"organization",scopeId:null}];return{event,property,scopes,inventoryCountSource,evaluation:{fields:{event:{id:event.id,type:event.type,date:new Intl.DateTimeFormat("en-CA",{timeZone:inventoryCountSource.timezone,year:"numeric",month:"2-digit",day:"2-digit"}).format(event.occurredAt),occurred_at:event.occurredAt.toISOString()},...property?{property:{id:property.id,timezone:property.timezone}}:{},inventory:{item:inventoryCountSource.itemKey,quantity:inventoryCountSource.actual},stocktake:{id:inventoryCountSource.id,expected:inventoryCountSource.expected,actual:inventoryCountSource.actual,delta:inventoryCountSource.delta,revision:inventoryCountSource.revision}},configs:{}}};
    }
    if(event.type==="InventoryBelowMinimum"&&Object.hasOwn(p,"inventorySource")){
      const signal=inventoryReorderSignalSchema.parse(p.inventorySource);
      if(signal.organizationId!==this.organizationId||event.idempotencyKey!==inventoryReorderSignalKey(signal)||
        (p.propertyId??null)!==signal.location.propertyId||propertyOverride&&propertyOverride!==signal.location.propertyId||p.reservationId||p.taskId||p.approvalId||p.expenseId)throw Error("automation_source_missing");
      const property=signal.location.propertyId?await this.property(signal.location.propertyId):null;
      if(signal.location.propertyId&&!property)throw Error("automation_source_missing");
      const scopes=property?await new ReservationConfigScopeRepository(this.tx,this.organizationId).scopes({propertyId:property.id,asOf:event.occurredAt}):[{scopeType:"organization",scopeId:null}];
      return{event,property,scopes,inventorySource:signal,evaluation:{fields:{event:{id:event.id,type:event.type,date:new Intl.DateTimeFormat("en-CA",{timeZone:signal.timezone,year:"numeric",month:"2-digit",day:"2-digit"}).format(event.occurredAt),occurred_at:event.occurredAt.toISOString()},...property?{property:{id:property.id,timezone:property.timezone}}:{},inventory:{item:signal.item.key,quantity:signal.current}},configs:{}}};
    }
    const reservation = uuid.safeParse(p.reservationId).success
      ? await this.tx.reservation.findFirst({
          where: {
            organizationId: this.organizationId,
            id: String(p.reservationId),
            archivedAt: null,
          },
        })
      : null;
    const task = uuid.safeParse(p.taskId).success
      ? await this.tx.operationTask.findFirst({
          where: {
            organizationId: this.organizationId,
            id: String(p.taskId),
            archivedAt: null,
          },
        })
      : null;
    const approval = uuid.safeParse(p.approvalId).success
      ? await this.tx.approvalRequest.findFirst({
          where: {
            organizationId: this.organizationId,
            id: String(p.approvalId),
          },
        })
      : null;
    const invoiceSubmissionId = event.type === "SupplierInvoiceSubmitted" ? uuid.parse(p.submissionId) : approval?.invoiceSubmissionId;
    if (invoiceSubmissionId) {
      const source = await new SupplierInvoiceRepository(this.tx, this.organizationId).submission(invoiceSubmissionId);
      if (!source || propertyOverride || p.propertyId || p.expenseId || reservation || task ||
        (event.type === "SupplierInvoiceSubmitted" && (p.invoiceId !== source.invoiceId || event.idempotencyKey !== `supplier-invoice:${source.id}:SupplierInvoiceSubmitted`)) ||
        (event.type !== "SupplierInvoiceSubmitted" && (!approval || source.approval?.id !== approval.id || !["ApprovalRequested", "ApprovalDecided"].includes(event.type) ||
          event.idempotencyKey !== `approval:${approval.id}:${event.type}`))) throw Error("automation_source_missing");
      const value = invoiceAutomationSource(event, source);
      const eventDate = source.occurredOn.toISOString().slice(0,10);
      return { event, property: null, scopes: [{ scopeType: "organization", scopeId: null }], invoice: value.invoice,
        evaluation: { fields: { event: { id: event.id, type: event.type, date: eventDate, occurred_at: event.occurredAt.toISOString() }, ...value.fields }, configs: {} } };
    }
    const expenseId = p.expenseId ?? approval?.expenseId;
    const expense = expenseId ? await this.tx.expense.findFirst({ where: { organizationId: this.organizationId, id: uuid.parse(expenseId) },
      include: { submission: true, approval: { select: { id: true } } } }) : null;
    if (expenseId && (!expense?.submission || p.submissionId && p.submissionId !== expense.submission.id) ||
      /^Expense/u.test(event.type) && event.idempotencyKey.startsWith("expense:") && (!expense || event.idempotencyKey !== `expense:${expense.id}:${event.type}`))
      throw new Error("automation_source_missing");
    const payoutId=p.payoutId??approval?.payoutId;
    const payout=payoutId?await this.tx.ownerPayout.findFirst({where:{organizationId:this.organizationId,id:uuid.parse(payoutId)},include:{approvals:{select:{id:true}}}}):null;
    if(payoutId&&(!payout||!payout.policySnapshot)||
      /^Payout/u.test(event.type)&&event.idempotencyKey.startsWith("payout:")&&(!payout||event.idempotencyKey!==`payout:${payout.id}:${event.type}`))throw new Error("automation_source_missing");
    if(payout&&(approval?.payoutId&&approval.payoutId!==payout.id||p.ownerId&&p.ownerId!==payout.ownerId||p.reservationId&&p.reservationId!==payout.reservationId))throw new Error("automation_scope_mismatch");
    const frozen=payout?payoutSnapshot.parse(payout.policySnapshot):null;
    if (
      (p.reservationId && !reservation) ||
      (p.taskId && !task) ||
      (p.approvalId && !approval)
    )
      throw new Error("automation_source_missing");
    const id =
      propertyOverride ??
      reservation?.propertyId ??
      task?.propertyId ??
      approval?.propertyId ??
      expense?.propertyId ??
      payout?.propertyId ??
      String(p.propertyId);
    for (const ref of [
      p.propertyId,
      reservation?.propertyId,
      task?.propertyId,
      approval?.propertyId,
      expense?.propertyId,
      payout?.propertyId,
    ])
      if (ref && ref !== id) throw new Error("automation_scope_mismatch");
    const property = await this.property(id);
    if (!property) throw new Error("automation_source_missing");
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const fields: Record<string, unknown> = {
      event: {
        id: event.id,
        type: event.type,
        date:
          typeof p.date === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(p.date)
            ? p.date
            : new Intl.DateTimeFormat("en-CA", {
                timeZone: property.timezone,
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
              }).format(event.occurredAt),
        occurred_at: event.occurredAt.toISOString(),
      },
      property: { id: property.id, timezone: property.timezone },
      ...(reservation
        ? {
            reservation: {
              id: reservation.id,
              status:
                typeof p.state === "string" ? p.state : reservation.status,
              check_in:
                typeof p.checkIn === "string"
                  ? p.checkIn
                  : day(reservation.checkIn),
              check_out:
                typeof p.checkOut === "string"
                  ? p.checkOut
                  : day(reservation.checkOut),
              created_by: reservation.createdBy,
              nights:
                (new Date(
                  typeof p.checkOut === "string"
                    ? p.checkOut
                    : reservation.checkOut,
                ).getTime() -
                  new Date(
                    typeof p.checkIn === "string"
                      ? p.checkIn
                      : reservation.checkIn,
                  ).getTime()) /
                86400000,
              version: Number(p.version ?? reservation.version),
            },
          }
        : {}),
      ...(task
        ? {
            task: {
              id: task.id,
              type: task.type,
              status: task.state,
              due_date: day(task.dueDate),
              assigned_to: task.assignedToUserAccountId,
            },
          }
        : {}),
      ...(approval
        ? {
            approval: {
              id: approval.id,
              status: approval.state,
              requested_by: approval.requestedBy,
            },
          }
        : {}),
      ...(p.inventory ? { inventory: inventory.parse(p.inventory) } : {}),
      ...(p.stocktake ? { stocktake: stocktakeEventDataSchema.parse(p.stocktake) } : {}),
      ...(p.variance ? { variance: amounts.parse(p.variance) } : {}),
      ...(expense?.submission ? { expense: { id: expense.id, propertyId: expense.propertyId, reservationId: expense.reservationId,
        amount: expense.amount.toFixed(2), currency: expense.currency, category: expense.category, purpose: expense.purpose,
        emergency: expense.emergency, occurredOn: day(expense.occurredOn), submitted_by: expense.submission.submittedBy,
        submission_id: expense.submission.id, status: typeof p.state === "string" ? p.state : expense.state } } : {}),
      ...(payout&&frozen?{payout:{id:payout.id,propertyId:payout.propertyId,ownerId:payout.ownerId,reservationId:payout.reservationId,
        amount:payout.amount.toFixed(2),currency:payout.currency,cadence:frozen.payout.cadence,status:typeof p.state==="string"?p.state:payout.state,
        current_status:payout.state,eligible_at:payout.eligibleAt?.toISOString()??null,scheduled_for:payout.scheduledFor?.toISOString()??null,paid_at:payout.paidAt?.toISOString()??null}}:{}),
    };
    const scopes = await new ReservationConfigScopeRepository(
      this.tx,
      this.organizationId,
    ).scopes({
      propertyId: id,
      ownerId:payout?.ownerId,
      source: reservation?.source,
      asOf: event.occurredAt,
    });
    return { event, property, evaluation: { fields, configs: {} }, scopes,
      ...(expense?.submission ? { expense: { approvalId: expense.approval?.id ?? null, submissionId: expense.submission.id,
        resource: { type: "expense", id: expense.id, financialRecordId: expense.id, organizationId: this.organizationId,
          propertyId: expense.propertyId, reservationId: expense.reservationId, city: property.cityId, region: property.regionId,
          amount: expense.amount.toString(), status: expense.state, dataClass: "financial" as const,
          assignedUserAccountId: expense.createdBy, occurredAt: calendarDateStart(day(expense.occurredOn), property.timezone) } } } : {}),
      ...(payout&&frozen?{payout:{resource:ownerPayoutResource(this.organizationId,payout,property),approvalId:approval?.id??payout.approvals[0]?.id??null,
        configs:[frozen.payoutRule,frozen.approvalRule,...frozen.configReferences].map(rule=>({key:rule.key,id:rule.config_rule_id,version:rule.config_rule_version,value:rule.value}))}}:{}) };
  }
  property(id: string) {
    return this.tx.property.findFirst({
      where: {
        organizationId: this.organizationId,
        id: uuid.parse(id),
        archivedAt: null,
      },
      select: {
        id: true,
        name: true,
        timezone: true,
        cityId: true,
        regionId: true,
      },
    });
  }
  properties() {
    return this.tx.property.findMany({
      where: { organizationId: this.organizationId, archivedAt: null },
      select: {
        id: true,
        name: true,
        timezone: true,
        cityId: true,
        regionId: true,
      },
      orderBy: { id: "asc" },
    });
  }
  async resolve(
    rule: unknown,
    ctx: Awaited<ReturnType<AutomationRepository["context"]>>,
  ) {
    const parsed = automationRuleSchema.parse(rule);
    const config = new ConfigRuleRepository(this.tx, this.organizationId),
      metadata = [];
    const keys = new Set(referencedConfigs(parsed));
    if (parsed.actions.some((action) => action.type === "reorder_suggestion"))
      keys.add("inventory.minimums");
    for (const key of keys) {
      const frozen=ctx.payout?.configs.find(rule=>rule.key===key);
      if(frozen){ctx.evaluation.configs[key]=frozen.value;metadata.push({key,id:frozen.id,version:frozen.version});continue;}
      const resolved = await config.resolve({
        key,
        scopes: ctx.scopes,
        asOf: ctx.event.occurredAt,
      });
      if (!resolved) throw new Error("automation_config_missing");
      ctx.evaluation.configs[key] = key==="inventory.minimums"&&ctx.inventorySource?
        {minimums:inventoryMinimumsForLocation(resolved.parsedValue,ctx.inventorySource.location.id).filter(entry=>entry.item===ctx.inventorySource!.item.key).map(entry=>({item:entry.item,quantity:entry.quantity,...entry.reorder?{reorder:entry.reorder}:{}}))}:resolved.parsedValue;
      metadata.push({ key, id: resolved.id, version: resolved.version });
    }
    return { rule: parsed, metadata };
  }
  run(id: string) {
    return this.tx.automationRun.findFirst({
      where: { organizationId: this.organizationId, id },
      include: { attempts: { orderBy: { number: "asc" } } },
    });
  }
  createRun(
    data: Omit<Prisma.AutomationRunUncheckedCreateInput, "organizationId">,
  ) {
    return this.tx.automationRun.create({
      data: { ...data, organizationId: this.organizationId },
    });
  }
  byKey(ruleKey: string, eventKey: string, propertyId: string | null) {
    return this.tx.automationRun.findFirst({ where: { organizationId: this.organizationId, ruleKey, eventKey, propertyId } });
  }
  update(id: string, data: Prisma.AutomationRunUpdateInput) {
    return this.tx.automationRun.update({
      where: { organizationId: this.organizationId, id },
      data,
    });
  }
  resume(ruleKey: string, propertyId: string | null) {
    return this.tx.automationRun.updateMany({
      where: {
        organizationId: this.organizationId,
        ruleKey,
        status: "PAUSED",
        ...(propertyId ? { propertyId } : {}),
      },
      data: { status: "PENDING", nextAttemptAt: null },
    });
  }
  attempt(
    data: Omit<Prisma.AutomationAttemptUncheckedCreateInput, "organizationId">,
  ) {
    return this.tx.automationAttempt.create({
      data: { ...data, organizationId: this.organizationId },
    });
  }
  due(now: Date) {
    return this.tx.automationRun.findMany({
      where: {
        organizationId: this.organizationId,
        status: { in: ["PENDING", "RETRY"] },
        OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
      },
      orderBy: { createdAt: "asc" },
      take: 100,
      select: { id: true },
    });
  }
  history(propertyIds: string[], before?: { createdAt: Date; id: string }, includeOrganization = false) {
    return this.tx.automationRun.findMany({
      where: {
        organizationId: this.organizationId,
        AND: [{ OR: [{ propertyId: { in: propertyIds } }, ...(includeOrganization ? [{ propertyId: null }] : [])] }],
        ...(before
          ? {
              OR: [
                { createdAt: { lt: before.createdAt } },
                { createdAt: before.createdAt, id: { lt: before.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 50,
      include: { attempts: { orderBy: { number: "asc" } } },
    });
  }
  versions(propertyIds: string[], before?: { createdAt: Date; id: string }) {
    return this.tx.configRule.findMany({
      where: {
        organizationId: this.organizationId,
        key: { startsWith: "automation.rule." },
        OR: [
          { scopeType: "organization", scopeId: null },
          { scopeType: "property", scopeId: { in: propertyIds } },
        ],
        ...(before
          ? {
              AND: [
                {
                  OR: [
                    { createdAt: { lt: before.createdAt } },
                    { createdAt: before.createdAt, id: { lt: before.id } },
                  ],
                },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 100,
    });
  }
  sources(propertyIds: string[], includeOrganization = false) {
    return this.tx.$queryRaw<Array<{ id: string; type: string; occurredAt: Date }>>(Prisma.sql`
      SELECT e.id,e.type,e.occurred_at AS "occurredAt" FROM outbox_event e
      WHERE e.organization_id=${this.organizationId}::uuid AND (
        e.payload->>'propertyId' IN (${Prisma.join(propertyIds.length ? propertyIds : [""])}) OR
        (${includeOrganization} AND (
          (e.type='SupplierInvoiceSubmitted' AND EXISTS(SELECT 1 FROM supplier_invoice_submission s
            WHERE s.organization_id=e.organization_id AND s.id::text=e.payload->>'submissionId')) OR
          (e.type IN ('ApprovalRequested','ApprovalDecided') AND EXISTS(SELECT 1 FROM approval_request a
            WHERE a.organization_id=e.organization_id AND a.id::text=e.payload->>'approvalId' AND a.invoice_submission_id IS NOT NULL)))))
      ORDER BY e.occurred_at DESC,e.id DESC LIMIT 50`);
  }
  async suggestion(data: {
    propertyId: string;
    outcomeKey: string;
    itemKey: string;
    title: unknown;
    quantity: string;
    createdBy: string;
  }) {
    return this.tx.automationSuggestion.upsert({
      where: {
        organizationId_outcomeKey: {
          organizationId: this.organizationId,
          outcomeKey: data.outcomeKey,
        },
      },
      update: {},
      create: {
        ...data,
        organizationId: this.organizationId,
        title: json(data.title),
      },
    });
  }
  async nativeInventorySuggestion(data:{eventId:string;signal:InventoryReorderSignal;outcomeKey:string;title:unknown;createdBy:string}){
    const signal=data.signal,rows=await this.tx.$queryRaw<Array<{id:string}>>(Prisma.sql`INSERT INTO automation_suggestion(id,organization_id,property_id,location_id,item_id,native_source,outcome_key,item_key,title,quantity,status,created_by)
      VALUES(gen_random_uuid(),${this.organizationId}::uuid,${signal.location.propertyId}::uuid,${signal.location.id}::uuid,${signal.item.id}::uuid,${JSON.stringify({schemaVersion:1,eventId:data.eventId,signal})}::jsonb,${data.outcomeKey},${signal.item.key},${JSON.stringify(data.title)}::jsonb,${signal.suggestedQuantity}::numeric,'OPEN',${data.createdBy}::uuid)
      ON CONFLICT(organization_id,outcome_key) DO NOTHING RETURNING id`);
    if(rows[0])return rows[0];
    const existing=await this.tx.$queryRaw<Array<{id:string}>>(Prisma.sql`SELECT id FROM automation_suggestion WHERE organization_id=${this.organizationId}::uuid AND outcome_key=${data.outcomeKey} AND native_source=${JSON.stringify({schemaVersion:1,eventId:data.eventId,signal})}::jsonb AND created_by=${data.createdBy}::uuid AND title=${JSON.stringify(data.title)}::jsonb`);
    if(!existing[0])throw Error("automation_inventory_effect_conflict");return existing[0];
  }
  suggestions(propertyIds: string[]) {
    return this.tx.automationSuggestion.findMany({
      where: {
        organizationId: this.organizationId,
        propertyId: { in: propertyIds },
        status: "OPEN",
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
  }
  variance(data: Omit<Prisma.VarianceUncheckedCreateInput, "organizationId">) {
    return this.tx.variance.create({
      data: { ...data, organizationId: this.organizationId },
    });
  }
  reservationPlans(reservationId: string) {
    return this.tx.automationRun.findMany({
      where: {
        organizationId: this.organizationId,
        status: "SUCCEEDED",
        inputs: {
          path: ["fields", "reservation", "id"],
          equals: reservationId,
        },
      },
      select: {
        inputs: true,
        outputs: true,
        rule: { select: { value: true } },
      },
    });
  }
  scheduleEvents(
    occurrences: Array<{ ruleKey: string; propertyId: string; date: string }>,
    now: Date,
  ) {
    if (!occurrences.length) return Promise.resolve([]);
    return this.tx.outboxEvent.createManyAndReturn({
      skipDuplicates: true,
      data: occurrences.map(({ ruleKey, propertyId, date }) => ({
        organizationId: this.organizationId,
        type: "AutomationScheduled",
        payload: { propertyId, ruleKey, date },
        idempotencyKey: `automation-schedule:${ruleKey}:${propertyId}:${date}`,
        occurredAt: now,
      })),
      select: { id: true },
    });
  }
}
