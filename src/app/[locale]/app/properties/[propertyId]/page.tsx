import {canViewCompletePropertyFinance} from "@/platform/authz/property-finance-resource";
import { getTranslations, setRequestLocale } from "next-intl/server";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { AdminShell, EmptyState, ShellHeader } from "@/design-system/shells";
import { coreActorContextFromSession } from "@/modules/core/application/core-access";
import {
  CoreNotFoundError,
  CoreAuthorizationError,
  canAccessManagementAgreementFinancialRules,
  allowedPropertyLifecycleTransitions,
  getProperty,
  listOwners,
  listPropertyManagementAgreements,
  propertyLifecycleReadiness
} from "@/modules/core/application/core-service";
import {
  ManagementAgreementForm,
  PropertyBookingChannelForm,
  PropertyHouseRulesForm,
  PropertyLifecycleForm,
  PropertyOnboardingHeadlineForm,
  PropertyOperatingProfileForm,
  PropertyOwnershipForm
} from "@/modules/core/ui/core-forms";
import type { ManagementAgreementSummary } from "@/modules/core/domain/owner-property";
import { reservationActorContextFromSession } from "@/modules/reservations/application/reservation-access";
import {
  listOperationTasks,
  listReservations
} from "@/modules/reservations/application/reservation-service";
import { localizedTaskTitle } from "@/modules/reservations/domain/reservation-task";
import { authorize, authorizeCollection } from "@/platform/authz/authorize";
import {authorizeUnconditionalSource} from "@/platform/authz/organization-authority";
import { auth } from "@/platform/auth/session";
import { routing, type AppLocale } from "@/i18n/routing";

export const dynamic = "force-dynamic";

const idSchema = z.string().uuid();

function safeLocale(locale: string): AppLocale {
  return routing.locales.includes(locale as AppLocale) ? (locale as AppLocale) : routing.defaultLocale;
}

function shareLabel(shareBps: number): string {
  return `${(shareBps / 100).toFixed(2).replace(/\.00$/u, "")}%`;
}

function enabledLabel(value: boolean, yes: string, no: string): string {
  return value ? yes : no;
}

function ruleValue(agreement: ManagementAgreementSummary, key: string): Record<string, unknown> {
  const rule = agreement.rules.find((candidate) => candidate.key === key);

  return rule?.value ?? {};
}

function latestRuleVersion(agreement: ManagementAgreementSummary): number {
  return agreement.rules.reduce((version, rule) => Math.max(version, rule.version), 0);
}

function dateTimeInputValue(value: Date | null | undefined): string | undefined {
  return value ? value.toISOString().slice(0, 16) : undefined;
}

function arrayInputValue(value: unknown): string | undefined {
  return Array.isArray(value)
    ? value.filter((item): item is string | number => typeof item === "string" || typeof item === "number").join(", ")
    : undefined;
}

function stringInputValue(value: unknown): string | undefined {
  return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

function agreementFormDefaults(agreement: ManagementAgreementSummary) {
  const commission = ruleValue(agreement, "finance.commission");
  const expense = ruleValue(agreement, "finance.expense_treatment");
  const payout = ruleValue(agreement, "finance.payout_schedule");
  const approval = ruleValue(agreement, "finance.approval_thresholds");
  const responsibilities = ruleValue(agreement, "agreement.responsibilities");
  const notice = ruleValue(agreement, "agreement.notice");
  const conditions = ruleValue(agreement, "agreement.special_conditions");
  const threshold = Array.isArray(approval.thresholds) && approval.thresholds[0] && typeof approval.thresholds[0] === "object"
    ? approval.thresholds[0] as Record<string, unknown>
    : {};

  return {
    approvalRequires: Array.isArray(threshold.requires_approval_from)
      ? threshold.requires_approval_from.filter((item): item is string => typeof item === "string")[0]
      : undefined,
    approvalThresholdAmount: stringInputValue(threshold.amount),
    approvalThresholdCurrency: stringInputValue(threshold.currency) ?? "MAD",
    approvalThresholdKey: stringInputValue(threshold.key),
    alvillasResponsibilities: arrayInputValue(responsibilities.alvillas),
    commissionAccrualEvent: stringInputValue(commission.accrual_event),
    commissionBasis: stringInputValue(commission.basis),
    commissionRateBps: typeof commission.rate_bps === "number" ? commission.rate_bps : undefined,
    effectiveFrom: dateTimeInputValue(new Date()),
    expenseDefaultTreatment: stringInputValue(expense.default_treatment),
    noticePeriodDays: typeof notice.notice_period_days === "number" ? notice.notice_period_days : undefined,
    ownerResponsibilities: arrayInputValue(responsibilities.owner),
    payoutCadence: stringInputValue(payout.cadence),
    payoutHoldDays: stringInputValue(payout.hold_days),
    payoutHoldbackBps: stringInputValue(payout.holdback_bps),
    reference: agreement.reference,
    specialConditions: arrayInputValue(conditions.conditions),
    status: agreement.status
  };
}

function bpsLabel(value: unknown): string {
  return typeof value === "number" ? `${(value / 100).toFixed(2).replace(/\.00$/u, "")}%` : "";
}

function textLabel(value: unknown, fallback: string): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : fallback;
}

function listLabel(value: unknown, fallback: string): string {
  const items = Array.isArray(value)
    ? value.filter((item): item is string | number => typeof item === "string" || typeof item === "number")
    : [];

  return items.length > 0 ? items.join(", ") : fallback;
}

function approvalThresholdLabel(value: unknown, fallback: string): string {
  if (!Array.isArray(value) || !value[0] || typeof value[0] !== "object" || Array.isArray(value[0])) {
    return fallback;
  }

  const threshold = value[0] as Record<string, unknown>;
  const amount = textLabel(threshold.amount, "");
  const currency = textLabel(threshold.currency, "");
  const label = `${amount} ${currency}`.trim();

  return label || fallback;
}

function dateRangeLabel(checkIn: Date, checkOut: Date): string {
  return `${checkIn.toLocaleDateString()} - ${checkOut.toLocaleDateString()}`;
}

export default async function PropertyDetailPage({
  params
}: Readonly<{
  params: Promise<{ locale: string; propertyId: string }>;
}>) {
  const { locale, propertyId } = await params;
  const appLocale = safeLocale(locale);
  setRequestLocale(appLocale);

  const parsedId = idSchema.safeParse(propertyId);

  if (!parsedId.success) {
    notFound();
  }

  const session = await auth();
  const ctx = await coreActorContextFromSession(session);
  const agreementCtx = ctx;
  const reservationCtx = await reservationActorContextFromSession(session);

  if (!ctx) {
    redirect(`/${appLocale}/login`);
  }

  const t = await getTranslations("Core");
  const expenseText = await getTranslations("Expenses");
  let property;

  try {
    property = await getProperty(ctx, parsedId.data);
  } catch (error) {
    if (error instanceof CoreNotFoundError || error instanceof CoreAuthorizationError) {
      notFound();
    }

    throw error;
  }
  const canEditOwnership = authorize(ctx.authContext, "edit", {
    type: "property",
    organizationId: ctx.organizationId,
    id: property.id,
    propertyId: property.id,
    city: property.cityId,
    region: property.regionId
  }) && authorize(ctx.authContext, "edit", { type: "financial_transaction", organizationId: ctx.organizationId,
    propertyId: property.id, city: property.cityId, region: property.regionId }) && authorizeCollection(ctx.authContext, "view", "owner");
  const propertyScopedResource = {
    organizationId: ctx.organizationId,
    propertyId: property.id,
    city: property.cityId,
    region: property.regionId
  };
  const canEditProperty = authorize(ctx.authContext, "edit", {
    ...propertyScopedResource,
    type: "property",
    id: property.id,
    status: property.status,
    occurredAt: property.createdAt
  });
  const canViewReservations = reservationCtx
    ? authorize(reservationCtx.authContext, "view", {
        ...propertyScopedResource,
        organizationId: reservationCtx.organizationId,
        type: "reservation"
      })
    : false;
  const canViewOperations = reservationCtx
    ? authorize(reservationCtx.authContext, "view", {
        ...propertyScopedResource,
        organizationId: reservationCtx.organizationId,
        type: "task"
      })
    : false;
  const canViewFinance = authorize(ctx.authContext, "view", {
    ...propertyScopedResource,
    type: "financial_transaction"
  });
  const canViewServices = authorize(ctx.authContext, "view", {
    ...propertyScopedResource,
    type: "service"
  });
  const canViewIssues = authorize(ctx.authContext, "view", {
    ...propertyScopedResource,
    type: "issue"
  });
  const ownerOptions = canEditOwnership ? await listOwners(ctx) : [];
  const canViewAgreements = agreementCtx
    ? canAccessManagementAgreementFinancialRules(agreementCtx) && authorize(agreementCtx.authContext, "view", {
        type: "property",
        organizationId: agreementCtx.organizationId,
        id: property.id,
        propertyId: property.id,
        city: property.cityId,
        region: property.regionId
      }) &&
      authorizeUnconditionalSource(agreementCtx.authContext, "view", {
        type: "config_rule",
        organizationId: agreementCtx.organizationId,
        id: `agreement:${property.id}`,
        propertyId: property.id
      },new Date())
    : false;
  const canManageAgreements = agreementCtx
    ? canAccessManagementAgreementFinancialRules(agreementCtx) && authorize(agreementCtx.authContext, "edit", {
        type: "property",
        organizationId: agreementCtx.organizationId,
        id: property.id,
        propertyId: property.id,
        city: property.cityId,
        region: property.regionId
      }) &&
      authorizeUnconditionalSource(agreementCtx.authContext, "create", {
        type: "config_rule",
        organizationId: agreementCtx.organizationId,
        id: `agreement:${property.id}`,
        propertyId: property.id
      },new Date()) &&
      authorizeUnconditionalSource(agreementCtx.authContext, "configure", {
        type: "config_rule",
        organizationId: agreementCtx.organizationId,
        id: `agreement:${property.id}`,
        propertyId: property.id
      },new Date())
    : false;
  const managementAgreements = canViewAgreements && agreementCtx
    ? await listPropertyManagementAgreements(agreementCtx, property.id)
    : [];
  const [propertyReservations, propertyTasks] = await Promise.all([
    canViewReservations && reservationCtx
      ? listReservations(reservationCtx).then((reservations) =>
          reservations.filter((reservation) => reservation.propertyId === property.id)
        )
      : Promise.resolve([]),
    canViewOperations && reservationCtx
      ? listOperationTasks(reservationCtx).then((tasks) => tasks.filter((task) => task.propertyId === property.id))
      : Promise.resolve([])
  ]);
  const openTaskCount = propertyTasks.filter((task) => !task.completedAt).length;
  const lifecycleTransitions = allowedPropertyLifecycleTransitions(property.status);
  const lifecycleRequirements = propertyLifecycleReadiness(property, managementAgreements);
  const lifecycleStatusLabels = {
    DRAFT: t("properties.status.DRAFT"),
    ONBOARDING: t("properties.status.ONBOARDING"),
    ACTIVE: t("properties.status.ACTIVE"),
    PAUSED: t("properties.status.PAUSED"),
    OFFBOARDED: t("properties.status.OFFBOARDED")
  };
  const lifecycleLabels = {
    blocked: t("properties.lifecycle.blocked"),
    current: t("properties.lifecycle.current"),
    forbidden: t("forms.forbidden"),
    generic: t("forms.generic"),
    history: t("properties.lifecycle.history"),
    noHistory: t("properties.lifecycle.noHistory"),
    noTransitions: t("properties.lifecycle.noTransitions"),
    nextStatus: t("properties.lifecycle.nextStatus"),
    notFound: t("forms.notFound"),
    passed: t("properties.lifecycle.passed"),
    reason: t("properties.lifecycle.reason"),
    requirementLabels: {
      management_agreement: t("properties.lifecycle.requirementLabels.management_agreement"),
      onboarding_profile: t("properties.lifecycle.requirementLabels.onboarding_profile"),
      operating_profile: t("properties.lifecycle.requirementLabels.operating_profile"),
      ownership: t("properties.lifecycle.requirementLabels.ownership"),
      photos: t("properties.lifecycle.requirementLabels.photos")
    },
    requirements: t("properties.lifecycle.requirements"),
    save: t("properties.lifecycle.save"),
    saved: t("properties.lifecycle.saved"),
    saving: t("common.saving"),
    statusOptions: lifecycleStatusLabels,
    title: t("properties.lifecycle.title"),
    unauthorized: t("forms.unauthorized"),
    validation: t("forms.validation")
  };
  const agreementLabels = {
    alvillasResponsibilities: t("properties.agreement.alvillasResponsibilities"),
    amendmentFormTitle: t("properties.agreement.amendmentFormTitle"),
    amendmentSaved: t("properties.agreement.amendmentSaved"),
    approvalRequires: t("properties.agreement.approvalRequires"),
    approvalStepOptions: {
      manager: t("properties.agreement.approvalStepOptions.manager"),
      owner: t("properties.agreement.approvalStepOptions.owner"),
      manager_owner: t("properties.agreement.approvalStepOptions.manager_owner"),
      finance: t("properties.agreement.approvalStepOptions.finance"),
      none: t("properties.agreement.approvalStepOptions.none")
    },
    approvalThresholdAmount: t("properties.agreement.approvalThresholdAmount"),
    approvalThresholdCurrency: t("properties.agreement.approvalThresholdCurrency"),
    approvalThresholdKey: t("properties.agreement.approvalThresholdKey"),
    commissionAccrualEvent: t("properties.agreement.commissionAccrualEvent"),
    commissionAccrualOptions: {
      ON_CONFIRMATION: t("properties.agreement.commissionAccrualOptions.ON_CONFIRMATION"),
      ON_CHECKIN: t("properties.agreement.commissionAccrualOptions.ON_CHECKIN"),
      ON_CHECKOUT: t("properties.agreement.commissionAccrualOptions.ON_CHECKOUT"),
      ON_RECEIPT: t("properties.agreement.commissionAccrualOptions.ON_RECEIPT")
    },
    commissionBasis: t("properties.agreement.commissionBasis"),
    commissionBasisOptions: {
      GROSS_ACCOMMODATION: t("properties.agreement.commissionBasisOptions.GROSS_ACCOMMODATION"),
      NET_OF_OTA_FEES: t("properties.agreement.commissionBasisOptions.NET_OF_OTA_FEES"),
      TOTAL_INCLUDING_SERVICES: t("properties.agreement.commissionBasisOptions.TOTAL_INCLUDING_SERVICES"),
      CUSTOM_FORMULA: t("properties.agreement.commissionBasisOptions.CUSTOM_FORMULA")
    },
    commissionRateBps: t("properties.agreement.commissionRateBps"),
    effectiveFrom: t("properties.agreement.effectiveFrom"),
    effectiveTo: t("properties.agreement.effectiveTo"),
    empty: t("properties.agreement.empty"),
    expenseDefaultTreatment: t("properties.agreement.expenseDefaultTreatment"),
    expenseTreatmentOptions: {
      OWNER_PAID: t("properties.agreement.expenseTreatmentOptions.OWNER_PAID"),
      ALVILLAS_PAID: t("properties.agreement.expenseTreatmentOptions.ALVILLAS_PAID"),
      INCLUDED_IN_COMMISSION: t("properties.agreement.expenseTreatmentOptions.INCLUDED_IN_COMMISSION"),
      GUEST_PAID: t("properties.agreement.expenseTreatmentOptions.GUEST_PAID"),
      SHARED: t("properties.agreement.expenseTreatmentOptions.SHARED"),
      REIMBURSABLE: t("properties.agreement.expenseTreatmentOptions.REIMBURSABLE"),
      DEDUCT_FROM_PAYOUT: t("properties.agreement.expenseTreatmentOptions.DEDUCT_FROM_PAYOUT"),
      CUSTOM: t("properties.agreement.expenseTreatmentOptions.CUSTOM")
    },
    forbidden: t("forms.forbidden"),
    formTitle: t("properties.agreement.formTitle"),
    generic: t("forms.generic"),
    historyTitle: t("properties.agreement.historyTitle"),
    notFound: t("forms.notFound"),
    noticePeriodDays: t("properties.agreement.noticePeriodDays"),
    ownerResponsibilities: t("properties.agreement.ownerResponsibilities"),
    payoutCadence: t("properties.agreement.payoutCadence"),
    payoutCadenceOptions: {
      AFTER_CHECKOUT: t("properties.agreement.payoutCadenceOptions.AFTER_CHECKOUT"),
      PER_BOOKING: t("properties.agreement.payoutCadenceOptions.PER_BOOKING"),
      WEEKLY: t("properties.agreement.payoutCadenceOptions.WEEKLY"),
      FIFTEEN_DAY: t("properties.agreement.payoutCadenceOptions.FIFTEEN_DAY"),
      MONTHLY: t("properties.agreement.payoutCadenceOptions.MONTHLY"),
      CUSTOM_CRON: t("properties.agreement.payoutCadenceOptions.CUSTOM_CRON"),
      OTA_SPLIT_EXPECTED_SETTLEMENT: t("properties.agreement.payoutCadenceOptions.OTA_SPLIT_EXPECTED_SETTLEMENT")
    },
    payoutHoldDays: t("properties.agreement.payoutHoldDays"),
    payoutHoldbackBps: t("properties.agreement.payoutHoldbackBps"),
    reason: t("properties.agreement.reason"),
    reference: t("properties.agreement.reference"),
    save: t("properties.agreement.save"),
    saveAmendment: t("properties.agreement.saveAmendment"),
    saved: t("properties.agreement.saved"),
    saving: t("common.saving"),
    specialConditions: t("properties.agreement.specialConditions"),
    status: t("properties.agreement.status"),
    statusOptions: {
      DRAFT: t("properties.agreement.statusOptions.DRAFT"),
      ACTIVE: t("properties.agreement.statusOptions.ACTIVE"),
      ENDED: t("properties.agreement.statusOptions.ENDED")
    },
    title: t("properties.agreement.title"),
    unauthorized: t("forms.unauthorized"),
    validation: t("forms.validation")
  };
  const bookingChannelLabels = {
    displayName: t("properties.bookingChannels.displayName"),
    externalListingId: t("properties.bookingChannels.externalListingId"),
    exportEnabled: t("properties.bookingChannels.exportEnabled"),
    forbidden: t("forms.forbidden"),
    generic: t("forms.generic"),
    importEnabled: t("properties.bookingChannels.importEnabled"),
    listingUrl: t("properties.bookingChannels.listingUrl"),
    maskedSyncEndpoint: t("properties.bookingChannels.maskedSyncEndpoint"),
    notFound: t("forms.notFound"),
    save: t("properties.bookingChannels.save"),
    saved: t("properties.bookingChannels.saved"),
    saving: t("common.saving"),
    sourceKey: t("properties.bookingChannels.sourceKey"),
    status: t("properties.bookingChannels.status"),
    statusOptions: {
      ACTIVE: t("properties.bookingChannels.statusOptions.ACTIVE"),
      PAUSED: t("properties.bookingChannels.statusOptions.PAUSED"),
      DISCONNECTED: t("properties.bookingChannels.statusOptions.DISCONNECTED")
    },
    syncEndpointUrl: t("properties.bookingChannels.syncEndpointUrl"),
    syncMode: t("properties.bookingChannels.syncMode"),
    syncModeOptions: {
      MANUAL: t("properties.bookingChannels.syncModeOptions.MANUAL"),
      ICAL: t("properties.bookingChannels.syncModeOptions.ICAL"),
      API: t("properties.bookingChannels.syncModeOptions.API"),
      CSV: t("properties.bookingChannels.syncModeOptions.CSV"),
      CHANNEL_MANAGER: t("properties.bookingChannels.syncModeOptions.CHANNEL_MANAGER")
    },
    title: t("properties.bookingChannels.title"),
    unauthorized: t("forms.unauthorized"),
    validation: t("forms.validation")
  };
  const workspaceTabs = [
    { key: "overview", label: t("properties.workspace.tabs.overview") },
    ...(canViewReservations
      ? [
          {
            key: "calendar",
            label: t("properties.workspace.tabs.calendar"),
            count: propertyReservations.length
          },
          {
            key: "reservations",
            label: t("properties.workspace.tabs.reservations"),
            count: propertyReservations.length
          }
        ]
      : []),
    ...(canViewOperations
      ? [
          {
            key: "operations",
            label: t("properties.workspace.tabs.operations"),
            count: openTaskCount
          }
        ]
      : []),
    ...(canViewFinance ? [{ key: "finance", label: t("properties.workspace.tabs.finance") }] : []),
    ...(canViewServices ? [{ key: "inventory", label: t("properties.workspace.tabs.inventory") }] : []),
    ...(canViewOperations ? [{ key: "laundry", label: t("properties.workspace.tabs.laundry") }] : []),
    ...(canViewIssues || canViewOperations
      ? [{ key: "maintenance", label: t("properties.workspace.tabs.maintenance") }]
      : []),
    { key: "assets", label: t("properties.workspace.tabs.assets") },
    { key: "documents", label: t("properties.workspace.tabs.documents") },
    { key: "team", label: t("properties.workspace.tabs.team"), count: property.owners.length },
    ...(canViewAgreements ? [{ key: "rules", label: t("properties.workspace.tabs.rules") }] : [])
  ];

  return (
    <AdminShell className="resource-page" testId="property-detail-page">
      <ShellHeader
        actions={
        <>{canViewCompletePropertyFinance(ctx.authContext,{...propertyScopedResource,type:"property",id:property.id},new Date())?<Link className="secondary-button" data-testid="property-finance-link" prefetch={false} href={`/${appLocale}/app/properties/${property.id}/finance`}>{(await getTranslations("PropertyFinance"))("title")}</Link>:null}{authorize(ctx.authContext, "create", { ...propertyScopedResource, type: "expense", amount: "0", status: "DRAFT", assignedUserAccountId: ctx.actorId }) ? <Link className="secondary-button" data-testid="property-new-expense" href={`/${appLocale}/app/properties/${property.id}/expenses/new`}>{expenseText("new")}</Link> : null}
          {canEditOwnership ? <Link className="secondary-button" href={`/${appLocale}/app/properties/${property.id}/approvals/new`}>{t("properties.requestApproval")}</Link> : null}
          <Link className="secondary-button" href={`/${appLocale}/app/templates?property=${property.id}`}>{t("properties.templates")}</Link>
          {canViewServices&&(["view","export"]as const).every(action=>["config_rule","financial_transaction"].every(type=>authorizeUnconditionalSource(ctx.authContext,action,{...propertyScopedResource,type,...type==="config_rule"?{id:"services.pricing"}:{},dataClass:"financial"},new Date())))?<Link className="secondary-button" data-testid="property-service-catalog-link" prefetch={false} href={`/${appLocale}/app/properties/${property.id}/services`}>{(await getTranslations("ServiceCatalog"))("title")}</Link>:null}
          {authorize(ctx.authContext,"view",{...propertyScopedResource,type:"service_order",dataClass:"operational"},new Date())?<Link className="secondary-button" data-testid="property-service-orders-link" prefetch={false} href={`/${appLocale}/app/properties/${property.id}/services/orders`}>{(await getTranslations("ServiceOrders"))("title")}</Link>:null}
        <Link className="secondary-button" href={`/${appLocale}/app/properties`}>
          {t("properties.backToProperties")}
        </Link></>
        }
        eyebrow={t("properties.detailEyebrow")}
        subtitle={t("properties.rowMeta", { city: property.city, type: property.propertyType })}
        title={property.name}
      />

      <nav
        aria-label={t("properties.workspace.tabsLabel")}
        className="property-workspace-tabs"
        data-testid="property-workspace-tabs"
      >
        {workspaceTabs.map((tab) => (
          <a className="property-workspace-tab" href={tab.key === "calendar" ? `/${appLocale}/app/reservations/calendar?property=${property.id}` : `#property-workspace-${tab.key}`} key={tab.key}>
            <span>{tab.label}</span>
            {"count" in tab && typeof tab.count === "number" ? <strong>{tab.count}</strong> : null}
          </a>
        ))}
      </nav>

      <section className="detail-panel property-workspace-overview" data-testid="property-workspace-summary">
        <div className="property-workspace-metrics">
          <div>
            <span>{t("properties.workspace.metrics.owners")}</span>
            <strong>{property.owners.length}</strong>
          </div>
          <div>
            <span>{t("properties.workspace.metrics.channels")}</span>
            <strong>{property.bookingChannels.length}</strong>
          </div>
          {canViewReservations ? (
            <div>
              <span>{t("properties.workspace.metrics.reservations")}</span>
              <strong>{propertyReservations.length}</strong>
            </div>
          ) : null}
          {canViewOperations ? (
            <div>
              <span>{t("properties.workspace.metrics.openTasks")}</span>
              <strong>{openTaskCount}</strong>
            </div>
          ) : null}
          {canViewAgreements ? (
            <div>
              <span>{t("properties.workspace.metrics.agreements")}</span>
              <strong>{managementAgreements.length}</strong>
            </div>
          ) : null}
        </div>
      </section>

      <section className="detail-panel" id="property-workspace-overview">
        <dl className="detail-grid">
          <div>
            <dt>{t("properties.form.owner")}</dt>
            <dd data-testid="property-detail-owner">
              {property.owners
                .map((owner) => `${owner.displayName} (${shareLabel(owner.shareBps)})`)
                .join(", ")}
            </dd>
          </div>
          <div>
            <dt>{t("properties.form.bedrooms")}</dt>
            <dd>{property.bedrooms}</dd>
          </div>
          <div>
            <dt>{t("properties.form.bathrooms")}</dt>
            <dd>{property.bathrooms}</dd>
          </div>
          <div>
            <dt>{t("properties.form.maxGuests")}</dt>
            <dd>{property.maxGuests}</dd>
          </div>
          <div>
            <dt>{t("properties.form.timezone")}</dt>
            <dd>{property.timezone}</dd>
          </div>
          <div>
            <dt>{t("properties.statusLabel")}</dt>
            <dd>{t(`properties.status.${property.status}`)}</dd>
          </div>
          <div>
            <dt>{t("properties.form.hasPool")}</dt>
            <dd>{property.hasPool ? t("common.yes") : t("common.no")}</dd>
          </div>
          <div>
            <dt>{t("properties.form.hasGarden")}</dt>
            <dd>{property.hasGarden ? t("common.yes") : t("common.no")}</dd>
          </div>
          <div className="wide">
            <dt>{t("properties.form.amenities")}</dt>
            <dd>{property.amenities.length > 0 ? property.amenities.join(", ") : t("common.notProvided")}</dd>
          </div>
          <div className="wide">
            <dt>{t("properties.form.photoUrls")}</dt>
            <dd>{property.photoUrls.length > 0 ? property.photoUrls.join(", ") : t("common.notProvided")}</dd>
          </div>
        </dl>
      </section>

      {canViewReservations ? (
        <section className="detail-panel" data-testid="property-workspace-calendar" id="property-workspace-calendar">
          <div className="section-heading">
            <p className="panel-label">{t("properties.workspace.calendar.title")}</p>
            <span>{t("properties.workspace.calendar.count", { count: propertyReservations.length })}</span>
          </div>
          {propertyReservations.length > 0 ? (
            <div className="resource-list">
              {propertyReservations.map((reservation) => (
                <div className="resource-row" data-testid="property-calendar-row" key={reservation.id}>
                  <span>
                    <strong>{reservation.reference}</strong>
                    <small>{reservation.guestName}</small>
                  </span>
                  <span>{dateRangeLabel(reservation.checkIn, reservation.checkOut)}</span>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState testId="property-calendar-empty" tone="motif">
              {t("properties.workspace.calendar.empty")}
            </EmptyState>
          )}
        </section>
      ) : null}

      {canViewReservations ? (
        <section
          className="detail-panel"
          data-testid="property-workspace-reservations"
          id="property-workspace-reservations"
        >
          <div className="section-heading">
            <p className="panel-label">{t("properties.workspace.reservations.title")}</p>
            <span>{t("properties.workspace.reservations.count", { count: propertyReservations.length })}</span>
          </div>
          {propertyReservations.length > 0 ? (
            <div className="resource-list">
              {propertyReservations.map((reservation) => (
                <div className="resource-row" data-testid="property-reservation-row" key={reservation.id}>
                  <span>
                    <strong>{reservation.reference}</strong>
                    <small>
                      {t("properties.workspace.reservations.rowMeta", {
                        source: reservation.source,
                        status: reservation.status
                      })}
                    </small>
                  </span>
                  <span>
                    {t("properties.workspace.reservations.nights", {
                      nights: reservation.nights
                    })}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState testId="property-reservations-empty" tone="motif">
              {t("properties.workspace.reservations.empty")}
            </EmptyState>
          )}
        </section>
      ) : null}

      {canViewOperations ? (
        <section className="detail-panel" data-testid="property-workspace-operations" id="property-workspace-operations">
          <div className="section-heading">
            <p className="panel-label">{t("properties.workspace.operations.title")}</p>
            <span>{t("properties.workspace.operations.count", { count: propertyTasks.length })}</span>
          </div>
          {propertyTasks.length > 0 ? (
            <div className="resource-list">
              {propertyTasks.map((task) => (
                <div className="resource-row" data-testid="property-operation-task-row" key={task.id}>
                  <span>
                    <strong>{localizedTaskTitle(task.title, appLocale)}</strong>
                    <small>
                      {task.reservationReference ?? t("properties.workspace.operations.noReservation")} - {task.state}
                    </small>
                  </span>
                  <span>{task.dueDate.toLocaleString()}</span>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState testId="property-operations-empty" tone="motif">
              {t("properties.workspace.operations.empty")}
            </EmptyState>
          )}
        </section>
      ) : null}

      {canViewFinance ? (
        <section className="detail-panel" data-testid="property-workspace-finance" id="property-workspace-finance">
          <div className="section-heading">
            <p className="panel-label">{t("properties.workspace.finance.title")}</p>
            <span>{t("properties.workspace.finance.currency", { currency: "MAD" })}</span>
          </div>
          <dl className="detail-grid">
            <div>
              <dt>{t("properties.workspace.finance.agreements")}</dt>
              <dd>{managementAgreements.length}</dd>
            </div>
            <div>
              <dt>{t("properties.workspace.finance.bookingChannels")}</dt>
              <dd>{property.bookingChannels.length}</dd>
            </div>
            <div>
              <dt>{t("properties.workspace.finance.activeOwners")}</dt>
              <dd>{property.owners.length}</dd>
            </div>
            <div>
              <dt>{t("properties.workspace.finance.lifecycle")}</dt>
              <dd>{lifecycleStatusLabels[property.status]}</dd>
            </div>
          </dl>
        </section>
      ) : null}

      {canViewServices ? (
        <section className="detail-panel" data-testid="property-workspace-inventory" id="property-workspace-inventory">
          <div className="section-heading">
            <p className="panel-label">{t("properties.workspace.inventory.title")}</p>
            <span>{t("properties.workspace.inventory.amenityCount", { count: property.amenities.length })}</span>
          </div>
          <dl className="detail-grid">
            <div className="wide">
              <dt>{t("properties.form.amenities")}</dt>
              <dd>{property.amenities.length > 0 ? property.amenities.join(", ") : t("common.notProvided")}</dd>
            </div>
            <div>
              <dt>{t("properties.operating.breakfast")}</dt>
              <dd>
                {property.operatingProfile?.breakfastAvailable ? t("common.yes") : t("common.no")}
              </dd>
            </div>
            <div>
              <dt>{t("properties.operating.chef")}</dt>
              <dd>{property.operatingProfile?.chefAvailable ? t("common.yes") : t("common.no")}</dd>
            </div>
            <div>
              <dt>{t("properties.operating.groceries")}</dt>
              <dd>{property.operatingProfile?.groceriesAvailable ? t("common.yes") : t("common.no")}</dd>
            </div>
            <div>
              <dt>{t("properties.operating.otherServices")}</dt>
              <dd>
                {property.operatingProfile?.otherServices.length
                  ? property.operatingProfile.otherServices.join(", ")
                  : t("common.notProvided")}
              </dd>
            </div>
          </dl>
        </section>
      ) : null}

      {canViewOperations ? (
        <section className="detail-panel" data-testid="property-workspace-laundry" id="property-workspace-laundry">
          <p className="panel-label">{t("properties.workspace.laundry.title")}</p>
          <dl className="detail-grid">
            <div>
              <dt>{t("properties.operating.laundry")}</dt>
              <dd>{property.operatingProfile?.laundryManaged ? t("common.yes") : t("common.no")}</dd>
            </div>
            <div>
              <dt>{t("properties.operating.linen")}</dt>
              <dd>{property.operatingProfile?.linenManaged ? t("common.yes") : t("common.no")}</dd>
            </div>
            <div>
              <dt>{t("properties.operating.midStayCleaning")}</dt>
              <dd>{property.operatingProfile?.midStayCleaningEnabled ? t("common.yes") : t("common.no")}</dd>
            </div>
            <div>
              <dt>{t("properties.operating.midStayRuleKey")}</dt>
              <dd>{property.operatingProfile?.midStayCleaningRuleKey ?? t("common.notProvided")}</dd>
            </div>
          </dl>
        </section>
      ) : null}

      {canViewIssues || canViewOperations ? (
        <section className="detail-panel" data-testid="property-workspace-maintenance" id="property-workspace-maintenance">
          <p className="panel-label">{t("properties.workspace.maintenance.title")}</p>
          <dl className="detail-grid">
            <div>
              <dt>{t("properties.operating.maintenance")}</dt>
              <dd>{property.operatingProfile?.maintenanceTrackingEnabled ? t("common.yes") : t("common.no")}</dd>
            </div>
            <div>
              <dt>{t("properties.operating.preventiveMaintenance")}</dt>
              <dd>
                {property.operatingProfile
                  ? t(`properties.operating.cadenceOptions.${property.operatingProfile.preventiveMaintenanceFrequency}`)
                  : t("common.notProvided")}
              </dd>
            </div>
            <div>
              <dt>{t("properties.operating.poolService")}</dt>
              <dd>
                {property.operatingProfile
                  ? `${enabledLabel(property.operatingProfile.poolServiceEnabled, t("common.yes"), t("common.no"))} - ${t(
                      `properties.operating.cadenceOptions.${property.operatingProfile.poolServiceFrequency}`
                    )}`
                  : t("common.notProvided")}
              </dd>
            </div>
            <div>
              <dt>{t("properties.operating.gardenService")}</dt>
              <dd>
                {property.operatingProfile
                  ? `${enabledLabel(property.operatingProfile.gardenServiceEnabled, t("common.yes"), t("common.no"))} - ${t(
                      `properties.operating.cadenceOptions.${property.operatingProfile.gardenServiceFrequency}`
                    )}`
                  : t("common.notProvided")}
              </dd>
            </div>
          </dl>
        </section>
      ) : null}

      <section className="detail-panel" data-testid="property-workspace-assets" id="property-workspace-assets">
        <p className="panel-label">{t("properties.workspace.assets.title")}</p>
        <dl className="detail-grid">
          <div>
            <dt>{t("properties.form.propertyType")}</dt>
            <dd>{property.propertyType}</dd>
          </div>
          <div>
            <dt>{t("properties.form.bedrooms")}</dt>
            <dd>{property.bedrooms}</dd>
          </div>
          <div>
            <dt>{t("properties.form.bathrooms")}</dt>
            <dd>{property.bathrooms}</dd>
          </div>
          <div>
            <dt>{t("properties.form.livingSpaces")}</dt>
            <dd>{property.livingSpaces}</dd>
          </div>
          <div>
            <dt>{t("properties.form.parkingSpaces")}</dt>
            <dd>{property.parkingSpaces}</dd>
          </div>
          <div>
            <dt>{t("properties.form.hasPool")}</dt>
            <dd>{property.hasPool ? t("common.yes") : t("common.no")}</dd>
          </div>
          <div>
            <dt>{t("properties.form.hasGarden")}</dt>
            <dd>{property.hasGarden ? t("common.yes") : t("common.no")}</dd>
          </div>
          <div>
            <dt>{t("properties.photoCount")}</dt>
            <dd>{property.photoUrls.length}</dd>
          </div>
        </dl>
      </section>

      <section className="detail-panel" data-testid="property-workspace-documents" id="property-workspace-documents">
        <p className="panel-label">{t("properties.workspace.documents.title")}</p>
        <dl className="detail-grid">
          <div>
            <dt>{t("properties.workspace.documents.agreements")}</dt>
            <dd>{managementAgreements.length}</dd>
          </div>
          <div>
            <dt>{t("properties.photoCount")}</dt>
            <dd>{property.onboardingProfile?.photoGallery.length ?? property.photoUrls.length}</dd>
          </div>
          <div>
            <dt>{t("properties.form.houseRules")}</dt>
            <dd>{property.onboardingProfile?.houseRules.length ?? 0}</dd>
          </div>
          <div>
            <dt>{t("properties.onboardingProfile")}</dt>
            <dd>{property.onboardingProfile?.headline ?? t("common.notProvided")}</dd>
          </div>
        </dl>
      </section>

      <section className="detail-panel" data-testid="property-workspace-team" id="property-workspace-team">
        <div className="section-heading">
          <p className="panel-label">{t("properties.workspace.team.title")}</p>
          <span>{t("properties.workspace.team.count", { count: property.owners.length })}</span>
        </div>
        <div className="ownership-summary">
          {property.owners.map((owner) => (
            <div className="ownership-summary-row" key={owner.id}>
              <span>{owner.displayName}</span>
              <strong>{shareLabel(owner.shareBps)}</strong>
              {owner.isPrimary ? <small>{t("properties.ownership.primary")}</small> : null}
            </div>
          ))}
        </div>
      </section>

      <section className="detail-panel" data-testid="property-lifecycle-panel">
        <div className="section-heading">
          <p className="panel-label">{lifecycleLabels.title}</p>
          <span data-testid="property-lifecycle-current">
            {lifecycleLabels.current}: {lifecycleStatusLabels[property.status]}
          </span>
        </div>
        <p className="field-hint">{lifecycleLabels.requirements}</p>
        <ul className="config-rule-list" data-testid="property-lifecycle-requirements">
          {lifecycleRequirements.map((requirement) => (
            <li
              className="config-rule-row"
              data-testid={`property-lifecycle-requirement-${requirement.key}`}
              key={requirement.key}
            >
              <span>{lifecycleLabels.requirementLabels[requirement.key]}</span>
              <strong>{requirement.passed ? lifecycleLabels.passed : lifecycleLabels.blocked}</strong>
            </li>
          ))}
        </ul>
        <div className="config-rule-history" data-testid="property-lifecycle-history">
          <p className="field-hint">{lifecycleLabels.history}</p>
          {property.lifecycleEvents.length > 0 ? (
            <ul>
              {property.lifecycleEvents.map((event) => (
                <li key={event.id}>
                  {event.fromStatus ? lifecycleStatusLabels[event.fromStatus] : t("common.notProvided")} -{" "}
                  {lifecycleStatusLabels[event.toStatus]} - {event.reason ?? t("common.notProvided")} -{" "}
                  {event.occurredAt.toLocaleString()}
                </li>
              ))}
            </ul>
          ) : (
            <p className="field-hint">{lifecycleLabels.noHistory}</p>
          )}
        </div>
        {canEditOwnership ? (
          <PropertyLifecycleForm
            currentStatus={property.status}
            labels={lifecycleLabels}
            locale={appLocale}
            propertyId={property.id}
            transitions={lifecycleTransitions}
          />
        ) : null}
      </section>

      <section className="detail-panel" data-testid="property-booking-channels-panel">
        <div className="section-heading">
          <p className="panel-label">{t("properties.bookingChannels.title")}</p>
          <span>{t("properties.bookingChannels.count", { count: property.bookingChannels.length })}</span>
        </div>
        {property.bookingChannels.length > 0 ? (
          <div className="config-rule-list" data-testid="booking-channel-summary">
            {property.bookingChannels.map((channel) => (
              <article className="config-rule-row" data-testid="booking-channel-row" key={channel.id}>
                <div>
                  <strong>{channel.displayName}</strong>
                  <span>
                    {channel.sourceKey} - {t(`properties.bookingChannels.statusOptions.${channel.status}`)} -{" "}
                    {t(`properties.bookingChannels.syncModeOptions.${channel.syncMode}`)}
                  </span>
                </div>
                <dl className="detail-grid">
                  <div>
                    <dt>{t("properties.bookingChannels.externalListingId")}</dt>
                    <dd>{channel.externalListingId ?? t("common.notProvided")}</dd>
                  </div>
                  <div>
                    <dt>{t("properties.bookingChannels.importEnabled")}</dt>
                    <dd>{channel.importEnabled ? t("common.yes") : t("common.no")}</dd>
                  </div>
                  <div>
                    <dt>{t("properties.bookingChannels.exportEnabled")}</dt>
                    <dd>{channel.exportEnabled ? t("common.yes") : t("common.no")}</dd>
                  </div>
                  <div>
                    <dt>{t("properties.bookingChannels.maskedSyncEndpoint")}</dt>
                    <dd>{channel.maskedSyncEndpoint ?? t("common.notProvided")}</dd>
                  </div>
                  <div>
                    <dt>{t("properties.bookingChannels.lastSync")}</dt>
                    <dd>
                      {channel.lastSyncAt
                        ? `${channel.lastSyncAt.toLocaleString()} - ${channel.lastSyncStatus ?? t("common.notProvided")}`
                        : t("common.notProvided")}
                    </dd>
                  </div>
                  <div className="wide">
                    <dt>{t("properties.bookingChannels.listingUrl")}</dt>
                    <dd>
                      {channel.listingUrl ? (
                        <a href={channel.listingUrl} rel="noreferrer" target="_blank">
                          {channel.listingUrl}
                        </a>
                      ) : (
                        t("common.notProvided")
                      )}
                    </dd>
                  </div>
                </dl>
              </article>
            ))}
          </div>
        ) : (
          <p className="field-hint">{t("properties.bookingChannels.empty")}</p>
        )}
        {canEditProperty ? (
          <PropertyBookingChannelForm labels={bookingChannelLabels} locale={appLocale} propertyId={property.id} />
        ) : null}
      </section>

      <section className="detail-panel" data-testid="property-workspace-rules" id="property-workspace-rules">
        <p className="panel-label">{t("properties.agreement.title")}</p>
        {managementAgreements.length > 0 ? (
          <div className="config-rule-list" data-testid="management-agreement-summary">
            {managementAgreements.map((agreement) => {
              const commission = ruleValue(agreement, "finance.commission");
              const expense = ruleValue(agreement, "finance.expense_treatment");
              const payout = ruleValue(agreement, "finance.payout_schedule");
              const approval = ruleValue(agreement, "finance.approval_thresholds");
              const responsibilities = ruleValue(agreement, "agreement.responsibilities");
              const notice = ruleValue(agreement, "agreement.notice");
              const conditions = ruleValue(agreement, "agreement.special_conditions");

              return (
                <article className="config-rule-row" key={agreement.id} data-testid="management-agreement-row">
                  <div>
                    <strong>{agreement.reference}</strong>
                    <span>
                      {t(`properties.agreement.statusOptions.${agreement.status}`)} -{" "}
                      {agreement.effectiveFrom.toLocaleString()}
                    </span>
                  </div>
                  <dl className="detail-grid">
                    <div>
                      <dt>{t("properties.agreement.commissionRateBps")}</dt>
                      <dd>{bpsLabel(commission.rate_bps)}</dd>
                    </div>
                    <div>
                      <dt>{t("properties.agreement.commissionBasis")}</dt>
                      <dd>{textLabel(commission.basis, t("common.notProvided"))}</dd>
                    </div>
                    <div>
                      <dt>{t("properties.agreement.commissionAccrualEvent")}</dt>
                      <dd>{textLabel(commission.accrual_event, t("common.notProvided"))}</dd>
                    </div>
                    <div>
                      <dt>{t("properties.agreement.expenseDefaultTreatment")}</dt>
                      <dd>{textLabel(expense.default_treatment, t("common.notProvided"))}</dd>
                    </div>
                    <div>
                      <dt>{t("properties.agreement.approvalThresholdAmount")}</dt>
                      <dd>{approvalThresholdLabel(approval.thresholds, t("common.notProvided"))}</dd>
                    </div>
                    <div>
                      <dt>{t("properties.agreement.payoutCadence")}</dt>
                      <dd>{textLabel(payout.cadence, t("common.notProvided"))}</dd>
                    </div>
                    <div>
                      <dt>{t("properties.agreement.noticePeriodDays")}</dt>
                      <dd>{textLabel(notice.notice_period_days, t("common.notProvided"))}</dd>
                    </div>
                    <div className="wide">
                      <dt>{t("properties.agreement.ownerResponsibilities")}</dt>
                      <dd>{listLabel(responsibilities.owner, t("common.notProvided"))}</dd>
                    </div>
                    <div className="wide">
                      <dt>{t("properties.agreement.alvillasResponsibilities")}</dt>
                      <dd>{listLabel(responsibilities.alvillas, t("common.notProvided"))}</dd>
                    </div>
                    <div className="wide">
                      <dt>{t("properties.agreement.specialConditions")}</dt>
                      <dd>{listLabel(conditions.conditions, t("common.notProvided"))}</dd>
                    </div>
                  </dl>
                  <div className="config-rule-history" data-testid="management-agreement-history">
                    <p className="field-hint">
                      {agreementLabels.historyTitle} {t("properties.agreement.versionLabel", { version: latestRuleVersion(agreement) })}
                    </p>
                    <ul>
                      {agreement.rules.map((rule) => (
                        <li key={rule.id}>
                          {rule.key} {t("properties.agreement.versionLabel", { version: rule.version })} -{" "}
                          {rule.effectiveFrom.toLocaleString()} - {rule.reason}
                        </li>
                      ))}
                    </ul>
                  </div>
                  {canManageAgreements ? (
                    <ManagementAgreementForm
                      agreementId={agreement.id}
                      defaults={agreementFormDefaults(agreement)}
                      labels={agreementLabels}
                      locale={appLocale}
                      propertyId={property.id}
                    />
                  ) : null}
                </article>
              );
            })}
          </div>
        ) : (
          <p className="field-hint">{t("properties.agreement.empty")}</p>
        )}
        {canManageAgreements ? (
          <ManagementAgreementForm
            labels={{
              alvillasResponsibilities: t("properties.agreement.alvillasResponsibilities"),
              amendmentFormTitle: t("properties.agreement.amendmentFormTitle"),
              amendmentSaved: t("properties.agreement.amendmentSaved"),
              approvalRequires: t("properties.agreement.approvalRequires"),
              approvalStepOptions: {
                manager: t("properties.agreement.approvalStepOptions.manager"),
                owner: t("properties.agreement.approvalStepOptions.owner"),
                manager_owner: t("properties.agreement.approvalStepOptions.manager_owner"),
                finance: t("properties.agreement.approvalStepOptions.finance"),
                none: t("properties.agreement.approvalStepOptions.none")
              },
              approvalThresholdAmount: t("properties.agreement.approvalThresholdAmount"),
              approvalThresholdCurrency: t("properties.agreement.approvalThresholdCurrency"),
              approvalThresholdKey: t("properties.agreement.approvalThresholdKey"),
              commissionAccrualEvent: t("properties.agreement.commissionAccrualEvent"),
              commissionAccrualOptions: {
                ON_CONFIRMATION: t("properties.agreement.commissionAccrualOptions.ON_CONFIRMATION"),
                ON_CHECKIN: t("properties.agreement.commissionAccrualOptions.ON_CHECKIN"),
                ON_CHECKOUT: t("properties.agreement.commissionAccrualOptions.ON_CHECKOUT"),
                ON_RECEIPT: t("properties.agreement.commissionAccrualOptions.ON_RECEIPT")
              },
              commissionBasis: t("properties.agreement.commissionBasis"),
              commissionBasisOptions: {
                GROSS_ACCOMMODATION: t("properties.agreement.commissionBasisOptions.GROSS_ACCOMMODATION"),
                NET_OF_OTA_FEES: t("properties.agreement.commissionBasisOptions.NET_OF_OTA_FEES"),
                TOTAL_INCLUDING_SERVICES: t("properties.agreement.commissionBasisOptions.TOTAL_INCLUDING_SERVICES"),
                CUSTOM_FORMULA: t("properties.agreement.commissionBasisOptions.CUSTOM_FORMULA")
              },
              commissionRateBps: t("properties.agreement.commissionRateBps"),
              effectiveFrom: t("properties.agreement.effectiveFrom"),
              effectiveTo: t("properties.agreement.effectiveTo"),
              empty: t("properties.agreement.empty"),
              expenseDefaultTreatment: t("properties.agreement.expenseDefaultTreatment"),
              expenseTreatmentOptions: {
                OWNER_PAID: t("properties.agreement.expenseTreatmentOptions.OWNER_PAID"),
                ALVILLAS_PAID: t("properties.agreement.expenseTreatmentOptions.ALVILLAS_PAID"),
                INCLUDED_IN_COMMISSION: t("properties.agreement.expenseTreatmentOptions.INCLUDED_IN_COMMISSION"),
                GUEST_PAID: t("properties.agreement.expenseTreatmentOptions.GUEST_PAID"),
                SHARED: t("properties.agreement.expenseTreatmentOptions.SHARED"),
                REIMBURSABLE: t("properties.agreement.expenseTreatmentOptions.REIMBURSABLE"),
                DEDUCT_FROM_PAYOUT: t("properties.agreement.expenseTreatmentOptions.DEDUCT_FROM_PAYOUT"),
                CUSTOM: t("properties.agreement.expenseTreatmentOptions.CUSTOM")
              },
              forbidden: t("forms.forbidden"),
              formTitle: t("properties.agreement.formTitle"),
              generic: t("forms.generic"),
              historyTitle: t("properties.agreement.historyTitle"),
              notFound: t("forms.notFound"),
              noticePeriodDays: t("properties.agreement.noticePeriodDays"),
              ownerResponsibilities: t("properties.agreement.ownerResponsibilities"),
              payoutCadence: t("properties.agreement.payoutCadence"),
              payoutCadenceOptions: {
                AFTER_CHECKOUT: t("properties.agreement.payoutCadenceOptions.AFTER_CHECKOUT"),
                PER_BOOKING: t("properties.agreement.payoutCadenceOptions.PER_BOOKING"),
                WEEKLY: t("properties.agreement.payoutCadenceOptions.WEEKLY"),
                FIFTEEN_DAY: t("properties.agreement.payoutCadenceOptions.FIFTEEN_DAY"),
                MONTHLY: t("properties.agreement.payoutCadenceOptions.MONTHLY"),
                CUSTOM_CRON: t("properties.agreement.payoutCadenceOptions.CUSTOM_CRON"),
                OTA_SPLIT_EXPECTED_SETTLEMENT: t("properties.agreement.payoutCadenceOptions.OTA_SPLIT_EXPECTED_SETTLEMENT")
              },
              payoutHoldDays: t("properties.agreement.payoutHoldDays"),
              payoutHoldbackBps: t("properties.agreement.payoutHoldbackBps"),
              reason: t("properties.agreement.reason"),
              reference: t("properties.agreement.reference"),
              save: t("properties.agreement.save"),
              saveAmendment: t("properties.agreement.saveAmendment"),
              saved: t("properties.agreement.saved"),
              saving: t("common.saving"),
              specialConditions: t("properties.agreement.specialConditions"),
              status: t("properties.agreement.status"),
              statusOptions: {
                DRAFT: t("properties.agreement.statusOptions.DRAFT"),
                ACTIVE: t("properties.agreement.statusOptions.ACTIVE"),
                ENDED: t("properties.agreement.statusOptions.ENDED")
              },
              title: t("properties.agreement.title"),
              unauthorized: t("forms.unauthorized"),
              validation: t("forms.validation")
            }}
            locale={appLocale}
            propertyId={property.id}
          />
        ) : null}
      </section>

      <section className="detail-panel">
        <p className="panel-label">{t("properties.operating.title")}</p>
        {property.operatingProfile ? (
          <>
            <dl className="detail-grid" data-testid="property-operating-profile">
              <div>
                <dt>{t("properties.operating.cleaning")}</dt>
                <dd>
                  {enabledLabel(property.operatingProfile.cleaningEnabled, t("common.yes"), t("common.no"))} ·{" "}
                  {t(`properties.operating.cadenceOptions.${property.operatingProfile.cleaningFrequency}`)}
                </dd>
              </div>
              <div>
                <dt>{t("properties.operating.inspection")}</dt>
                <dd>
                  {enabledLabel(property.operatingProfile.inspectionEnabled, t("common.yes"), t("common.no"))} ·{" "}
                  {t(`properties.operating.cadenceOptions.${property.operatingProfile.inspectionFrequency}`)}
                </dd>
              </div>
              <div>
                <dt>{t("properties.operating.poolService")}</dt>
                <dd>
                  {enabledLabel(property.operatingProfile.poolServiceEnabled, t("common.yes"), t("common.no"))} ·{" "}
                  {t(`properties.operating.cadenceOptions.${property.operatingProfile.poolServiceFrequency}`)}
                </dd>
              </div>
              <div>
                <dt>{t("properties.operating.gardenService")}</dt>
                <dd>
                  {enabledLabel(property.operatingProfile.gardenServiceEnabled, t("common.yes"), t("common.no"))} ·{" "}
                  {t(`properties.operating.cadenceOptions.${property.operatingProfile.gardenServiceFrequency}`)}
                </dd>
              </div>
              <div>
                <dt>{t("properties.operating.laundry")}</dt>
                <dd>{enabledLabel(property.operatingProfile.laundryManaged, t("common.yes"), t("common.no"))}</dd>
              </div>
              <div>
                <dt>{t("properties.operating.linen")}</dt>
                <dd>{enabledLabel(property.operatingProfile.linenManaged, t("common.yes"), t("common.no"))}</dd>
              </div>
              <div>
                <dt>{t("properties.operating.maintenance")}</dt>
                <dd>
                  {enabledLabel(property.operatingProfile.maintenanceTrackingEnabled, t("common.yes"), t("common.no"))} ·{" "}
                  {t(`properties.operating.cadenceOptions.${property.operatingProfile.preventiveMaintenanceFrequency}`)}
                </dd>
              </div>
              <div>
                <dt>{t("properties.operating.midStayCleaning")}</dt>
                <dd>
                  {enabledLabel(property.operatingProfile.midStayCleaningEnabled, t("common.yes"), t("common.no"))}
                  {property.operatingProfile.midStayCleaningRuleKey
                    ? ` · ${property.operatingProfile.midStayCleaningRuleKey}`
                    : ""}
                </dd>
              </div>
              <div>
                <dt>{t("properties.operating.breakfast")}</dt>
                <dd>{enabledLabel(property.operatingProfile.breakfastAvailable, t("common.yes"), t("common.no"))}</dd>
              </div>
              <div>
                <dt>{t("properties.operating.chef")}</dt>
                <dd>{enabledLabel(property.operatingProfile.chefAvailable, t("common.yes"), t("common.no"))}</dd>
              </div>
              <div>
                <dt>{t("properties.operating.transfers")}</dt>
                <dd>{enabledLabel(property.operatingProfile.transfersAvailable, t("common.yes"), t("common.no"))}</dd>
              </div>
              <div>
                <dt>{t("properties.operating.groceries")}</dt>
                <dd>{enabledLabel(property.operatingProfile.groceriesAvailable, t("common.yes"), t("common.no"))}</dd>
              </div>
              <div>
                <dt>{t("properties.operating.wellness")}</dt>
                <dd>{enabledLabel(property.operatingProfile.wellnessAvailable, t("common.yes"), t("common.no"))}</dd>
              </div>
              <div className="wide">
                <dt>{t("properties.operating.otherServices")}</dt>
                <dd>
                  {property.operatingProfile.otherServices.length > 0
                    ? property.operatingProfile.otherServices.join(", ")
                    : t("common.notProvided")}
                </dd>
              </div>
              <div className="wide">
                <dt>{t("properties.operating.automationNotes")}</dt>
                <dd>{property.operatingProfile.automationNotes ?? t("common.notProvided")}</dd>
              </div>
            </dl>
            {canEditOwnership ? (
              <PropertyOperatingProfileForm
                labels={{
                  automationNotes: t("properties.operating.automationNotes"),
                  breakfast: t("properties.operating.breakfast"),
                  cadence: t("properties.operating.cadence"),
                  cadenceOptions: {
                    NONE: t("properties.operating.cadenceOptions.NONE"),
                    ON_DEMAND: t("properties.operating.cadenceOptions.ON_DEMAND"),
                    BETWEEN_STAYS: t("properties.operating.cadenceOptions.BETWEEN_STAYS"),
                    DAILY: t("properties.operating.cadenceOptions.DAILY"),
                    WEEKLY: t("properties.operating.cadenceOptions.WEEKLY"),
                    MONTHLY: t("properties.operating.cadenceOptions.MONTHLY"),
                    CHECKIN: t("properties.operating.cadenceOptions.CHECKIN"),
                    CHECKOUT: t("properties.operating.cadenceOptions.CHECKOUT"),
                    CUSTOM_RULE: t("properties.operating.cadenceOptions.CUSTOM_RULE")
                  },
                  chef: t("properties.operating.chef"),
                  cleaning: t("properties.operating.cleaning"),
                  formTitle: t("properties.operating.formTitle"),
                  gardenService: t("properties.operating.gardenService"),
                  groceries: t("properties.operating.groceries"),
                  inspection: t("properties.operating.inspection"),
                  laundry: t("properties.operating.laundry"),
                  linen: t("properties.operating.linen"),
                  maintenance: t("properties.operating.maintenance"),
                  midStayCleaning: t("properties.operating.midStayCleaning"),
                  midStayRuleKey: t("properties.operating.midStayRuleKey"),
                  otherServices: t("properties.operating.otherServices"),
                  poolService: t("properties.operating.poolService"),
                  preventiveMaintenance: t("properties.operating.preventiveMaintenance"),
                  save: t("properties.operating.save"),
                  saved: t("properties.operating.saved"),
                  saving: t("common.saving"),
                  transfers: t("properties.operating.transfers"),
                  validation: t("forms.validation"),
                  unauthorized: t("forms.unauthorized"),
                  forbidden: t("forms.forbidden"),
                  notFound: t("forms.notFound"),
                  generic: t("forms.generic"),
                  wellness: t("properties.operating.wellness")
                }}
                locale={appLocale}
                profile={property.operatingProfile}
                propertyId={property.id}
              />
            ) : null}
          </>
        ) : (
          <p className="field-hint">{t("properties.operating.empty")}</p>
        )}
      </section>

      <section className="detail-panel">
        <p className="panel-label">{t("properties.ownership.title")}</p>
        <div className="ownership-summary" data-testid="property-ownership-summary">
          {property.owners.map((owner) => (
            <div className="ownership-summary-row" key={owner.id}>
              <span>{owner.displayName}</span>
              <strong>{shareLabel(owner.shareBps)}</strong>
              {owner.isPrimary ? <small>{t("properties.ownership.primary")}</small> : null}
            </div>
          ))}
        </div>
        {canEditOwnership ? (
          <PropertyOwnershipForm
            labels={{
              addOwner: t("properties.ownership.addOwner"),
              reason: t("properties.lifecycle.reason"),
              owner: t("properties.ownership.owner"),
              ownershipSection: t("properties.ownership.formTitle"),
              primary: t("properties.ownership.primary"),
              removeOwner: t("properties.ownership.removeOwner"),
              saved: t("properties.ownership.saved"),
              saveOwnership: t("properties.ownership.save"),
              sharePercent: t("properties.ownership.sharePercent"),
              shareTotal: t("properties.ownership.shareTotal"),
              shareTotalInvalid: t("properties.ownership.shareTotalInvalid"),
              saving: t("common.saving"),
              validation: t("forms.validation"),
              unauthorized: t("forms.unauthorized"),
              forbidden: t("forms.forbidden"),
              notFound: t("forms.notFound"),
              generic: t("forms.generic")
            }}
            locale={appLocale}
            ownerOptions={ownerOptions.map((owner) => ({ id: owner.id, displayName: owner.displayName }))}
            propertyId={property.id}
            shares={property.owners}
          />
        ) : null}
      </section>

      <section className="detail-panel">
        <p className="panel-label">{t("properties.onboardingProfile")}</p>
        {property.onboardingProfile ? (
          <dl className="detail-grid" data-testid="property-onboarding-profile">
            <div>
              <dt>{t("properties.form.headline")}</dt>
              <dd>{property.onboardingProfile.headline ?? t("common.notProvided")}</dd>
            </div>
            <div>
              <dt>{t("properties.photoCount")}</dt>
              <dd>{property.onboardingProfile.photoGallery.length}</dd>
            </div>
            <div className="wide">
              <dt>{t("properties.form.description")}</dt>
              <dd>{property.onboardingProfile.description ?? t("common.notProvided")}</dd>
            </div>
            <div className="wide">
              <dt>{t("properties.form.publicDirections")}</dt>
              <dd>{property.onboardingProfile.publicDirections ?? t("common.notProvided")}</dd>
            </div>
            <div className="wide">
              <dt>{t("properties.form.internalAccessNotes")}</dt>
              <dd>{property.onboardingProfile.internalAccessNotes ?? t("common.notProvided")}</dd>
            </div>
            <div className="wide">
              <dt>{t("properties.form.houseRules")}</dt>
              <dd>
                {property.onboardingProfile.houseRules.length > 0
                  ? property.onboardingProfile.houseRules.join(", ")
                  : t("common.notProvided")}
              </dd>
            </div>
            <div className="wide">
              <dt>{t("properties.form.onboardingNotes")}</dt>
              <dd>{property.onboardingProfile.onboardingNotes ?? t("common.notProvided")}</dd>
            </div>
          </dl>
        ) : (
          <p className="field-hint">{t("properties.noOnboardingProfile")}</p>
        )}
        {canEditProperty ? (
          <PropertyOnboardingHeadlineForm
            headline={property.onboardingProfile?.headline ?? ""}
            labels={{
              headline: t("properties.form.headline"),
              reason: t("properties.lifecycle.reason"),
              save: t("properties.headlineSave"),
              saved: t("properties.headlineSaved"),
              saving: t("common.saving"),
              validation: t("forms.validation"),
              unauthorized: t("forms.unauthorized"),
              forbidden: t("forms.forbidden"),
              notFound: t("forms.notFound"),
              generic: t("forms.generic")
            }}
            locale={appLocale}
            propertyId={property.id}
          />
        ) : null}
        {canEditProperty ? (
          <PropertyHouseRulesForm
            houseRules={property.onboardingProfile?.houseRules ?? []}
            labels={{
              rules: t("properties.form.houseRules"),
              instructions: t("properties.houseRulesInstructions"),
              reason: t("properties.lifecycle.reason"),
              save: t("properties.houseRulesSave"),
              saved: t("properties.houseRulesSaved"),
              sourceChanged: t("properties.houseRulesChanged"),
              saving: t("common.saving"),
              validation: t("forms.validation"),
              unauthorized: t("forms.unauthorized"),
              forbidden: t("forms.forbidden"),
              notFound: t("forms.notFound"),
              generic: t("forms.generic")
            }}
            locale={appLocale}
            propertyId={property.id}
          />
        ) : null}
      </section>
    </AdminShell>
  );
}
