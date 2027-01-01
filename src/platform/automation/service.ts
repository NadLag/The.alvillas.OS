import {authorizeInventoryCountEventSource} from "@/platform/inventory/stocktake-event-source";
import { randomUUID } from "node:crypto";
import {operationIdentity as identity} from "@/platform/idempotency/operation-identity";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import Decimal from "decimal.js";
import { prisma } from "@/platform/db/client";
import { withTenant, type TenantTransaction, type TenantTransactionRunner } from "@/platform/db/tenant";
import {
  authorize,
  type Action,
  type Resource,
} from "@/platform/authz/authorize";
import { authContextForAccount } from "@/platform/authz/account-context";
import { present } from "@/platform/authz/present";
import { writeAuditEvent } from "@/platform/audit/audit-writer";
import { withAuditOrigin } from "@/platform/audit/audit-origin";
import {
  ConfigRuleRepository,
  resolveConfigCandidates,
} from "@/platform/config/config-rule-repository";
import {
  createConfigRuleVersion,
  activateConfigRuleVersion,
} from "@/modules/config/application/config-service";
import type { ReservationActorContext } from "@/modules/reservations/application/reservation-access";
import {
  createOperationTask,
  operationAudit,
} from "@/modules/reservations/application/operation-service";
import { assignTaskInTransaction } from "@/modules/reservations/application/operation-scheduling";
import { ReservationRepository } from "@/modules/reservations/infrastructure/reservation-repository";
import { OperationRepository } from "@/modules/reservations/infrastructure/operation-repository";
import { requestApproval } from "@/platform/approvals/approval-service";
import { NotificationRepository } from "@/platform/notifications/notification-repository";
import { captureReservationCommissionSnapshots } from "@/platform/reservations/finance";
import { Money } from "@/platform/money/money";
import { FinanceRepository } from "@/modules/finance/infrastructure/finance-repository";
import { recheckFinanceAuthorization } from "@/modules/finance/application/finance-access";
import {
  automationRuleSchema,
  dueDate,
  evaluate,
  field,
  scheduleSlot,
  type AutomationAction,
  type AutomationRule,
} from "./rule";
import { AutomationRepository, json } from "./repository";
import { logger } from "@/platform/observability/logger";
import { captureException } from "@/platform/observability/sentry";
import {inventoryReorderAuthorityInTransaction,lockInventoryReorderSourceInTransaction,recheckInventoryReorderAccess} from "@/modules/inventory/application/reorder-access";
import {inventoryReorderSignalSchema} from "@/modules/inventory/domain/reorder-event";
import {InventoryReorderRepository} from "@/modules/inventory/infrastructure/reorder-repository";
import {InventoryCatalogAccessError} from "@/modules/inventory/domain/catalog-errors";
import {recheckAccountAuthorization} from "@/platform/authz/current-authority";
import {inventoryReorderConfigChecks} from "@/platform/inventory/reorder-config-authority";

export type AutomationActor = ReservationActorContext;
type Deps = { db?: TenantTransactionRunner; now?: Date; requestId?: string };
type Context = Awaited<ReturnType<AutomationRepository["context"]>>;
export class AutomationAccessError extends Error {
  constructor() {
    super("automation_forbidden");
  }
}
function allowed(actor: AutomationActor, action: Action, resource: Resource) {
  if (
    actor.actorId !== actor.authContext.userAccountId ||
    actor.organizationId !== actor.authContext.organizationId ||
    !authorize(actor.authContext, action, resource)
  )
    throw new AutomationAccessError();
}
function resource(
  actor: AutomationActor,
  p?: Context["property"],
  type = "config_rule",
): Resource {
  return {
    type,
    organizationId: actor.organizationId,
    ...(p ? { propertyId: p.id, city: p.cityId, region: p.regionId } : {}),
  };
}
function requireProperty(ctx: Context) {
  if (!ctx.property) throw new Error("automation_property_required");
  return ctx.property;
}
function text(value: unknown): string {
  if (typeof value !== "string" || !value)
    throw new Error("automation_input_missing");
  return value;
}
function id(ctx: Context, key: string) {
  return z.string().uuid().parse(field(ctx.evaluation.fields, key));
}
function outcomeKey(rule: AutomationRule, ctx: Context): string {
  if (!rule.idempotency_key) return ctx.event.idempotencyKey;
  const key = rule.idempotency_key.replace(
    /\{\{([a-zA-Z0-9_.]+)\}\}/gu,
    (_, path: string) => text(field(ctx.evaluation.fields, path)),
  );
  if (key.includes("{{") || key.length > 500)
    throw new Error("automation_idempotency_invalid");
  return key;
}
function matches(rule: AutomationRule, ctx: Context): boolean {
  const p = ctx.event.payload as Record<string, unknown>;
  const operation = p.operation;
  const alias =
    ctx.event.type === "reservation.changed"
      ? ((
          {
            CONFIRMED: "ReservationConfirmed",
            CONFIRM: "ReservationConfirmed",
            CANCEL: "ReservationCancelled",
            CHECK_IN: "GuestCheckedIn",
            CHECK_OUT: "GuestCheckedOut",
            IMPORTED: "ReservationImported",
          } as Record<string, string>
        )[String(operation)] ??
        (operation === "TRANSITION"
          ? ((
              {
                CONFIRMED: "ReservationConfirmed",
                CHECKED_IN: "GuestCheckedIn",
                CHECKED_OUT: "GuestCheckedOut",
                CANCELLED: "ReservationCancelled",
              } as Record<string, string>
            )[String(p.state)] ?? "ReservationModified")
          : "ReservationModified"))
      : ctx.event.type;
  return (
    rule.event === ctx.event.type ||
    rule.event === alias ||
    (rule.schedule !== undefined &&
      ctx.event.type === "AutomationScheduled" &&
      p.ruleKey !== undefined)
  );
}
async function audit(
  repo: AutomationRepository,
  actor: AutomationActor,
  action: string,
  resourceId: string,
  propertyId: string | null,
  after: unknown,
  reason: string,
  requestId: string,
) {
  const metadata=z.object({eventId:z.uuid().optional(),key:z.string().optional()}).passthrough().safeParse(after);
  let nativeRun=await repo.run(resourceId);
  const actionRun=metadata.success?metadata.data.key?.split(":")[0]:undefined;
  if(!nativeRun&&actionRun&&z.uuid().safeParse(actionRun).success)nativeRun=await repo.run(actionRun);
  const event=await repo.event(nativeRun?.eventId??(metadata.success?metadata.data.eventId:undefined)??resourceId);
  let source: {eventId:string;configRuleId:string}|undefined;
  if(event&&(event.type==="InventoryBelowMinimum"&&(event.payload as Record<string,unknown>).inventorySource||event.type==="StocktakeVariance"&&z.object({configuration:z.object({origin:z.literal("INVENTORY_WORKSPACE")})}).safeParse(event.payload).success)){const ruleId=nativeRun?.configRuleId??(await repo.rule(resourceId))?.id;if(!ruleId)throw Error("inventory_automation_audit_original_rule_required");source={eventId:event.id,configRuleId:ruleId};}
  await writeAuditEvent(repo.tx, {
    organizationId: actor.organizationId,
    actorId: actor.actorId,
    action,
    resourceType: "automation",
    resourceId,
    propertyScopeId: propertyId,
    after:source?{...z.record(z.string(),z.unknown()).parse(after),inventorySource:source}:after,
    reason,
    requestId,
  });
}
async function principal(
  repo: AutomationRepository,
  actorId: string,
): Promise<AutomationActor> {
  const authContext = await authContextForAccount(
    repo.organizationId,
    actorId,
    { db: repo.runner() },
  );
  // Account identity is loaded in the repository; the engine never stores grants.
  const account = await repo.account(actorId);
  if (!account) throw new AutomationAccessError();
  return {
    organizationId: repo.organizationId,
    actorId,
    personId: account.personId,
    authContext: { ...authContext, personId: account.personId },
  };
}
async function actionPlan(
  repo: AutomationRepository,
  actor: AutomationActor,
  action: AutomationAction,
  ctx: Context,
) {
  const p = ctx.property;
  allowed(actor, "configure", resource(actor, p));
  await authorizeEvaluation(actor, ctx, repo.tx);
  if (action.type === "create_task" || action.type === "generate_workflow") {
    if (!p) throw new Error("automation_property_required");
    allowed(actor, "create", resource(actor, p, "task"));
    if (action.type === "generate_workflow") {
      const reservationId = id(ctx, "reservation.id");
      if (!(await repo.activeReservation(reservationId, p.id)))
        throw new Error("automation_reservation_inactive");
      allowed(actor, "view", resource(actor, p, "reservation"));
      return { type: action.type };
    }
    const date = dueDate(action, ctx.evaluation),
      operation = new OperationRepository(repo.tx, repo.organizationId);
    const reservationId = field(ctx.evaluation.fields, "reservation.id");
    if (
      typeof reservationId === "string" &&
      !(await repo.activeReservation(reservationId, p.id))
    )
      throw new Error("automation_reservation_inactive");
    const { taskTypeSchema } = await import("@/platform/config/rule-registry");
    taskTypeSchema.parse(action.task_type);
    if (
      !(await operation.checklists(p.id))?.catalog.checklists.some(
        (c) => c.key === action.checklist_template,
      )
    )
      throw new Error("automation_checklist_missing");
    if (action.assign) allowed(actor, "assign", resource(actor, p, "task"));
    return { type: action.type, dueDate: date, taskType: action.task_type };
  }
  if (action.type === "create_approval_request") {
    if(ctx.payout){
      allowed(actor,"view",ctx.payout.resource);allowed(actor,"edit",ctx.payout.resource);
      if(!ctx.payout.approvalId)throw new Error("automation_payout_approval_not_required");
      return{type:action.type};
    }
    if (ctx.invoice) {
      await recheckFinanceAuthorization(actor, repo.tx, await new FinanceRepository(repo.tx, actor.organizationId).clock(),
        ctx.invoice.authority.filter(check => check.resource.type === "supplier_invoice").map(check => ({ ...check, action: "edit" as const })), new AutomationAccessError());
      if (!ctx.invoice.approvalId) throw new Error("automation_invoice_approval_not_required");
      return { type: action.type };
    }
    if (ctx.expense) {
      allowed(actor, "view", ctx.expense.resource); allowed(actor, "edit", ctx.expense.resource);
      if (!ctx.expense.approvalId) throw new Error("automation_expense_approval_not_required");
      return { type: action.type };
    }
    if (!p) throw new Error("automation_property_required");
    allowed(actor, "edit", resource(actor, p, "property"));
    // Any rule depending on finance, including its approval thresholds, needs
    // the same financial visibility as a manual financial request.
    const notifications = new NotificationRepository(
      repo.tx,
      repo.organizationId,
    );
    const routing = await notifications.routing("approval_requested", p.id);
    if (
      !(
        await notifications.approvers(routing, {
          ...resource(actor, p, "property"),
          status: "PENDING",
        })
      ).length
    )
      throw new Error("automation_approvers_missing");
  } else if (action.type === "snapshot" || action.type === "create_variance") {
    if (!p) throw new Error("automation_property_required");
    allowed(actor, "view", {
      ...resource(actor, p, "financial_transaction"),
      dataClass: "financial",
    });
    allowed(actor, "create", {
      ...resource(actor, p, "financial_transaction"),
      dataClass: "financial",
    });
    if (action.type === "snapshot") {
      id(ctx, "reservation.id");
      allowed(actor, "view", resource(actor, p, "reservation"));
    } else {
      Money.of(
        text(field(ctx.evaluation.fields, action.expected)),
        text(field(ctx.evaluation.fields, action.currency)),
      );
      Money.of(
        text(field(ctx.evaluation.fields, action.actual)),
        text(field(ctx.evaluation.fields, action.currency)),
      );
    }
  } else if (action.type === "reorder_suggestion") {
    if(ctx.inventorySource){
      const target={...resource(actor,p,"issue"),dataClass:"operational"as const};
      allowed(actor,"create",target);
      await recheckAccountAuthorization(actor,repo.tx,new Date(),[{action:"create",resource:target,...p?{unconditional:true}:{organizationOnly:true}}],new AutomationAccessError());
      return{type:action.type,item:ctx.inventorySource.item.key,quantity:ctx.inventorySource.suggestedQuantity};
    }
    if (!p) throw new Error("automation_property_required");
    allowed(actor, "create", resource(actor, p, "issue"));
    const item = text(field(ctx.evaluation.fields, "inventory.item"));
    const { inventoryMinimumsSchema } = await import(
      "@/platform/config/rule-registry"
    );
    const minimum = inventoryMinimumsSchema
      .parse(ctx.evaluation.configs["inventory.minimums"])
      .minimums.find((v) => v.item === item);
    if (!minimum) throw new Error("automation_inventory_config_missing");
    const quantity = new Decimal(minimum.quantity).minus(
      text(field(ctx.evaluation.fields, "inventory.quantity")),
    );
    if (quantity.lte(0))
      throw new Error("automation_inventory_not_below_minimum");
    return {
      type: action.type,
      item,
      quantity: quantity.toFixed(2),
    };
  } else if (action.type === "notify") {
    const targetId = id(ctx, action.target),
      recipientId = id(ctx, action.recipient);
    const type = action.kind.startsWith("task_")
      ? "task"
      : action.kind.startsWith("approval_")
        ? "property"
        : "reservation";
    if (ctx.invoice && action.kind.startsWith("approval_")) {
      if (!ctx.invoice.approvalId || targetId !== ctx.invoice.approvalId) throw new Error("automation_source_missing");
    } else {
      if (!p) throw new Error("automation_property_required");
      allowed(actor, "view", { ...resource(actor, p, type), id: targetId });
    }
    // Notification delivery also rechecks the recipient's current access.
    if (
      !(await new NotificationRepository(
        repo.tx,
        repo.organizationId,
      ).activeRecipient(recipientId))
    )
      throw new Error("automation_recipient_missing");
  }
  return { type: action.type };
}
async function perform(
  repo: AutomationRepository,
  actor: AutomationActor,
  action: AutomationAction,
  ctx: Context,
  key: string,
  requestId: string,
) {
  const plan = await actionPlan(repo, actor, action, ctx),
    db = repo.runner();
  let producedIds: string[] = [];
  if (action.type === "create_task") {
    let task = await createOperationTask(
      actor,
      {
        propertyId: requireProperty(ctx).id,
        reservationId: field(ctx.evaluation.fields, "reservation.id"),
        type: action.task_type,
        title: action.title,
        dueDate: plan.dueDate,
        priority: action.priority,
        checklistTemplateKey: action.checklist_template,
        idempotencyKey: identity(key),
        reason: "Automation: " + key,
      },
      { db, requestId },
    );
    if (action.assign) {
      const operation = new OperationRepository(repo.tx, repo.organizationId),
        policy = await operation.policy(requireProperty(ctx).id);
      if (!policy) throw new Error("automation_operation_policy_missing");
      await operation.context(actor.actorId, requestId, "Automation: " + key);
      task = await assignTaskInTransaction(
        operation,
        actor,
        task,
        null,
        policy.shift_start_minute,
        { requestId, ipAddress: null },
        "Automation: " + key,
        true,
      );
    }
    producedIds = [task.id];
  } else if (action.type === "generate_workflow") {
    const operation = new OperationRepository(repo.tx, repo.organizationId);
    const reason = "Automation: " + key;
    const tasks = await new ReservationRepository(
      repo.tx,
      repo.organizationId,
    ).generateConfirmationTasks(
      id(ctx, "reservation.id"),
      { actorId: actor.actorId, requestId, reason },
    );
    for (const task of tasks) {
      const full = (await operation.task(task.id))!;
      await operationAudit(
        operation,
        actor,
        { requestId, ipAddress: null },
        "task.create",
        full,
        null,
        reason,
      );
    }
    producedIds = tasks.map((t) => t.id);
  } else if (action.type === "create_approval_request") {
    producedIds = ctx.invoice ? [text(ctx.invoice.approvalId)] : ctx.payout ? [text(ctx.payout.approvalId)] : ctx.expense ? [text(ctx.expense.approvalId)] : [
      (
        await requestApproval(
          {
            organizationId: actor.organizationId,
            accountId: actor.actorId,
            authContext: actor.authContext,
          },
          {
            propertyId: requireProperty(ctx).id,
            title: action.title.en,
            details: action.details.en,
            idempotencyKey: identity(key),
          },
          { db, requestId },
        )
      ).id,
    ];
  } else if (action.type === "reorder_suggestion") {
    if(ctx.inventorySource){
      const signal=ctx.inventorySource,row=await repo.nativeInventorySuggestion({eventId:ctx.event.id,signal,outcomeKey:key,title:action.title,createdBy:actor.actorId});
      producedIds=[row.id];
      await writeAuditEvent(repo.tx,{organizationId:actor.organizationId,actorId:actor.actorId,action:"inventory.reorder.suggested",resourceType:"inventory_reorder",resourceId:row.id,propertyScopeId:signal.location.propertyId,after:{eventId:ctx.event.id,locationId:signal.location.id,itemId:signal.item.id,quantity:signal.suggestedQuantity,minimumRuleId:signal.minimumRule.id},reason:"Configured native inventory reorder suggestion",requestId,occurredAt:await new FinanceRepository(repo.tx,actor.organizationId).clock()});
    }else{
    producedIds = [
      (
        await repo.suggestion({
          propertyId: requireProperty(ctx).id,
          outcomeKey: key,
          itemKey: plan.item!,
          title: action.title,
          quantity: plan.quantity!,
          createdBy: actor.actorId,
        })
      ).id,
    ];
    }
  } else if (action.type === "notify") {
    await new NotificationRepository(repo.tx, repo.organizationId).publish(
      {
        kind: action.kind,
        targetId: id(ctx, action.target),
        recipientId: id(ctx, action.recipient),
      },
      key,
    );
  } else if (action.type === "snapshot") {
    const rows = await captureReservationCommissionSnapshots(
      repo.tx,
      repo.organizationId,
      id(ctx, "reservation.id"),
      actor.actorId,
    );
    if (!rows.length || rows.some((r) => r.configurationMissing))
      throw new Error("automation_financial_config_missing");
    producedIds = rows.flatMap((r) =>
      "id" in r && typeof r.id === "string" ? [r.id] : [],
    );
  } else if (action.type === "create_variance") {
    const currency = text(field(ctx.evaluation.fields, action.currency)),
      expected = Money.of(
        text(field(ctx.evaluation.fields, action.expected)),
        currency,
      ),
      actual = Money.of(
        text(field(ctx.evaluation.fields, action.actual)),
        currency,
      );
    const row = await repo.variance({
      propertyId: requireProperty(ctx).id,
      sourceType: "AUTOMATION",
      sourceId: ctx.event.id,
      expectedAmount: expected.toJSON().amount,
      actualAmount: actual.toJSON().amount,
      varianceAmount: actual.subtract(expected).toJSON().amount,
      currency,
      reason: action.reason.en,
      action: "REVIEW",
      createdBy: actor.actorId,
    });
    producedIds = [row.id];
  }
  if (ctx.invoice||ctx.inventorySource||ctx.inventoryCountSource) await authorizeEvaluation(actor, ctx, repo.tx, action.type === "reorder_suggestion");
  await audit(
    repo,
    actor,
    "automation.action.executed",
    ctx.event.id,
    ctx.property?.id ?? null,
    { action: action.type, key, producedIds, ...ctx.inventorySource||ctx.inventoryCountSource?{}:{plan} },
    "Configured automation action",
    requestId,
  );
  if (ctx.invoice||ctx.inventorySource||ctx.inventoryCountSource) await authorizeEvaluation(actor, ctx, repo.tx, action.type === "reorder_suggestion");
  return { key: action.key, ...plan, producedIds };
}

async function authorizeEvaluation(actor: AutomationActor, ctx: Context, tx: TenantTransaction, wroteReorder = false) {
  if(ctx.inventoryCountSource){try{const source=await authorizeInventoryCountEventSource(actor,tx,ctx.inventoryCountSource);await recheckAccountAuthorization(actor,tx,source.now,[{action:"configure",resource:{...resource(actor,ctx.property),dataClass:"operational"},...ctx.property?{unconditional:true}:{organizationOnly:true}},...inventoryReorderConfigChecks(actor.organizationId,ctx.property,ctx.evaluation.configs)],new AutomationAccessError());}catch(error){if(error instanceof InventoryCatalogAccessError)throw new AutomationAccessError();throw error;}}
  if(ctx.inventorySource){
    try{
      await recheckInventoryReorderAccess(actor,tx,ctx.inventorySource,ctx.property,[
        {action:"configure",resource:{...resource(actor,ctx.property),dataClass:"operational"},...ctx.property?{unconditional:true}:{organizationOnly:true}},
        ...inventoryReorderConfigChecks(actor.organizationId,ctx.property,ctx.evaluation.configs),
        ...(wroteReorder ? [{ action:"create" as const, resource:{...resource(actor,ctx.property,"issue"),dataClass:"operational" as const},
          ...ctx.property?{unconditional:true}:{organizationOnly:true} }] : [])
      ]);
    }catch(error){if(error instanceof InventoryCatalogAccessError)throw new AutomationAccessError();throw error;}
  }
  if (ctx.invoice) {
    const checks: Array<{ action: Action; resource: Resource; organizationOnly: boolean }> =
      ctx.invoice.authority.map(check => ({ ...check, action: "view" as const }));
    checks.push(...(["view", "configure"] as const).map(action => ({ action, organizationOnly: true,
      resource: resource(actor, null) })));
    if (Object.keys(ctx.evaluation.configs).some(key => key.startsWith("finance."))) checks.push({ action: "view", organizationOnly: true,
      resource: { type: "financial_transaction", organizationId: actor.organizationId, dataClass: "financial" } });
    await recheckFinanceAuthorization(actor, tx, await new FinanceRepository(tx, actor.organizationId).clock(),
      checks, new AutomationAccessError());
    return;
  }
  // Predicate results are observable. Protect financial inputs before deciding
  // whether a rule matches, including a condition which evaluates to false.
  if (
    ctx.payout || ctx.expense || /^(Expense|Payout|Payment|BankLine|PeriodClosed|Variance)/u.test(
      ctx.event.type,
    ) ||
    Object.hasOwn(ctx.evaluation.fields, "variance") ||
    Object.keys(ctx.evaluation.configs).some((key) =>
      key.startsWith("finance."),
    )
  ) {
    allowed(actor, "view", {
      ...resource(actor, ctx.property, "financial_transaction"),
      ...(ctx.expense ? { ...ctx.expense.resource, type: "financial_transaction" } : {}),
      ...(ctx.payout?ctx.payout.resource:{}),
      dataClass: "financial",
    });
    if (ctx.expense) allowed(actor, "view", ctx.expense.resource);
  }
}
async function restoreEvaluation(repo:AutomationRepository,ctx:Context,value:unknown,inputs:unknown):Promise<unknown>{
  const frozen=inputs as {fields?:Record<string,unknown>;configs?:Record<string,unknown>;configVersions?:unknown};
  if(frozen.fields&&frozen.configs){
    if ((ctx.invoice || ctx.inventorySource || ctx.inventoryCountSource) && !isDeepStrictEqual(frozen.fields, ctx.evaluation.fields)) throw new Error("automation_source_snapshot_mismatch");
    ctx.evaluation={fields:frozen.fields,configs:frozen.configs};return frozen.configVersions;
  }
  return(await repo.resolve(value,ctx)).metadata;
}

export const saveAutomationSchema = z
  .object({
    key: z.string().regex(/^[a-z][a-z0-9_.-]{0,99}$/u),
    propertyId: z.string().uuid().optional(),
    lifecycle: z.enum(["DRAFT", "ACTIVE"]),
    effectiveFrom: z.coerce.date(),
    effectiveTo: z.coerce.date().optional(),
    rule: automationRuleSchema,
    reason: z.string().trim().min(6).max(500),
  })
  .strict();
export async function saveAutomationRule(
  actor: AutomationActor,
  raw: unknown,
  deps: Deps = {},
) {
  const input = saveAutomationSchema.parse(raw);
  return withTenant(deps.db ?? prisma, actor.organizationId, async (tx) => {
    const repo = new AutomationRepository(tx, actor.organizationId),
      property = input.propertyId
        ? await repo.property(input.propertyId)
        : undefined;
    if (input.propertyId && !property) throw new AutomationAccessError();
    allowed(actor, "configure", resource(actor, property ?? undefined));
    return createConfigRuleVersion(
      actor,
      {
        key: `automation.rule.${input.key}`,
        scopeType: input.propertyId ? "property" : "organization",
        scopeId: input.propertyId,
        lifecycle: input.lifecycle,
        valueJson: JSON.stringify(input.rule),
        effectiveFrom: input.effectiveFrom,
        effectiveTo: input.effectiveTo,
        reason: input.reason,
      },
      { db: repo.runner(), requestId: deps.requestId ?? randomUUID() },
    );
  });
}
export async function changeAutomationState(
  actor: AutomationActor,
  raw: unknown,
  deps: Deps = {},
) {
  const input = z
    .object({
      ruleId: z.uuid(),
      enabled: z.boolean(),
      reason: z.string().trim().min(6).max(500),
    })
    .strict()
    .parse(raw);
  return withTenant(deps.db ?? prisma, actor.organizationId, async (tx) => {
    const repo = new AutomationRepository(tx, actor.organizationId),
      source = await repo.rule(input.ruleId);
    if (!source?.key.startsWith("automation.rule."))
      throw new AutomationAccessError();
    if (!["organization", "property"].includes(source.scopeType))
      throw new AutomationAccessError();
    const property =
      source.scopeType === "property" && source.scopeId
        ? await repo.property(source.scopeId)
        : undefined;
    if (source.scopeType === "property" && !property)
      throw new AutomationAccessError();
    allowed(actor, "configure", resource(actor, property ?? undefined));
    const config = new ConfigRuleRepository(tx, actor.organizationId);
    await config.lockVersion(source.key, source.scopeType, source.scopeId);
    if (
      (
        await repo.latestVersion(
          source.key,
          source.scopeType,
          source.scopeId,
          source.lifecycle === "DRAFT",
        )
      )?.id !== source.id
    )
      throw new Error("automation_version_conflict");
    const rule = automationRuleSchema.parse(source.value);
    if (input.enabled)
      await repo.resume(
        source.key,
        source.scopeType === "property" ? source.scopeId : null,
      );
    // Draft activation uses the existing immutable lifecycle workflow.
    if (source.lifecycle === "DRAFT" && input.enabled && rule.enabled)
      return activateConfigRuleVersion(
        actor,
        {
          ruleId: source.id,
          effectiveFrom: deps.now ?? new Date(),
          reason: input.reason,
        },
        { db: repo.runner(), requestId: deps.requestId ?? randomUUID() },
      );
    return saveAutomationRule(
      actor,
      {
        key: source.key.slice(16),
        propertyId:
          source.scopeType === "property" ? source.scopeId : undefined,
        lifecycle: "ACTIVE",
        effectiveFrom: deps.now ?? new Date(),
        rule: { ...rule, enabled: input.enabled },
        reason: input.reason,
      },
      { ...deps, db: repo.runner() },
    );
  });
}
export async function previewAutomation(
  actor: AutomationActor,
  raw: unknown,
  deps: Deps = {},
) {
  const input = z
    .object({ ruleId: z.uuid(), eventId: z.uuid() })
    .strict()
    .parse(raw);
  return withTenant(deps.db ?? prisma, actor.organizationId, async (tx) => {
    const repo = new AutomationRepository(tx, actor.organizationId),
      source = await repo.rule(input.ruleId),
      ctx = await repo.context(input.eventId);
    if (
      !source?.key.startsWith("automation.rule.") ||
      !ctx.scopes.some(
        (s) => s.scopeType === source.scopeType && s.scopeId === source.scopeId,
      )
    )
      throw new AutomationAccessError();
    allowed(actor, "view", resource(actor, ctx.property));
    allowed(actor, "configure", resource(actor, ctx.property));
    const { rule, metadata } = await repo.resolve(source.value, ctx);
    await authorizeEvaluation(actor, ctx, repo.tx);
    const inventoryCurrent=!ctx.inventorySource||(await inventoryReorderAuthorityInTransaction(actor,repo.tx,ctx.inventorySource)).fresh;
    const matched =
        inventoryCurrent&&matches(rule, ctx) && evaluate(rule.conditions, ctx.evaluation),
      plans = [];
    for (const action of inventoryCurrent?rule.actions:[])
      plans.push(await actionPlan(repo, actor, action, ctx));
    // Dry-run audit is the only write: it never reserves outcomes or enqueues work.
    await audit(
      repo,
      actor,
      "automation.previewed",
      source.id,
      ctx.property?.id ?? null,
      { matched, eventId: input.eventId },
      "Administrator dry run",
      deps.requestId ?? randomUUID(),
    );
    if (ctx.invoice||ctx.inventorySource||ctx.inventoryCountSource) await authorizeEvaluation(actor, ctx, repo.tx);
    return { matched, plans, configVersions: metadata };
  });
}
export async function enqueueAutomationEvent(
  organizationId: string,
  eventId: string,
  deps: Deps = {},
) {
  z.uuid().parse(eventId);
  return withTenant(deps.db ?? prisma, organizationId, async (tx) => {
    const repo = new AutomationRepository(tx, organizationId),
      ctx = await repo.context(eventId),
      config = new ConfigRuleRepository(tx, organizationId),
      ids: string[] = [];
    for (const { key } of await repo.keys()) {
      const source = await config.resolve({
        key,
        scopes: ctx.scopes,
        asOf: ctx.event.occurredAt,
      });
      if (!source?.createdBy) continue;
      const rule = automationRuleSchema.parse(source.value);
      if (
        ctx.event.type === "AutomationScheduled" &&
        (ctx.event.payload as Record<string, unknown>).ruleKey !== key
      )
        continue;
      if (!matches(rule, ctx)) continue;
      // An idempotency template and even a false predicate can disclose source
      // facts. A denied principal receives only an event-reference diagnostic.
      let admissionActor: AutomationActor | undefined;
      let admissionDenied = false;
      ctx.evaluation.configs = {};
      if (ctx.invoice||ctx.inventorySource||ctx.inventoryCountSource) {
        try {
          admissionActor = await principal(repo, source.createdBy);
          await authorizeEvaluation(admissionActor, ctx, repo.tx);
          await repo.resolve(source.value, ctx);
          await authorizeEvaluation(admissionActor, ctx, repo.tx);
        } catch (error) {
          if (!(error instanceof AutomationAccessError)) throw error;
          admissionDenied = true;
        }
      }
      // Keep one invalid rule from rolling back admission of every other rule.
      // Execution validates the original template and records a failed attempt.
      let eventKey: string;
      try {
        eventKey = admissionDenied ? `forbidden:${ctx.event.id}` : outcomeKey(rule, ctx);
      } catch {
        eventKey = `invalid-key:${ctx.event.id}`;
      }
      await repo.lock(`${key}:${eventKey}:${ctx.property?.id ?? "organization"}`);
      const existing = await repo.byKey(key, eventKey, ctx.property?.id ?? null);
      let frozen: unknown = {
        eventId,
        configRuleId: source.id,
        version: source.version,
      };
      if (!existing && !admissionDenied) {
        try {
          ctx.evaluation.configs = {};
          const resolved = await repo.resolve(source.value, ctx);
          frozen = {
            ...ctx.evaluation,
            configVersions: resolved.metadata,
            version: source.version,
          };
        } catch {
          /* Missing configuration is recorded by execution and retried under its policy. */
        }
      }
      ids.push(
        existing?.id ??
          (
            await repo.createRun({
              configRuleId: source.id,
              ruleKey: key,
              eventId,
              eventKey,
              propertyId: ctx.property?.id ?? null,
              actorId: source.createdBy,
              inputs: json(frozen),
              status: admissionDenied ? "FAILED" : rule.enabled ? "PENDING" : "PAUSED",
              ...(admissionDenied ? { errorCode: "automation_forbidden", completedAt: deps.now ?? new Date() } : {}),
            })
          ).id,
      );
      if (admissionActor && !admissionDenied) await authorizeEvaluation(admissionActor, ctx, repo.tx);
    }
    return ids;
  });
}
export async function executeAutomationRun(
  organizationId: string,
  runId: string,
  deps: Deps = {},
) {
  const now = deps.now ?? new Date(),
    requestId = deps.requestId ?? randomUUID();
  return withTenant(deps.db ?? prisma, organizationId, async (tx) => {
    const repo = new AutomationRepository(tx, organizationId);
    await repo.lock(runId);
    const run = await repo.run(runId);
    if (!run) throw new AutomationAccessError();
    if (
      ["SUCCEEDED", "SKIPPED", "FAILED"].includes(run.status) ||
      (run.nextAttemptAt && run.nextAttemptAt > now)
    )
      return run.status;
    return withAuditOrigin({ organizationId, outboxEventId: run.eventId }, async () => {
    const source = await repo.rule(run.configRuleId);
    if (!source) throw new Error("automation_rule_missing");
    const config = new ConfigRuleRepository(tx, organizationId);
    const rule = automationRuleSchema.parse(source.value);
    await repo.savepoint();
    let evaluatedInput: unknown;
    try {
      const actor = await principal(repo, run.actorId),
        ctx = await repo.context(run.eventId, run.propertyId);
      allowed(actor, "configure", resource(actor, ctx.property));
      if (ctx.invoice||ctx.inventorySource||ctx.inventoryCountSource) await authorizeEvaluation(actor, ctx, repo.tx);
      // Lock candidate scopes in a stable order, including inherited rules:
      // a newly paused property override must stop a queued organization rule.
      for (const scope of [...ctx.scopes].sort((a, b) =>
        `${a.scopeType}:${a.scopeId ?? ""}`.localeCompare(
          `${b.scopeType}:${b.scopeId ?? ""}`,
        ),
      ))
        await config.lockVersion(source.key, scope.scopeType, scope.scopeId);
      const latest = await config.resolve({
        key: source.key,
        scopes: ctx.scopes,
        asOf: now,
      });
      if (!latest || !automationRuleSchema.parse(latest.value).enabled) {
        await repo.update(run.id, { status: "PAUSED", nextAttemptAt: null });
        await repo.release();
        return "PAUSED";
      }
      const metadata=await restoreEvaluation(repo,ctx,source.value,run.inputs);
      await authorizeEvaluation(actor, ctx, repo.tx);
      evaluatedInput = {
        ...ctx.evaluation,
        configVersions: metadata,
        ruleVersion: source.version,
      };
      let inventoryCurrent=true;
      if(ctx.inventorySource){
        for(const scope of [...ctx.scopes].sort((a,b)=>`${a.scopeType}:${a.scopeId??""}`.localeCompare(`${b.scopeType}:${b.scopeId??""}`)))await config.lockVersion("inventory.minimums",scope.scopeType,scope.scopeId);
        inventoryCurrent=(await lockInventoryReorderSourceInTransaction(actor,tx,ctx.inventorySource)).fresh;
      }
      const matched = inventoryCurrent&&evaluate(rule.conditions, ctx.evaluation),
        outputs = [];
      if (matched) {
        outcomeKey(rule, ctx);
        await repo.causation(ctx.event.payload, source.key);
        for (const action of rule.actions)
          outputs.push(
            await perform(
              repo,
              actor,
              action,
              ctx,
              `${run.id}:${action.key}`,
              requestId,
            ),
          );
      }
      const status = matched ? "SUCCEEDED" : "SKIPPED";
      const wroteReorder = matched && rule.actions.some(action => action.type === "reorder_suggestion");
      if (ctx.invoice||ctx.inventorySource||ctx.inventoryCountSource) await authorizeEvaluation(actor, ctx, repo.tx, wroteReorder);
      await repo.update(run.id, {
        status,
        attemptCount: { increment: 1 },
        inputs: json({
          ...ctx.evaluation,
          configVersions: metadata,
          ruleVersion: source.version,
        }),
        outputs: json(outputs),
        errorCode: null,
        nextAttemptAt: null,
        completedAt: now,
      });
      await repo.attempt({
        runId: run.id,
        number: run.attemptCount + 1,
        status,
        outputs: json(outputs),
        requestId,
      });
      await audit(
        repo,
        actor,
        "automation.run.completed",
        run.id,
        run.propertyId,
        { status, configRuleId: source.id, ruleVersion: source.version },
        "Automation evaluation completed",
        requestId,
      );
      if (ctx.invoice||ctx.inventorySource||ctx.inventoryCountSource) await authorizeEvaluation(actor, ctx, repo.tx, wroteReorder);
      await repo.release();
      return status;
    } catch (error) {
      await repo.rollback();
      await repo.release();
      const number = run.attemptCount + 1,
        permanent =
          error instanceof AutomationAccessError || error instanceof z.ZodError;
      const status =
        permanent || number >= rule.retry.max_attempts ? "FAILED" : "RETRY";
      const errorCode =
        error instanceof AutomationAccessError
          ? "automation_forbidden"
          : error instanceof Error &&
              /^automation_[a-z_]+$/u.test(error.message)
            ? error.message
            : "automation_action_failed";
      await repo.update(run.id, {
        status,
        errorCode,
        ...(error instanceof AutomationAccessError ? { inputs: json({ eventId: run.eventId, configRuleId: source.id, version: source.version }), outputs: [] } :
          evaluatedInput ? { inputs: json(evaluatedInput) } : {}),
        attemptCount: number,
        nextAttemptAt:
          status === "RETRY"
            ? new Date(now.getTime() + rule.retry.delay_seconds * 1000 * number)
            : null,
        completedAt: status === "FAILED" ? now : null,
      });
      await repo.attempt({
        runId: run.id,
        number,
        status,
        errorCode,
        outputs: [],
        requestId,
      });
      await writeAuditEvent(tx, {
        organizationId,
        actorId: run.actorId,
        action: "automation.run.failed",
        resourceType: "automation",
        resourceId: run.id,
        propertyScopeId: run.propertyId,
        after: { status, errorCode, attempt: number },
        reason: "Automation failed safely",
        requestId,
        occurredAt: now,
      });
      logger.error(
        "automation execution failed",
        { organizationId, requestId, jobId: run.id },
        { errorCode, status },
      );
      await captureException(new Error(errorCode), {
        source: "job",
        organizationId,
        requestId,
        jobId: run.id,
        tags: { kind: "automation", status },
      });
      return status;
    }
    });
  });
}
export async function replayAutomation(
  actor: AutomationActor,
  raw: unknown,
  deps: Deps = {},
) {
  const input = z
    .object({ runId: z.uuid(), reason: z.string().trim().min(6).max(500) })
    .strict()
    .parse(raw);
  return withTenant(deps.db ?? prisma, actor.organizationId, async (tx) => {
    const repo = new AutomationRepository(tx, actor.organizationId);
    await repo.lock(input.runId);
    const run = await repo.run(input.runId);
    if (!run) throw new AutomationAccessError();
    const property = run.propertyId ? await repo.property(run.propertyId) : null;
    if (run.propertyId && !property) throw new AutomationAccessError();
    const current = await principal(repo, actor.actorId);
    for (const authority of [actor, current]) allowed(authority, "configure", resource(authority, property));
    const ctx = await repo.context(run.eventId, run.propertyId), source = await repo.rule(run.configRuleId);
    if (!source || !run.propertyId && ((!ctx.invoice && !ctx.inventorySource && !ctx.inventoryCountSource) || ctx.property)) throw new AutomationAccessError();
    const rule = automationRuleSchema.parse(source.value);
    await restoreEvaluation(repo, ctx, source.value, run.inputs);
    for (const authority of [actor, current]) await authorizeEvaluation(authority, ctx, repo.tx);
    if (["SUCCEEDED", "SKIPPED"].includes(run.status)) return run.status;
    for(const authority of [actor,current])for(const action of rule.actions)await actionPlan(repo,authority,action,ctx);
    await repo.update(run.id, {
      status: "PENDING",
      nextAttemptAt: null,
      completedAt: null,
    });
    await audit(
      repo,
      actor,
      "automation.run.replayed",
      run.id,
      run.propertyId,
      { configRuleId: run.configRuleId },
      input.reason,
      deps.requestId ?? randomUUID(),
    );
    for (const authority of [actor, await principal(repo, actor.actorId)]) await authorizeEvaluation(authority, ctx, repo.tx);
    return "PENDING";
  });
}
export async function automationTick(organizationId: string, deps: Deps = {}) {
  const now = deps.now ?? new Date();
  const events = await withTenant(
    deps.db ?? prisma,
    organizationId,
    async (tx) => {
      const repo = new AutomationRepository(tx, organizationId),
        occurrences: Array<{
          ruleKey: string;
          propertyId: string;
          date: string;
        }> = [];
      const candidates = await repo.scheduleCandidates(now);
      const keys = [
        ...new Set(
          candidates
            .filter(
              (c) =>
                c.lifecycle === "ACTIVE" &&
                automationRuleSchema.parse(c.value).schedule,
            )
            .map((c) => c.key),
        ),
      ];
      if (!keys.length) return [];
      const properties = await repo.properties(),
        allScopes = await repo.propertyScopes(
          properties.map((p) => p.id),
          now,
        );
      for (const p of properties)
        for (const key of keys) {
          const scopes = allScopes.get(p.id) ?? [];
          const source = resolveConfigCandidates(
            candidates.filter(
              (c) =>
                c.key === key &&
                scopes.some(
                  (s) => s.scopeType === c.scopeType && s.scopeId === c.scopeId,
                ),
            ),
          );
          if (!source) continue;
          const rule = automationRuleSchema.parse(source.value);
          if (!rule.enabled) continue;
          const slot = scheduleSlot(rule, p.timezone, now);
          if (slot)
            occurrences.push({ ruleKey: key, propertyId: p.id, date: slot });
        }
      return (await repo.scheduleEvents(occurrences, now)).map((e) => e.id);
    },
  );
  for (const eventId of events)
    await enqueueAutomationEvent(organizationId, eventId, deps);
  const due = await withTenant(deps.db ?? prisma, organizationId, (tx) =>
    new AutomationRepository(tx, organizationId).due(now),
  );
  for (const { id } of due)
    await executeAutomationRun(organizationId, id, deps);
  return { scheduled: events.length, processed: due.length };
}
export async function automationAdmin(
  actor: AutomationActor,
  before?: { createdAt: Date; id: string },
  deps: Deps = {},
  selection: {
    propertyId?: string;
    versionsBefore?: { createdAt: Date; id: string };
  } = {},
) {
  if (
    actor.authContext.organizationId !== actor.organizationId ||
    actor.authContext.userAccountId !== actor.actorId
  )
    throw new AutomationAccessError();
  return withTenant(deps.db ?? prisma, actor.organizationId, async (tx) => {
    const repo = new AutomationRepository(tx, actor.organizationId),
      all = await repo.properties();
    const properties = all.filter(
      (p) =>
        authorize(actor.authContext, "view", resource(actor, p)) &&
        authorize(actor.authContext, "configure", resource(actor, p)),
    );
    if (!properties.length) allowed(actor, "view", resource(actor));
    if (
      selection.propertyId &&
      !properties.some((p) => p.id === selection.propertyId)
    )
      throw new AutomationAccessError();
    const ids = selection.propertyId
        ? [selection.propertyId]
        : properties.map((p) => p.id);
    let includeOrganization = !selection.propertyId;
    if (includeOrganization) {
      try {
        await recheckFinanceAuthorization(actor, tx, await new FinanceRepository(tx, actor.organizationId).clock(),
          (["view", "configure"] as const).map(action => ({ action, resource: resource(actor, null), organizationOnly: true })), new AutomationAccessError());
      } catch (error) {
        if (!(error instanceof AutomationAccessError)) throw error;
        includeOrganization = false;
      }
    }
    const [runs, versions, sources, suggestions] = await Promise.all([
        repo.history(ids, before, includeOrganization),
        repo.versions(ids, selection.versionsBefore),
        repo.sources(ids, includeOrganization),
        repo.suggestions(ids),
      ]);
    const safeRuns = await Promise.all(runs.map(async (run) => {
      const nativeEvent=await repo.event(run.eventId),native=Boolean(nativeEvent&&(nativeEvent.type==="InventoryBelowMinimum"&&(nativeEvent.payload as Record<string,unknown>).inventorySource||nativeEvent.type==="StocktakeVariance"&&z.object({configuration:z.object({origin:z.literal("INVENTORY_WORKSPACE")})}).safeParse(nativeEvent.payload).success));let nativeAllowed=false;
      if(native){try{const ctx=await repo.context(run.eventId,run.propertyId),source=await repo.rule(run.configRuleId),frozen=z.object({configs:z.record(z.string(),z.unknown()).optional()}).passthrough().parse(run.inputs);ctx.evaluation.configs=frozen.configs??{};await recheckAccountAuthorization(actor,tx,new Date(),inventoryReorderConfigChecks(actor.organizationId,ctx.property,ctx.evaluation.configs,source?.value),new AutomationAccessError());await authorizeEvaluation(actor,ctx,tx);nativeAllowed=true;}catch(error){if(!(error instanceof AutomationAccessError))throw error;}}
      const property = properties.find((p) => p.id === run.propertyId) ?? null;
      let financial = authorize(actor.authContext, "view", {
        ...resource(actor, property, "financial_transaction"),
        dataClass: "financial",
      });
      if (!run.propertyId) {
        try {
          const ctx = await repo.context(run.eventId, null), source = await repo.rule(run.configRuleId);
          if ((!ctx.invoice&&!ctx.inventorySource&&!ctx.inventoryCountSource) || !source) throw new AutomationAccessError();
          await repo.resolve(source.value, ctx);
          await authorizeEvaluation(actor, ctx, tx);
          financial = true;
        } catch (error) {
          if (!(error instanceof AutomationAccessError)) throw error;
          financial = false;
        }
      }
      return present(
        {
          ...actor.authContext,
          visibleDataClasses: new Set(native?nativeAllowed?["operational" as const]:[]:financial ? ["financial" as const] : []),
        },
        "view",
        {
          ...resource(actor, property),
          data: {
            ...run,
            createdAt: run.createdAt.toISOString(),
            completedAt: run.completedAt?.toISOString() ?? null,
            attempts: run.attempts.map((a) => ({
              number: a.number,
              status: a.status,
              errorCode: a.errorCode,
            })),
            inputs: run.inputs,
            outputs: run.outputs,
          },
        },
        {
          inputs: { dataClass: native?"operational":"financial" },
          outputs: { dataClass: native?"operational":"financial" },
          eventKey: { dataClass: native?"operational":"financial" },
          ...(!run.propertyId||native ? Object.fromEntries(["eventId", "status", "attempts", "attemptCount", "completedAt", "errorCode"]
            .map(key => [key, { dataClass: native?"operational" as const:"financial" as const, mask: "omit" as const }])) : {}),
        },
      );
    }));
    const safeSources = [];
    for (const source of sources) {
      if (["SupplierInvoiceSubmitted", "ApprovalRequested", "ApprovalDecided", "InventoryBelowMinimum"].includes(source.type)) {
        const ctx = await repo.context(source.id);
        if (ctx.invoice||ctx.inventorySource||ctx.inventoryCountSource) {
          try { await authorizeEvaluation(actor, ctx, tx); }
          catch (error) { if (error instanceof AutomationAccessError) continue; throw error; }
        }
      }
      safeSources.push(source);
    }
    const originalSuggestions=new Map((await new InventoryReorderRepository(tx,actor.organizationId).suggestionsByIds(suggestions.map(row=>row.id))).map(row=>[row.id,row]));
    const safeSuggestions=[];
    for(const row of suggestions){const native=originalSuggestions.get(row.id);if(native){const signal=inventoryReorderSignalSchema.parse(native.nativeSource.signal);try{const source=await inventoryReorderAuthorityInTransaction(actor,tx,signal);if(!source.fresh||!native.automation)continue;await recheckAccountAuthorization(actor,tx,source.now,inventoryReorderConfigChecks(actor.organizationId,source.location.propertyId?{id:source.location.propertyId,cityId:source.location.propertyCity,regionId:source.location.propertyRegion}:null,native.automation.configs,native.automation.rule),new InventoryCatalogAccessError());}catch(error){if(error instanceof InventoryCatalogAccessError)continue;throw error;}}safeSuggestions.push(row);}
    return {
      effectiveDefault: (deps.now ?? new Date()).toISOString().slice(0, 16),
      properties,
      selectedPropertyId: selection.propertyId ?? "",
      canConfigureOrganization: includeOrganization,
      versions: versions.filter(
        (v) =>
          v.scopeType !== "organization" ||
          authorize(actor.authContext, "view", resource(actor)),
      ),
      runs: safeRuns,
      sources: safeSources.map((s) => ({
        ...s,
        occurredAt: s.occurredAt.toISOString(),
      })),
      suggestions: safeSuggestions
        .filter((s) => {
          const property = properties.find((p) => p.id === s.propertyId);
          return (
            property &&
            authorize(actor.authContext, "view", {
              ...resource(actor, property, "issue"),
              id: s.id,
            })
          );
        })
        .map((s) => ({
          id:s.id,organizationId:s.organizationId,propertyId:s.propertyId,outcomeKey:s.outcomeKey,itemKey:s.itemKey,title:s.title,status:s.status,createdBy:s.createdBy,
          quantity: s.quantity.toFixed(2),
          createdAt: s.createdAt.toISOString(),
        })),
    };
  });
}
