import { financialAttachmentAuthorityChecks } from "@/platform/authz/financial-attachment-resource";
import { bankStatementAccountResources } from "@/platform/authz/bank-statement-resource";
import { canReadExternalPayment } from "@/platform/authz/external-payment-resource";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import {financialRuleKeysIn,financialRuleAccess,recurringCompanyExpensePolicyKey,recurringPayoutDraftPolicyKey} from "@/platform/config/financial-rule-authority";
import {
  AuditRepository,
  type AuditHistoryFilters,
  type AuditHistoryRow,
  type FinancialAuditResource
} from "@/modules/audit/infrastructure/audit-repository";
import type { AuditActorContext } from "@/modules/audit/application/audit-access";
import { writeAuditEvent } from "@/platform/audit/audit-writer";
import { authorize, type Action, type Resource } from "@/platform/authz/authorize";
import { authorizeOrganizationSource, authorizeUnconditionalSource } from "@/platform/authz/organization-authority";
import {canViewCompletePropertyFinance} from "@/platform/authz/property-finance-resource";
import {canViewAccountantExport} from "@/platform/authz/accountant-export-resource";
import {canViewServiceAllocation} from "@/platform/authz/service-allocation-resource";
import { authContextForAccountInTransaction } from "@/platform/authz/account-context";
import { present } from "@/platform/authz/present";
import { prisma } from "@/platform/db/client";
import { withTenant, type TenantTransaction,type TenantTransactionRunner } from "@/platform/db/tenant";
import { canViewCompleteOwnerLedger } from "@/platform/authz/financial-resource";
import { auditExportRateLimitKey } from "@/platform/rate-limit/export-policy";
import { resolveExportRateLimit } from "@/platform/rate-limit/export-admission";
import { consumeRateLimit } from "@/platform/rate-limit/postgres-rate-limiter";

export const auditLogResource = "audit_log";

export class AuditAuthorizationError extends Error {
  constructor(message = "Audit history action is not authorized") {
    super(message);
    this.name = "AuditAuthorizationError";
  }
}

export class AuditExportRateLimitError extends Error {
  constructor(readonly resetAt: Date) {
    super("Audit export rate limit reached");
    this.name = "AuditExportRateLimitError";
  }
}

export class AuditExportConfigurationError extends Error {
  constructor() {
    super("An active audit export rate limit is required");
    this.name = "AuditExportConfigurationError";
  }
}

type AuditServiceDeps = {
  db?: TenantTransactionRunner;
  requestId?: string;
  ipAddress?: string | null;
};

export type AuditHistoryResult = {
  rows: AuditHistoryRow[];
  total: number;
  limit: number;
};

const optionalTrimmedString = z
  .string()
  .trim()
  .transform((value) => (value.length > 0 ? value : undefined))
  .optional();

const dateFilter = optionalTrimmedString.transform((value, ctx) => {
  if (!value) {
    return undefined;
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    ctx.addIssue({ code: "custom", message: "Invalid date" });
    return z.NEVER;
  }

  return date;
});

export const auditFilterSchema = z.object({
  action: optionalTrimmedString,
  resourceType: optionalTrimmedString,
  actorId: optionalTrimmedString,
  resourceId: optionalTrimmedString,
  propertyScopeId: optionalTrimmedString,
  from: dateFilter,
  to: dateFilter
});

export type AuditFilterInput = z.input<typeof auditFilterSchema>;

function containsFinancialSetting(value: unknown, ruleKey: string): boolean {
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([key, item]) =>
      key === ruleKey ||
      key.startsWith(`/rules/${ruleKey}/`) ||
      (ruleKey === "services.pricing" && key === "kind" && item === "SERVICE_CATALOG") ||
      (key === "key" && item === ruleKey) ||
      containsFinancialSetting(item, ruleKey)
  );
}

export function presentAuditHistoryRow(
  ctx: AuditActorContext,
  row: AuditHistoryRow,
  action: "view" | "export" = "view",
  financialResource?: FinancialAuditResource
): AuditHistoryRow {
  if(row.action==="wallet.reconciliation.recorded" || row.action==="wallet.adjustment.created"){
    const now=new Date(), organizationId=ctx.organizationId;
    const wallet={type:"wallet",organizationId,dataClass:"financial" as const};
    const financial={...wallet,type:"financial_transaction"};
    const allowed=row.resourceType==="ledger_account" && financialResource?.type==="financial_transaction" &&
      financialResource.organizationId===organizationId && financialResource.id===row.resourceId &&
      authorizeOrganizationSource(ctx.authContext,"reconcile",wallet,now) &&
      [wallet,financial].every(resource=>authorizeOrganizationSource(ctx.authContext,"view",resource,now) &&
        (action==="view" || authorizeOrganizationSource(ctx.authContext,"export",resource,now)));
    return present({...ctx.authContext,visibleDataClasses:new Set(allowed?["financial"]:[])},action,
      {type:auditLogResource,organizationId,propertyId:row.propertyScopeId,data:row},
      {before:{dataClass:"financial"},after:{dataClass:"financial"},reason:{dataClass:"financial"}},now) as AuditHistoryRow;
  }
  const inventoryAutomation=row.resourceType==="automation"&&Boolean(row.after&&typeof row.after==="object"&&!Array.isArray(row.after)&&Object.hasOwn(row.after,"inventorySource"));
  if(["laundry_expected_invoice","laundry_expected_invoice_command","laundry_actual_invoice","laundry_actual_invoice_command"].includes(row.resourceType)){
    const now=new Date(),source=financialResource,command=row.resourceType.endsWith("_command"),verbs=["view",action]as const,allowed=["inventory_movement","inventory_item","inventory_location"].every(type=>verbs.every(permission=>authorizeOrganizationSource(ctx.authContext,permission,{type,organizationId:ctx.organizationId,dataClass:"operational"},now)))&&verbs.every(permission=>authorizeOrganizationSource(ctx.authContext,permission,{type:"supplier_invoice",organizationId:ctx.organizationId,dataClass:"financial"},now))&&(command||source?.type===row.resourceType&&source.id===row.resourceId&&source.organizationId===ctx.organizationId&&Boolean(source.sourceRecordId)&&Boolean(source.inventorySources)&&Boolean(source.laundryCostChecks)&&source.inventorySources!.every(original=>verbs.every(permission=>authorizeUnconditionalSource(ctx.authContext,permission,original,now)))&&source.laundryCostChecks!.every(check=>verbs.every(permission=>(check.organizationOnly?authorizeOrganizationSource:check.unconditional?authorizeUnconditionalSource:authorize)(ctx.authContext,permission,check.resource,now))));
    return present({...ctx.authContext,visibleDataClasses:new Set(allowed?["financial"]:[])},action,{type:auditLogResource,organizationId:ctx.organizationId,propertyId:row.propertyScopeId,data:row},{before:{dataClass:"financial"},after:{dataClass:"financial"},reason:{dataClass:"financial"}})as AuditHistoryRow;
  }
  if(["laundry_batch","laundry_batch_event","laundry_batch_command"].includes(row.resourceType)){
    const now=new Date(),source=financialResource,command=row.resourceType==="laundry_batch_command",allowed=["inventory_movement","inventory_item","inventory_location"].every(type=>(["view",action]as const).every(permission=>authorizeOrganizationSource(ctx.authContext,permission,{type,organizationId:ctx.organizationId,dataClass:"operational"},now)))&&(command||source?.type===row.resourceType&&source.id===row.resourceId&&source.organizationId===ctx.organizationId&&Boolean(source.sourceRecordId)&&Boolean(source.inventorySources)&&source.inventorySources!.every(original=>(["view",action]as const).every(permission=>authorizeUnconditionalSource(ctx.authContext,permission,original,now)))&&(!source.laundrySupplier||(["view",action]as const).every(permission=>authorizeOrganizationSource(ctx.authContext,permission,source.laundrySupplier!,now))));
    return present({...ctx.authContext,visibleDataClasses:new Set(allowed?["operational"]:[])},action,{type:auditLogResource,organizationId:ctx.organizationId,data:row},{before:{dataClass:"operational"},after:{dataClass:"operational"},reason:{dataClass:"operational"}})as AuditHistoryRow;
  }
  if(row.resourceType==="inventory_movement"||row.resourceType==="inventory_movement_command"||row.resourceType==="inventory_reorder"||inventoryAutomation){
    const now=new Date(),command=row.resourceType==="inventory_movement_command",source=financialResource;
    const allowed=["inventory_movement","inventory_item","inventory_location"].every(type=>(["view",action]as const).every(permission=>authorizeOrganizationSource(ctx.authContext,permission,{type,organizationId:ctx.organizationId,dataClass:"operational"},now)))&&
      (command||source?.type===row.resourceType&&source.id===(inventoryAutomation?row.id:row.resourceId)&&source.organizationId===ctx.organizationId&&Boolean(source.sourceRecordId)&&Boolean(source.inventorySources)&&source.inventorySources!.every(original=>original.organizationId===ctx.organizationId&&(["view",action]as const).every(permission=>authorizeUnconditionalSource(ctx.authContext,permission,original,now))));
    return present({...ctx.authContext,visibleDataClasses:new Set(allowed?["operational"]:[])},action,{type:auditLogResource,organizationId:ctx.organizationId,propertyId:row.propertyScopeId,data:row},{before:{dataClass:"operational"},after:{dataClass:"operational"},reason:{dataClass:"operational"}})as AuditHistoryRow;
  }
  if(row.resourceType==="inventory_location"||row.resourceType==="inventory_location_command"){
    const now=new Date(),source={type:"inventory_location",organizationId:ctx.organizationId,dataClass:"operational"as const},location=row.resourceType==="inventory_location"?financialResource:undefined,propertyId=location?.propertyId??undefined;
    const allowed=authorizeOrganizationSource(ctx.authContext,"view",source,now)&&authorizeOrganizationSource(ctx.authContext,action,source,now)&&
      (row.resourceType==="inventory_location_command"||location?.type==="inventory_location"&&location.id===row.resourceId&&location.organizationId===ctx.organizationId&&(location.propertyId??null)===row.propertyScopeId&&
       (!propertyId||(["view",action]as const).every(permission=>authorizeUnconditionalSource(ctx.authContext,permission,{...location,type:"property",id:propertyId},now))));
    return present({...ctx.authContext,visibleDataClasses:new Set(allowed?["operational"]:[])},action,{type:auditLogResource,organizationId:ctx.organizationId,propertyId:row.propertyScopeId,data:row},{before:{dataClass:"operational"},after:{dataClass:"operational"},reason:{dataClass:"operational"}})as AuditHistoryRow;
  }
  if(row.resourceType==="inventory_item"||row.resourceType==="inventory_item_command"){
    const now=new Date(),source={type:"inventory_item",organizationId:ctx.organizationId,dataClass:"operational"as const},allowed=authorizeOrganizationSource(ctx.authContext,"view",source,now)&&authorizeOrganizationSource(ctx.authContext,action,source,now);
    return present({...ctx.authContext,visibleDataClasses:new Set(allowed?["operational"]:[])},action,{type:auditLogResource,organizationId:ctx.organizationId,propertyId:row.propertyScopeId,data:row},{before:{dataClass:"operational"},after:{dataClass:"operational"},reason:{dataClass:"operational"}})as AuditHistoryRow;
  }
  // Order history remains operational; the same atomic mutation has a native
  // expense audit carrying its independently authorized financial evidence.
  if(row.action.startsWith("service.grocery."))return present({...ctx.authContext,visibleDataClasses:new Set()},action,{type:auditLogResource,organizationId:ctx.organizationId,propertyId:row.propertyScopeId,data:row},{before:{dataClass:"financial"},after:{dataClass:"financial"},reason:{dataClass:"financial"}})as AuditHistoryRow;
  if (row.action.startsWith("finance.external_payment.")) {
    const allowed = Boolean(row.resourceType === "financial_transaction" && financialResource?.id === row.resourceId &&
      canReadExternalPayment(ctx.authContext, financialResource, action, new Date(), row.action.startsWith("finance.external_payment.fee_")));
    return present({ ...ctx.authContext, visibleDataClasses: new Set(allowed ? ["financial"] : []) }, action,
      { type: auditLogResource, organizationId: ctx.organizationId, propertyId: row.propertyScopeId, data: row },
      { before: { dataClass: "financial" }, after: { dataClass: "financial" }, reason: { dataClass: "financial" } }) as AuditHistoryRow;
  }
  if (row.resourceType === "accountant_export") {
    const allowed = canViewAccountantExport(ctx.authContext, action, new Date());
    return present({ ...ctx.authContext, visibleDataClasses: new Set(allowed ? ["financial"] : []) }, action,
      { type: auditLogResource, organizationId: ctx.organizationId, propertyId: row.propertyScopeId, data: row },
      { before: { dataClass: "financial" }, after: { dataClass: "financial" }, reason: { dataClass: "financial" } }) as AuditHistoryRow;
  }
  if (row.resourceType === "tax_policy_hook") {
    const now = new Date(), allowed = financialRuleAccess(ctx.authContext, action, now, "finance.tax") &&
      authorizeOrganizationSource(ctx.authContext, action, { type: "config_rule", organizationId: ctx.organizationId, dataClass: "financial" }, now);
    return present({ ...ctx.authContext, visibleDataClasses: new Set(allowed ? ["financial"] : []) }, action,
      { type: auditLogResource, organizationId: ctx.organizationId, propertyId: row.propertyScopeId, data: row },
      { before: { dataClass: "financial" }, after: { dataClass: "financial" }, reason: { dataClass: "financial" } }) as AuditHistoryRow;
  }
  // Source-specific workflow history rechecks every original financial or task restriction.
  // A broad audit grant alone cannot disclose its explanations, source details or assignees.
  if (row.resourceType === "variance_workflow_event" || row.resourceType === "variance_workflow_source" || row.resourceType === "variance_workflow_queue") {
    return present({ ...ctx.authContext, visibleDataClasses: new Set() }, action,
      { type: auditLogResource, organizationId: ctx.organizationId, propertyId: row.propertyScopeId, data: row },
      { before: { dataClass: "sensitive" }, after: { dataClass: "sensitive" }, reason: { dataClass: "sensitive" } }) as AuditHistoryRow;
  }
  if(row.resourceType==="maintenance_issue_context"||row.resourceType==="maintenance_issue_context_command"||row.resourceType==="maintenance_work_order"||row.resourceType==="maintenance_work_order_command"){
    // Context reasons can refer to financial or personal sources. Their native
    // issue history authorizes the original source before disclosing details.
    return present({...ctx.authContext,visibleDataClasses:new Set()},action,
      {type:auditLogResource,organizationId:ctx.organizationId,propertyId:row.propertyScopeId,data:row},
      {before:{dataClass:"sensitive"},after:{dataClass:"sensitive"},reason:{dataClass:"sensitive"}})as AuditHistoryRow;
  }
  if(row.resourceType==="service_allocation"){
    const allowed=Boolean(financialResource?.type==="service_allocation"&&financialResource.id===row.resourceId&&financialResource.propertyId===row.propertyScopeId&&canViewServiceAllocation(ctx.authContext,financialResource,new Date(),action));
    return present({...ctx.authContext,visibleDataClasses:new Set(allowed?["financial"]:[])},action,{type:auditLogResource,organizationId:ctx.organizationId,propertyId:row.propertyScopeId,data:row},{before:{dataClass:"financial"},after:{dataClass:"financial"},reason:{dataClass:"financial"}})as AuditHistoryRow;
  }
  if(row.resourceType==="company_expense"){
    const allowed=financialRuleAccess(ctx.authContext,action,new Date(),recurringCompanyExpensePolicyKey);
    return present({...ctx.authContext,visibleDataClasses:new Set(allowed?["financial"]:[])},action,{type:auditLogResource,organizationId:ctx.organizationId,data:row},{before:{dataClass:"financial"},after:{dataClass:"financial"},reason:{dataClass:"financial"}})as AuditHistoryRow;
  }
  if (row.action === "finance.guest_payment.provenance_retained") {
    const original = financialResource?.guestPayment, now = new Date();
    const allowed = Boolean(row.resourceType === "financial_transaction" && financialResource?.type === "financial_transaction" && financialResource.id === row.resourceId && original &&
      original.actorId === row.actorId && original.reason === row.reason && row.before == null &&
      isDeepStrictEqual(row.after, { receiptId: original.receiptId, provenance: original.provenance }) &&
      authorize(ctx.authContext, action, financialResource, now) && original.fundingSources.length && original.fundingSources.every(source => source.organizationId === ctx.organizationId &&
        authorize(ctx.authContext, "view", source, now) && authorize(ctx.authContext, action, source, now)) &&
      (!original.originalCollectionId || original.cashSource?.id === original.originalCollectionId && original.cashSource.organizationId === ctx.organizationId &&
        authorize(ctx.authContext, "view", original.cashSource, now) && authorize(ctx.authContext, action, original.cashSource, now)));
    return present({ ...ctx.authContext, visibleDataClasses: new Set(allowed ? ["financial"] : []) }, action,
      { type: auditLogResource, organizationId: ctx.organizationId, propertyId: row.propertyScopeId, data: row },
      { before: { dataClass: "financial" }, after: { dataClass: "financial" }, reason: { dataClass: "financial" } }) as AuditHistoryRow;
  }
  const financialRules=[...new Set([row.before,row.after].flatMap(financialRuleKeysIn))];
  // Staff-only historical settings use the existing scoped compensation check
  // below. Mixed rule history still requires every actual financial source.
  if((financialRules.includes(recurringPayoutDraftPolicyKey)||["config_rule","property_template","property_template_revision"].includes(row.resourceType))&&financialRules.some(key=>key!=="staff.compensation")){
    const allowed=financialRules.every(key=>financialRuleAccess(ctx.authContext,action,new Date(),key));
    return present({...ctx.authContext,visibleDataClasses:new Set(allowed?["financial"]:[])},action,
      {type:auditLogResource,organizationId:ctx.organizationId,data:row},
      {before:{dataClass:"financial"},after:{dataClass:"financial"},reason:{dataClass:"financial"}})as AuditHistoryRow;
  }
  if (row.resourceType === "employee_compensation_run"||row.resourceType==="employee_compensation_submission"||row.resourceType==="employee_compensation_claim"||row.resourceType==="employee_monthly_run_request"||row.resourceType==="employee_earning_run_request") {
    const now = new Date();
    const allowed = Boolean(financialResource?.type === "employee_payable" && (row.resourceType!=="employee_compensation_run"?financialResource.sourceRecordId===row.resourceId:financialResource.id === row.resourceId) &&
      financialResource.organizationId === ctx.organizationId && financialResource.salarySources?.length && (!financialResource.financialSources||financialResource.financialSources.every(source=>source.organizationId===ctx.organizationId&&source.type==="financial_transaction"&&authorize(ctx.authContext,"view",source,now)))&&(!financialResource.companyFinancialSources||financialResource.companyFinancialSources.every(source=>source.organizationId===ctx.organizationId&&source.type==="financial_transaction"&&authorizeOrganizationSource(ctx.authContext,"view",source,now)))&&
      (row.resourceType==="employee_compensation_run"||row.resourceType==="employee_monthly_run_request"||row.resourceType==="employee_earning_run_request"||Boolean(financialResource.financialSources?.length&&financialResource.financialSources.every(source=>source.organizationId===ctx.organizationId&&source.type==="financial_transaction"&&authorize(ctx.authContext,"view",source,now))))&&
      (financialResource.organizationOnlyEmployeeSource?authorizeOrganizationSource(ctx.authContext,action,financialResource,now):authorize(ctx.authContext,action,financialResource,now)) && financialResource.salarySources.every(source =>
        source.type === "staff_compensation" && source.organizationId === ctx.organizationId && (financialResource.organizationOnlyEmployeeSource?authorizeOrganizationSource(ctx.authContext,"view",source,now):authorize(ctx.authContext,"view",source,now))));
    return present({ ...ctx.authContext,visibleDataClasses:new Set(allowed?["financial"]:[]) },action,
      {type:auditLogResource,organizationId:ctx.organizationId,data:row},
      {before:{dataClass:"financial"},after:{dataClass:"financial"},reason:{dataClass:"financial"}}) as AuditHistoryRow;
  }
  if (row.resourceType === "supplier_invoice") {
    const now = new Date();
    const allowed = authorizeOrganizationSource(ctx.authContext, action, { type: "supplier_invoice", organizationId: ctx.organizationId, dataClass: "financial" }, now) &&
      authorizeOrganizationSource(ctx.authContext, "view", { type: "supplier", organizationId: ctx.organizationId, dataClass: "personal" }, now);
    return present({ ...ctx.authContext, visibleDataClasses: new Set(allowed ? ["financial"] : []) }, action,
      { type: auditLogResource, organizationId: ctx.organizationId, data: row },
      { before: { dataClass: "financial" }, after: { dataClass: "financial" }, reason: { dataClass: "financial" } }) as AuditHistoryRow;
  }
  if (row.resourceType === "supplier") {
    const allowed = authorizeOrganizationSource(ctx.authContext, action, { type: "supplier", organizationId: ctx.organizationId, dataClass: "personal" }, new Date());
    return present({ ...ctx.authContext, visibleDataClasses: new Set(allowed ? ["sensitive"] : []) }, action,
      { type: auditLogResource, organizationId: ctx.organizationId, data: row },
      { before: { dataClass: "sensitive" }, after: { dataClass: "sensitive" }, reason: { dataClass: "sensitive" } }) as AuditHistoryRow;
  }
  if (row.resourceType === "financial_attachment") {
    const source = financialResource?.attachmentSource, checks = source ? financialAttachmentAuthorityChecks(source, action, financialResource?.attachmentRootId) : null;
    const allowed = Boolean(financialResource?.id === row.resourceId && checks && [...checks, ...(financialResource?.attachmentChecks ?? [])].every(check =>
      check.resource.organizationId === ctx.organizationId && (check.organizationOnly ? authorizeOrganizationSource(ctx.authContext, check.action, check.resource, new Date()) : authorize(ctx.authContext, check.action, check.resource))));
    return present({ ...ctx.authContext, visibleDataClasses: new Set(allowed ? ["financial"] : []) }, action,
      { type: auditLogResource, organizationId: ctx.organizationId, data: row },
      { before: { dataClass: "financial" }, after: { dataClass: "financial" }, reason: { dataClass: "financial" } }) as AuditHistoryRow;
  }
  const bankImport = row.action.startsWith("finance.bank_statement.") && row.action !== "finance.bank_statement.accounts_viewed";
  const bankReconciliation = row.action.startsWith("finance.bank_reconciliation.");
  if (row.resourceType === "bank_statement" && (bankImport || bankReconciliation)) {
    const now = new Date();
    const allowed = Boolean(financialResource?.type === "bank_statement" && financialResource.id === row.resourceId &&
      financialResource.organizationId === ctx.organizationId && financialResource.financialRecordId &&
      bankStatementAccountResources(ctx.organizationId, financialResource.financialRecordId).every(source =>
        authorizeUnconditionalSource(ctx.authContext, "view", source, now) &&
        (action !== "export" || authorizeUnconditionalSource(ctx.authContext, "export", source, now))) &&
      (!bankReconciliation || financialResource.financialSources?.every(source => authorize(ctx.authContext, "view", source, now) &&
        (action !== "export" || authorize(ctx.authContext, "export", source, now)))));
    return present({ ...ctx.authContext, visibleDataClasses: new Set(allowed ? ["financial"] : []) }, action,
      { type: auditLogResource, organizationId: ctx.organizationId, propertyId: row.propertyScopeId, data: row },
      { before: { dataClass: "financial" }, after: { dataClass: "financial" }, reason: { dataClass: "financial" } }, now) as AuditHistoryRow;
  }
  if (["cash_collection", "expense", "owner_payout", "financial_transaction", "ledger_account", "transaction_group", "accounting_period"].includes(row.resourceType)) {
    const expectedType = ["owner_payout", "ledger_account", "transaction_group", "accounting_period"].includes(row.resourceType) ? "financial_transaction" : row.resourceType;
    const requiresSourceId = ["owner_payout", "financial_transaction", "ledger_account", "transaction_group", "accounting_period"].includes(row.resourceType);
    const permissionResource = ["transaction_group", "accounting_period"].includes(row.resourceType) ?
      { type: "financial_transaction", organizationId: ctx.organizationId, dataClass: "financial" as const } : financialResource;
    const allowed = Boolean(financialResource && financialResource.type === expectedType &&
      (!requiresSourceId || financialResource.id === row.resourceId) && permissionResource && authorize(ctx.authContext, action, permissionResource) &&
        (!financialResource.companyFinancialSources||financialResource.companyFinancialSources.every(source=>source.organizationId===ctx.organizationId&&source.type==="financial_transaction"&&authorizeOrganizationSource(ctx.authContext,"view",source,new Date())))&&
        (!financialResource.custodySources||financialResource.custodySources.length>0&&financialResource.custodySources.every(source=>source.organizationId===ctx.organizationId&&authorize(ctx.authContext,"view",source)))&&
        (!financialResource.personalExpenseSources||financialResource.personalExpenseSources.length>0&&financialResource.personalExpenseSources.every(source=>source.organizationId===ctx.organizationId&&authorize(ctx.authContext,"view",source)))&&
        (!financialResource.walletSources||financialResource.walletSources.every(source=>source.type==="wallet"&&source.organizationId===ctx.organizationId&&authorize(ctx.authContext,"view",source)))&&
        (!financialResource.salarySources||Boolean(financialResource.compensationRoot?.type==="employee_payable"&&financialResource.compensationRoot.organizationId===ctx.organizationId&&authorize(ctx.authContext,action,financialResource.compensationRoot)&&
        financialResource.salarySources.length&&financialResource.salarySources.every(source=>source.type==="staff_compensation"&&source.organizationId===ctx.organizationId&&authorize(ctx.authContext,"view",source))&&
        financialResource.financialSources?.length&&financialResource.financialSources.every(source=>source.type==="financial_transaction"&&source.organizationId===ctx.organizationId&&authorize(ctx.authContext,"view",source))))&&
      [row.before, row.after].every(value => {
        if(row.resourceType==="owner_payout")return payoutAuditPayloadAllowed(ctx,value,permissionResource,action);
        if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "amount")) return true;
        return typeof value.amount === "string" && /^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/u.test(value.amount) &&
          authorize(ctx.authContext, action, { ...permissionResource, amount: value.amount });
      }));
    return present({ ...ctx.authContext, visibleDataClasses: new Set(allowed ? ["financial"] : []) }, action,
      { type: auditLogResource, organizationId: ctx.organizationId, propertyId: row.propertyScopeId, data: row },
      { before: { dataClass: "financial" }, after: { dataClass: "financial" }, reason: { dataClass: "financial" } }) as AuditHistoryRow;
  }
  if(row.resourceType==="property_finance"){
    const allowed=Boolean(financialResource?.type==="property_finance"&&financialResource.propertyId===row.propertyScopeId&&canViewCompletePropertyFinance(ctx.authContext,financialResource,new Date(),action==="export"?"export":"view"));
    return present({...ctx.authContext,visibleDataClasses:new Set(allowed?["financial"]:[])},action,
      {type:auditLogResource,organizationId:ctx.organizationId,propertyId:row.propertyScopeId,data:row},{before:{dataClass:"financial"},after:{dataClass:"financial"},reason:{dataClass:"financial"}})as AuditHistoryRow;
  }
  if(row.resourceType==="receivable"||row.action.startsWith("finance.receivables.")){
    const now=new Date(),allowed=authorizeOrganizationSource(ctx.authContext,action,{type:"receivable",organizationId:ctx.organizationId,dataClass:"financial"},now)&&
      ["financial_transaction","staff_compensation"].every(type=>authorizeOrganizationSource(ctx.authContext,"view",{type,organizationId:ctx.organizationId,dataClass:"financial"},now));
    return present({...ctx.authContext,visibleDataClasses:new Set(allowed?["financial"]:[])},action,
      {type:auditLogResource,organizationId:ctx.organizationId,data:row},{before:{dataClass:"financial"},after:{dataClass:"financial"},reason:{dataClass:"financial"}}) as AuditHistoryRow;
  }
  const teamResource = row.action.startsWith("team.compensation.")
    ? "staff_compensation"
    : row.action.startsWith("team.document.")
      ? "staff_document"
      : row.action.startsWith("team.wallet.")
        ? "wallet"
        : row.action.startsWith("team.assignment.")
          ? "role"
          : row.action.startsWith("team.availability.") ||
              row.action === "team.member.offboard" ||
              row.action.startsWith("identity.person.")
            ? "identity"
            : null;
  if (teamResource) {
    const subject =
      row.after &&
      typeof row.after === "object" &&
      !Array.isArray(row.after) &&
      typeof row.after.personId === "string"
        ? row.after.personId
        : row.resourceId;
    const resource = { organizationId: ctx.organizationId, propertyId: row.propertyScopeId };
    const financialTeamSource = teamResource === "staff_compensation" || teamResource === "wallet", teamAt = new Date();
    const teamSource = { ...resource, type: teamResource, id: subject ?? undefined, personId: subject ?? undefined,
      walletId: teamResource === "wallet" ? row.resourceId : undefined };
    const allowed = financialTeamSource ? authorizeUnconditionalSource(ctx.authContext, "view", teamSource, teamAt) &&
      (action !== "export" || authorizeUnconditionalSource(ctx.authContext, "export", teamSource, teamAt)) :
      (teamResource === "identity" && subject === ctx.personId) ||
      authorize(
        ctx.authContext,
        teamResource === "identity" ? "edit" : teamResource === "role" ? "assign" : "view",
        {
          ...resource,
          type: teamResource,
          id: subject ?? undefined
        }
      );
    return present(
      { ...ctx.authContext, visibleDataClasses: new Set(allowed ? [financialTeamSource ? "financial" : "sensitive"] : []) },
      action,
      { ...resource, type: auditLogResource, data: row },
      {
        ...(teamResource === "identity" && !row.action.startsWith("identity.person.")
          ? {}
          : { before: { dataClass: financialTeamSource ? "financial" as const : "sensitive" as const }, after: { dataClass: financialTeamSource ? "financial" as const : "sensitive" as const } }),
        reason: { dataClass: financialTeamSource ? "financial" : "sensitive" }
      }, teamAt
    ) as AuditHistoryRow;
  }
  if (
    !["property_template", "property_template_revision", "config_rule"].includes(row.resourceType) ||
    !["services.pricing", "staff.compensation"].some(key => containsFinancialSetting(row.before, key) || containsFinancialSetting(row.after, key))
  )
    return row;
  const resource = { organizationId: ctx.organizationId, propertyId: row.propertyScopeId,
    ...(financialResource?.propertyId === row.propertyScopeId ? { city: financialResource.city, region: financialResource.region } : {}) }, now = new Date();
  const sources = [["services.pricing", "financial_transaction"], ["staff.compensation", "staff_compensation"]].filter(([key]) =>
    containsFinancialSetting(row.before, key) || containsFinancialSetting(row.after, key)).map(([, type]) => ({ ...resource, type, dataClass: "financial" as const }));
  const financial = sources.every(source => authorizeUnconditionalSource(ctx.authContext, "view", source, now) &&
    (action !== "export" || authorizeUnconditionalSource(ctx.authContext, "export", source, now)));
  return present(
    { ...ctx.authContext, visibleDataClasses: new Set(financial ? ["financial"] : []) },
    action,
    { ...resource, type: auditLogResource, data: row },
    { before: { dataClass: "financial" }, after: { dataClass: "financial" }, reason: { dataClass: "financial" } }, now
  ) as AuditHistoryRow;
}

function payoutAuditPayloadAllowed(ctx:AuditActorContext,value:unknown,source:Resource,action:"view"|"export"){
  if(!value||typeof value!=="object"||Array.isArray(value))return true;
  const payload=value as Record<string,unknown>,request=z.record(z.string(),z.unknown()).safeParse(payload.request);
  const amounts=[...(Object.hasOwn(payload,"amount")?[payload.amount]:[]),...(request.success&&Object.hasOwn(request.data,"amount")?[request.data.amount]:[])];
  if(amounts.some(value=>{
    const money=z.object({amount:z.string(),currency:z.string().regex(/^[A-Z]{3}$/u)}).safeParse(value),amount=typeof value==="string"?value:money.success?money.data.amount:null;
    return !amount||!/^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/u.test(amount)||!authorize(ctx.authContext,action,{...source,amount});
  }))return false;
  if(Object.hasOwn(payload,"policy"))return canViewCompleteOwnerLedger(ctx.authContext,{type:"financial_transaction",organizationId:ctx.organizationId,
    ownerId:source.ownerId,propertyId:source.propertyId,city:source.city,region:source.region,dataClass:"financial"},new Date(),action);
  return true;
}

function db(deps: AuditServiceDeps): TenantTransactionRunner {
  return deps.db ?? prisma;
}

function assertAllowed(ctx: AuditActorContext, action: Action): void {
  const allowed = authorize(ctx.authContext, action, {
    type: auditLogResource,
    organizationId: ctx.organizationId
  });

  if (!allowed) {
    throw new AuditAuthorizationError();
  }
}

export function parseAuditFilters(input: AuditFilterInput): AuditHistoryFilters {
  return auditFilterSchema.parse(input);
}

async function financialAuditResources(repository: AuditRepository, rows: AuditHistoryRow[], organizationId: string, actor:AuditActorContext): Promise<Map<string, FinancialAuditResource>> {
  const read = <T extends Resource>(type: string, load: (ids: string[]) => Promise<Map<string, T>>) => {
    const ids = [...new Set(rows.filter(row => row.resourceType === type).flatMap(row => row.resourceId ? [row.resourceId] : []))];
    return ids.length ? load(ids) : Promise.resolve(new Map<string, T>());
  };
  const settingRows = rows.filter(row => ["config_rule", "property_template", "property_template_revision"].includes(row.resourceType));
  const bankStatements = rows.filter(row => row.resourceType === "bank_statement");
  const [cash, expenses, payouts, transactions, accounts, groups, periods, employeeRuns, employeeSubmissions,
    employeeClaims, monthlyRequests, earningRequests, propertyFinance, serviceAllocations, attachments, settingProperties,
    bankImports, bankReconciliations] = await Promise.all([
    read("cash_collection", ids => repository.cashResources(ids)),
    read("expense", ids => repository.expenseResources(ids)),
    read("owner_payout",ids=>repository.payoutResources(ids)),
    read("financial_transaction", ids => repository.transactionResources(ids)),
    read("ledger_account", ids => repository.ledgerAccountResources(ids)),
    read("transaction_group", ids => repository.transactionGroupResources(ids)),
    read("accounting_period", ids => repository.accountingPeriodResources(ids)),
    read("employee_compensation_run", ids => repository.employeeCompensationRunResources(ids)),
    read("employee_compensation_submission",ids=>repository.employeeCompensationSubmissionResources(ids)),
    read("employee_compensation_claim",ids=>repository.employeeCompensationClaimResources(ids)),
    read("employee_monthly_run_request",ids=>repository.employeeMonthlyRunRequestResources(ids)),
    read("employee_earning_run_request",ids=>repository.employeeEarningRunRequestResources(ids)),
    read("property_finance",ids=>repository.propertyFinanceResources(ids)),
    read("service_allocation",ids=>repository.serviceAllocationResources(ids)),
    read("financial_attachment", ids => repository.financialAttachmentResources(ids)),
    repository.propertyFinanceResources([...new Set(settingRows.flatMap(row => row.propertyScopeId ? [row.propertyScopeId] : []))]),
    repository.bankStatementImportResources(bankStatements.filter(row => row.action.startsWith("finance.bank_statement."))),
    repository.bankReconciliationResources(bankStatements.filter(row => row.action.startsWith("finance.bank_reconciliation.")))
  ]);
  const inventoryLocations = await read("inventory_location",ids=>repository.inventoryLocationResources(ids));
  const expectedLaundry=await read("laundry_expected_invoice",ids=>repository.expectedLaundryResources(ids)),actualLaundry=await read("laundry_actual_invoice",ids=>repository.actualLaundryResources(ids,actor));
  const inventoryMovements = await read("inventory_movement",ids=>repository.inventoryMovementResources(ids));
  const laundryBatches=await read("laundry_batch",ids=>repository.laundryBatchResources(ids,"laundry_batch")),laundryEvents=await read("laundry_batch_event",ids=>repository.laundryBatchResources(ids,"laundry_batch_event"));
  const inventoryReorders = await read("inventory_reorder",ids=>repository.inventoryReorderResources(ids));
  const automationIds=rows.filter(row=>row.resourceType==="automation").map(row=>row.id),inventoryAutomations=automationIds.length?await repository.inventoryAutomationResources(automationIds):new Map<string,FinancialAuditResource>();
  const originalCashIds = [...new Set([...transactions.values()].flatMap(resource => resource.guestPayment?.originalCollectionId ? [resource.guestPayment.originalCollectionId] : []))];
  const originalCash = originalCashIds.length ? await repository.cashResources(originalCashIds) : new Map<string, Resource>();
  for (const [id, resource] of transactions) if (resource.guestPayment?.originalCollectionId) {
    const actual = originalCash.get(resource.guestPayment.originalCollectionId);
    transactions.set(id, { ...resource, guestPayment: { ...resource.guestPayment, cashSource: actual ? { ...actual, occurredAt: resource.guestPayment.receivedAt } : undefined } });
  }
  return new Map([
    ...[...expectedLaundry].map(([id,resource])=>["laundry_expected_invoice:"+id,resource]as const),
    ...[...actualLaundry].map(([id,resource])=>["laundry_actual_invoice:"+id,resource]as const),
    ...[...laundryBatches].map(([id,resource])=>["laundry_batch:"+id,resource]as const),
    ...[...laundryEvents].map(([id,resource])=>["laundry_batch_event:"+id,resource]as const),
    ...[...inventoryAutomations].map(([id,resource])=>["automation:"+id,resource]as const),
    ...[...inventoryReorders].map(([id,resource])=>["inventory_reorder:"+id,resource]as const),
    ...[...inventoryMovements].map(([id,resource])=>["inventory_movement:"+id,resource]as const),
    ...[...inventoryLocations].map(([id,resource])=>["inventory_location:"+id,resource]as const),
    ...settingRows.flatMap(row => row.resourceId ? [[`${row.resourceType}:${row.resourceId}`, {
      ...settingProperties.get(row.propertyScopeId ?? ""), type: row.resourceType, organizationId, id: row.resourceId, propertyId: row.propertyScopeId
    }] as const] : []),
    ...[...attachments].map(([id,resource])=>[`financial_attachment:${id}`,resource] as const),
    ...[...bankImports].map(([id, resource]) => [`bank_statement:${id}`, resource] as const),
    ...[...bankReconciliations].map(([id, resource]) => [`bank_statement:${id}`, resource] as const),
    ...[...serviceAllocations].map(([id,resource])=>[`service_allocation:${id}`,resource]as const),
    ...[...propertyFinance].map(([id,resource])=>[`property_finance:${id}`,resource]as const),
    ...[...cash].map(([id, resource]) => [`cash_collection:${id}`, resource] as const),
    ...[...expenses].map(([id, resource]) => [`expense:${id}`, resource] as const),
    ...[...payouts].map(([id,resource])=>[`owner_payout:${id}`,resource] as const),
    ...[...transactions].map(([id, resource]) => [`financial_transaction:${id}`, resource] as const),
    ...[...accounts].map(([id, resource]) => [`ledger_account:${id}`, resource] as const),
    ...[...groups].map(([id, resource]) => [`transaction_group:${id}`, resource] as const),
    ...[...periods].map(([id, resource]) => [`accounting_period:${id}`, resource] as const),
    ...[...employeeRuns].map(([id,resource])=>[`employee_compensation_run:${id}`,resource] as const),
    ...[...employeeSubmissions].map(([id,resource])=>[`employee_compensation_submission:${id}`,resource] as const),
    ...[...employeeClaims].map(([id,resource])=>[`employee_compensation_claim:${id}`,resource] as const),
    ...[...monthlyRequests].map(([id,resource])=>[`employee_monthly_run_request:${id}`,resource] as const),
    ...[...earningRequests].map(([id,resource])=>[`employee_earning_run_request:${id}`,resource] as const)
  ]);
}

export async function listAuditHistory(
  ctx: AuditActorContext,
  filters: AuditHistoryFilters,
  deps: AuditServiceDeps = {}
): Promise<AuditHistoryResult> {
  assertAllowed(ctx, "view");
  const limit = 100;

  return withTenant(db(deps), ctx.organizationId, async (tx) => {
    const repository = new AuditRepository(tx, ctx.organizationId);
    const [rows, total] = await Promise.all([
      repository.list(filters, limit),
      repository.count(filters)
    ]);

    return { rows:await presentCurrentAuditRows(ctx,tx,repository,rows,"view"), total, limit };
  });
}

/** A caller's retained restrictions and the final stored authority must both permit disclosure. */
async function presentCurrentAuditRows(ctx:AuditActorContext,tx:TenantTransaction,repository:AuditRepository,rows:AuditHistoryRow[],action:"view"|"export"){
  const resources=await financialAuditResources(repository,rows,ctx.organizationId,ctx),authContext=await authContextForAccountInTransaction(tx,ctx.organizationId,ctx.actorId),current={...ctx,authContext};
  if(authContext.organizationId!==ctx.organizationId||authContext.userAccountId!==ctx.actorId)throw new AuditAuthorizationError();assertAllowed(ctx,action);assertAllowed(current,action);
  const locationIds=[...new Set(rows.filter(row=>row.resourceType==="inventory_location").flatMap(row=>row.resourceId?[row.resourceId]:[]))],locations=locationIds.length?await repository.inventoryLocationResources(locationIds):new Map<string,FinancialAuditResource>();
  const movementIds=[...new Set(rows.filter(row=>row.resourceType==="inventory_movement").flatMap(row=>row.resourceId?[row.resourceId]:[]))],movements=movementIds.length?await repository.inventoryMovementResources(movementIds):new Map<string,FinancialAuditResource>();
  const reorderIds=[...new Set(rows.filter(row=>row.resourceType==="inventory_reorder").flatMap(row=>row.resourceId?[row.resourceId]:[]))],reorders=reorderIds.length?await repository.inventoryReorderResources(reorderIds):new Map<string,FinancialAuditResource>();
  const laundryCurrent=new Map<string,FinancialAuditResource>();for(const type of["laundry_batch","laundry_batch_event"]as const){const ids=[...new Set(rows.filter(row=>row.resourceType===type).flatMap(row=>row.resourceId?[row.resourceId]:[]))];for(const[id,source]of await repository.laundryBatchResources(ids,type))laundryCurrent.set(type+":"+id,source);}
  const expectedIds=[...new Set(rows.filter(row=>row.resourceType==="laundry_expected_invoice").flatMap(row=>row.resourceId?[row.resourceId]:[]))],expectedCurrent=await repository.expectedLaundryResources(expectedIds);
  const actualIds=rows.filter(row=>row.resourceType==="laundry_actual_invoice").flatMap(row=>row.resourceId?[row.resourceId]:[]),actualCurrent=await repository.actualLaundryResources(actualIds,ctx);
  const automationIds=rows.filter(row=>row.resourceType==="automation").map(row=>row.id),automations=automationIds.length?await repository.inventoryAutomationResources(automationIds):new Map<string,FinancialAuditResource>();
  const finalAuthority={...ctx,authContext:await authContextForAccountInTransaction(tx,ctx.organizationId,ctx.actorId)};assertAllowed(finalAuthority,action);
  return rows.map(row => {
    const sourceId = row.resourceType === "automation" || row.resourceType === "bank_statement" ? row.id : row.resourceId;
    let source = sourceId ? resources.get(`${row.resourceType}:${sourceId}`) : undefined;
    if (row.resourceType === "laundry_expected_invoice" && !isDeepStrictEqual(source, expectedCurrent.get(row.resourceId ?? ""))) source = undefined;
    if (row.resourceType === "laundry_actual_invoice" && !isDeepStrictEqual(source, actualCurrent.get(row.resourceId ?? ""))) source = undefined;
    if (["laundry_batch", "laundry_batch_event"].includes(row.resourceType) && !isDeepStrictEqual(source, laundryCurrent.get(row.resourceType + ":" + row.resourceId))) source = undefined;
    if (row.resourceType === "inventory_location" && !isDeepStrictEqual(source, locations.get(row.resourceId ?? ""))) source = undefined;
    if (row.resourceType === "inventory_movement" && !isDeepStrictEqual(source, movements.get(row.resourceId ?? ""))) source = undefined;
    if (row.resourceType === "inventory_reorder" && !isDeepStrictEqual(source, reorders.get(row.resourceId ?? ""))) source = undefined;
    if (row.resourceType === "automation" && !isDeepStrictEqual(source, automations.get(row.id))) source = undefined;
    return presentAuditHistoryRow(finalAuthority, presentAuditHistoryRow(current, presentAuditHistoryRow(ctx, row, action, source), action, source), action, source);
  });
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }

  const text =
    value instanceof Date
      ? value.toISOString()
      : typeof value === "string"
        ? value
        : typeof value === "number" || typeof value === "boolean" || typeof value === "bigint"
          ? String(value)
          : JSON.stringify(value);

  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function auditPayloadCell(value: unknown): string {
  return value === null || value === undefined ? "" : JSON.stringify(value);
}

export function auditHistoryCsv(rows: readonly AuditHistoryRow[]): string {
  const header = [
    "occurred_at",
    "actor_id",
    "action",
    "resource_type",
    "resource_id",
    "property_scope_id",
    "ip_address",
    "device_id",
    "reason",
    "request_id",
    "before",
    "after"
  ];
  const body = rows.map((row) =>
    [
      row.occurredAt,
      row.actorId,
      row.action,
      row.resourceType,
      row.resourceId,
      row.propertyScopeId,
      row.ipAddress,
      row.deviceId,
      row.reason,
      row.requestId,
      auditPayloadCell(row.before),
      auditPayloadCell(row.after)
    ]
      .map(csvCell)
      .join(",")
  );

  return [header.join(","), ...body].join("\r\n");
}

export async function exportAuditHistoryCsv(
  ctx: AuditActorContext,
  filters: AuditHistoryFilters,
  deps: AuditServiceDeps = {}
): Promise<string> {
  assertAllowed(ctx, "export");
  const requestId = deps.requestId ?? crypto.randomUUID();
  const limit = 1000;
  const runner = db(deps);

  const decision = await withTenant(runner, ctx.organizationId, async (tx) => {
    const current = await authContextForAccountInTransaction(tx, ctx.organizationId, ctx.actorId);
    assertAllowed({ ...ctx, authContext: current }, "export");
    const policy = await resolveExportRateLimit(tx, {
      key: auditExportRateLimitKey, organizationId: ctx.organizationId, requestId,
      reason: "Initialize audit export rate limit"
    });
    if (!policy) throw new AuditExportConfigurationError();
    return consumeRateLimit(tx, ctx.organizationId, {
      key: `audit.export:${ctx.actorId}`, limit: policy.requests, windowSeconds: policy.window_seconds
    });
  });
  if (!decision.allowed) throw new AuditExportRateLimitError(decision.resetAt);

  return withTenant(runner, ctx.organizationId, async (tx) => {
    const repository = new AuditRepository(tx, ctx.organizationId);
    const rows = await repository.list(filters, limit);

    await writeAuditEvent(tx, {
      organizationId: ctx.organizationId,
      actorId: ctx.actorId,
      action: "audit.export.generated",
      resourceType: auditLogResource,
      resourceId: null,
      ipAddress: deps.ipAddress ?? null,
      after: {
        filters: Object.fromEntries(
          Object.entries(filters).map(([key, value]) => [
            key,
            value instanceof Date ? value.toISOString() : value
          ])
        ),
        rowCount: rows.length
      },
      reason: "Audit history export",
      requestId,
      occurredAt: new Date()
    });

    return auditHistoryCsv(await presentCurrentAuditRows(ctx,tx,repository,rows,"export"));
  });
}
