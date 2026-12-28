import { supplierPriceListPolicySchema, supplierPriceListSupplierId } from "./supplier-price-list-policy";
import { assetWarrantyPolicyKey, assetWarrantyPolicySchema } from "@/modules/assets/domain/warranty-alerts";
import { maintenanceSlaPolicyKey, maintenanceSlaPolicySchema } from "./maintenance-sla-policy";
import {taskTypeSchema} from "./task-type";
import {laundryPricingPolicyKey,legacyLaundryPricingSchema,laundrySupplierPricePolicySchema,laundryPricingSupplierId} from "./laundry-pricing-policy";
export {taskTypeSchema} from "./task-type";
import { ledgerIntegrityPolicyKey, ledgerIntegrityPolicySchema, ledgerIntegrityRoutingKey, ledgerIntegrityRoutingSchema } from "@/modules/finance/domain/ledger-integrity";
import { paymentMethodPolicyKey, paymentMethodPolicySchema } from "@/modules/finance/domain/payment-method";
import { financialAttachmentPolicyKey, financialAttachmentPolicySchema } from "@/modules/finance/domain/financial-attachment-policy";
import {recurringPayoutDraftPolicyKey,recurringPayoutDraftPolicySchema} from "@/modules/finance/domain/recurring-payout-draft";
import { emailPolicyKey, emailPolicySchema } from "@/platform/notifications/delivery";
import { z } from "zod";
import { businessPersonalTransferPolicyKey, businessPersonalTransferPolicySchema } from "@/platform/ledger/business-personal-transfer-policy";
import { websiteAnalyticsPolicyKey, websiteAnalyticsPolicySchema, websiteLegalPolicyKey, websiteLegalPolicySchema } from "@/platform/website/website-policy";
import {commissionConfigKey,agreementNoticeConfigKey,agreementResponsibilitiesConfigKey,agreementSpecialConditionsConfigKey} from "./management-agreement-keys";
export {commissionConfigKey,agreementNoticeConfigKey,agreementResponsibilitiesConfigKey,agreementSpecialConditionsConfigKey} from "./management-agreement-keys";
import {leadCapturePolicyKey,leadCapturePolicySchema} from "@/modules/crm/domain/lead-capture";
import {onboardingPolicyKey,onboardingPolicySchema} from "@/modules/onboarding/domain/onboarding-policy";
import {onboardingOwnerPackagePolicyKey,onboardingOwnerPackagePolicySchema,onboardingOwnerPackageContentKey,onboardingOwnerPackageContentSchema} from "@/modules/onboarding/domain/onboarding-owner-package-policy";
import {onboardingOwnerDeliveryPolicyKey,onboardingOwnerDeliveryPolicySchema} from "@/modules/onboarding/domain/onboarding-owner-delivery-policy";
import {guestHubStayDetailsPolicyKey,guestHubStayDetailsPolicySchema} from "@/modules/guest-hub/domain/guest-hub-stay-details-policy";
import {guestHubIdentityDocumentPolicyKey,guestHubIdentityDocumentPolicySchema} from "@/modules/guest-hub/domain/guest-hub-identity-document-policy";
import {guestHubHouseRulesPolicyKey,guestHubHouseRulesPolicySchema} from "@/modules/guest-hub/domain/guest-hub-house-rules-policy";
import {guestHubAgreementPolicyKey,guestHubAgreementPolicySchema} from "@/modules/guest-hub/domain/guest-hub-agreement-policy";
import {guestHubServiceOrderPolicyKey,guestHubServiceOrderPolicySchema} from "@/modules/guest-hub/domain/guest-hub-service-order-policy";
import {guestHubProfilePolicyKey,guestHubProfilePolicySchema} from "@/modules/guest-hub/domain/guest-hub-profile-policy";
import {guestHubPresentationPolicyKey,guestHubPresentationPolicySchema} from "@/modules/guest-hub/domain/guest-hub-presentation";
import { guestHubPropertyInformationKey, guestHubStoredPropertyInformationSchema } from "./guest-hub-property-information";
import { guestHubCheckInPolicyKey, guestHubCheckInPolicySchema } from "./guest-hub-check-in-policy";
import { guestHubLinkDeliveryPolicyKey, guestHubLinkDeliveryPolicySchema } from "./guest-hub-link-delivery-policy";
import {guestHubLinkPolicyKey,guestHubLinkPolicySchema,guestHubVerificationPolicyKey,guestHubVerificationPolicySchema} from "@/modules/guest-hub/domain/guest-hub-policy";
import {leadPipelinePolicyKey,leadPipelinePolicySchema} from "@/modules/crm/domain/lead-pipeline";
import {leadProfilePolicyKey,leadProfilePolicySchema} from "@/modules/crm/domain/lead-profile";
import {leadWorkPolicyKey,leadWorkPolicySchema} from "@/modules/crm/domain/lead-work";
import {leadConversionPolicyKey,leadConversionPolicySchema} from "@/modules/crm/domain/lead-conversion";
import {leadAnalyticsPolicyKey,leadAnalyticsPolicySchema} from "@/modules/crm/domain/lead-analytics";
import { documentArchivePolicyKey, documentArchivePolicySchema } from "@/modules/documents/domain/document-policy";
import { documentSignaturePolicyKey, documentSignaturePolicySchema } from "@/modules/documents/domain/document-signature-policy";
import { documentExpiryPolicyKey, documentExpiryPolicySchema, documentExpiryRoutingKey } from "@/modules/documents/domain/document-expiry-policy";
import { documentRetentionPolicyKey, documentRetentionPolicySchema } from "@/modules/documents/domain/document-retention-policy";
import { guestPrivacyPolicyKey, guestPrivacyPolicySchema } from "@/modules/reservations/domain/guest-privacy";
import {serviceTaxAssessmentConfigSchema} from "./service-tax-policy";
import {accountantExportPolicyKey,accountantExportPolicySchema} from "@/modules/finance/domain/accountant-export-policy";
import {ownerChefDecisionSchema,ownerChefExceptionKey,serviceAllocationPolicyKey,serviceAllocationPolicySchema} from "./service-allocation-policy";
import {guestDepositPolicyKey,guestDepositPolicySchema} from "./guest-deposit-policy";
import {bankStatementPolicyKey,bankStatementPolicySchema} from "./bank-statement-policy";
import {companyExpensePolicyKey,companyExpensePolicySchema,recurringCompanyExpensePolicyKey,recurringCompanyExpensePolicySchema} from "@/modules/finance/domain/company-expense";
import {recurringExpensePolicyKey,recurringExpensePolicySchema} from "@/modules/finance/domain/recurring-expense";
import {recurringPayoutPolicyKey,recurringPayoutPolicySchema} from "@/modules/finance/domain/recurring-payout";
import { automationRuleSchema, ruleConditionSchema } from "@/platform/automation/rule";
import { reportSchedulesKey, reportSchedulesPolicy } from "@/modules/finance/domain/scheduled-report";
import { kpiRefreshKey, kpiRefreshPolicy } from "@/modules/finance/domain/kpi-materialization";
import { operationPolicySchema, recurringTasksSchema } from "./operation-policy";
import { teamPolicyKey, teamPolicySchema } from "@/modules/identity/domain/team";
import { pinLockoutConfigKey, pinLockoutPolicySchema } from "@/modules/identity/domain/pin-lockout";
import { auditExportRateLimitKey, exportRateLimitSchema, inventoryProcurementExportRateLimitKey } from "@/platform/rate-limit/export-policy";
import { localizedTextSchema } from "@/i18n/content";
import { notificationRoutingSchema, explicitNotificationRoutingSchema } from "@/platform/notifications/notification-routing";
import { pushPolicyKey, pushPolicySchema } from "@/platform/notifications/web-push";

import { digestPolicyKey, digestPolicySchema } from "@/platform/notifications/digest";
import { reservationSyncPolicyKey, reservationSyncPolicySchema } from "@/modules/reservations/domain/reservation";
import { fieldDevicePolicyKey, fieldDevicePolicySchema } from "./field-device-policy";
import { fieldUploadLifecycleKey, fieldUploadLifecycleSchema } from "./field-upload-lifecycle-policy";
import { configSlugSchema } from "./identifiers";
import {servicePricingSchema} from "./service-catalog-policy";
import {serviceOrderPolicyKey,serviceOrderPolicySchema} from "./service-order-policy";
export {servicePricingSchema} from "./service-catalog-policy";
import {workflowCatalogSchema} from "./workflow-policy";
import { inventoryMinimumsSchema } from "./inventory-policy";
import { accountingPeriodPolicyKey, accountingPeriodPolicySchema } from "@/modules/finance/domain/accounting-period";
import { employeeMonthlyEarningsPolicyKey,employeeMonthlyEarningsPolicySchema } from "@/modules/finance/domain/employee-monthly-earnings";
import { employeeHourlyEarningsPolicyKey,employeeHourlyEarningsPolicySchema } from "@/modules/finance/domain/employee-hourly-earnings";
import { employeeHourlyRunPolicyKey,employeeHourlyRunPolicySchema } from "@/modules/finance/domain/employee-hourly-run";
import {employeePercentageRunPolicyKey,employeePercentageRunPolicySchema} from "@/modules/finance/domain/employee-percentage-run";
import { employeePercentageEarningsPolicyKey,employeePercentageEarningsPolicySchema } from "@/modules/finance/domain/employee-percentage-earnings";
import { employeeCompensationRunPolicyKey, employeeCompensationRunPolicySchema } from "@/modules/finance/domain/employee-compensation-run";
import {receivablePolicyKey,receivablePolicySchema} from "@/modules/finance/domain/receivable";
import {receivableAssignmentPolicyKey,receivableAssignmentPolicySchema} from "@/modules/finance/domain/receivable-assignment";
import {receivableCollectionPolicyKey,receivableCollectionPolicySchema} from "@/modules/finance/domain/receivable-collection-policy";
import {receivableAgingPolicyKey,receivableAgingPolicySchema} from "@/modules/finance/domain/receivable-aging-policy";
import {receivableExportPolicyKey,receivableExportPolicySchema} from "@/modules/finance/domain/receivable-export-policy";
import {receivableReminderPolicyKey,receivableReminderPolicySchema,receivableReminderRoutingKey} from "@/modules/finance/domain/receivable-reminder-policy";
export { inventoryMinimumsSchema } from "./inventory-policy";

const moneyAmountSchema = z
  .string()
  .trim()
  .regex(/^(?:0|[1-9]\d{0,15})(?:\.\d{1,2})?$/u, "Use a money amount with up to 2 decimals");

const currencySchema = z.string().trim().regex(/^[A-Z]{3}$/u);



export const taskDueAnchorSchema = z.enum(["CHECK_IN", "CHECK_OUT"]);

export const taskChecklistTemplateSchema = z.object({
  key: configSlugSchema.max(80),
  label: localizedTextSchema
});

export const reservationTaskTemplateSchema = z.object({
  key: configSlugSchema.max(80),
  type: taskTypeSchema,
  title: localizedTextSchema,
  due: taskDueAnchorSchema,
  dueOffsetDays: z.number().int().min(-366).max(366).optional(),
  priority: z.enum(["LOW", "NORMAL", "HIGH", "URGENT"]).default("NORMAL"),
  checklist: z.array(taskChecklistTemplateSchema).max(24).default([])
    .refine(v => new Set(v.map(i => i.key)).size === v.length, "Checklist item keys must be unique"),
  checklistTemplateKey: configSlugSchema.optional()
});

export const reservationTaskConfigSchema = z.object({
  tasks: z.array(reservationTaskTemplateSchema).min(1).max(100)
}).refine(v => new Set(v.tasks.map(t => t.key)).size === v.tasks.length, "Task keys must be unique");

export const checklistCatalogSchema = z.object({
  checklists: z.array(z.object({ key: configSlugSchema, name: localizedTextSchema,
    items: z.array(taskChecklistTemplateSchema).min(1).max(24)
      .refine(v => new Set(v.map(i => i.key)).size === v.length, "Checklist item keys must be unique")
  }).strict()).min(1).max(100)
}).refine(v => new Set(v.checklists.map(c => c.key)).size === v.checklists.length, "Checklist keys must be unique");

export const reservationTaskTemplatesConfigKey = "ops.reservation_task_templates";

export const commissionBasisSchema = z.enum([
  "GROSS_ACCOMMODATION",
  "NET_OF_OTA_FEES",
  "TOTAL_INCLUDING_SERVICES",
  "CUSTOM_FORMULA"
]);

export const commissionAccrualEventSchema = z.enum([
  "ON_CONFIRMATION",
  "ON_CHECKIN",
  "ON_CHECKOUT",
  "ON_RECEIPT"
]);

export const commissionRuleValueSchema = z
  .object({
    rate_bps: z.number().int().min(0).max(10000),
    basis: commissionBasisSchema,
    accrual_event: commissionAccrualEventSchema,
    expense_treatments: z.unknown().optional(),
    approval_thresholds: z.unknown().optional(),
    payout_rule: z.unknown().optional()
  })
  .passthrough();

const feeRuleSchema = z
  .object({
    mode: z.enum(["PERCENT_BPS", "FIXED_AMOUNT", "PASS_THROUGH", "CUSTOM_FORMULA"]),
    rate_bps: z.number().int().min(0).max(10000).optional(),
    amount: moneyAmountSchema.optional(),
    currency: currencySchema.optional(),
    basis: z.enum(["GROSS_ACCOMMODATION", "GROSS_WITH_SERVICES", "PAYOUT", "CUSTOM"]).optional()
  })
  .passthrough();

export const expenseTreatmentSchema = z.enum([
  "OWNER_PAID",
  "ALVILLAS_PAID",
  "INCLUDED_IN_COMMISSION",
  "GUEST_PAID",
  "SHARED",
  "REIMBURSABLE",
  "DEDUCT_FROM_PAYOUT",
  "CUSTOM"
]);

export const expenseTreatmentConfigSchema = z
  .object({
    default_treatment: expenseTreatmentSchema,
    categories: z.record(
      configSlugSchema,
      z
        .object({
          treatment: expenseTreatmentSchema,
          owner_share_bps: z.number().int().min(0).max(10000).optional(),
          alvillas_share_bps: z.number().int().min(0).max(10000).optional(),
          guest_share_bps: z.number().int().min(0).max(10000).optional(),
          approval_rule_key: configSlugSchema.optional()
        })
        .passthrough()
    ).optional()
  })
  .passthrough();

export const approvalStepSchema = z.enum(["manager", "owner", "manager_owner", "finance", "none"]);

export const approvalThresholdsConfigSchema = z
  .object({
    thresholds: z.array(
      z
        .object({
          key: configSlugSchema,
          category: configSlugSchema.optional(),
          amount: moneyAmountSchema.optional(),
          currency: currencySchema.optional(),
          percentage_of_revenue_bps: z.number().int().min(0).max(10000).optional(),
          conditions: ruleConditionSchema.optional(),
          emergency_bypass_owner: z.boolean().default(false),
          requires_approval_from: z.array(approvalStepSchema).min(1)
        })
        .passthrough().superRefine((threshold,ctx)=>{
          if(threshold.amount!==undefined&&threshold.currency===undefined)ctx.addIssue({code:"custom",path:["currency"]});
        })
    ),
    routing: z.partialRecord(z.enum(["manager", "owner", "finance"]), notificationRoutingSchema).optional(),
    revenue_source: z.discriminatedUnion("basis", [
      z.object({ basis: z.literal("OWNER_GROSS") }).strict(),
      z.object({ basis: z.literal("COMPANY_ACCOUNTS"), account_codes: z.array(z.string().trim().min(1).max(120)).min(1)
        .refine(codes => new Set(codes).size === codes.length, "Revenue account codes must be distinct") }).strict()
    ]).optional(),
    revenue_period: z.discriminatedUnion("unit", [
      z.object({ unit: z.enum(["MONTH", "YEAR", "RESERVATION"]) }).strict(),
      z.object({ unit: z.literal("ROLLING_DAYS"), days: z.number().int().positive().safe() }).strict()
    ]).optional()
  })
  .passthrough();

import {payoutCadenceSchema,payoutCalendarSchema,payoutCronSchema} from "@/platform/time/payout-calendar-schema";
export {payoutCadenceSchema,payoutCalendarSchema};

const payoutScheduleValuesSchema = z
  .object({
    cadence: payoutCadenceSchema,
    hold_days: z.number().int().min(0).max(366).optional(),
    holdback_amount: moneyAmountSchema.optional(),
    holdback_currency: currencySchema.optional(),
    holdback_bps: z.number().int().min(0).max(10000).optional(),
    cron: payoutCronSchema.optional(),
    schedule: payoutCalendarSchema.optional()
  })
  .passthrough();

export const payoutScheduleOverrideSchema = z.object({
  key: configSlugSchema,
  conditions: ruleConditionSchema,
  value: payoutScheduleValuesSchema.partial().strict()
}).strict();

export const payoutScheduleConfigSchema = payoutScheduleValuesSchema.extend({ rules: z.array(z.unknown()).optional() });

const agreementResponsibilityItemSchema = z.string().trim().min(1).max(240);

export const agreementResponsibilitiesConfigSchema = z
  .object({
    owner: z.array(agreementResponsibilityItemSchema).max(40).default([]),
    alvillas: z.array(agreementResponsibilityItemSchema).max(40).default([])
  })
  .passthrough();

export const agreementNoticeConfigSchema = z
  .object({
    notice_period_days: z.number().int().min(0).max(1095)
  })
  .passthrough();

export const agreementSpecialConditionsConfigSchema = z
  .object({
    conditions: z.array(agreementResponsibilityItemSchema).max(80).default([])
  })
  .passthrough();

const staffCompensationSchema = z
  .object({
    compensation_type: z.enum(["SALARY", "PER_TASK", "HOURLY", "CUSTOM"]),
    rates: z.array(z.unknown()).optional()
  })
  .passthrough();



export const taxRuleSchema = z
  .object({
    taxes: z.array(
      z
        .object({
          key: configSlugSchema,
          rate_bps: z.number().int().min(0).max(10000).optional(),
          amount: moneyAmountSchema.optional(),
          currency: currencySchema.optional(),
          service_assessment:serviceTaxAssessmentConfigSchema.optional()
        })
        .passthrough()
    )
  })
  .passthrough();

const operatingRulesSchema = z
  .object({
    rules: z.record(configSlugSchema, z.unknown())
  })
  .passthrough();

const midStayThresholdSchema = z
  .object({
    nights: z.number().int().min(1),
    task_template_key: configSlugSchema.optional()
  })
  .passthrough();

export const featureFlagConfigSchema = z
  .object({
    enabled: z.boolean(),
    variant: configSlugSchema.optional(),
    payload: z.record(configSlugSchema, z.unknown()).optional()
  })
  .passthrough();

export const configRuleSchemas = {
  [websiteAnalyticsPolicyKey]: websiteAnalyticsPolicySchema,
  [websiteLegalPolicyKey]: websiteLegalPolicySchema,
  [businessPersonalTransferPolicyKey]: businessPersonalTransferPolicySchema,
  [ledgerIntegrityPolicyKey]: ledgerIntegrityPolicySchema,
  [ledgerIntegrityRoutingKey]: ledgerIntegrityRoutingSchema,
  [fieldUploadLifecycleKey]: fieldUploadLifecycleSchema,
  [fieldDevicePolicyKey]: fieldDevicePolicySchema,
  [reservationSyncPolicyKey]: reservationSyncPolicySchema,
  [teamPolicyKey]: teamPolicySchema,
  [pushPolicyKey]: pushPolicySchema,
  [digestPolicyKey]: digestPolicySchema,
  [emailPolicyKey]: emailPolicySchema,
  "notification.routing.approval_requested": notificationRoutingSchema,
  "notification.routing.approval_decided": notificationRoutingSchema,
  "notification.routing.lead_reminder": explicitNotificationRoutingSchema,
  "notification.routing.language_updated": notificationRoutingSchema,
  "notification.routing.staff_document_expiring": notificationRoutingSchema,
  "notification.routing.task_assigned": notificationRoutingSchema,
  "notification.routing.task_completed": notificationRoutingSchema,
  "notification.routing.supplier_performance_alert": explicitNotificationRoutingSchema,
  "notification.routing.supplier_prices_changed": explicitNotificationRoutingSchema,
  "notification.routing.asset_warranty_expiring": explicitNotificationRoutingSchema,
  "notification.routing.task_overdue": notificationRoutingSchema,
  "notification.routing.reservation_created": notificationRoutingSchema,
  "notification.routing.security_session_revoked": notificationRoutingSchema,
  [receivableReminderRoutingKey]: notificationRoutingSchema.extend({assigned:z.literal(false)}),
  [pinLockoutConfigKey]: pinLockoutPolicySchema,
  [auditExportRateLimitKey]: exportRateLimitSchema,
  [inventoryProcurementExportRateLimitKey]: exportRateLimitSchema,
  [commissionConfigKey]: commissionRuleValueSchema,
  "finance.ota_fee": feeRuleSchema,
  "finance.expense_treatment": expenseTreatmentConfigSchema,
  "finance.expense_allocation": expenseTreatmentConfigSchema,
  "finance.approval_thresholds": approvalThresholdsConfigSchema,
  "finance.payout_schedule": payoutScheduleConfigSchema,
  [reportSchedulesKey]: reportSchedulesPolicy,
  [kpiRefreshKey]: kpiRefreshPolicy,
  [recurringExpensePolicyKey]:recurringExpensePolicySchema,
  [companyExpensePolicyKey]:companyExpensePolicySchema,
  [recurringCompanyExpensePolicyKey]:recurringCompanyExpensePolicySchema,
  [ownerChefExceptionKey]:ownerChefDecisionSchema,
  [serviceAllocationPolicyKey]:serviceAllocationPolicySchema,
  [guestDepositPolicyKey]:guestDepositPolicySchema,
  [paymentMethodPolicyKey]:paymentMethodPolicySchema,
  [bankStatementPolicyKey]:bankStatementPolicySchema,
  [recurringPayoutPolicyKey]:recurringPayoutPolicySchema,
  [recurringPayoutDraftPolicyKey]:recurringPayoutDraftPolicySchema,
  [accountingPeriodPolicyKey]: accountingPeriodPolicySchema,
  [agreementResponsibilitiesConfigKey]: agreementResponsibilitiesConfigSchema,
  [agreementNoticeConfigKey]: agreementNoticeConfigSchema,
  [agreementSpecialConditionsConfigKey]: agreementSpecialConditionsConfigSchema,
  "staff.compensation": staffCompensationSchema,
  [employeeCompensationRunPolicyKey]: employeeCompensationRunPolicySchema,
  [employeeMonthlyEarningsPolicyKey]: employeeMonthlyEarningsPolicySchema,
  [employeeHourlyEarningsPolicyKey]: employeeHourlyEarningsPolicySchema,
  [employeeHourlyRunPolicyKey]: employeeHourlyRunPolicySchema,
  [employeePercentageRunPolicyKey]:employeePercentageRunPolicySchema,
  [employeePercentageEarningsPolicyKey]: employeePercentageEarningsPolicySchema,
  [receivablePolicyKey]:receivablePolicySchema,
  [receivableAssignmentPolicyKey]:receivableAssignmentPolicySchema,
  [receivableCollectionPolicyKey]:receivableCollectionPolicySchema,
  [receivableAgingPolicyKey]:receivableAgingPolicySchema,
  [receivableExportPolicyKey]:receivableExportPolicySchema,
  [financialAttachmentPolicyKey]:financialAttachmentPolicySchema,
  [leadCapturePolicyKey]:leadCapturePolicySchema,
  [onboardingPolicyKey]:onboardingPolicySchema,
  [onboardingOwnerPackagePolicyKey]:onboardingOwnerPackagePolicySchema,
  [onboardingOwnerDeliveryPolicyKey]:onboardingOwnerDeliveryPolicySchema,
  [guestHubLinkPolicyKey]:guestHubLinkPolicySchema,
  [guestHubPresentationPolicyKey]:guestHubPresentationPolicySchema,
  [guestHubPropertyInformationKey]: guestHubStoredPropertyInformationSchema,
  [guestHubProfilePolicyKey]:guestHubProfilePolicySchema,
  [guestHubStayDetailsPolicyKey]:guestHubStayDetailsPolicySchema,
  [guestHubIdentityDocumentPolicyKey]:guestHubIdentityDocumentPolicySchema,
  [guestHubHouseRulesPolicyKey]:guestHubHouseRulesPolicySchema,
  [guestHubAgreementPolicyKey]:guestHubAgreementPolicySchema,
  [guestHubServiceOrderPolicyKey]:guestHubServiceOrderPolicySchema,
  [guestHubCheckInPolicyKey]: guestHubCheckInPolicySchema,
  [guestHubLinkDeliveryPolicyKey]:guestHubLinkDeliveryPolicySchema,
  [guestHubVerificationPolicyKey]:guestHubVerificationPolicySchema,
  [onboardingOwnerPackageContentKey]:onboardingOwnerPackageContentSchema,
  [leadPipelinePolicyKey]:leadPipelinePolicySchema,
  [leadProfilePolicyKey]:leadProfilePolicySchema,
  [leadWorkPolicyKey]:leadWorkPolicySchema,
  [leadConversionPolicyKey]:leadConversionPolicySchema,
  [leadAnalyticsPolicyKey]:leadAnalyticsPolicySchema,
  [documentArchivePolicyKey]: documentArchivePolicySchema,
  [documentSignaturePolicyKey]: documentSignaturePolicySchema,
  [documentExpiryPolicyKey]: documentExpiryPolicySchema,
  [documentRetentionPolicyKey]: documentRetentionPolicySchema,
  [guestPrivacyPolicyKey]: guestPrivacyPolicySchema,
  [documentExpiryRoutingKey]: explicitNotificationRoutingSchema,
  [accountantExportPolicyKey]:accountantExportPolicySchema,
  [receivableReminderPolicyKey]:receivableReminderPolicySchema,
  [laundryPricingPolicyKey]: legacyLaundryPricingSchema,
  "inventory.minimums": inventoryMinimumsSchema,
  "ops.workflows": workflowCatalogSchema,
  "ops.task_policy": operationPolicySchema,
  [assetWarrantyPolicyKey]: assetWarrantyPolicySchema,
  "ops.recurring_tasks": recurringTasksSchema,
  "ops.checklists": checklistCatalogSchema,
  "services.pricing": servicePricingSchema,
  [serviceOrderPolicyKey]:serviceOrderPolicySchema,
  "finance.tax": taxRuleSchema,
  "ops.operating_rules": operatingRulesSchema,
  [maintenanceSlaPolicyKey]: maintenanceSlaPolicySchema,
  "ops.mid_stay_threshold": midStayThresholdSchema,
  [reservationTaskTemplatesConfigKey]: reservationTaskConfigSchema,
  "feature_flag": featureFlagConfigSchema
} as const satisfies Record<string, z.ZodType>;

export type ConfigRuleKey = keyof typeof configRuleSchemas | `feature_flag.${string}` | `automation.rule.${string}` | `operations.laundry_pricing.supplier.${string}` | `finance.supplier_price_list.${string}`;
export type CommissionRuleValue = z.infer<typeof commissionRuleValueSchema>;
export type AgreementNoticeConfig = z.infer<typeof agreementNoticeConfigSchema>;
export type AgreementResponsibilitiesConfig = z.infer<typeof agreementResponsibilitiesConfigSchema>;
export type AgreementSpecialConditionsConfig = z.infer<typeof agreementSpecialConditionsConfigSchema>;
export type ApprovalThresholdsConfig = z.infer<typeof approvalThresholdsConfigSchema>;
export type ExpenseTreatmentConfig = z.infer<typeof expenseTreatmentConfigSchema>;
export type FeatureFlagConfig = z.infer<typeof featureFlagConfigSchema>;
export type PayoutScheduleConfig = z.infer<typeof payoutScheduleConfigSchema>;

export function schemaForConfigKey(key: string): z.ZodType | null {
  if (supplierPriceListSupplierId(key)) return supplierPriceListPolicySchema;
  if(laundryPricingSupplierId(key))return laundrySupplierPricePolicySchema;
  if (/^automation\.rule\.[a-z][a-z0-9_.-]{0,99}$/u.test(key)) return automationRuleSchema;
  if (key.startsWith("feature_flag.")) {
    return featureFlagConfigSchema;
  }

  return Object.hasOwn(configRuleSchemas,key)?configRuleSchemas[key as keyof typeof configRuleSchemas]:null;
}

export function parseConfigRuleValue(key: string, value: unknown): unknown {
  const schema = schemaForConfigKey(key);

  if (!schema) {
    throw new Error(`Unknown config rule key: ${key}`);
  }

  return schema.parse(value);
}
