import { provisionIntegrationRole } from "./support/database-role";
import {financialRuleSourceChecks} from "@/platform/config/financial-rule-authority";
import { connectReservationFeed, syncReservationFeed, syncPreviewFeedOccurrence, importReservationCsv, changeReservation, getReservationDetail, getReservationWorkspace, reviewMissingFeedEntry, createCalendarBlock, releaseCalendarBlock, mergeReservationGuests, scheduleReservationSyncs } from "@/modules/reservations/application/reservation-management-service";
import type { FeedTransport } from "@/modules/reservations/infrastructure/ical-transport";
import { AuditAuthorizationError, AuditExportRateLimitError, listAuditHistory, exportAuditHistoryCsv } from "@/modules/audit/application/audit-service";
import { auditExportRateLimitKey } from "@/platform/rate-limit/export-policy";
import { offboardTeamMember } from "@/modules/identity/application/team-service";
import type { EmailProvider } from "@/platform/providers";
import { EmailRequestError } from "@/platform/providers/real";
import { deliveryPage, deliveryLogs, retryDelivery, recordDeliveryReceipt } from "@/platform/notifications/delivery-service";
import { deliverEmail } from "@/platform/notifications/email-delivery-service";
import { recipientKey } from "@/platform/notifications/email-delivery";
import { DeliveryRepository } from "@/platform/notifications/delivery-repository";
import { digestEventType } from "@/platform/notifications/digest";
import { savePropertyTemplate, changePropertyTemplate, propertyTemplateState, templateCatalog, templateVersionHistory, TemplateAccessError, TemplateConflictError, TemplateNotFoundError } from "@/modules/core/application/property-template-service";
import { ownerInputSchema, propertyInputSchema } from "@/modules/core/domain/owner-property";
import { type TemplateKind } from "@/modules/core/domain/property-template";
import { scheduleDigests, deliverDigest, digestSettings, recordDigestReceipt } from "@/platform/notifications/digest-service";
import { saveDigestPreferences } from "@/platform/notifications/notification-service";
import { updateAccountEmail } from "@/modules/identity/application/identity-service";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { PrismaClient,type Prisma } from "@prisma/client";
import Decimal from "decimal.js";
import type { Session } from "next-auth";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { IntegrationAuthenticator } from "./support/authenticator";
import { beginPasskeyRegistration, finishPasskeyRegistration, startTotpEnrollment, confirmTotpEnrollment, beginPasskeyAuthentication, verifyPasskeyAuthentication } from "@/modules/identity/application/identity-service";
import { authenticatePassword, authenticateMfaChallenge, beginVerifiedPasskeyLogin, endSignedInSession, validateAuthSession } from "@/platform/auth/identity-auth";
import { identityActorContextFromSession } from "@/modules/identity/application/identity-access";
import { financeActorContextFromSession } from "@/modules/finance/application/finance-access";
import { FinanceRepository } from "@/modules/finance/infrastructure/finance-repository";
import { ReservationConflictError } from "@/modules/reservations/application/reservation-service";
import { totpCode } from "@/platform/auth/totp";
import { ResendEmailProvider, type HttpTransport } from "@/platform/providers/real";
import { createInngestOutboxHandlers } from "@/platform/events/inngest";
import { dispatchOutboxBatch } from "@/platform/events/outbox-dispatcher";
import { createInngestOutboxHandler, type InngestTransport } from "@/platform/events/inngest";
import { dispatchRequestOrganization } from "@/platform/events/inngest-functions";
import { OutboxRepository } from "@/platform/events/outbox-repository";
import {
  IdentityAuthorizationError,
  authContextForAccount
} from "@/modules/identity/application/identity-access";
import { coreActorContextFromSession, agreementActorContextFromSession, type CoreActorContext } from "@/modules/core/application/core-access";
import {
  CoreAuthorizationError,
  CoreValidationError,
  createManagementAgreement,
  amendManagementAgreement,
  createOwner,
  createProperty,
  getOwner,
  getProperty,
  listPropertyManagementAgreements,
  listProperties,
  transitionPropertyLifecycle,
  updatePropertyOperatingProfile,
  updatePropertyOwnership,
  upsertPropertyBookingChannel
} from "@/modules/core/application/core-service";
import {
  assignRoleToAccount,
  activateInvitation,
  createCustomRole,
  createInvitation,
  createPersonProfile,
  deactivateAccount,
  ensureStandardIdentitySetup,
  IdentityConflictError,
  issueRecoveryCode,
  listIdentityDashboard,
  resetAccountPin,
  recoverPassword,
  revokeCredential,
  revokeDevice,
  updatePersonProfile,
  updateCustomRole
} from "@/modules/identity/application/identity-service";
import { ownerPortalActorContextFromSession } from "@/modules/owner-portal/application/owner-portal-access";
import {
  getOwnerStatement,
  listOwnerPortalProperties,
  OwnerPortalAuthorizationError
} from "@/modules/owner-portal/application/owner-portal-service";
import {
  ReservationRevenueAuthorizationError,
  ReservationRevenueConflictError,
  ReservationRevenueNotFoundError,
  recordReservationAccommodationRevenue,
  reverseReservationAccommodationRevenue
} from "@/modules/finance/application/reservation-revenue-service";
import {
  AirbnbSettlementAuthorizationError,
  AirbnbSettlementConflictError,
  AirbnbSettlementNotFoundError,
  importAirbnbSettlementCsv,
  listAirbnbSettlementVariances,
  reverseAirbnbSettlement
} from "@/modules/finance/application/airbnb-settlement-service";
import { configActorContextFromSession, type ConfigActorContext } from "@/modules/config/application/config-access";
import {
  ConfigAuthorizationError,
  ConfigValidationError,
  activateConfigRuleVersion,
  createConfigRuleVersion,
  getConfigAdminModel,
  retireConfigRuleVersion
} from "@/modules/config/application/config-service";
import {
  FinanceConfigAuthorizationError,
  evaluateExpensePolicy,
  planOwnerPayout
} from "@/modules/finance/application/finance-config-service";
import type { OrganizationActorContext } from "@/modules/organization/application/organization-access";
import { OrganizationAuthorizationError } from "@/modules/organization/application/organization-access";
import {
  GeographyAuthorizationError,
  GeographyConflictError,
  archiveCity,
  archiveRegion,
  createCity,
  createRegion,
  listGeography
} from "@/modules/organization/application/geography-service";
import {
  OrganizationCurrencyLockedError,
  getOrganizationSettings,
  updateOrganizationSettings
} from "@/modules/organization/application/organization-service";
import type { ReservationActorContext } from "@/modules/reservations/application/reservation-access";
import {
  ReservationNotFoundError,
  completeAssignedFieldTask,
  createManualReservation,
  listAssignedFieldTasks,
  listOperationTasks
} from "@/modules/reservations/application/reservation-service";
import { pushSyncOps } from "@/modules/reservations/application/sync-service";
import { requiredAuditEventCoverage } from "@/platform/audit/audit-event-catalog";
import { REDACTED_AUDIT_VALUE, writeAuditEvent } from "@/platform/audit/audit-writer";
import { authorize, permissionKey, type AuthContext, type DataClass } from "@/platform/authz/authorize";
import { hashCredentialSecret, hashPassword, verifyPassword } from "@/platform/auth/password";
import { present, maskedValue, type FieldPolicy, type PresentationContext } from "@/platform/authz/present";
import { coHostSpecScenarios, simulateAccess } from "@/platform/authz/simulator";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { resolveFeatureFlag } from "@/platform/config/feature-flags";
import { withTenant, type TenantTransactionRunner } from "@/platform/db/tenant";
import { bootstrapFirstAdmin, bootstrapOrganizationId } from "../../prisma/bootstrap-admin";
import { PinSecurityRepository } from "@/modules/identity/infrastructure/pin-security-repository";
import { pinLockoutConfigKey, pinLockoutState } from "@/modules/identity/domain/pin-lockout";
import { getNotificationPage, openNotification, readNotification, NotificationAccessError, deliverNotificationEvent, publishNotification } from "@/platform/notifications/notification-service";
import { ownNotificationContext } from "@/platform/notifications/notification";
import { updateOwnPreferredLocale } from "@/modules/identity/application/identity-service";
import { revokeSession } from "@/modules/identity/application/identity-service";
import { getNotificationPreferences, saveNotificationPreferences } from "@/platform/notifications/notification-service";
import { defaultNotificationPreferences } from "@/platform/notifications/notification-preferences";
import { NotificationRepository } from "@/platform/notifications/notification-repository";
import { getNotificationRouting, saveNotificationRouting } from "@/platform/notifications/notification-service";
import { notificationRoutingKey, type NotificationRouting } from "@/platform/notifications/notification-routing";
import { requestApproval, decideApproval, getApproval } from "@/platform/approvals/approval-service";
import { ApprovalAccessError, ApprovalConflictError } from "@/platform/approvals/approval";
import { notificationChannelEventType } from "@/platform/notifications/notification-channel-service";
import webpush from "web-push";
import { deliverPushChannel } from "@/platform/notifications/push-delivery-service";
import { pushSettings, savePushSubscription, revokePushSubscription, pushRecord } from "@/platform/notifications/push-service";
import { WebPushNotificationChannel } from "@/platform/providers/web-push";
import { prepareWhatsapp, saveWhatsappGuestContact, whatsappPage, whatsappOptions, WhatsappPhoneError } from "@/platform/notifications/whatsapp-service";

let prisma: PrismaClient;
let adminPrisma: PrismaClient | undefined;
let containerName: string;
let ownsContainer = false;
let notificationTestDatabaseUrl: string;

function runNpx(args: string[], env: NodeJS.ProcessEnv): void {
  const command = process.platform === "win32" ? "cmd.exe" : "npx";
  const commandArgs = process.platform === "win32" ? ["/d", "/s", "/c", "npx.cmd", ...args] : args;

  execFileSync(command, commandArgs, {
    env,
    stdio: "inherit"
  });
}

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8" }).trim();
}

function waitForPostgres(name: string): void {
  const deadline = Date.now() + 90000;

  while (Date.now() < deadline) {
    try {
      execFileSync("docker", ["exec", name, "pg_isready", "-U", "postgres", "-d", "alvillas_os"], {
        stdio: "ignore"
      });
      return;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
  }

  throw new Error("PostgreSQL test container did not become ready");
}

function publishedPort(name: string): string {
  const output = docker(["port", name, "5432/tcp"]);
  const firstLine = output.split(/\r?\n/u)[0];
  const port = firstLine?.split(":").at(-1);

  if (!port) {
    throw new Error(`Could not read published PostgreSQL port from: ${output}`);
  }

  return port;
}

function migrationNames(): string[] {
  return readdirSync("prisma/migrations", { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function appRoleUrl(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  url.username = "alvillas_app_test";
  url.password = "alvillas_app_test";
  return url.toString();
}

const integrationActorId = "018f0a0b-0000-7000-9000-000000000701";
const integrationPersonId = "018f0a0b-0000-7000-9000-000000000702";

function actorForOrganization(
  organizationId: string,
  permissions = new Set([
    permissionKey("reservation", "view"),
    permissionKey("guest", "create"),
    permissionKey("guest", "view"),
    permissionKey("reservation", "create"),
    permissionKey("task", "view"),
    permissionKey("task", "create"),
    permissionKey("task", "assign"),
    permissionKey("task", "edit")
  ])
): ReservationActorContext {
  const authContext: AuthContext = {
    organizationId,
    permissions,
    scopes: [{ organizationId }]
  };

  return {
    organizationId,
    actorId: integrationActorId,
    personId: integrationPersonId,
    authContext
  };
}

async function activeReservationActor(organizationId: string, permissions?: Set<string>): Promise<ReservationActorContext> {
  const identity = await withTenant(prisma, organizationId, async tx => {
    const person = await tx.person.create({ data: { organizationId, displayName: "Reservation integration operator" } });
    const account = await tx.userAccount.create({ data: { organizationId, personId: person.id, status: "ACTIVE" } });
    return { person, account };
  });
  await ensureStandardIdentitySetup(organizationId, { db: prisma });
  await withTenant(prisma, organizationId, async tx => {
    const role=await tx.role.create({data:{organizationId,key:"reservation-integration-operator",name:"Reservation integration operator"}});
    for(const key of actorForOrganization(organizationId,permissions).authContext.permissions){
      const permission=await tx.permission.findFirstOrThrow({where:{organizationId,key}});
      await tx.rolePermission.create({data:{organizationId,roleId:role.id,permissionId:permission.id}});
    }
    await tx.roleAssignment.create({data:{organizationId,personId:identity.person.id,userAccountId:identity.account.id,roleId:role.id,scopeType:"organization",validFrom:new Date("2020-01-01")}});
    const fieldRole=await tx.role.findFirstOrThrow({where:{organizationId,key:"field_staff"}});
    await tx.roleAssignment.create({data:{organizationId,personId:identity.person.id,userAccountId:identity.account.id,roleId:fieldRole.id,scopeType:"organization",validFrom:new Date("2020-01-01")}});
  });
  const ctx = actorForOrganization(organizationId, permissions);
  return { ...ctx, actorId: identity.account.id, personId: identity.person.id,
    authContext: { ...ctx.authContext, userAccountId: identity.account.id, personId: identity.person.id } };
}

async function assertFinancialRevocationWhileWaiting(ctx: ReservationActorContext, reservationId: string,
  command: () => Promise<unknown>, errorType: new (message?: string) => Error, lock: "source" | "period" = "source") {
  const grants = await withTenant(prisma, ctx.organizationId, tx => tx.roleAssignment.findMany({
    where: { organizationId: ctx.organizationId, userAccountId: ctx.actorId }, select: { id: true, validTo: true } }));
  const before = await withTenant(prisma, ctx.organizationId, tx => tx.financialTransaction.count());
  let release!: () => void, acquired!: (pid: number) => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<number>(resolve => { acquired = resolve; });
  const holder = withTenant(prisma, ctx.organizationId, async tx => {
    if (lock === "period") await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${ctx.organizationId + ":accounting-period"},0))::text`;
    else await new FinanceRepository(tx, ctx.organizationId).lockReservationFinancialCorrection(reservationId);
    const [connection] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    acquired(connection.pid); await gate;
  });
  const holderPid = await ready;
  const pending = command().then(value => ({ value }), error => ({ error: error as unknown }));
  try {
    await expect.poll(() => withTenant(prisma, ctx.organizationId, async tx => {
      const [row] = await tx.$queryRaw<Array<{ waiting: boolean }>>`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND ${holderPid}::int=ANY(pg_blocking_pids(pid))) AS waiting`;
      return row.waiting;
    })).toBe(true);
    await withTenant(prisma, ctx.organizationId, tx => tx.roleAssignment.updateMany({
      where: { id: { in: grants.map(row => row.id) } }, data: { validTo: new Date("2025-01-01") } }));
    release(); await holder;
    const outcome = await pending;
    expect("error" in outcome ? outcome.error : null).toBeInstanceOf(errorType);
    expect(await withTenant(prisma, ctx.organizationId, tx => tx.financialTransaction.count())).toBe(before);
  } finally {
    release(); await holder; await pending;
    await withTenant(prisma, ctx.organizationId, async tx => {
      for (const grant of grants) await tx.roleAssignment.update({ where: { id: grant.id }, data: { validTo: grant.validTo } });
    });
  }
}

function sessionForOwnerPortal(input: {
  organizationId: string;
  userAccountId: string;
  personId: string;
  email: string;
}): Session {
  return {
    user: {
      id: input.userAccountId,
      personId: input.personId,
      organizationId: input.organizationId,
      preferredLocale: "en",
      sessionId: "integration-session",
      sessionRevoked: false,
      securitySetupRequired: false,
      email: input.email,
      name: input.email
    },
    expires: new Date("2099-01-01T00:00:00.000Z").toISOString()
  };
}

function signedLedgerAmount(row: { side: string; amount: string }): Decimal {
  const amount = new Decimal(row.amount);
  return row.side === "CREDIT" ? amount : amount.negated();
}

async function configureAppRole(databaseUrl: string): Promise<string> {
  adminPrisma = new PrismaClient<Prisma.PrismaClientOptions>({
    datasources: { db: { url: databaseUrl } }
  });

  await provisionIntegrationRole(adminPrisma, "alvillas_app_test");

  return appRoleUrl(databaseUrl);
}

describe("PostgreSQL baseline", () => {
  it.each([false, true])("concurrent native property creation shares first geography with region %s", async regional => {
    const organization = await prisma.organization.create({ data: { name: `Concurrent geography ${randomUUID()}` } });
    const identity = await withTenant(prisma, organization.id, async tx => {
      const person = await tx.person.create({ data: { organizationId: organization.id, displayName: "Concurrent geography operator" } });
      const account = await tx.userAccount.create({ data: { organizationId: organization.id, personId: person.id } });
      return { person, account };
    });
    const ctx = { ...actorForOrganization(organization.id, new Set(["owner:create", "owner:view", "property:create", "property:view"])), actorId: identity.account.id, personId: identity.person.id };
    const deps = { db: prisma as TenantTransactionRunner, requestId: randomUUID() };
    const owner = await createOwner(ctx, ownerInputSchema.parse({ displayName: "Concurrent geography owner" }), deps);
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, index) => createProperty(ctx, propertyInputSchema.parse({
      ownerId: owner.id, name: `Concurrent villa ${index}`, addressLine1: "Concurrent road", city: index % 2 ? "NEW CITY" : "New city",
      region: regional ? index % 2 ? "NEW REGION" : "New region" : undefined, countryCode: "MA", timezone: "Africa/Casablanca",
      propertyType: "VILLA", bedrooms: 2, bathrooms: 2, maxGuests: 4
    }), deps)));
    expect(results.filter(result => result.status === "rejected").map(result => (result.reason as { code?: string }).code)).toEqual([]);
    await withTenant(prisma, organization.id, async tx => {
      const properties = await tx.property.findMany({ where: { organizationId: organization.id } });
      expect(properties).toHaveLength(8); expect(new Set(properties.map(property => property.cityId)).size).toBe(1);
      expect(await tx.city.count({ where: { organizationId: organization.id } })).toBe(1);
      expect(await tx.region.count({ where: { organizationId: organization.id } })).toBe(regional ? 1 : 0);
      expect(await tx.auditLog.count({ where: { organizationId: organization.id, action: "property.create" } })).toBe(8);
      expect(await tx.city.count({ where: { organizationId: { not: organization.id } } })).toBe(0);
    });
  });

  async function templateFixture() {
    const organization = await prisma.organization.create({ data: { name: `Template ${randomUUID()}` } });
    const permissions = new Set(["config_rule:view", "config_rule:create", "config_rule:configure", "property:view", "property:edit", "property:create", "owner:create", "owner:view", "financial_transaction:view", "reservation:view", "reservation:create", "guest:create", "guest:view", "task:view", "task:create", "task:edit"]);
    await ensureStandardIdentitySetup(organization.id, { db: prisma });
    const identity = await withTenant(prisma, organization.id, async tx => {
      const person = await tx.person.create({ data: { organizationId: organization.id, displayName: "Template administrator" } });
      const account = await tx.userAccount.create({ data: { organizationId: organization.id, personId: person.id } });
      const nativePermissions = await tx.permission.findMany({ where: { organizationId: organization.id, key: { in: [...permissions] } } });
      expect(nativePermissions).toHaveLength(permissions.size);
      const role = await tx.role.create({ data: { organizationId: organization.id, key: "actual_template_administrator", name: "Actual template fixture grants",
        rolePermissions: { create: nativePermissions.map(permission => ({ organizationId: organization.id, permissionId: permission.id })) } } });
      await tx.roleAssignment.create({ data: { organizationId: organization.id, userAccountId: account.id, personId: person.id, roleId: role.id,
        scopeType: "organization", validFrom: new Date("2020-01-01") } });
      return { person, account };
    });
    const baseActor = actorForOrganization(organization.id, permissions);
    const ctx = { ...baseActor, actorId: identity.account.id, personId: identity.person.id,
      authContext: { ...baseActor.authContext, userAccountId: identity.account.id, personId: identity.person.id } }, deps = { db: prisma as TenantTransactionRunner, requestId: randomUUID() };
    const owner = await createOwner(ctx, ownerInputSchema.parse({ displayName: "Template owner" }), deps);
    const property = await createProperty(ctx, propertyInputSchema.parse({ ownerId: owner.id, name: "Villa 405", addressLine1: "Route de Fès", city: "Marrakech", propertyType: "Villa", bedrooms: 4, bathrooms: 3, maxGuests: 8, amenities: ["Wi-Fi"], photoUrls: ["https://example.test/villa.jpg"] }), deps);
    const second = await createProperty(ctx, propertyInputSchema.parse({ ownerId: owner.id, name: "Sultan's House", addressLine1: "Medina", city: "Marrakech", propertyType: "Riad", bedrooms: 3, bathrooms: 2, maxGuests: 6 }), deps);
    const save = (kind: TemplateKind, values: unknown, key = kind.toLowerCase(), expectedVersion = 0, propertyId: string | null = null, status = "ACTIVE") => savePropertyTemplate(ctx, { key, kind, values, propertyId, expectedVersion, status, name: { en: `Standard ${kind}`, fr: `Standard ${kind}` }, reason: "Reusable property configuration" }, deps);
    const apply = (id: string, revision = 0, propertyId = property.id) => changePropertyTemplate(ctx, { action: "APPLY", propertyId, templateVersionId: id, expectedRevision: revision, operationId: randomUUID(), reason: "Apply reviewed property template" }, deps);
    return { organization, ctx, deps, property, second, save, apply };
  }
  it("pins property templates, preserves overrides on upgrade and resets selected fields without changing unrelated property data", async () => {
    const f = await templateFixture();
    const v1 = await f.save("PROPERTY", { property: { bedrooms: 5, bathrooms: 4 }, operating: { chefAvailable: true } });
    const original = await getProperty(f.ctx, f.property.id, f.deps);
    const applied = await f.apply(v1.id);
    expect(applied.revision).toBe(1);
    await withTenant(prisma, f.organization.id, async tx => expect((await tx.auditLog.findFirstOrThrow({ where: { resourceId: applied.id, action: "property_template.apply" } })).before).toMatchObject({ revision: 0, values: { "/property/bedrooms": 4 } }));
    const override = await changePropertyTemplate(f.ctx, { action: "OVERRIDE", propertyId: f.property.id, kind: "PROPERTY", values: { "/property/bedrooms": 6 }, expectedRevision: 1, operationId: randomUUID(), reason: "Six bedrooms for this property" }, f.deps);
    expect(override.overrides).toEqual({ "/property/bedrooms": 6 });
    const v2 = await f.save("PROPERTY", { property: { bedrooms: 7, bathrooms: 5 }, operating: { chefAvailable: false } }, "property", 1);
    expect((await getProperty(f.ctx, f.property.id, f.deps)).bathrooms).toBe(4);
    await f.apply(v2.id, 2);
    const upgraded = await getProperty(f.ctx, f.property.id, f.deps);
    expect(upgraded).toMatchObject({ bedrooms: 6, bathrooms: 5, name: original.name, photoUrls: original.photoUrls, amenities: original.amenities, owners: original.owners });
    await withTenant(prisma, f.organization.id, async tx => expect((await tx.property.findFirstOrThrow({ where: { id: f.property.id } })).addressLine1).toBe("Route de Fès"));
    expect(upgraded.operatingProfile?.chefAvailable).toBe(false);
    await changePropertyTemplate(f.ctx, { action: "RESET", propertyId: f.property.id, kind: "PROPERTY", paths: ["/property/bedrooms"], expectedRevision: 3, operationId: randomUUID(), reason: "Restore selected inherited bedrooms" }, f.deps);
    expect(await getProperty(f.ctx, f.property.id, f.deps)).toMatchObject({ bedrooms: 7, bathrooms: 5, name: "Villa 405" });
    expect((await getProperty(f.ctx, f.second.id, f.deps)).bedrooms).toBe(3);
    const state = await propertyTemplateState(f.ctx, f.property.id, "PROPERTY", 1, f.deps);
    expect(state.history).toHaveLength(4); expect(state.history.at(-1)?.snapshot).toMatchObject({ property: { bedrooms: 5, bathrooms: 4 } });
    expect((await templateVersionHistory(f.ctx, v1.id, 1, null, f.deps)).versions).toHaveLength(2);
    await withTenant(prisma, f.organization.id, async tx => { expect(await tx.auditLog.count({ where: { action: { startsWith: "property_template." } } })).toBe(6); expect(await tx.financialTransaction.count()).toBe(0); });
  });
  it("applies inventory, service, workflow and checklist templates through configuration and preserves historical task instances", async () => {
    const f = await templateFixture();
    await withTenant(prisma, f.organization.id, tx => new ConfigRuleRepository(tx, f.organization.id).createVersion({ key: "inventory.minimums", scopeType: "property", scopeId: f.property.id, value: { minimums: [{ item: "soap", quantity: 3 }] }, effectiveFrom: new Date(0), reason: "Retain existing inventory setting" }));
    const inventory = await f.save("INVENTORY", { rules: { "inventory.minimums": { minimums: [{ item: "towels", quantity: 8, name: { en: "Towels", fr: "Serviettes" }, unit: "piece", category: "LINEN" }] } } });
    await f.apply(inventory.id);
    await changePropertyTemplate(f.ctx, { action: "OVERRIDE", kind: "INVENTORY", propertyId: f.property.id, values: { "/rules/inventory.minimums/minimums/@item:towels/quantity": 12 }, expectedRevision: 1, operationId: randomUUID(), reason: "Extra linen for this property" }, f.deps);
    await changePropertyTemplate(f.ctx, { action: "RESET", kind: "INVENTORY", propertyId: f.property.id, paths: ["/rules/inventory.minimums/minimums/@item:towels/quantity"], expectedRevision: 2, operationId: randomUUID(), reason: "Restore the standard minimum" }, f.deps);
    const service = await f.save("SERVICE_CATALOG", { rules: { "services.pricing": { services: [{ key: "chef", name: { en: "Chef", fr: "Chef" }, pricing_model: "FIXED", amount: "800.00", currency: "MAD", available: true }] } } });
    await f.apply(service.id);
    const checklistValues = (label: string) => ({ rules: { "ops.checklists": { checklists: [{ key: "turnover", name: { en: "Turnover", fr: "Rotation" }, items: [{ key: "linen", label: { en: label, fr: label } }] }] } } });
    const checklist = await f.save("CHECKLIST", checklistValues("Inspect linen")); await f.apply(checklist.id);
    const workflow = await f.save("WORKFLOW", { rules: { "ops.reservation_task_templates": { tasks: [{ key: "turnover", type: "CHECKOUT_CLEANING", title: { en: "Turnover", fr: "Rotation" }, due: "CHECK_OUT", checklistTemplateKey: "turnover" }] } } });
    await f.apply(workflow.id);
    const reservation = await createManualReservation(f.ctx, { propertyId: f.property.id, guestName: "Template guest", source: "DIRECT", checkIn: "2027-01-01", checkOut: "2027-01-03", adultCount: 2, childCount: 0, idempotencyKey: randomUUID() }, f.deps);
    const before = await withTenant(prisma, f.organization.id, tx => tx.operationTaskChecklistItem.findMany({ where: { taskId: reservation.tasks[0].id } }));
    expect(before[0].labelTranslations).toEqual({ en: "Inspect linen", fr: "Inspect linen" });
    const v2 = await f.save("CHECKLIST", checklistValues("Replace linen"), "checklist", 1); await f.apply(v2.id, 1);
    const next = await createManualReservation(f.ctx, { propertyId: f.property.id, guestName: "Later template guest", source: "DIRECT", checkIn: "2027-02-01", checkOut: "2027-02-03", adultCount: 2, childCount: 0, idempotencyKey: randomUUID() }, f.deps);
    await withTenant(prisma, f.organization.id, async tx => {
      expect(await tx.operationTaskChecklistItem.findMany({ where: { taskId: reservation.tasks[0].id } })).toEqual(before);
      expect((await tx.operationTaskChecklistItem.findFirstOrThrow({ where: { taskId: next.tasks[0].id } })).labelTranslations).toEqual({ en: "Replace linen", fr: "Replace linen" });
      const snapshots = await tx.reservationConfigSnapshot.findMany({ where: { reservationId: reservation.reservation.id } });
      expect(snapshots.map(s => s.key).sort()).toEqual(["ops.checklists", "ops.reservation_task_templates"]);
      expect(snapshots.find(s => s.key === "ops.checklists")?.version).toBe(1);
      const rule = await new ConfigRuleRepository(tx, f.organization.id).resolve({ key: "inventory.minimums", scopes: [{ scopeType: "property", scopeId: f.property.id }] });
      expect(rule?.value).toMatchObject({ minimums: [{ item: "soap", quantity: 3 }, { item: "towels", quantity: 8 }] });
      const written = await tx.configRule.findMany({ where: { organizationId: f.organization.id, scopeId: f.property.id, createdBy: f.ctx.actorId }, select: { id: true } });
      expect(written.length).toBeGreaterThan(0);
      expect(await tx.auditLog.count({ where: { action: "config_rule.version.created", resourceId: { in: written.map(r => r.id) } } })).toBe(written.length);
    });
  });
  it("denies wrong tenant, wrong property scope and financial access independently; database history is immutable", async () => {
    const f = await templateFixture(), other = await templateFixture();
    const v = await f.save("PROPERTY", { property: { bedrooms: 5 } }, "scoped", 0, f.property.id);
    await expect(f.apply(v.id, 0, f.second.id)).rejects.toBeInstanceOf(TemplateAccessError);
    await expect(other.apply(v.id)).rejects.toBeInstanceOf(TemplateNotFoundError);
    const scoped = { ...f.ctx, authContext: { ...f.ctx.authContext, scopes: [{ organizationId: f.organization.id, scopeType: "property" as const, scopeId: f.second.id }] } };
    await expect(propertyTemplateState(scoped, f.property.id, "PROPERTY", 1, f.deps)).rejects.toBeInstanceOf(TemplateAccessError);
    const denied = { ...f.ctx, authContext: { ...f.ctx.authContext, permissions: new Set<string>() } };
    await expect(templateCatalog(denied, {}, f.deps)).rejects.toBeInstanceOf(TemplateAccessError);
    const operational = { ...f.ctx, authContext: { ...f.ctx.authContext, permissions: new Set([...f.ctx.authContext.permissions].filter(p => p !== "financial_transaction:view")) } };
    await expect(propertyTemplateState(operational, f.property.id, "SERVICE_CATALOG", 1, f.deps)).rejects.toBeInstanceOf(TemplateAccessError);
    await f.apply(v.id);
    for (const table of ["property_template_version", "property_template_revision"]) {
      await expect(withTenant(prisma, f.organization.id, tx => tx.$executeRawUnsafe(`UPDATE ${table} SET reason = 'Rewrite history' WHERE organization_id = '${f.organization.id}'`))).rejects.toThrow(/append-only/u);
      await expect(withTenant(prisma, f.organization.id, tx => tx.$executeRawUnsafe(`DELETE FROM ${table} WHERE organization_id = '${f.organization.id}'`))).rejects.toThrow(/append-only/u);
    }
    await withTenant(prisma, other.organization.id, async tx => { expect(await tx.propertyTemplateVersion.findMany({ where: { id: v.id } })).toEqual([]); expect(await tx.propertyTemplateRevision.count({ where: { propertyId: f.property.id } })).toBe(0); });
    const archived = await f.save("PROPERTY", { property: { bedrooms: 5 } }, "scoped", 1, f.property.id, "ARCHIVED");
    await expect(f.apply(v.id, 1)).rejects.toBeInstanceOf(TemplateConflictError);
    expect((await templateVersionHistory(f.ctx, archived.id, 1, null, f.deps)).versions).toHaveLength(2);
    await changePropertyTemplate(f.ctx, { action: "RESET", kind: "PROPERTY", propertyId: f.property.id, paths: ["/property/bedrooms"], expectedRevision: 1, operationId: randomUUID(), reason: "Reset a pinned archived family" }, f.deps);
  });
  it("serializes template versions and property revisions, rejects stale writes, rolls back invalid overrides and replays idempotently", async () => {
    const f = await templateFixture();
    const saves = await Promise.allSettled([f.save("PROPERTY", { property: { bedrooms: 5 } }), f.save("PROPERTY", { property: { bedrooms: 6 } })]);
    expect(saves.filter(s => s.status === "fulfilled")).toHaveLength(1);
    const v = saves.find(s => s.status === "fulfilled"); if (!v || v.status !== "fulfilled") throw new Error("Expected a serialized template version");
    const command = { action: "APPLY", propertyId: f.property.id, templateVersionId: v.value.id, expectedRevision: 0, operationId: randomUUID(), reason: "Idempotent application command" };
    const first = await changePropertyTemplate(f.ctx, command, f.deps); expect((await changePropertyTemplate(f.ctx, command, f.deps)).id).toBe(first.id);
    await expect(changePropertyTemplate(f.ctx, { ...command, reason: "Different operation contents" }, f.deps)).rejects.toBeInstanceOf(TemplateConflictError);
    await expect(changePropertyTemplate(f.ctx, { action: "OVERRIDE", propertyId: f.property.id, kind: "PROPERTY", values: { "/property/bedrooms": -1 }, expectedRevision: 1, operationId: randomUUID(), reason: "Invalid property capacity override" }, f.deps)).rejects.toThrow();
    const revision = await propertyTemplateState(f.ctx, f.property.id, "PROPERTY", 1, f.deps); expect(revision.binding?.revision).toBe(1);
    const commands = [7, 8].map(value => changePropertyTemplate(f.ctx, { action: "OVERRIDE", propertyId: f.property.id, kind: "PROPERTY", values: { "/property/bedrooms": value }, expectedRevision: 1, operationId: randomUUID(), reason: "Concurrent capacity adjustment" }, f.deps));
    const results = await Promise.allSettled(commands); expect(results.filter(s => s.status === "fulfilled")).toHaveLength(1); expect(results.filter(s => s.status === "rejected")).toHaveLength(1);
    expect((await propertyTemplateState(f.ctx, f.property.id, "PROPERTY", 1, f.deps)).history).toHaveLength(2);
  });
  it("paginates a 500-property template library with bounded queries and masks service prices for operational users", async () => {
    const f = await templateFixture();
    await withTenant(prisma, f.organization.id, async tx => {
      await tx.property.createMany({ data: Array.from({ length: 500 }, (_, i) => ({ organizationId: f.organization.id, name: `Library property ${String(i).padStart(3, "0")}`, cityId: f.property.cityId, city: f.property.city, propertyType: "Villa", addressLine1: "Staging library", bedrooms: 4, bathrooms: 3, maxGuests: 8, timezone: "Africa/Casablanca", amenities: [], photoUrls: [] })) });
      await tx.propertyTemplateVersion.createMany({ data: Array.from({ length: 30 }, (_, i) => ({ organizationId: f.organization.id, key: `standard-${i}`, kind: "PROPERTY", version: 1, name: { en: `Standard ${i}`, fr: `Standard ${i}` }, values: { property: { bedrooms: 4 } }, status: "ACTIVE", createdBy: f.ctx.actorId, reason: "Paginated reusable template library" })) });
    });
    const queryDb = new PrismaClient({ datasources: { db: { url: notificationTestDatabaseUrl } }, log: [{ emit: "event", level: "query" }] });
    let count = 0; queryDb.$on("query", () => { count++; });
    try {
      const first = await templateCatalog(f.ctx, { kind: "PROPERTY" }, { ...f.deps, db: queryDb });
      const firstCount = count; count = 0;
      const second = await templateCatalog(f.ctx, { kind: "PROPERTY", page: 2, propertyId: f.property.id }, { ...f.deps, db: queryDb });
      expect(first.templates).toHaveLength(24); expect(first.more).toBe(true); expect(second.templates).toHaveLength(6); expect(second.more).toBe(false);
      expect(first.properties).toHaveLength(40); expect(first.moreProperties).toBe(true); expect(second.properties.some(p => p.id === f.property.id)).toBe(true);
      expect(firstCount).toBeLessThanOrEqual(8); expect(count).toBeLessThanOrEqual(9);
    } finally { await queryDb.$disconnect(); }
    const service = await f.save("SERVICE_CATALOG", { rules: { "services.pricing": { services: [{ key: "chef", name: { en: "Chef", fr: "Chef" }, pricing_model: "FIXED", amount: "800.00", currency: "MAD" }] } } });
    const command = { action: "APPLY", templateVersionId: service.id, propertyId: f.property.id, expectedRevision: 0, operationId: randomUUID(), reason: "Apply reviewed service prices" };
    await changePropertyTemplate(f.ctx, command, f.deps);
    const operational = { ...f.ctx, authContext: { ...f.ctx.authContext, permissions: new Set([...f.ctx.authContext.permissions].filter(p => p !== "financial_transaction:view")) } };
    const masked = await templateCatalog(operational, { kind: "SERVICE_CATALOG" }, f.deps);
    expect(masked.templates[0].values).toBeNull(); expect(masked.templates[0].restricted).toBe(true);
    await expect(changePropertyTemplate(operational, command, f.deps)).rejects.toBeInstanceOf(TemplateAccessError);
    const auditPermissions = new Set(['audit_log:view', 'audit_log:export']);
    await ensureStandardIdentitySetup(f.organization.id,f.deps);
    await withTenant(prisma,f.organization.id,async tx=>{
      const permissions=await tx.permission.findMany({where:{organizationId:f.organization.id,key:{in:[...auditPermissions,'financial_transaction:view','financial_transaction:export']}}});expect(permissions).toHaveLength(4);
      const role=await tx.role.create({data:{organizationId:f.organization.id,key:'template_audit_'+randomUUID(),name:'Persisted template audit reader',rolePermissions:{create:permissions.map(permission=>({organizationId:f.organization.id,permissionId:permission.id}))}}});
      await tx.userAccount.update({where:{id:f.ctx.actorId},data:{status:'ACTIVE'}});
      await tx.roleAssignment.create({data:{organizationId:f.organization.id,personId:f.ctx.personId,userAccountId:f.ctx.actorId,roleId:role.id,scopeType:'organization',validFrom:new Date('2020-01-01')}});
    });
    const reader = { ...operational, authContext: { ...operational.authContext, permissions: auditPermissions } };
    const financeReader = { ...reader, authContext: { ...reader.authContext, permissions: new Set([...auditPermissions, 'financial_transaction:view', 'financial_transaction:export']) } };
    const rawAudits = await withTenant(prisma, f.organization.id, tx => tx.auditLog.findMany({ where: { action: { startsWith: 'property_template.' } }, orderBy: { id: 'asc' } }));
    const history = await listAuditHistory(reader, {}, f.deps);
    const sensitive = history.rows.filter(row => row.resourceType.startsWith('property_template') || row.action === 'config_rule.version.created');
    expect(sensitive).toHaveLength(3);
    expect(sensitive.every(row => row.after === maskedValue)).toBe(true);
    expect(JSON.stringify(history)).not.toContain('800.00');
    expect(await exportAuditHistoryCsv(reader, {}, f.deps)).not.toContain('800.00');
    expect(JSON.stringify(await listAuditHistory(financeReader, {}, f.deps))).toContain('800.00');
    expect(await exportAuditHistoryCsv(financeReader, {}, f.deps)).toContain('800.00');
    const wrongFinanceScope = { ...reader, authContext: { ...reader.authContext, assignments: [
      { scope: { organizationId: f.organization.id, scopeType: 'organization' as const }, permissions: auditPermissions },
      { scope: { organizationId: f.organization.id, scopeType: 'property' as const, scopeId: f.second.id }, permissions: new Set(['financial_transaction:view']) }
    ] } };
    expect(JSON.stringify(await listAuditHistory(wrongFinanceScope, {}, f.deps))).not.toContain('800.00');
    expect(await withTenant(prisma, f.organization.id, tx => tx.auditLog.findMany({ where: { id: { in: rawAudits.map(row => row.id) } }, orderBy: { id: 'asc' } }))).toEqual(rawAudits);
    const preview = { previewKey: 'services.pricing', previewScopeType: 'property', previewScopeId: f.property.id };
    expect(JSON.stringify(await getConfigAdminModel(operational, {}, f.deps))).not.toContain('800.00');
    await expect(getConfigAdminModel(operational, preview, f.deps)).rejects.toBeInstanceOf(ConfigAuthorizationError);
    const prices = await getConfigAdminModel(f.ctx, preview, f.deps);
    expect(prices.preview?.resolved?.valueJson).toContain('800.00');
    const pricingRule = prices.rules.find(rule => rule.key === 'services.pricing')!;
    const pricingInput = { key: 'services.pricing', scopeType: 'property' as const, scopeId: f.property.id, lifecycle: 'DRAFT' as const,
      valueJson: pricingRule.valueJson, effectiveFrom: new Date(), reason: 'Review service configuration access' };
    await expect(createConfigRuleVersion(operational, pricingInput, f.deps)).rejects.toBeInstanceOf(ConfigAuthorizationError);
    await expect(retireConfigRuleVersion(operational, { ruleId: pricingRule.id, effectiveFrom: new Date(), reason: 'Review price retirement access' }, f.deps)).rejects.toBeInstanceOf(ConfigAuthorizationError);
    const draft = await createConfigRuleVersion(f.ctx, pricingInput, f.deps);
    await expect(activateConfigRuleVersion(operational, { ruleId: draft.id, effectiveFrom: new Date(), reason: 'Review price activation access' }, f.deps)).rejects.toBeInstanceOf(ConfigAuthorizationError);
    const wrongConfigScope = { ...f.ctx, authContext: { ...f.ctx.authContext, assignments: [
      { scope: { organizationId: f.organization.id, scopeType: 'organization' as const }, permissions: operational.authContext.permissions },
      { scope: { organizationId: f.organization.id, scopeType: 'property' as const, scopeId: f.second.id }, permissions: new Set(['financial_transaction:view']) }
    ] } };
    expect((await getConfigAdminModel(wrongConfigScope, {}, f.deps)).rules.filter(rule => rule.key === 'services.pricing')).toEqual([]);
    await expect(getConfigAdminModel(wrongConfigScope, preview, f.deps)).rejects.toBeInstanceOf(ConfigAuthorizationError);
    const propertyReader = { ...f.ctx, authContext: { ...f.ctx.authContext, scopes: [{ organizationId: f.organization.id, scopeType: 'property' as const, scopeId: f.second.id }] } };
    await expect(getConfigAdminModel(propertyReader, preview, f.deps)).rejects.toBeInstanceOf(ConfigAuthorizationError);
    await withTenant(prisma, f.organization.id, async tx => {
      expect((await tx.configRule.findFirstOrThrow({ where: { id: draft.id } })).lifecycle).toBe('DRAFT');
      expect((await tx.configRule.findFirstOrThrow({ where: { id: pricingRule.id } })).lifecycle).toBe('ACTIVE');
    });


  });
  it("validates workflow checklist and mid-stay rule references before changing a property", async () => {
    const f = await templateFixture();
    const workflow = await f.save("WORKFLOW", { rules: { "ops.reservation_task_templates": { tasks: [{ key: "turnover", title: { en: "Turnover", fr: "Rotation" }, type: "CHECKOUT_CLEANING", due: "CHECK_OUT", checklistTemplateKey: "missing" }] } } });
    await expect(f.apply(workflow.id)).rejects.toThrow();
    expect((await propertyTemplateState(f.ctx, f.property.id, "WORKFLOW", 1, f.deps)).binding).toBeNull();
    const property = await f.save("PROPERTY", { operating: { midStayCleaningEnabled: true, midStayCleaningRuleKey: "ops.mid_stay_threshold" } });
    await expect(f.apply(property.id)).rejects.toThrow();
    expect((await getProperty(f.ctx, f.property.id, f.deps)).operatingProfile?.midStayCleaningEnabled).toBe(false);
    const valid = await f.save("PROPERTY", { operating: { midStayCleaningEnabled: true, midStayCleaningRuleKey: "ops.mid_stay_threshold" }, rules: { "ops.mid_stay_threshold": { nights: 5 } } }, "property", 1);
    await f.apply(valid.id);
    expect((await getProperty(f.ctx, f.property.id, f.deps)).operatingProfile?.midStayCleaningEnabled).toBe(true);
  });
  async function pushFixture() {
    const organization = await prisma.organization.create({ data: { name: `Push ${randomUUID()}` } });
    const fixture = await withTenant(prisma, organization.id, async (tx) => {
      const person = await tx.person.create({ data: { organizationId: organization.id, displayName: "Push recipient", preferredLocale: "fr" } });
      const account = await tx.userAccount.create({ data: { organizationId: organization.id, personId: person.id } });
      const session = await tx.authSession.create({ data: { organizationId: organization.id, userAccountId: account.id, deviceId: "push-test", sessionVersion: 1, expiresAt: new Date(Date.now() + 3600000) } });
      await tx.notificationPreference.create({ data: { organizationId: organization.id, userAccountId: account.id, pushEnabled: true, pushAccount: true, pushOperations: true } });
      await new ConfigRuleRepository(tx, organization.id).createVersion({ key: "notification.routing.language_updated", scopeType: "organization", effectiveFrom: new Date(0), value: { roles: [], people: [], assigned: true, channels: ["in_app", "push"] }, reason: "Enable consented browser notifications" });
      return { person, account, session };
    });
    const actor = { organizationId: organization.id, accountId: fixture.account.id, sessionId: fixture.session.id,
      authContext: ownNotificationContext({ organizationId: organization.id, permissions: new Set<string>(), scopes: [] }, fixture.account.id) };
    const pair = webpush.generateVAPIDKeys();
    const env = { VAPID_PUBLIC_KEY: pair.publicKey, VAPID_PRIVATE_KEY: pair.privateKey, VAPID_SUBJECT: "mailto:push@example.test" };
    const deps = { db: prisma as TenantTransactionRunner, env };
    const subscription = (token: string) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${token}`, expirationTime: null, keys: { p256dh: webpush.generateVAPIDKeys().publicKey, auth: Buffer.alloc(16, 7).toString("base64url") } });
    const publish = async (key: string) => {
      await withTenant(prisma, organization.id, (tx) => publishNotification(tx, organization.id, { kind: "language_updated", recipientId: fixture.account.id, targetId: fixture.account.id }, key));
      return withTenant(prisma, organization.id, async (tx) => {
        const source = await tx.outboxEvent.findUniqueOrThrow({ where: { organizationId_idempotencyKey: { organizationId: organization.id, idempotencyKey: key } } });
        return tx.outboxEvent.findUniqueOrThrow({ where: { organizationId_idempotencyKey: { organizationId: organization.id, idempotencyKey: `notification:${source.id}:${fixture.account.id}:push` } } });
      });
    };
    return { ...fixture, organization, actor, env, deps, subscription, publish };
  }
  beforeAll(async () => {
    let databaseUrl = process.env.TEST_DATABASE_URL;

    if (databaseUrl) {
      const url = new URL(databaseUrl);
      if (!["localhost", "127.0.0.1", "::1"].includes(url.hostname)) {
        throw new Error("TEST_DATABASE_URL must point at a local test database");
      }
    } else {
      containerName = `alvillas-os-test-${Date.now()}`;
      docker([
        "run",
        "-d",
        "--rm",
        "--name",
        containerName,
        "-e",
        "POSTGRES_PASSWORD=postgres",
        "-e",
        "POSTGRES_USER=postgres",
        "-e",
        "POSTGRES_DB=alvillas_os",
        "-p",
        "5432",
        "postgres:17-alpine"
      ]);
      ownsContainer = true;
      waitForPostgres(containerName);
      databaseUrl = `postgresql://postgres:postgres@127.0.0.1:${publishedPort(
        containerName
      )}/alvillas_os?schema=public`;
    }

    runNpx(["prisma", "migrate", "deploy"], { ...process.env, DATABASE_URL: databaseUrl });

    databaseUrl = await configureAppRole(databaseUrl);
    notificationTestDatabaseUrl = databaseUrl;

    prisma = new PrismaClient<Prisma.PrismaClientOptions>({
      datasources: { db: { url: databaseUrl } }
    });
  }, 120000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await adminPrisma?.$disconnect();
    if (ownsContainer && containerName) {
      execFileSync("docker", ["stop", containerName], { stdio: "ignore" });
    }
  });

  async function digestFixture(language: "en" | "fr" | "ar" = "fr") {
    const organization = await prisma.organization.create({ data: { name: "Digest isolation" } });
    const fixture = await withTenant(prisma, organization.id, async (tx) => {
      const person = await tx.person.create({ data: { organizationId: organization.id, displayName: "PRIVATE PERSON", preferredLocale: "en" } });
      const account = await tx.userAccount.create({ data: { organizationId: organization.id, personId: person.id, email: `${randomUUID()}@example.test` } });
      const other = await tx.userAccount.create({ data: { organizationId: organization.id, personId: person.id, email: `${randomUUID()}@example.test` } });
      const property = await tx.property.create({ data: { organizationId: organization.id, name: "PRIVATE PROPERTY", addressLine1: "PRIVATE ADDRESS", city: "Marrakech", propertyType: "Villa", bedrooms: 2, bathrooms: 2, maxGuests: 4, amenities: [], photoUrls: [] } });
      const hidden = await tx.property.create({ data: { organizationId: organization.id, name: "HIDDEN PROPERTY", addressLine1: "SECRET", city: "Marrakech", propertyType: "Villa", bedrooms: 2, bathrooms: 2, maxGuests: 4, amenities: [], photoUrls: [] } });
      const role = await tx.role.create({ data: { organizationId: organization.id, key: "digest-operator", name: "Operator" } });
      for (const resource of ["task", "reservation"]) {
        const permission = await tx.permission.create({ data: { organizationId: organization.id, resource, action: "view", key: `${resource}:view` } });
        await tx.rolePermission.create({ data: { organizationId: organization.id, roleId: role.id, permissionId: permission.id } });
      }
      await tx.roleAssignment.create({ data: { organizationId: organization.id, userAccountId: account.id, personId: person.id, roleId: role.id, scopeType: "property", scopeId: property.id } });
      const task = await tx.operationTask.create({ data: { organizationId: organization.id, propertyId: property.id, assignedToUserAccountId: account.id, assignedToPersonId: person.id,
        titleTranslations: { en: "PRIVATE TASK", fr: "PRIVATE TASK", ar: "PRIVATE TASK" }, type: "INSPECTION", dueDate: new Date("2030-01-07T00:00:00Z"), idempotencyKey: randomUUID() } });
      const secret = await tx.operationTask.create({ data: { organizationId: organization.id, propertyId: hidden.id, titleTranslations: { en: "UNAUTHORIZED" }, type: "INSPECTION", dueDate: new Date("2030-01-07T00:00:00Z"), idempotencyKey: randomUUID() } });
      const reservation = await tx.reservation.create({ data: { organizationId: organization.id, propertyId: property.id, reference: "PRIVATE REFERENCE", source: "MANUAL", guestName: "PRIVATE GUEST", guestEmail: "private-guest@example.test", checkIn: new Date("2030-01-07Z"), checkOut: new Date("2030-01-09Z"), nights: 2, notes: "PRIVATE NOTES", idempotencyKey: randomUUID() } });
      await publishNotification(tx, organization.id, { kind: "task_assigned", recipientId: account.id, targetId: task.id }, "digest-source");
      await publishNotification(tx, organization.id, { kind: "task_assigned", recipientId: account.id, targetId: task.id }, "digest-source");
      await tx.notification.createMany({ data: [
        { organizationId: organization.id, recipientId: account.id, eventId: randomUUID(), targetId: reservation.id, kind: "reservation_created" },
        { organizationId: organization.id, recipientId: account.id, eventId: randomUUID(), targetId: secret.id, kind: "task_assigned" },
        { organizationId: organization.id, recipientId: account.id, eventId: randomUUID(), targetId: account.id, kind: "language_updated" },
        { organizationId: organization.id, recipientId: account.id, eventId: randomUUID(), targetId: task.id, kind: "task_completed", readAt: new Date() },
        { organizationId: organization.id, recipientId: other.id, eventId: randomUUID(), targetId: task.id, kind: "task_assigned" }
      ] });
      return { account, other, property, hidden, person, task, secret, reservation };
    });
    const ctx = await authContextForAccount(organization.id, fixture.account.id, { db: prisma });
    const actor = { organizationId: organization.id, accountId: fixture.account.id, authContext: ownNotificationContext(ctx, fixture.account.id) };
    const settings = { frequency: "daily" as const, language, timezone: "UTC", time: "09:00", weekday: 1, quietHours: null };
    const now = new Date("2030-01-07T08:59:00Z"); const due = new Date("2030-01-07T09:00:00Z");
    await saveDigestPreferences(actor, settings, "digest-fixture", { db: prisma, now });
    const deps = { db: prisma as TenantTransactionRunner, now: due, env: { APP_URL: "https://os.example.test" } };
    const event = async () => withTenant(prisma, organization.id, (tx) => tx.outboxEvent.findFirstOrThrow({ where: { type: digestEventType } }));
    const history = async () => (await digestSettings(actor, {}, deps)).history;
    return { ...fixture, organization, actor, settings, now, due, deps, event, history };
  }

  async function deliveryDiagnosticFixture() {
    const f = await digestFixture();
    const actor = { ...f.actor, authContext: { ...f.actor.authContext, permissions: new Set(["audit_log:view", "audit_log:edit", "config_rule:configure"]), assignments: undefined,
      scopes: [{ organizationId: f.organization.id }] } };
    const event = await withTenant(prisma, f.organization.id, tx => tx.outboxEvent.create({ data: { organizationId: f.organization.id, type: "identity.recovery.delivery_requested",
      payload: { userAccountId: f.account.id, channel: "email", toEmail: f.account.email, locale: "fr", recoveryCode: "private-recovery-code", recoveryUrl: "http://localhost:3000/fr/recover", expiresAt: "2030-01-08T09:00:00Z" }, idempotencyKey: randomUUID() } }));
    const env = { APP_URL: "http://localhost:3000", EMAIL_FROM: "ops@example.test" };
    const stored = () => withTenant(prisma, f.organization.id, tx => tx.notificationDelivery.findFirstOrThrow({ where: { eventId: event.id, deliveryKey: "email" } }));
    return { ...f, actor, eventDigest: f.event, event, env, stored };
  }
  it.each(["en", "fr", "ar"] as const)("identity email closeout delivers mandatory %s security notices with opt-outs and tenant isolation", async (locale) => {
    const f = await digestFixture();
    await withTenant(prisma, f.organization.id, async tx => {
      await tx.person.update({ where: { id: f.person.id }, data: { preferredLocale: locale } });
      await new NotificationRepository(tx, f.organization.id).savePreferences(f.account.id, {
        in_app: { enabled: false, account: false, operations: false, security: true },
        email: { enabled: false, account: false, operations: false, security: true }
      });
      await new ConfigRuleRepository(tx, f.organization.id).createVersion({
        key: notificationRoutingKey("security_session_revoked"), scopeType: "organization",
        value: { roles: [], people: [f.person.id], assigned: false, channels: [] },
        effectiveFrom: new Date(0), reason: "Security email must survive optional routing opt-outs"
      });
      await publishNotification(tx, f.organization.id, { kind: "security_session_revoked", recipientId: f.account.id, targetId: f.account.id }, "security-closeout");
    });
    const events = await withTenant(prisma, f.organization.id, tx => tx.outboxEvent.findMany({ where: { type: "notification.channel.requested", payload: { path: ["kind"], equals: "security_session_revoked" } } }));
    expect(events).toHaveLength(1);
    const sent: Parameters<EmailProvider["send"]>[0][] = [];
    const provider: EmailProvider = { send: input => { sent.push(input); return Promise.resolve({ id: randomUUID() }); } };
    const deps = { db: prisma, provider, env: { APP_URL: "https://os.example.test", EMAIL_FROM: "ops@example.test" } };
    // A forged organization reference cannot find the persisted source.
    await deliverEmail({ ...events[0], organizationId: randomUUID() }, deps);
    expect(sent).toHaveLength(0);
    await deliverEmail(events[0], deps);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: f.account.email, locale, template: "notification.system" });
    expect(sent[0].html).toContain(`lang="${locale}" dir="${locale === "ar" ? "rtl" : "ltr"}"`);
    expect(sent[0].html).toContain(`href="https://os.example.test/${locale}/app/security"`);
    expect(sent[0].text).toContain(sent[0].subject);
    if (locale === "ar") expect(sent[0].subject).toMatch(/[\u0600-\u06ff]/u);
    await deliverEmail(events[0], deps);
    expect(sent).toHaveLength(1);
    expect(await withTenant(prisma, f.organization.id, tx => tx.notificationDelivery.findMany({ where: { eventId: events[0].id } }))).toMatchObject([{ status: "ACCEPTED", attemptCount: 1 }]);
  });
  it("delivery diagnostics persist attempts and stable retry bytes, honor cooldowns and make manual retries idempotent with redaction", async () => {
    const f = await deliveryDiagnosticFixture(); const sent: Parameters<EmailProvider["send"]>[0][] = [];
    const provider: EmailProvider = { send: input => { sent.push(input); return sent.length === 1 ? Promise.reject(new EmailRequestError(429, 120000)) : Promise.resolve({ id: "private-provider-reference" }); } };
    const handlers = createInngestOutboxHandlers(f.env, undefined, provider, { db: prisma, now: f.due });
    await dispatchOutboxBatch(prisma, f.organization.id, handlers, { now: f.due, errorReporter: () => Promise.resolve() });
    const first = await f.stored(); expect(first).toMatchObject({ status: "PENDING", attemptCount: 1, providerStatus: 429, errorCode: "rate_limited" });
    expect(first.nextAttemptAt!.getTime() - f.due.getTime()).toBe(120000);
    await expect(retryDelivery(f.actor, { id: first.id, reason: "PRIVATE reason" }, f.deps)).rejects.toBeInstanceOf(NotificationAccessError);
    const due = { db: prisma, now: first.nextAttemptAt! };
    await Promise.all(Array.from({ length: 3 }, () => retryDelivery(f.actor, { id: first.id, reason: "PRIVATE reason" }, due)));
    expect((await deliveryLogs(f.actor, { id: first.id }, due)).items.filter(row => row.outcome === "RETRY_QUEUED")).toHaveLength(1);
    const page = await deliveryPage(f.actor, {}, due); expect(page.items[0]).toMatchObject({ recipient: "••••••", canRetry: true });
    expect(JSON.stringify(page)).not.toMatch(/private-provider|recovery-code|example.test|payloadEncrypted|PRIVATE/u);
    await dispatchOutboxBatch(prisma, f.organization.id, createInngestOutboxHandlers(f.env, undefined, provider, due), { now: due.now, errorReporter: () => Promise.resolve() });
    expect(sent).toHaveLength(2); expect(sent[0]).toEqual(sent[1]); expect(sent[0].deliveryReference?.deliveryId).toBe(first.id);
    expect(await f.stored()).toMatchObject({ status: "ACCEPTED", attemptCount: 2 });
    await deliverEmail(f.event, { ...due, env: f.env, provider }); expect(sent).toHaveLength(2);
    const history = await deliveryLogs(f.actor, { id: first.id }, due); expect(history.items.map(row => row.outcome)).toEqual(["ACCEPTED", "RETRY_QUEUED", "RETRY"]);
    const audit = await withTenant(prisma, f.organization.id, tx => tx.auditLog.findMany({ where: { action: { startsWith: "notification.delivery." } } }));
    expect(JSON.stringify({ audit, history })).not.toMatch(/PRIVATE|private-provider|example.test|recovery-code/u);
    await expect(retryDelivery(f.actor, { id: first.id, reason: "Terminal delivery" }, due)).rejects.toBeInstanceOf(NotificationAccessError);
  });
  it("delivery diagnostics deduplicate out-of-order receipts and suppress hard-bounced recipients across identity and digest paths", async () => {
    const f = await deliveryDiagnosticFixture(); let calls = 0; const provider: EmailProvider = { send: () => { calls++; return Promise.resolve({ id: "provider-email-id" }); } };
    await deliverEmail(f.event, { ...f.deps, provider, env: f.env }); const row = await f.stored();
    const receipt = { type: "email.delivered" as const, eventId: "msg_delivered", created_at: f.due.toISOString(), data: { email_id: "provider-email-id", tags: { template: "identity_recovery" as const, organization_id: f.organization.id, delivery_id: row.id } } };
    await Promise.all(Array.from({ length: 5 }, () => recordDeliveryReceipt(receipt, f.deps)));
    expect(await f.stored()).toMatchObject({ status: "DELIVERED" });
    const bounce = { ...receipt, type: "email.bounced" as const, eventId: "msg_bounced", data: { ...receipt.data, bounce: { type: "Permanent" as const } } };
    await Promise.all(Array.from({ length: 3 }, () => recordDeliveryReceipt(bounce, f.deps)));
    await recordDeliveryReceipt({ ...receipt, eventId: "msg_late_delivered" }, f.deps);
    expect(await f.stored()).toMatchObject({ status: "BOUNCED", errorCode: "hard_bounce", deliveredAt: f.due });
    expect((await deliveryLogs(f.actor, { id: row.id }, f.deps)).items.filter(log => log.outcome === "email.bounced")).toHaveLength(1);
    expect(await withTenant(prisma, f.organization.id, tx => new DeliveryRepository(tx, f.organization.id).suppressed(recipientKey(f.organization.id, f.account.email!)))).toMatchObject({ code: "hard_bounce" });
    const event2 = await withTenant(prisma, f.organization.id, tx => tx.outboxEvent.create({ data: { organizationId: f.organization.id, type: f.event.type, payload: f.event.payload!, idempotencyKey: randomUUID() } }));
    await deliverEmail(event2, { ...f.deps, env: f.env, provider }); expect(calls).toBe(1);
    await scheduleDigests(f.organization.id, f.deps); await deliverDigest(await f.eventDigest(), { ...f.deps, provider }); expect(calls).toBe(1);
    expect((await f.history())[0]).toMatchObject({ status: "SUPPRESSED", errorCode: "recipient_suppressed" });
  });
  it("delivery diagnostics deny wrong tenant, wrong scope, foreign provider references and append-only history rewrites", async () => {
    const f = await deliveryDiagnosticFixture(); await deliverEmail(f.event, { ...f.deps, env: f.env, provider: { send: () => Promise.resolve({ id: "provider-match" }) } }); const row = await f.stored();
    for (const actor of [{ ...f.actor, accountId: f.other.id }, { ...f.actor, organizationId: randomUUID() },
      { ...f.actor, authContext: { ...f.actor.authContext, scopes: [{ organizationId: f.organization.id, scopeType: "property" as const, scopeId: f.property.id }] } },
      { ...f.actor, authContext: { ...f.actor.authContext, permissions: new Set(["audit_log:view"]) } }]) {
      await expect(deliveryPage(actor, {}, f.deps)).rejects.toBeInstanceOf(NotificationAccessError);
      await expect(deliveryLogs(actor, { id: row.id }, f.deps)).rejects.toBeInstanceOf(NotificationAccessError);
      await expect(retryDelivery(actor, { id: row.id, reason: "Cross scope retry" }, f.deps)).rejects.toBeInstanceOf(NotificationAccessError);
    }
    const bad = { type: "email.bounced" as const, eventId: "wrong-provider", created_at: f.due.toISOString(), data: { email_id: "other-provider", tags: { template: "identity_recovery" as const, organization_id: f.organization.id, delivery_id: row.id } } };
    await recordDeliveryReceipt(bad, f.deps); expect(await f.stored()).toMatchObject({ status: "ACCEPTED" });
    expect(await recordDeliveryReceipt({ ...bad, data: { ...bad.data, tags: { ...bad.data.tags, organization_id: randomUUID() } } }, f.deps)).toBe(false);
    const logs = await deliveryLogs(f.actor, { id: row.id }, f.deps);
    await expect(withTenant(adminPrisma!, f.organization.id, tx => tx.notificationDeliveryLog.update({ where: { id: logs.items[0].id }, data: { code: "rewrite" } }))).rejects.toThrow("append-only");
    await expect(withTenant(adminPrisma!, f.organization.id, tx => tx.notificationDeliveryLog.delete({ where: { id: logs.items[0].id } }))).rejects.toThrow("append-only");
    await expect(withTenant(prisma, f.organization.id, tx => tx.notificationDeliveryLog.update({ where: { id: logs.items[0].id }, data: { code: "rewrite" } }))).rejects.toThrow(/permission denied/u);
    const foreign = await prisma.organization.create({ data: { name: "Diagnostic RLS" } });
    expect(await withTenant(prisma, foreign.id, tx => tx.notificationDeliveryLog.findMany({ where: { deliveryId: row.id } }))).toEqual([]);
    expect(await withTenant(prisma, foreign.id, tx => tx.notificationEmailSuppression.findMany({}))).toEqual([]);
  });
  it("delivery diagnostics enforce retry budgets and retention windows and distinguish conflicts, soft bounces and complaints", async () => {
    for (const scenario of ["budget", "window", "conflict", "soft", "complaint"]) {
      const f = await deliveryDiagnosticFixture(); let calls = 0;
      const provider: EmailProvider = { send: () => { calls++; return ["soft", "complaint"].includes(scenario) ? Promise.resolve({ id: "provider-bounce" }) : Promise.reject(scenario === "conflict" ? new EmailRequestError(409, 0, "invalid_idempotent_request") : new Error("PRIVATE transport failure")); } };
      if (["soft", "complaint"].includes(scenario)) await deliverEmail(f.event, { ...f.deps, env: f.env, provider });
      else await expect(deliverEmail(f.event, { ...f.deps, env: f.env, provider })).rejects.toThrow(scenario === "conflict" ? "email_delivery_failed" : "email_delivery_retry");
      const row = await f.stored();
      if (scenario === "window") await expect(deliverEmail(f.event, { ...f.deps, env: f.env, provider, now: new Date(f.due.getTime() + 23 * 3600000) })).rejects.toThrow("email_delivery_failed");
      if (scenario === "budget") for (let i = 0; i < 5; i++) { const current = await f.stored(); await deliverEmail(f.event, { ...f.deps, env: f.env, provider, now: current.nextAttemptAt ?? f.due }).catch((error: unknown) => { expect(error).toBeInstanceOf(Error); expect((error as Error).message).toMatch(/^email_delivery_(retry|failed)$/u); }); }
      if (["soft", "complaint"].includes(scenario)) {
        await recordDeliveryReceipt({ type: scenario === "soft" ? "email.bounced" : "email.complained", eventId: "msg_bounce", created_at: f.due.toISOString(), data: { email_id: "provider-bounce", tags: { template: "identity_recovery", organization_id: f.organization.id, delivery_id: row.id }, bounce: { type: "Transient" } } }, f.deps);
        const suppression = await withTenant(prisma, f.organization.id, tx => new DeliveryRepository(tx, f.organization.id).suppressed(recipientKey(f.organization.id, f.account.email!)));
        expect(Boolean(suppression)).toBe(scenario === "complaint");
      }
      expect((await f.stored()).status).toBe(scenario === "soft" ? "BOUNCED" : scenario === "complaint" ? "COMPLAINED" : "FAILED");
      expect(calls).toBe(scenario === "budget" ? 5 : 1);
    }
  });
  it("delivery diagnostics paginate summaries and immutable events with a bounded query count as notification volume grows", async () => {
    const f = await deliveryDiagnosticFixture();
    await deliverEmail(f.event, { ...f.deps, env: f.env, provider: { send: () => Promise.resolve({ id: "private-provider-id" }) } });
    await deliveryPage(f.actor, {}, f.deps);
    const measured = new PrismaClient({ datasources: { db: { url: notificationTestDatabaseUrl } }, log: [{ emit: "event", level: "query" }] }); const queries: string[] = [];
    measured.$on("query", query => queries.push(query.query));
    try {
      await deliveryPage(f.actor, {}, { ...f.deps, db: measured }); const small = queries.length;
      await withTenant(prisma, f.organization.id, tx => tx.notificationDelivery.createMany({ data: Array.from({ length: 44 }, (_, i) => ({ organizationId: f.organization.id, userAccountId: f.account.id, eventId: f.event.id, deliveryKey: `history-${i}`, channel: "email", kind: "identity.recovery.delivery_requested" })) }));
      queries.length = 0; const page = await deliveryPage(f.actor, {}, { ...f.deps, db: measured });
      expect(queries.length).toBe(small); expect(queries.length).toBeLessThan(25); expect(page.items).toHaveLength(20); expect(page.nextCursor).not.toBeNull();
      const next = await deliveryPage(f.actor, { before: page.nextCursor! }, f.deps); expect(next.items).toHaveLength(20);
      expect(new Set([...page.items, ...next.items].map(row => row.id)).size).toBe(40);
      const delivery = await f.stored();
      await withTenant(prisma, f.organization.id, tx => tx.notificationDeliveryLog.createMany({ data: Array.from({ length: 24 }, (_, i) => ({ organizationId: f.organization.id, deliveryId: delivery.id, key: `receipt-fixture-${i}`, outcome: "email.sent", occurredAt: f.due })) }));
      const logs = await deliveryLogs(f.actor, { id: delivery.id }, f.deps); expect(logs.items).toHaveLength(20); expect(logs.nextCursor).not.toBeNull();
      const rest = await deliveryLogs(f.actor, { id: delivery.id, before: logs.nextCursor! }, f.deps); expect(rest.items).toHaveLength(5);
      expect(JSON.stringify({ page, next, logs, rest })).not.toMatch(/private-provider|example.test|payloadEncrypted/u);
    } finally { await measured.$disconnect(); }
  });
  it("uses database-current notification grants when the application clock lags, without reviving expired grants", async () => {
    for (const expired of [false, true]) {
      const f = await digestFixture();
      const task = await withTenant(prisma, f.organization.id, async tx => {
        const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
        await tx.roleAssignment.updateMany({ where: { userAccountId: f.account.id }, data: {
          validFrom: expired ? new Date("2000-01-01") : clock.now, validTo: expired ? new Date(clock.now.getTime() - 1000) : null } });
        return tx.operationTask.create({ data: { organizationId: f.organization.id, propertyId: f.property.id, assignedToUserAccountId: f.account.id,
          assignedToPersonId: f.person.id, titleTranslations: { en: "Actual current grant notification" }, type: "INSPECTION", dueDate: new Date("2030-01-07Z"), idempotencyKey: randomUUID() } });
      });
      const [clock] = await prisma.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
      try {
        vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(clock.now.getTime() - 60000));
        await withTenant(prisma, f.organization.id, tx => publishNotification(tx, f.organization.id,
          { kind: "task_assigned", targetId: task.id, recipientId: f.account.id }, "actual-database-clock-notice"));
      } finally { vi.useRealTimers(); }
      expect(await withTenant(prisma, f.organization.id, tx => tx.notification.count({ where: { recipientId: f.account.id, targetId: task.id } }))).toBe(expired ? 0 : 1);
    }
  });
  it("schedules one localized authorized unread digest across concurrent cron runs and masks every recipient and record field", async () => {
    const f = await digestFixture();
    const results = await Promise.all([scheduleDigests(f.organization.id, f.deps), scheduleDigests(f.organization.id, f.deps)]);
    expect(results.reduce((sum, result) => sum + result.scheduled, 0)).toBe(1);
    const event = await f.event(); const sent: Parameters<EmailProvider["send"]>[0][] = [];
    const provider: EmailProvider = { send: (email) => { sent.push(email); return Promise.resolve({ id: "resend-digest-accepted" }); } };
    await Promise.all(Array.from({ length: 3 }, () => deliverDigest(event, { ...f.deps, provider })));
    expect(sent).toHaveLength(1); expect(sent[0].locale).toBe("fr"); expect(sent[0].text).toContain("2 notifications");
    expect(sent[0].html).toContain('lang="fr"'); expect(sent[0].to).toBe(f.account.email);
    const content = `${sent[0].text} ${sent[0].html}`;
    for (const secret of ["PRIVATE", "UNAUTHORIZED", f.other.email!, f.account.email!, f.reservation.id, f.secret.id, "private-guest@example.test"]) expect(content).not.toContain(secret);
    const noticeIds = [...content.matchAll(/notifications\/open\/([a-f0-9-]+)/gu)].map((match) => match[1]);
    expect(new Set(noticeIds).size).toBe(2);
    for (const id of new Set(noticeIds)) expect(await openNotification(f.actor, id, "fr", f.deps)).toMatch(/^\/fr\/app\/(field|reservations)/u);
    const second = new PrismaClient({ datasources: { db: { url: notificationTestDatabaseUrl } } });
    try { expect((await digestSettings(f.actor, {}, { db: second })).settings).toEqual(f.settings); } finally { await second.$disconnect(); }
    const accepted = (await f.history())[0];
    const receipt = { type: "email.delivered", created_at: f.due.toISOString(), data: { email_id: "resend-digest-accepted", tags: { template: "notification_digest", organization_id: f.organization.id, delivery_id: accepted.id } } };
    expect(await recordDigestReceipt(receipt, f.deps)).toBe(true);
    expect(await recordDigestReceipt(receipt, f.deps)).toBe(true);
    expect(await recordDigestReceipt({ ...receipt, data: { ...receipt.data, tags: { ...receipt.data.tags, organization_id: crypto.randomUUID() } } }, f.deps)).toBe(false);
    expect(await f.history()).toEqual([expect.objectContaining({ status: "DELIVERED", attemptCount: 1, deliveredAt: f.due.toISOString() })]);
    await deliverDigest(event, { ...f.deps, provider, now: new Date("2030-01-09T09:00Z") }); expect(sent).toHaveLength(1);
    expect((await scheduleDigests(f.organization.id, { ...f.deps, now: new Date("2030-01-08T09:00Z") })).scheduled).toBe(0);
    const serialized = JSON.stringify(await digestSettings(f.actor, {}, f.deps)); expect(serialized).not.toContain(f.account.email!); expect(serialized).not.toContain("resend-digest-accepted");
    const otherActor = { ...f.actor, accountId: f.other.id };
    await expect(digestSettings(otherActor, {}, f.deps)).rejects.toBeInstanceOf(NotificationAccessError);
    await expect(openNotification(otherActor, noticeIds[0], "en", f.deps)).rejects.toBeInstanceOf(NotificationAccessError);
    const foreign = await prisma.organization.create({ data: { name: "Foreign digest" } });
    await expect(digestSettings({ ...f.actor, organizationId: foreign.id }, {}, f.deps)).rejects.toBeInstanceOf(NotificationAccessError);
    const forged = await withTenant(prisma, foreign.id, (tx) => tx.outboxEvent.create({ data: { organizationId: foreign.id, type: digestEventType, payload: event.payload!, idempotencyKey: randomUUID() } }));
    await deliverDigest(forged, { ...f.deps, provider }); expect(sent).toHaveLength(1);
    const row = await withTenant(prisma, f.organization.id, (tx) => tx.notificationDelivery.findFirstOrThrow({ where: { channel: "digest" } }));
    expect(row.payloadEncrypted).not.toContain(f.account.email!); expect(row.payloadEncrypted).not.toContain("PRIVATE");
    const otherNotice = await withTenant(prisma, f.organization.id, (tx) => tx.notification.findFirstOrThrow({ where: { recipientId: f.other.id } }));
    await expect(withTenant(prisma, f.organization.id, (tx) => tx.notification.update({ where: { id: otherNotice.id }, data: { digestDeliveryId: row.id } }))).rejects.toThrow();
    const audit = await withTenant(prisma, f.organization.id, (tx) => tx.auditLog.findMany({ where: { action: { startsWith: "notification.digest." } } }));
    expect(audit.map((row) => row.action)).toContain("notification.digest.accepted"); expect(JSON.stringify(audit)).not.toContain(f.account.email!);
    expect(audit.every((row) => row.actorId === null && (row.after as { recipientId: string }).recipientId === f.account.id)).toBe(true);
  });

  it("retries digest delivery through the shared outbox with identical bytes and a stable key after a lost provider response", async () => {
    const f = await digestFixture("ar"); await scheduleDigests(f.organization.id, f.deps);
    const requests: Array<{ body: string; key: string | undefined }> = []; let first = true;
    const transport: HttpTransport = (_url, input) => {
      requests.push({ body: input.body!, key: input.headers?.["Idempotency-Key"] });
      // The provider accepted the request, but the connection lost its response.
      if (first) { first = false; return Promise.reject(new Error(`PRIVATE ${f.account.email}`)); }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ id: "resend-replayed" }), text: () => Promise.resolve(""), arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
    };
    const env = { APP_URL: "https://os.example.test", RESEND_API_KEY: "test-only-private", EMAIL_FROM: "notifications@example.test" };
    const deliveryClock = new Date(f.due);
    const handlers = createInngestOutboxHandlers(env, undefined, new ResendEmailProvider(env, transport), { db: prisma, now: deliveryClock });
    const options = { now: f.due, errorReporter: async () => {} };
    expect((await dispatchOutboxBatch(prisma, f.organization.id, handlers, options)).failed).toBe(1);
    expect((await f.history())[0]).toMatchObject({ status: "PENDING", attemptCount: 1 });
    expect((await dispatchOutboxBatch(prisma, f.organization.id, handlers, options)).dispatched).toBe(0); expect(requests).toHaveLength(1);
    deliveryClock.setTime(f.due.getTime() + 61000);
    expect((await dispatchOutboxBatch(prisma, f.organization.id, handlers, { ...options, now: deliveryClock })).dispatched).toBe(1);
    expect(requests).toHaveLength(2); expect(requests[1]).toEqual(requests[0]);
    expect(requests[0].body).toContain('"locale","value":"ar"');
    expect((await f.history())[0]).toMatchObject({ status: "ACCEPTED", attemptCount: 2 });
    const stored = await f.event(); expect(stored.status).toBe("DISPATCHED"); expect(stored.lastError).toBeNull();
    const exhausted = await digestFixture(); await scheduleDigests(exhausted.organization.id, exhausted.deps);
    let calls = 0; const provider: EmailProvider = { send: () => { calls++; return Promise.reject(new Error("lost response")); } };
    await expect(deliverDigest(await exhausted.event(), { ...exhausted.deps, provider })).rejects.toThrow("digest_delivery_retry");
    await expect(deliverDigest(await exhausted.event(), { ...exhausted.deps, provider, now: new Date(exhausted.due.getTime() + 24 * 3600000) })).rejects.toThrow("digest_delivery_failed");
    expect(calls).toBe(1); expect((await exhausted.history())[0]).toMatchObject({ status: "FAILED", errorCode: "idempotency_window_expired" });
  });

  it("suppresses queued or retrying digests after consent, language, scope, unread state or recipient changes", async () => {
    for (const scenario of ["language", "off", "channel", "scope", "role", "read", "address", "inactive"] as const) {
      const f = await digestFixture(); await scheduleDigests(f.organization.id, f.deps); const event = await f.event(); let calls = 0;
      const provider: EmailProvider = { send: () => { calls++; return Promise.reject(new Error("PRIVATE transport body")); } };
      await expect(deliverDigest(event, { ...f.deps, provider })).rejects.toThrow("digest_delivery_retry");
      if (scenario === "language" || scenario === "off") await saveDigestPreferences(f.actor, { ...f.settings, ...(scenario === "language" ? { language: "en" as const } : { frequency: "off" as const }) }, "change", { ...f.deps, now: f.due });
      else if (scenario === "channel") { const preferences = await getNotificationPreferences(f.actor, f.deps); await saveNotificationPreferences(f.actor, { ...preferences, email: { security: true, enabled: false, account: false, operations: false } }, f.deps); }
      else await withTenant(prisma, f.organization.id, async (tx) => {
        if (scenario === "scope") await tx.roleAssignment.updateMany({ where: { userAccountId: f.account.id }, data: { archivedAt: new Date() } });
        if (scenario === "role") await tx.role.updateMany({ where: { organizationId: f.organization.id, key: "digest-operator" }, data: { archivedAt: new Date() } });
        if (scenario === "read") await tx.notification.updateMany({ where: { recipientId: f.account.id, readAt: null }, data: { readAt: new Date() } });
        if (scenario === "address") await tx.userAccount.update({ where: { id: f.account.id }, data: { email: "changed@example.test" } });
        if (scenario === "inactive") await tx.userAccount.update({ where: { id: f.account.id }, data: { status: "SUSPENDED", suspendedAt: new Date() } });
      });
      if (scenario === "role") {
        const revokedContext = await authContextForAccount(f.organization.id, f.account.id, { db: prisma });
        const notice = await withTenant(prisma, f.organization.id, (tx) => tx.notification.findFirstOrThrow({ where: { targetId: f.task.id, recipientId: f.account.id } }));
        await expect(openNotification({ ...f.actor, authContext: ownNotificationContext(revokedContext, f.account.id) }, notice.id, "en", f.deps)).rejects.toBeInstanceOf(NotificationAccessError);
      }
      await deliverDigest(event, { ...f.deps, provider, now: new Date(f.due.getTime() + 61000) }); expect(calls).toBe(1);
      const row = await withTenant(prisma, f.organization.id, (tx) => tx.notificationDelivery.findFirstOrThrow({ where: { channel: "digest" } }));
      expect(row.status).toBe("SUPPRESSED"); expect(row.attemptCount).toBe(1);
    }
  });

  it("persists timezone and quiet hours, defers due digests and respects read changes before the first attempt", async () => {
    const f = await digestFixture();
    await saveDigestPreferences(f.actor, { ...f.settings, timezone: "Africa/Casablanca", time: "23:00", quietHours: { start: "22:00", end: "07:00" } }, "quiet", { db: prisma, now: new Date("2030-07-07T20:00Z") });
    expect((await scheduleDigests(f.organization.id, { ...f.deps, now: new Date("2030-07-07T22:00Z") })).scheduled).toBe(0);
    const due = new Date("2030-07-08T07:00Z"); expect((await scheduleDigests(f.organization.id, { ...f.deps, now: due })).scheduled).toBe(1);
    await withTenant(prisma, f.organization.id, (tx) => tx.notification.updateMany({ where: { recipientId: f.account.id, kind: "reservation_created" }, data: { readAt: new Date() } }));
    let calls = 0; const provider: EmailProvider = { send: (email) => { calls++; expect(email.text).toContain("1 notification"); return Promise.resolve({ id: "quiet-resend" }); } };
    await deliverDigest(await f.event(), { ...f.deps, now: due, provider }); expect(calls).toBe(1);
    // Stale channel-only clients cannot overwrite newly saved digest settings.
    const beforeSave = await withTenant(prisma, f.organization.id, (tx) => tx.notificationPreference.findFirstOrThrow({ where: { userAccountId: f.account.id } }));
    await saveNotificationPreferences(f.actor, { in_app: { enabled: false, account: false, operations: false, security: true }, email: { security: true, enabled: true, account: false, operations: true } }, f.deps);
    const afterSave = await withTenant(prisma, f.organization.id, (tx) => tx.notificationPreference.findFirstOrThrow({ where: { userAccountId: f.account.id } }));
    expect(afterSave.digestRevision).toBe(beforeSave.digestRevision); expect(afterSave.digestNextAt).toEqual(beforeSave.digestNextAt);
    expect((await digestSettings(f.actor, {}, f.deps)).settings.timezone).toBe("Africa/Casablanca");
    await expect(saveDigestPreferences(f.actor, { ...f.settings, timezone: "invalid" }, "invalid", f.deps)).rejects.toThrow();
  });

  it("bounds digest target queries as inbox volume grows and keeps the scheduled claim and request immutable", async () => {
    const small = await digestFixture(); const large = await digestFixture();
    await withTenant(prisma, large.organization.id, (tx) => tx.notification.createMany({ data: Array.from({ length: 30 }, () => ({ organizationId: large.organization.id, recipientId: large.account.id,
      eventId: randomUUID(), kind: "task_assigned", targetId: large.task.id })) }));
    const measured = new PrismaClient({ datasources: { db: { url: notificationTestDatabaseUrl } }, log: [{ emit: "event", level: "query" }] });
    const queries: string[] = []; measured.$on("query", (event) => { if (event.query.startsWith("SELECT")) queries.push(event.query); });
    try {
      await scheduleDigests(small.organization.id, { ...small.deps, db: measured }); const count = queries.length;
      queries.length = 0; await scheduleDigests(large.organization.id, { ...large.deps, db: measured });
      expect(queries.length).toBe(count); expect(count).toBeLessThan(35);
    } finally { await measured.$disconnect(); }
    const event = await large.event();
    await deliverDigest(event, { ...large.deps, provider: { send: () => Promise.resolve({ id: "immutable-digest" }) } });
    const rows = await withTenant(prisma, large.organization.id, async (tx) => ({
      delivery: await tx.notificationDelivery.findFirstOrThrow({ where: { eventId: event.id } }),
      notice: await tx.notification.findFirstOrThrow({ where: { digestDeliveryId: { not: null } } })
    }));
    for (const data of [{ payloadEncrypted: "replacement" }, { providerId: "replacement" }, { channel: "push" }, { attemptCount: 0 }, { scheduledAt: new Date() }]) {
      await expect(withTenant(prisma, large.organization.id, (tx) => tx.notificationDelivery.update({ where: { id: rows.delivery.id }, data }))).rejects.toThrow();
    }
    await expect(withTenant(prisma, large.organization.id, (tx) => tx.notification.update({ where: { id: rows.notice.id }, data: { digestDeliveryId: null } }))).rejects.toThrow();
  });

  it("changes a digest recipient account email uniquely with an audit trail while preserving account, person and session security", async () => {
    const f = await digestFixture();
    const before = await withTenant(prisma, f.organization.id, async (tx) => {
      await tx.authSession.create({ data: { organizationId: f.organization.id, userAccountId: f.account.id, deviceId: "digest-email-change-verification", sessionVersion: 1, expiresAt: new Date("2030-12-01T00:00:00Z") } });
      return { account: await tx.userAccount.findUniqueOrThrow({ where: { id: f.account.id } }), person: await tx.person.findUniqueOrThrow({ where: { id: f.person.id } }),
        sessions: await tx.authSession.findMany({ where: { userAccountId: f.account.id } }), roles: await tx.roleAssignment.findMany({ where: { userAccountId: f.account.id } }) };
    });
    const scope = { organizationId: f.organization.id };
    const permissions = new Set(["identity:edit"]);
    const actor = { organizationId: f.organization.id, actorId: f.account.id, personId: f.person.id,
      authContext: { organizationId: f.organization.id, userAccountId: f.account.id, permissions, scopes: [scope], assignments: [{ scope, permissions }] } };
    const input = { accountId: f.account.id, personId: f.person.id, email: "OWNER-INBOX@example.test", expectedEmail: f.account.email!, reason: "Owner-authorized staging inbox configuration" };
    await expect(updateAccountEmail({ ...actor, authContext: { ...actor.authContext, permissions: new Set(), assignments: [] } }, input, f.deps)).rejects.toBeInstanceOf(IdentityAuthorizationError);
    await expect(updateAccountEmail(actor, { ...input, email: f.other.email! }, f.deps)).rejects.toBeInstanceOf(IdentityConflictError);
    await expect(updateAccountEmail(actor, { ...input, expectedEmail: "changed@example.test" }, f.deps)).rejects.toBeInstanceOf(IdentityConflictError);
    await expect(updateAccountEmail(actor, { ...input, personId: randomUUID() }, f.deps)).rejects.toThrow();
    await expect(updateAccountEmail({ ...actor, organizationId: randomUUID() }, input, f.deps)).rejects.toBeInstanceOf(IdentityAuthorizationError);
    await updateAccountEmail(actor, input, f.deps); await updateAccountEmail(actor, input, f.deps);
    const after = await withTenant(prisma, f.organization.id, async (tx) => ({ account: await tx.userAccount.findUniqueOrThrow({ where: { id: f.account.id } }), person: await tx.person.findUniqueOrThrow({ where: { id: f.person.id } }),
      sessions: await tx.authSession.findMany({ where: { userAccountId: f.account.id } }), roles: await tx.roleAssignment.findMany({ where: { userAccountId: f.account.id } }),
      audit: await tx.auditLog.findMany({ where: { action: "identity.account.email.update", resourceId: f.account.id } }) }));
    const identity = (row: typeof before.account) => ({ ...row, email: undefined, updatedAt: undefined });
    expect(identity(after.account)).toEqual(identity(before.account)); expect(after.account.email).toBe("owner-inbox@example.test"); expect(after.account.updatedAt).toBeInstanceOf(Date);
    expect(after.person).toEqual(before.person); expect(after.sessions).toEqual(before.sessions); expect(after.roles).toEqual(before.roles); expect(after.audit).toHaveLength(1);
  });

  it("prepares scoped manual WhatsApp drafts with current contacts, routing, locale, minimized data and redacted audits", async () => {
    const org = await prisma.organization.create({ data: { name: "Manual WhatsApp" } });
    const foreign = await prisma.organization.create({ data: { name: "Other WhatsApp tenant" } });
    const f = await withTenant(prisma, org.id, async (tx) => {
      const person = await tx.person.create({ data: { organizationId: org.id, displayName: "Operator", phone: "+212612345678", preferredLocale: "ar" } });
      const account = await tx.userAccount.create({ data: { organizationId: org.id, personId: person.id } });
      const property = await tx.property.create({ data: { organizationId: org.id, name: "Private property", addressLine1: "PRIVATE ADDRESS", city: "Marrakech", propertyType: "Villa", bedrooms: 2, bathrooms: 2, maxGuests: 4, amenities: [], photoUrls: [] } });
      const otherProperty = await tx.property.create({ data: { organizationId: org.id, name: "Other property", addressLine1: "Other", city: "Marrakech", propertyType: "Villa", bedrooms: 2, bathrooms: 2, maxGuests: 4, amenities: [], photoUrls: [] } });
      const reservation = await tx.reservation.create({ data: { organizationId: org.id, propertyId: property.id, reference: "RES-WA-1", source: "MANUAL", guestName: "PRIVATE GUEST", guestEmail: "private@example.test", guestPhone: "+212612345678", guestPreferredLocale: "fr", checkIn: new Date("2027-03-01Z"), checkOut: new Date("2027-03-05Z"), nights: 4, notes: "PRIVATE NOTES", idempotencyKey: randomUUID() } });
      const owner = await tx.owner.create({ data: { organizationId: org.id, displayName: "Owner", phone: "+33612345678", preferredLocale: "en" } });
      await tx.propertyOwner.create({ data: { organizationId: org.id, propertyId: property.id, ownerId: owner.id } });
      const task = await tx.operationTask.create({ data: { organizationId: org.id, propertyId: property.id, reservationId: reservation.id, assignedToUserAccountId: account.id, assignedToPersonId: person.id, titleTranslations: { en: "Inspection & review", fr: "Inspection et contrôle", ar: "فحص ومراجعة" }, type: "ARRIVAL_PREPARATION", dueDate: new Date("2027-03-01Z"), idempotencyKey: randomUUID() } });
      const role = await tx.role.create({ data: { organizationId: org.id, key: "whatsapp-operator", name: "Operator" } });
      for (const key of ["task:view", "reservation:view"]) {
        const [resource, action] = key.split(":"); const permission = await tx.permission.create({ data: { organizationId: org.id, resource, action, key } });
        await tx.rolePermission.create({ data: { organizationId: org.id, roleId: role.id, permissionId: permission.id } });
      }
      await tx.roleAssignment.create({ data: { organizationId: org.id, userAccountId: account.id, personId: person.id, roleId: role.id, scopeType: "property", scopeId: property.id } });
      await new ConfigRuleRepository(tx, org.id).createVersion({ key: "notification.routing.reservation_created", scopeType: "property", scopeId: property.id, effectiveFrom: new Date(0), value: { roles: [], people: [person.id], assigned: false, channels: ["in_app"] }, reason: "Route property notifications" });
      await publishNotification(tx, org.id, { kind: "task_assigned", recipientId: account.id, targetId: task.id }, "whatsapp-task-notice");
      return { person, account, property, otherProperty, reservation, owner, task, role };
    });
    const permissions = new Set(["reservation:view", "reservation:edit", "reservation:assign", "task:view", "task:assign", "guest:view", "guest:edit", "owner:view"]);
    const actor = { organizationId: org.id, accountId: f.account.id, authContext: ownNotificationContext({ organizationId: org.id, userAccountId: f.account.id, permissions, scopes: [{ organizationId: org.id, scopeType: "property" as const, scopeId: f.property.id }] }, f.account.id) };
    const deps = { db: prisma as TenantTransactionRunner, requestId: "whatsapp-scope-test" };
    const source = { type: "reservation", id: f.reservation.id };
    const input = { source, recipient: { kind: "guest", id: f.reservation.id } };
    const options = await whatsappOptions(actor, source, deps);
    expect(options.map((option) => option.kind).sort()).toEqual(["guest", "operations", "owner"]);
    expect(JSON.stringify(options)).not.toContain("+212");
    const measured = new PrismaClient({ datasources: { db: { url: notificationTestDatabaseUrl } }, log: [{ emit: "event", level: "query" }] });
    const queries: string[] = []; measured.$on("query", (event) => { if (event.query.startsWith("SELECT")) queries.push(event.query); });
    try {
      await whatsappOptions(actor, source, { db: measured }); const firstCount = queries.length;
      await withTenant(prisma, org.id, async (tx) => {
        const secondOwner = await tx.owner.create({ data: { organizationId: org.id, displayName: "Second owner" } });
        await tx.propertyOwner.updateMany({ where: { propertyId: f.property.id }, data: { shareBps: 5000 } });
        await tx.propertyOwner.create({ data: { organizationId: org.id, propertyId: f.property.id, ownerId: secondOwner.id, shareBps: 5000, isPrimary: false } });
      });
      queries.length = 0; await whatsappOptions(actor, source, { db: measured });
      expect(queries.length).toBe(firstCount); expect(firstCount).toBeLessThan(24);
    } finally { await measured.$disconnect(); }
    const french = await prepareWhatsapp(actor, input, deps);
    expect(french.locale).toBe("fr"); expect(french.message).toContain("Bonjour"); expect(french.message).toContain("1 mars 2027");
    for (const locale of ["en", "fr", "ar"] as const) {
      const draft = await prepareWhatsapp(actor, { ...input, locale }, deps);
      expect(new URL(draft.url).searchParams.get("text")).toBe(draft.message);
      expect(draft.message).not.toMatch(/PRIVATE|private@example|612345678/u);
    }
    expect((await prepareWhatsapp(actor, { source, recipient: { kind: "owner", id: f.owner.id } }, deps)).phone).toBe("+33612345678");
    expect((await prepareWhatsapp(actor, { source, recipient: { kind: "operations", id: f.account.id } }, deps)).locale).toBe("ar");
    const notice = await withTenant(prisma, org.id, (tx) => tx.notification.findFirstOrThrow({ where: { targetId: f.task.id } }));
    const noticeSource = { type: "notification", id: notice.id };
    expect((await prepareWhatsapp(actor, { source: noticeSource, recipient: { kind: "operations", id: f.account.id } }, deps)).message).toContain("فحص ومراجعة");
    const denied = { ...actor, authContext: ownNotificationContext({ ...actor.authContext, assignments: undefined, permissions: new Set(["reservation:view", "task:view"]), scopes: [{ organizationId: org.id, scopeType: "property", scopeId: f.property.id }] }, f.account.id) };
    expect(await whatsappOptions(denied, source, deps)).toEqual([]);
    expect((await whatsappPage(denied, source, deps)).contact).toBeNull();
    await expect(saveWhatsappGuestContact(denied, { source, phone: "+447911123456", locale: "en" }, deps)).rejects.toBeInstanceOf(NotificationAccessError);
    await expect(prepareWhatsapp(denied, input, deps)).rejects.toBeInstanceOf(NotificationAccessError);
    const mixedScope = { ...actor, authContext: { ...actor.authContext, assignments: [
      { permissions: new Set(["reservation:view"]), scope: { organizationId: org.id, scopeType: "property" as const, scopeId: f.property.id } },
      { permissions: new Set(["guest:view"]), scope: { organizationId: org.id, scopeType: "property" as const, scopeId: f.otherProperty.id } }
    ] } };
    expect(await whatsappOptions(mixedScope, source, deps)).toEqual([]);
    const wrongScope = { ...actor, authContext: { ...actor.authContext, assignments: undefined, scopes: [{ organizationId: org.id, scopeType: "property" as const, scopeId: f.otherProperty.id }] } };
    await expect(whatsappOptions(wrongScope, source, deps)).rejects.toBeInstanceOf(NotificationAccessError);
    await expect(prepareWhatsapp({ ...actor, organizationId: foreign.id, authContext: { ...actor.authContext, organizationId: foreign.id } }, input, deps)).rejects.toBeInstanceOf(NotificationAccessError);
    await expect(prepareWhatsapp(actor, { ...input, recipient: { kind: "guest", id: randomUUID() } }, deps)).rejects.toBeInstanceOf(NotificationAccessError);
    for (const [phone, code] of [[null, "missingPhone"], ["not-a-number", "invalidPhone"]] as const) {
      await withTenant(prisma, org.id, (tx) => tx.reservation.update({ where: { id: f.reservation.id }, data: { guestPhone: phone } }));
      await expect(prepareWhatsapp(actor, input, deps)).rejects.toMatchObject({ code });
    }
    expect(new WhatsappPhoneError("invalidPhone").code).toBe("invalidPhone");
    await saveWhatsappGuestContact(actor, { source, phone: "+447911123456", locale: "en" }, deps);
    const connection = new PrismaClient({ datasources: { db: { url: notificationTestDatabaseUrl } } });
    try { expect((await whatsappPage(actor, source, { db: connection })).contact).toEqual({ phone: "+447911123456", locale: "en" }); } finally { await connection.$disconnect(); }
    await expect(prepareWhatsapp(actor, input, { ...deps, fingerprint: french.fingerprint }, "opened")).rejects.toBeInstanceOf(NotificationAccessError);
    const updated = await prepareWhatsapp(actor, input, deps);
    expect((await prepareWhatsapp(actor, input, { ...deps, fingerprint: updated.fingerprint }, "opened")).phone).toBe("+447911123456");
    await withTenant(prisma, org.id, async (tx) => {
      await tx.propertyOwner.updateMany({ where: { propertyId: f.property.id, ownerId: f.owner.id }, data: { archivedAt: new Date() } });
      await tx.propertyOwner.updateMany({ where: { propertyId: f.property.id, ownerId: { not: f.owner.id } }, data: { shareBps: 10000, isPrimary: true } });
    });
    await expect(prepareWhatsapp(actor, { source, recipient: { kind: "owner", id: f.owner.id } }, deps)).rejects.toBeInstanceOf(NotificationAccessError);
    await withTenant(prisma, org.id, (tx) => tx.roleAssignment.updateMany({ where: { userAccountId: f.account.id }, data: { archivedAt: new Date() } }));
    expect((await whatsappOptions(actor, source, deps)).map((option) => option.kind)).not.toContain("operations");
    const audits = await withTenant(prisma, org.id, (tx) => tx.auditLog.findMany({ where: { action: { startsWith: "notification.whatsapp." } } }));
    expect(audits.filter((audit) => audit.action === "notification.whatsapp.opened")).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toMatch(/PRIVATE|612345678|7911123456|wa\.me|Bonjour/u);
    const contactAudit = await withTenant(prisma, org.id, (tx) => tx.auditLog.findFirstOrThrow({ where: { action: "reservation.guest_contact.updated" } }));
    expect(JSON.stringify(contactAudit)).not.toContain("7911123456");
    await expect(withTenant(prisma, org.id, (tx) => tx.auditLog.update({ where: { id: audits[0].id }, data: { action: "changed" } }))).rejects.toThrow();
  });

  it("persists encrypted browser subscriptions with own-session authorization, tenant FKs, audited revocation and mandatory security history", async () => {
    const f = await pushFixture(); const input = f.subscription("lifecycle");
    await expect(savePushSubscription(f.actor, { ...input, keys: { ...input.keys, p256dh: "A".repeat(87) } }, f.deps)).rejects.toBeInstanceOf(NotificationAccessError);
    const saved = await savePushSubscription(f.actor, input, f.deps);
    expect(await savePushSubscription(f.actor, input, f.deps)).toEqual(saved);
    expect((await pushSettings(f.actor, {}, f.deps)).subscriptions).toHaveLength(1);
    const stored = await withTenant(prisma, f.organization.id, (tx) => tx.pushSubscription.findFirstOrThrow());
    expect(stored.encrypted).not.toContain(input.endpoint); expect(stored.encrypted).not.toContain(input.keys.auth);
    const denied = { ...f.actor, authContext: { ...f.actor.authContext, permissions: new Set<string>() } };
    await expect(savePushSubscription(denied, input, f.deps)).rejects.toBeInstanceOf(NotificationAccessError);
    await expect(pushSettings(denied, {}, f.deps)).rejects.toBeInstanceOf(NotificationAccessError);
    const other = await pushFixture();
    expect((await pushSettings(other.actor, {}, other.deps)).subscriptions).toEqual([]);
    await revokePushSubscription(other.actor, { id: saved.id, reason: "user_disabled" }, other.deps);
    expect((await pushSettings(f.actor, {}, f.deps)).subscriptions).toHaveLength(1);
    await expect(savePushSubscription({ ...f.actor, sessionId: other.session.id }, f.subscription("foreign-session"), f.deps)).rejects.toThrow();
    await expect(withTenant(prisma, other.organization.id, (tx) => tx.pushSubscription.create({ data: { organizationId: other.organization.id, userAccountId: f.account.id, sessionId: other.session.id, endpointHash: "foreign", encrypted: "invalid", vapidPublicKey: other.env.VAPID_PUBLIC_KEY } }))).rejects.toThrow();
    const second = await withTenant(prisma, f.organization.id, (tx) => tx.userAccount.create({ data: { organizationId: f.organization.id, personId: f.person.id } }));
    const secondActor = { ...f.actor, accountId: second.id, authContext: ownNotificationContext({ organizationId: f.organization.id, permissions: new Set<string>(), scopes: [] }, second.id) };
    await expect(savePushSubscription(secondActor, input, f.deps)).rejects.toThrow();
    await revokePushSubscription(f.actor, { id: saved.id, reason: "permission_revoked" }, f.deps);
    expect((await pushSettings(f.actor, {}, f.deps)).subscriptions).toEqual([]);
    await savePushSubscription(f.actor, input, f.deps);
    await saveNotificationPreferences(f.actor, { ...defaultNotificationPreferences(), in_app: { enabled: false, account: false, operations: false, security: true }, push: { enabled: false, account: false, operations: false } }, f.deps);
    await withTenant(prisma, f.organization.id, (tx) => publishNotification(tx, f.organization.id, { kind: "security_session_revoked", recipientId: f.account.id, targetId: f.account.id }, "mandatory-security"));
    expect((await getNotificationPage(f.actor, {}, f.deps)).items.map((row) => row.kind)).toEqual(["security_session_revoked"]);
    const audit = await withTenant(prisma, f.organization.id, (tx) => tx.auditLog.findMany({ where: { action: { startsWith: "notification.push." } } }));
    expect(audit.filter((row) => row.action === "notification.push.subscribe")).toHaveLength(2);
    expect(audit.filter((row) => row.action === "notification.push.revoke")).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(input.endpoint); expect(JSON.stringify(audit)).not.toContain(input.keys.auth);
    await expect(withTenant(prisma, f.organization.id, (tx) => tx.pushSubscription.delete({ where: { id: saved.id } }))).rejects.toThrow(/cannot be deleted/u);
  });

  it("commits per-browser delivery diagnostics, retries only failed devices, invalidates 410 subscriptions and deduplicates concurrent replays", async () => {
    const f = await pushFixture();
    for (const name of ["accepted", "transient", "expired"]) await savePushSubscription(f.actor, f.subscription(name), f.deps);
    const calls: string[] = []; let fail = true;
    const channel = new WebPushNotificationChannel(f.env, (subscription, payload, options) => {
      webpush.generateRequestDetails(subscription, payload ?? undefined, options); // Real encryption/signing, test-only transport.
      const name = subscription.endpoint.split("/").at(-1)!; calls.push(name);
      if (name === "expired" || (name === "transient" && fail)) return Promise.reject(Object.assign(new Error("PRIVATE ENDPOINT MUST NOT LEAK"), { statusCode: name === "expired" ? 410 : 503, headers: { "retry-after": "120" } }));
      return Promise.resolve({ statusCode: 201, headers: {}, body: "" });
    });
    const event = await f.publish("push-delivery"); await f.publish("push-delivery"); const now = new Date();
    const handlers = { [notificationChannelEventType]: (outbox: typeof event) => deliverPushChannel(outbox, { ...f.deps, channel, now }) };
    expect(await dispatchOutboxBatch(prisma, f.organization.id, handlers, { now, errorReporter: async () => {} })).toMatchObject({ failed: 1 });
    let history = (await pushSettings(f.actor, {}, f.deps)).items;
    expect(history).toHaveLength(3); expect(history.map((row) => row.status).sort()).toEqual(["ACCEPTED", "FAILED", "PENDING"]);
    expect(JSON.stringify(history)).not.toContain("PRIVATE");
    expect((await pushSettings(f.actor, {}, f.deps)).subscriptions).toHaveLength(2);
    expect(history.find((row) => row.status === "PENDING")?.nextAttemptAt).toBe(new Date(now.getTime() + 120000).toISOString());
    fail = false; const later = new Date(now.getTime() + 120001);
    await Promise.all(Array.from({ length: 3 }, () => deliverPushChannel(event, { ...f.deps, channel, now: later }).catch((error: unknown) => { expect((error as Error).message).toBe("push_delivery_failed"); })));
    expect(calls.filter((name) => name === "accepted")).toHaveLength(1); expect(calls.filter((name) => name === "transient")).toHaveLength(2); expect(calls.filter((name) => name === "expired")).toHaveLength(1);
    history = (await pushSettings(f.actor, {}, f.deps)).items;
    const accepted = history.find((row) => row.status === "ACCEPTED")!;
    expect(await pushRecord(f.actor, accepted.id, "display", f.deps)).toMatchObject({ locale: "fr", url: "/fr/app" });
    await pushRecord(f.actor, accepted.id, "displayed", f.deps);
    await expect(pushRecord(f.actor, accepted.id, "display", f.deps)).rejects.toBeInstanceOf(NotificationAccessError);
    await pushRecord(f.actor, accepted.id, "open", f.deps);
    await pushRecord(f.actor, accepted.id, "open", f.deps);
    const readAt = (await getNotificationPage(f.actor, {}, f.deps)).items[0].readAt; expect(readAt).not.toBeNull();
    const foreign = await pushFixture(); await expect(pushRecord(foreign.actor, accepted.id, "open", foreign.deps)).rejects.toBeInstanceOf(NotificationAccessError);
    expect((await pushSettings(foreign.actor, {}, foreign.deps)).items).toEqual([]);
    await withTenant(prisma, f.organization.id, (tx) => tx.authSession.update({ where: { id: f.session.id }, data: { revokedAt: new Date() } }));
    await expect(pushRecord(f.actor, accepted.id, "display", f.deps)).rejects.toBeInstanceOf(NotificationAccessError);
    await expect(withTenant(prisma, f.organization.id, (tx) => tx.notificationDelivery.update({ where: { id: accepted.id }, data: { status: "PENDING" } }))).rejects.toThrow(/cannot be rewritten/u);
    await expect(withTenant(prisma, f.organization.id, (tx) => tx.notificationDelivery.delete({ where: { id: accepted.id } }))).rejects.toThrow(/cannot be deleted/u);
  });

  it("rechecks property permissions, consent, session expiry and key rotation before network delivery, and exhausts configured retries", async () => {
    const f = await pushFixture(); const saved = await savePushSubscription(f.actor, f.subscription("scope"), f.deps);
    const task = await withTenant(prisma, f.organization.id, async (tx) => {
      const property = await tx.property.create({ data: { organizationId: f.organization.id, name: "Push villa", addressLine1: "Test", city: "Marrakech", propertyType: "Villa", bedrooms: 2, bathrooms: 2, maxGuests: 4, amenities: [], photoUrls: [] } });
      const role = await tx.role.create({ data: { organizationId: f.organization.id, key: "push-worker", name: "Worker" } });
      const permission = await tx.permission.create({ data: { organizationId: f.organization.id, key: "task:view", resource: "task", action: "view" } });
      await tx.rolePermission.create({ data: { organizationId: f.organization.id, roleId: role.id, permissionId: permission.id } });
      // This test revokes an existing grant; avoid coupling that precondition to
      // sub-millisecond differences between the application and database clocks.
      const assignment = await tx.roleAssignment.create({ data: { organizationId: f.organization.id, personId: f.person.id, userAccountId: f.account.id, roleId: role.id, scopeType: "property", scopeId: property.id, validFrom: new Date(0) } });
      const task = await tx.operationTask.create({ data: { organizationId: f.organization.id, propertyId: property.id, type: "CLEANING", state: "PLANNED", assignedToUserAccountId: f.account.id, dueDate: new Date(), titleTranslations: { en: "Test", fr: "Test" }, idempotencyKey: randomUUID() } });
      await new ConfigRuleRepository(tx, f.organization.id).createVersion({ key: "notification.routing.task_assigned", scopeType: "organization", effectiveFrom: new Date(0), value: { roles: [], people: [], assigned: true, channels: ["push"] }, reason: "Task browser routing" });
      await publishNotification(tx, f.organization.id, { kind: "task_assigned", recipientId: f.account.id, targetId: task.id }, "task-push");
      return { task, assignment };
    });
    const event = await withTenant(prisma, f.organization.id, (tx) => tx.outboxEvent.findFirstOrThrow({ where: { type: notificationChannelEventType, status: "PENDING" } }));
    await withTenant(prisma, f.organization.id, (tx) => tx.roleAssignment.update({ where: { id: task.assignment.id }, data: { archivedAt: new Date() } }));
    let calls = 0; const channel = { notify: () => { calls++; return Promise.reject(new Error("private transport")); } };
    await deliverPushChannel(event, { ...f.deps, channel }); expect(calls).toBe(0);
    expect((await pushSettings(f.actor, {}, f.deps)).items[0].status).toBe("SUPPRESSED");
    await withTenant(prisma, f.organization.id, async (tx) => { await new ConfigRuleRepository(tx, f.organization.id).createVersion({ key: "notification.push.delivery_policy", scopeType: "organization", effectiveFrom: new Date(0), value: { maxAttempts: 2, backoffSeconds: 1, maxBackoffSeconds: 1, ttlSeconds: 60 }, reason: "Test retry exhaustion" }); });
    const retry = await f.publish("retry-exhaustion"); const now = new Date();
    await expect(deliverPushChannel(retry, { ...f.deps, channel, now })).rejects.toThrow("push_delivery_retry");
    await expect(deliverPushChannel(retry, { ...f.deps, channel, now: new Date(now.getTime() + 1001) })).rejects.toThrow("push_delivery_failed"); expect(calls).toBe(2);
    const rotation = await f.publish("rotated-keys"); const pair = webpush.generateVAPIDKeys();
    const rotatedDeps = { ...f.deps, env: { ...f.env, VAPID_PUBLIC_KEY: pair.publicKey, VAPID_PRIVATE_KEY: pair.privateKey } };
    await expect(savePushSubscription(f.actor, f.subscription("scope"), rotatedDeps)).rejects.toThrow(/must be renewed/u);
    expect((await pushSettings(f.actor, {}, rotatedDeps)).subscriptions).toHaveLength(0);
    await deliverPushChannel(rotation, { ...rotatedDeps, channel }); expect(calls).toBe(2);
    expect((await pushSettings(f.actor, {}, f.deps)).subscriptions).toHaveLength(0);
    await savePushSubscription(f.actor, f.subscription("scope"), f.deps);
    const consent = await f.publish("withdrawn-consent");
    await saveNotificationPreferences(f.actor, { ...defaultNotificationPreferences(), push: { enabled: false, account: false, operations: false } }, f.deps);
    await deliverPushChannel(consent, { ...f.deps, channel }); expect(calls).toBe(2);
    await revokePushSubscription(f.actor, { id: saved.id, reason: "logout" }, f.deps);
    await saveNotificationPreferences(f.actor, { ...defaultNotificationPreferences(), push: { enabled: true, account: true, operations: true } }, f.deps);
    const none = await f.publish("no-active-browser"); await deliverPushChannel(none, { ...f.deps, channel });
    expect((await pushSettings(f.actor, {}, f.deps)).items[0].status).toBe("NO_SUBSCRIPTION");
  });

  it("persists authorized tenant preferences, rejects invalid and mandatory opt-outs, and audits serialized changes", async () => {
    const org = await prisma.organization.create({ data: { name: `Preference test ${randomUUID()}` } });
    const other = await prisma.organization.create({ data: { name: `Preference isolation ${randomUUID()}` } });
    const fixture = await withTenant(prisma, org.id, async (tx) => {
      const person = await tx.person.create({ data: { organizationId: org.id, displayName: "Preferences" } });
      const one = await tx.userAccount.create({ data: { organizationId: org.id, personId: person.id } });
      const two = await tx.userAccount.create({ data: { organizationId: org.id, personId: person.id } });
      return { one, two };
    });
    const actor = { organizationId: org.id, accountId: fixture.one.id,
      authContext: ownNotificationContext({ organizationId: org.id, permissions: new Set<string>(), scopes: [] }, fixture.one.id) };
    const deps = { db: prisma as TenantTransactionRunner, requestId: randomUUID() };
    const defaults = defaultNotificationPreferences();
    const changed = { ...defaults, in_app: { ...defaults.in_app, account: false } };
    expect(await getNotificationPreferences(actor, deps)).toEqual(defaults);
    const denied = [
      { ...actor, organizationId: other.id },
      { ...actor, accountId: fixture.two.id },
      { ...actor, authContext: { ...actor.authContext, permissions: new Set<string>(), assignments: [] } },
      { ...actor, authContext: { ...actor.authContext, scopes: [], assignments: [{ scope: { organizationId: other.id }, permissions: actor.authContext.permissions }] } },
      { ...actor, organizationId: other.id, authContext: ownNotificationContext({ organizationId: other.id, permissions: new Set<string>(), scopes: [] }, fixture.one.id) }
    ];
    for (const forbidden of denied) {
      await expect(getNotificationPreferences(forbidden, deps)).rejects.toBeInstanceOf(NotificationAccessError);
      await expect(saveNotificationPreferences(forbidden, changed, deps)).rejects.toBeInstanceOf(NotificationAccessError);
    }
    await saveNotificationPreferences(actor, changed, deps);
    for (const invalid of [{ ...changed, userAccountId: fixture.two.id }, { ...changed, in_app: { ...changed.in_app, security: false } },
      { ...changed, email: { security: false } }, { ...changed, push: true }, { in_app: {} }]) {
      await expect(saveNotificationPreferences(actor, invalid, deps)).rejects.toThrow();
      expect(await getNotificationPreferences(actor, deps)).toEqual(changed);
    }
    const fresh = new PrismaClient({ datasources: { db: { url: notificationTestDatabaseUrl } } });
    try { expect(await getNotificationPreferences(actor, { db: fresh })).toEqual(changed); } finally { await fresh.$disconnect(); }
    expect(await getNotificationPreferences({ ...actor, accountId: fixture.two.id,
      authContext: ownNotificationContext({ organizationId: org.id, permissions: new Set<string>(), scopes: [] }, fixture.two.id) }, deps)).toEqual(defaults);
    await withTenant(prisma, other.id, async (tx) => {
      expect(await tx.notificationPreference.findMany({ where: { userAccountId: fixture.one.id } })).toEqual([]);
    });
    for (const data of [{ organizationId: other.id, userAccountId: fixture.one.id }, { organizationId: org.id, userAccountId: randomUUID() }]) {
      await expect(withTenant(prisma, other.id, (tx) => tx.notificationPreference.create({ data }))).rejects.toThrow();
    }
    for (const data of [{ inAppSecurity: false }, { emailSecurity: false }]) {
      await expect(withTenant(prisma, org.id, (tx) => tx.notificationPreference.updateMany({ where: { userAccountId: fixture.one.id }, data }))).rejects.toThrow();
    }
    await Promise.all([saveNotificationPreferences(actor, defaults, deps), saveNotificationPreferences(actor, { ...changed, in_app: { ...changed.in_app, operations: false } }, deps)]);
    const audits = await withTenant(prisma, org.id, (tx) => tx.auditLog.findMany({ where: { action: "notification.preferences.update", resourceId: fixture.one.id }, orderBy: { id: "asc" } }));
    expect(audits).toHaveLength(3);
    expect(audits[0]).toMatchObject({ actorId: fixture.one.id, before: { inApp: defaults.in_app, emailSecurity: true }, after: { inApp: changed.in_app, emailSecurity: true } });
    expect(audits[1].before).toEqual(audits[0].after);
    expect(audits[2].before).toEqual(audits[1].after);
    await withTenant(prisma, org.id, (tx) => tx.userAccount.update({ where: { id: fixture.one.id }, data: { status: "SUSPENDED" } }));
    await expect(getNotificationPreferences(actor, deps)).rejects.toBeInstanceOf(NotificationAccessError);
    await expect(saveNotificationPreferences(actor, changed, deps)).rejects.toBeInstanceOf(NotificationAccessError);
  });

  it("applies category and channel preferences in the real delivery pipeline while preserving security and terminal suppression", async () => {
    const org = await prisma.organization.create({ data: { name: `Preference delivery ${randomUUID()}` } });
    const fixture = await withTenant(prisma, org.id, async (tx) => {
      const person = await tx.person.create({ data: { organizationId: org.id, displayName: "Preference delivery" } });
      const account = await tx.userAccount.create({ data: { organizationId: org.id, personId: person.id, email: `preference-${randomUUID()}@example.test` } });
      const property = await tx.property.create({ data: { organizationId: org.id, name: "Preference villa", addressLine1: "Test", city: "Marrakech", propertyType: "Villa", bedrooms: 2, bathrooms: 2, maxGuests: 4, amenities: [], photoUrls: [] } });
      const role = await tx.role.create({ data: { organizationId: org.id, key: "preference-worker", name: "Preference worker" } });
      const permission = await tx.permission.create({ data: { organizationId: org.id, key: "task:view", resource: "task", action: "view" } });
      await tx.rolePermission.create({ data: { organizationId: org.id, roleId: role.id, permissionId: permission.id } });
      await tx.roleAssignment.create({ data: { organizationId: org.id, personId: person.id, userAccountId: account.id, roleId: role.id, scopeType: "property", scopeId: property.id } });
      const task = await tx.operationTask.create({ data: { organizationId: org.id, propertyId: property.id, type: "CLEANING", state: "PLANNED", assignedToUserAccountId: account.id, dueDate: new Date(), titleTranslations: { en: "Test", fr: "Test" }, idempotencyKey: randomUUID() } });
      const session = await tx.authSession.create({ data: { organizationId: org.id, userAccountId: account.id, deviceId: "preference-test", sessionVersion: 1, expiresAt: new Date(Date.now() + 3600000) } });
      return { person, account, task, session };
    });
    const actor = { organizationId: org.id, accountId: fixture.account.id,
      authContext: ownNotificationContext({ organizationId: org.id, permissions: new Set<string>(), scopes: [] }, fixture.account.id) };
    const deps = { db: prisma as TenantTransactionRunner, requestId: randomUUID(), origin: "http://localhost:3000" };
    const defaults = defaultNotificationPreferences();
    const send = async (kind: "language_updated" | "task_assigned", key: string) => withTenant(prisma, org.id, (tx) => publishNotification(tx, org.id,
      { kind, recipientId: fixture.account.id, targetId: kind === "task_assigned" ? fixture.task.id : fixture.account.id }, key));
    await saveNotificationPreferences(actor, { ...defaults, in_app: { ...defaults.in_app, account: false } }, deps);
    await updateOwnPreferredLocale({ organizationId: org.id, actorId: actor.accountId, personId: fixture.person.id, authContext: actor.authContext }, "fr", deps);
    await send("task_assigned", "task-enabled");
    expect((await getNotificationPage(actor, {}, deps)).items.map((item) => item.kind)).toEqual(["task_assigned"]);
    await saveNotificationPreferences(actor, { ...defaults, in_app: { ...defaults.in_app, operations: false } }, deps);
    await send("task_assigned", "task-disabled");
    await send("language_updated", "account-enabled");
    expect((await getNotificationPage(actor, {}, deps)).unreadCount).toBe(2);
    await saveNotificationPreferences(actor, { ...defaults, in_app: { ...defaults.in_app, enabled: false } }, deps);
    await send("language_updated", "channel-disabled");
    await send("task_assigned", "channel-disabled-task");
    const identityContext = { organizationId: org.id, actorId: actor.accountId, personId: fixture.person.id,
      authContext: { organizationId: org.id, permissions: new Set(["identity:override"]), scopes: [{ organizationId: org.id }] } };
    await revokeSession(identityContext, fixture.session.id, deps);
    const inbox = await getNotificationPage(actor, {}, deps);
    expect(inbox.unreadCount).toBe(3);
    const security = inbox.items.find((item) => item.kind === "security_session_revoked")!;
    expect(await openNotification(actor, security.id, "fr", deps)).toBe("/fr/app/security");
    const recoveryContext = { ...identityContext, authContext: { ...identityContext.authContext, permissions: new Set(["identity:edit"]) } };
    await issueRecoveryCode(recoveryContext, actor.accountId, deps);
    const sent: string[] = [];
    const handlers = createInngestOutboxHandlers({ APP_URL: "http://localhost:3000" }, undefined, {
      send: (input) => { sent.push(input.template); return Promise.resolve({ id: "postgres-test-transport" }); }
    });
    expect(await dispatchOutboxBatch(prisma, org.id, handlers)).toMatchObject({ dispatched: 2, failed: 0 });
    expect(sent).toEqual(["notification.system", "identity.recovery"]);
    await saveNotificationPreferences(actor, defaults, deps);
    const events = await withTenant(prisma, org.id, (tx) => tx.outboxEvent.findMany({ where: { organizationId: org.id, type: "notification.requested" } }));
    expect(events).toHaveLength(7);
    expect(events.every((event) => event.status === "DISPATCHED")).toBe(true);
    for (const event of events) await deliverNotificationEvent(event, deps);
    expect((await getNotificationPage(actor, {}, deps)).unreadCount).toBe(3);
    await send("language_updated", "channel-disabled");
    expect((await getNotificationPage(actor, {}, deps)).unreadCount).toBe(3);
  });

  it("persists recipient notifications, denies tenant and recipient access, and replays events without duplicate unread counts", async () => {
    const org = await prisma.organization.create({ data: { name: `Notification integration ${randomUUID()}` } });
    const foreignOrg = await prisma.organization.create({ data: { name: `Notification isolation ${randomUUID()}` } });
    const accounts = await withTenant(prisma, org.id, async (tx) => {
      const person = await tx.person.create({ data: { organizationId: org.id, displayName: "Notification test" } });
      const one = await tx.userAccount.create({ data: { organizationId: org.id, personId: person.id } });
      const two = await tx.userAccount.create({ data: { organizationId: org.id, personId: person.id } });
      return { one, two, person };
    });
    const context = (accountId: string, organizationId = org.id) => ({ organizationId, accountId,
      authContext: ownNotificationContext({ organizationId, permissions: new Set<string>(), scopes: [{ organizationId }] }, accountId) });
    const actor = context(accounts.one.id);
    const deps = { db: prisma as TenantTransactionRunner, requestId: randomUUID() };
    // The actual business service, not a seeded notification, produces the first event.
    await updateOwnPreferredLocale({ organizationId: org.id, actorId: accounts.one.id, personId: accounts.person.id, authContext: actor.authContext }, "fr", deps);
    const first = await getNotificationPage(actor, {}, deps);
    expect(first.unreadCount).toBe(1);
    expect(first.items[0]).toMatchObject({ kind: "language_updated", readAt: null, available: true });
    expect(first.items[0]).not.toHaveProperty("targetId");
    const event = await withTenant(prisma, org.id, (tx) => tx.outboxEvent.findFirstOrThrow({ where: { organizationId: org.id, idempotencyKey: `notification:language:${accounts.one.id}:${deps.requestId}` } }));
    expect(event.status).toBe("DISPATCHED");
    await Promise.all([deliverNotificationEvent(event, deps), deliverNotificationEvent(event, deps)]);
    await createInngestOutboxHandlers({})[event.type](event);
    expect((await getNotificationPage(actor, {}, deps)).unreadCount).toBe(1);
    expect((await getNotificationPage(context(accounts.two.id), {}, deps)).items).toEqual([]);
    const id = first.items[0].id;
    await expect(readNotification(context(accounts.two.id), id, deps)).rejects.toBeInstanceOf(NotificationAccessError);
    await expect(openNotification(context(accounts.one.id, foreignOrg.id), id, "en", deps)).rejects.toBeInstanceOf(NotificationAccessError);
    await expect(readNotification({ ...actor, organizationId: foreignOrg.id }, id, deps)).rejects.toBeInstanceOf(NotificationAccessError);
    await withTenant(prisma, foreignOrg.id, async (tx) => {
      expect(await tx.notification.findMany({ where: { id } })).toEqual([]);
      await expect(tx.notification.create({ data: { organizationId: foreignOrg.id, recipientId: accounts.one.id, eventId: event.id, kind: "language_updated", targetId: accounts.one.id } })).rejects.toThrow();
    });
    await Promise.all([readNotification(actor, id, deps), readNotification(actor, id, deps)]);
    const read = await getNotificationPage(actor, {}, deps);
    expect(read.unreadCount).toBe(0);
    expect(read.items[0].readAt).not.toBeNull();
    expect(await openNotification(actor, id, "fr", deps)).toBe("/fr/app");
    await withTenant(prisma, org.id, async (tx) => {
      expect(await tx.auditLog.count({ where: { organizationId: org.id, action: "notification.read", resourceId: id } })).toBe(1);
    });
    await expect(withTenant(prisma, org.id, (tx) => tx.notification.update({ where: { id }, data: { readAt: null } }))).rejects.toThrow("first notification read timestamp");
    await expect(withTenant(prisma, org.id, (tx) => tx.notification.delete({ where: { id } }))).rejects.toThrow("append-only");
    // Many real events with identical times exercise the UUID keyset tie breaker.
    await withTenant(prisma, org.id, async (tx) => {
      for (let index = 0; index < 23; index += 1) await publishNotification(tx, org.id, { kind: "language_updated", recipientId: accounts.one.id, targetId: accounts.one.id }, `notification:pagination:${index}`);
    });
    const pageOne = await getNotificationPage(actor, {}, deps);
    const pageTwo = await getNotificationPage(actor, { cursor: pageOne.nextCursor }, deps);
    expect(pageOne.items).toHaveLength(20);
    expect(pageTwo.items).toHaveLength(4);
    expect(new Set([...pageOne.items, ...pageTwo.items].map((item) => item.id)).size).toBe(24);
    expect(pageOne.unreadCount).toBe(23);
    const freshConnection = new PrismaClient({ datasources: { db: { url: notificationTestDatabaseUrl } } });
    try {
      const persisted = await getNotificationPage(actor, {}, { db: freshConnection });
      expect(persisted).toEqual(pageOne);
    } finally { await freshConnection.$disconnect(); }
  });

  it("rechecks task record permissions after notification delivery and batches target authorization", async () => {
    const org = await prisma.organization.create({ data: { name: `Notification task ${randomUUID()}` } });
    const fixture = await withTenant(prisma, org.id, async (tx) => {
      const person = await tx.person.create({ data: { organizationId: org.id, displayName: "Assigned worker" } });
      const account = await tx.userAccount.create({ data: { organizationId: org.id, personId: person.id } });
      const property = await tx.property.create({ data: { organizationId: org.id, name: "Test notification villa", addressLine1: "Test", city: "Marrakech", propertyType: "Villa", bedrooms: 2, bathrooms: 2, maxGuests: 4, amenities: [], photoUrls: [] } });
      const role = await tx.role.create({ data: { organizationId: org.id, key: "notification-worker", name: "Assigned worker" } });
      const permission = await tx.permission.create({ data: { organizationId: org.id, key: "task:view", resource: "task", action: "view" } });
      await tx.rolePermission.create({ data: { organizationId: org.id, roleId: role.id, permissionId: permission.id } });
      await tx.roleAssignment.create({ data: { organizationId: org.id, personId: person.id, userAccountId: account.id, roleId: role.id, scopeType: "property", scopeId: property.id, conditions: { assignedToMe: true }, validFrom: new Date(0) } });
      const task = await tx.operationTask.create({ data: { organizationId: org.id, propertyId: property.id, assignedToUserAccountId: account.id,
        type: "ARRIVAL_PREPARATION", dueDate: new Date("2026-10-16"), titleTranslations: { en: "Private record title" }, idempotencyKey: randomUUID() } });
      await publishNotification(tx, org.id, { kind: "task_assigned", recipientId: account.id, targetId: task.id }, `notification:task:${task.id}`);
      for (let index = 0; index < 19; index += 1) {
        const another = await tx.operationTask.create({ data: { organizationId: org.id, propertyId: property.id, assignedToUserAccountId: account.id,
          type: "ARRIVAL_PREPARATION", dueDate: new Date("2026-10-16"), titleTranslations: { en: "Private record title" }, idempotencyKey: randomUUID() } });
        await publishNotification(tx, org.id, { kind: "task_assigned", recipientId: account.id, targetId: another.id }, `notification:task:${another.id}`);
      }
      return { account, property, task };
    });
    const actor = { organizationId: org.id, accountId: fixture.account.id, authContext: ownNotificationContext({ organizationId: org.id,
      permissions: new Set(["task:view"]), scopes: [{ organizationId: org.id, scopeType: "property" as const, scopeId: fixture.property.id }],
      assignments: [{ scope: { organizationId: org.id, scopeType: "property", scopeId: fixture.property.id }, permissions: new Set(["task:view"]), conditions: { assignedToMe: true } }] }, fixture.account.id) };
    const deps = { db: prisma as TenantTransactionRunner };
    const page = await getNotificationPage(actor, {}, deps);
    expect(page.items).toHaveLength(20);
    const item = page.items.at(-1)!;
    expect(page.items[0].available).toBe(true);
    const measured = new PrismaClient({ datasources: { db: { url: notificationTestDatabaseUrl } }, log: [{ emit: "event", level: "query" }] });
    const queries: string[] = [];
    measured.$on("query", (event) => { queries.push(event.query); });
    try {
      await getNotificationPage(actor, {}, { db: measured });
      expect(queries.filter((query) => query.startsWith("SELECT"))).toHaveLength(5);
    } finally { await measured.$disconnect(); }
    expect(await openNotification(actor, item.id, "en", deps)).toBe(`/en/app/field/${fixture.task.id}`);
    const denied = { ...actor, authContext: ownNotificationContext({ organizationId: org.id, permissions: new Set<string>(), scopes: [{ organizationId: org.id }] }, actor.accountId) };
    expect((await getNotificationPage(denied, {}, deps)).items[0].available).toBe(false);
    await expect(openNotification(denied, item.id, "en", deps)).rejects.toBeInstanceOf(NotificationAccessError);
    await withTenant(prisma, org.id, (tx) => tx.operationTask.update({ where: { id: fixture.task.id }, data: { assignedToUserAccountId: null } }));
    await expect(openNotification(actor, item.id, "en", deps)).rejects.toBeInstanceOf(NotificationAccessError);
    expect((await getNotificationPage(actor, {}, deps)).unreadCount).toBe(20);
    await readNotification(actor, item.id, deps);
    expect((await getNotificationPage(actor, {}, deps)).unreadCount).toBe(19);
  });

  it("routes events by effective property configuration with scoped roles, people, preferences, terminal replay and mandatory security", async () => {
    const runner = prisma as TenantTransactionRunner;
    const org = await prisma.organization.create({ data: { name: "Routing tenant" } });
    const other = await prisma.organization.create({ data: { name: "Other routing tenant" } });
    const fixture = await withTenant(runner, org.id, async (tx) => {
      const propertyData = { organizationId: org.id, addressLine1: "Test", city: "Marrakech", propertyType: "Villa", bedrooms: 2, bathrooms: 2, maxGuests: 4, amenities: [], photoUrls: [] };
      const property = await tx.property.create({ data: { ...propertyData, name: "Routing villa" } });
      const second = await tx.property.create({ data: { ...propertyData, name: "Other routing villa" } });
      const role = await tx.role.create({ data: { organizationId: org.id, key: "routing-custom", name: "Routing custom role" } });
      const broad = await tx.role.create({ data: { organizationId: org.id, key: "routing-broad", name: "Unselected broad role" } });
      const permission = await tx.permission.create({ data: { organizationId: org.id, key: "task:view", resource: "task", action: "view" } });
      for (const roleId of [role.id, broad.id]) await tx.rolePermission.create({ data: { organizationId: org.id, roleId, permissionId: permission.id } });
      const accounts = [];
      for (const name of ["assigned", "selected", "wrong-scope", "disabled", "expired", "inactive"]) {
        const person = await tx.person.create({ data: { organizationId: org.id, displayName: name } });
        const account = await tx.userAccount.create({ data: { organizationId: org.id, personId: person.id, status: name === "inactive" ? "SUSPENDED" : "ACTIVE" } });
        await tx.roleAssignment.create({ data: { organizationId: org.id, personId: person.id, userAccountId: account.id, roleId: role.id,
          scopeType: "property", scopeId: name === "wrong-scope" ? second.id : property.id,
          validFrom: new Date("2020-01-01"), validTo: name === "expired" ? new Date("2020-01-02") : null } });
        if (name === "wrong-scope") await tx.roleAssignment.create({ data: { organizationId: org.id, personId: person.id, userAccountId: account.id, roleId: broad.id, scopeType: "organization" } });
        if (name === "disabled") await tx.notificationPreference.create({ data: { organizationId: org.id, userAccountId: account.id, inAppOperations: false } });
        accounts.push(account);
      }
      const task = await tx.operationTask.create({ data: { organizationId: org.id, propertyId: property.id, assignedToUserAccountId: accounts[0].id,
        type: "INSPECTION", dueDate: new Date("2026-10-16"), titleTranslations: { en: "Real routing record" }, idempotencyKey: randomUUID() } });
      return { property, second, role, task, accounts };
    });
    const [assigned, selected, wrongScope, disabled, expired, inactive] = fixture.accounts;
    const admin = { organizationId: org.id, accountId: assigned.id, authContext: { organizationId: org.id, userAccountId: assigned.id, personId: assigned.personId,
      permissions: new Set(["config_rule:configure", "config_rule:view"]), scopes: [{ organizationId: org.id }] } };
    const deps = { db: runner, requestId: "routing-configuration" };
    const routing: NotificationRouting = { roles: [fixture.role.id], people: [selected.personId], assigned: true, channels: ["in_app"] };
    const kind = "task_assigned" as const;
    await saveNotificationRouting(admin, { kind, propertyId: null, routing: { ...routing, channels: [] }, reason: "Disable organization delivery" }, deps);
    await saveNotificationRouting(admin, { kind, propertyId: fixture.property.id, routing, reason: "Property team receives assignments" }, deps);
    expect((await getNotificationRouting(admin, { kind, propertyId: fixture.property.id }, deps)).routing).toEqual(routing);
    await withTenant(runner, org.id, async (tx) => {
      const repo = new ConfigRuleRepository(tx, org.id);
      await repo.createVersion({ key: notificationRoutingKey(kind), scopeType: "property", scopeId: fixture.property.id,
        value: { ...routing, channels: [] }, effectiveFrom: new Date(Date.now() + 3600000), reason: "Future configuration must not win yet" });
      await publishNotification(tx, org.id, { kind, recipientId: assigned.id, targetId: fixture.task.id }, "routing-real-assignment");
    });
    const event = await withTenant(runner, org.id, (tx) => tx.outboxEvent.findFirstOrThrow({ where: { organizationId: org.id, idempotencyKey: "routing-real-assignment" } }));
    const recipients = await withTenant(runner, org.id, (tx) => tx.notification.findMany({ where: { eventId: event.id } }));
    expect(recipients.map((row) => row.recipientId).sort()).toEqual([assigned.id, selected.id].sort());
    for (const denied of [wrongScope, disabled, expired, inactive]) expect(recipients.map((row) => row.recipientId)).not.toContain(denied.id);
    // A stale payload cannot change the terminal selection after scope/preferences/config change.
    await saveNotificationRouting(admin, { kind, propertyId: fixture.property.id, routing: { ...routing, people: [wrongScope.personId, disabled.personId] }, reason: "Change future notification recipients" }, deps);
    await Promise.all(Array.from({ length: 3 }, () => deliverNotificationEvent({ ...event, status: "PENDING" }, deps)));
    expect(await withTenant(runner, org.id, (tx) => tx.notification.count({ where: { eventId: event.id } }))).toBe(2);
    const foreignPerson = await withTenant(runner, other.id, (tx) => tx.person.create({ data: { organizationId: other.id, displayName: "Foreign person" } }));
    for (const forbidden of [{ ...admin, accountId: selected.id }, { ...admin, organizationId: other.id }, { ...admin, authContext: { ...admin.authContext, permissions: new Set<string>() } },
      { ...admin, authContext: { ...admin.authContext, scopes: [{ organizationId: org.id, scopeType: "property" as const, scopeId: fixture.second.id }] } }]) {
      await expect(saveNotificationRouting(forbidden, { kind, propertyId: fixture.property.id, routing, reason: "Forbidden routing change" }, deps)).rejects.toBeInstanceOf(NotificationAccessError);
      await expect(getNotificationRouting(forbidden, { kind, propertyId: fixture.property.id }, deps)).rejects.toBeInstanceOf(NotificationAccessError);
    }
    await expect(saveNotificationRouting(admin, { kind, propertyId: null, routing: { ...routing, people: [foreignPerson.id] }, reason: "Foreign recipient denied" }, deps)).rejects.toThrow("Invalid routing references");
    await expect(withTenant(runner, other.id, (tx) => new NotificationRepository(tx, org.id).publish({ kind, recipientId: assigned.id, targetId: fixture.task.id }, "cross-tenant-routing"))).rejects.toThrow(/row-level security/u);
    await saveNotificationRouting(admin, { kind: "task_completed", propertyId: fixture.property.id, routing: { ...routing, channels: [] }, reason: "Disable completion delivery channel" }, deps);
    await withTenant(runner, org.id, async (tx) => {
      await tx.notificationPreference.create({ data: { organizationId: org.id, userAccountId: assigned.id, inAppEnabled: false } });
      await new ConfigRuleRepository(tx, org.id).createVersion({ key: notificationRoutingKey("security_session_revoked"), scopeType: "organization",
        value: { roles: [], people: [], assigned: false, channels: [] }, effectiveFrom: new Date(0), reason: "Security routing cannot opt out" });
      await publishNotification(tx, org.id, { kind: "security_session_revoked", recipientId: assigned.id, targetId: assigned.id }, "routing-mandatory-security");
      expect(await tx.notification.count({ where: { recipientId: assigned.id, kind: "security_session_revoked" } })).toBe(1);
      await publishNotification(tx, org.id, { kind: "task_completed", recipientId: assigned.id, targetId: fixture.task.id }, "routing-disabled-event");
    });
    const suppressed = await withTenant(runner, org.id, (tx) => tx.outboxEvent.findFirstOrThrow({ where: { idempotencyKey: "routing-disabled-event" } }));
    await saveNotificationRouting(admin, { kind: "task_completed", propertyId: fixture.property.id, routing, reason: "Enable subsequent completions" }, deps);
    await deliverNotificationEvent({ ...suppressed, status: "PENDING" }, deps);
    expect(await withTenant(runner, org.id, (tx) => tx.notification.count({ where: { eventId: suppressed.id } }))).toBe(0);
    expect(await withTenant(runner, org.id, (tx) => tx.auditLog.count({ where: { action: "config_rule.version.created", requestId: deps.requestId } }))).toBe(5);
  });

  it("rolls routing decisions back on failure and delivers concurrent pending events once", async () => {
    const org = await prisma.organization.create({ data: { name: "Routing retries" } });
    const fixture = await withTenant(prisma, org.id, async (tx) => {
      const person = await tx.person.create({ data: { organizationId: org.id, displayName: "Routing retry person" } });
      const account = await tx.userAccount.create({ data: { organizationId: org.id, personId: person.id } });
      const event = await tx.outboxEvent.create({ data: { organizationId: org.id, type: "notification.requested", payload: { kind: "language_updated", recipientId: account.id, targetId: account.id }, idempotencyKey: "routing-retry" } });
      return { account, event };
    });
    await expect(withTenant(prisma, org.id, async (tx) => { await new NotificationRepository(tx, org.id).deliver(fixture.event); throw new Error("Transactional failure"); })).rejects.toThrow("Transactional failure");
    expect(await withTenant(prisma, org.id, (tx) => tx.notification.count())).toBe(0);
    await Promise.all(Array.from({ length: 4 }, () => deliverNotificationEvent(fixture.event, { db: prisma })));
    expect(await withTenant(prisma, org.id, (tx) => tx.notification.count())).toBe(1);
    expect((await withTenant(prisma, org.id, (tx) => tx.outboxEvent.findFirstOrThrow({ where: { id: fixture.event.id } }))).status).toBe("DISPATCHED");
  });

  it("produces real approval events once, selects configured scoped approvers and resolves notifications on approval or rejection", async () => {
    const org = await prisma.organization.create({ data: { name: "Approval routing" } });
    const runner = prisma as TenantTransactionRunner;
    const fixture = await withTenant(runner, org.id, async (tx) => {
      const propertyData = { organizationId: org.id, addressLine1: "Approval road", city: "Marrakech", propertyType: "Villa", bedrooms: 2, bathrooms: 2, maxGuests: 4, amenities: [], photoUrls: [] };
      const property = await tx.property.create({ data: { ...propertyData, name: "Approval villa" } });
      const second = await tx.property.create({ data: { ...propertyData, name: "Other approval villa" } });
      const role = await tx.role.create({ data: { organizationId: org.id, key: "approval-custom", name: "Configured approvers" } });
      const broad = await tx.role.create({ data: { organizationId: org.id, key: "approval-broad", name: "Unselected wider role" } });
      const keys = ["property:view", "property:edit", "property:approve", "property:reject", "config_rule:view", "config_rule:configure"];
      for (const key of keys) {
        const [resource, action] = key.split(":");
        const permission = await tx.permission.create({ data: { organizationId: org.id, key, resource, action } });
        for (const roleId of [role.id, broad.id]) await tx.rolePermission.create({ data: { organizationId: org.id, roleId, permissionId: permission.id } });
      }
      const accounts = [];
      for (const name of ["requester", "approver", "wrong-scope", "opted-out", "unselected"]) {
        const person = await tx.person.create({ data: { organizationId: org.id, displayName: name, preferredLocale: "fr" } });
        const account = await tx.userAccount.create({ data: { organizationId: org.id, personId: person.id, email: `${name}@example.test` } });
        await tx.roleAssignment.create({ data: { organizationId: org.id, roleId: name === "unselected" || name === "requester" ? broad.id : role.id, personId: person.id, userAccountId: account.id,
          scopeType: "property", scopeId: name === "wrong-scope" ? second.id : property.id } });
        if (name === "wrong-scope") await tx.roleAssignment.create({ data: { organizationId: org.id, roleId: broad.id, personId: person.id, userAccountId: account.id, scopeType: "organization" } });
        if (name === "opted-out") await tx.notificationPreference.create({ data: { organizationId: org.id, userAccountId: account.id, inAppOperations: false } });
        accounts.push(account);
      }
      return { property, second, role, accounts, keys };
    });
    const [requester, approver, wrongScope, optedOut, unselected] = fixture.accounts;
    function actor(account: typeof requester) {
      return { organizationId: org.id, accountId: account.id, authContext: ownNotificationContext({ organizationId: org.id, userAccountId: account.id, personId: account.personId,
        permissions: new Set(fixture.keys), scopes: [{ organizationId: org.id, scopeType: "property" as const, scopeId: fixture.property.id }] }, account.id) };
    }
    const admin = { ...actor(requester), authContext: { ...actor(requester).authContext, assignments: undefined, scopes: [{ organizationId: org.id }] } };
    const deps = { db: runner, requestId: "approval-routing" };
    await saveNotificationRouting(admin, { kind: "approval_requested", propertyId: fixture.property.id, routing: { roles: [fixture.role.id], people: [], assigned: false, channels: ["in_app"] }, reason: "Configure scoped approval recipients" }, deps);
    const input = { propertyId: fixture.property.id, title: "Approve inspection schedule", details: "Review the requested inspection schedule", idempotencyKey: randomUUID() };
    const requests = await Promise.all(Array.from({ length: 4 }, () => requestApproval(actor(requester), input, deps)));
    expect(new Set(requests.map((row) => row.id)).size).toBe(1);
    const id = requests[0].id;
    const events = await withTenant(runner, org.id, (tx) => tx.outboxEvent.findMany({ where: { idempotencyKey: `approval:${id}:requested` } }));
    expect(events).toHaveLength(1);
    const rows = await withTenant(runner, org.id, (tx) => tx.notification.findMany({ where: { targetId: id } }));
    expect(rows.map((row) => row.recipientId)).toEqual([approver.id]);
    const rollbackKey = randomUUID();
    const rollbackRunner: TenantTransactionRunner = { $transaction: (work, options) => runner.$transaction(async (tx) => { await work(tx); throw new Error("Forced approval rollback"); }, options) };
    await expect(requestApproval(actor(requester), { ...input, idempotencyKey: rollbackKey }, { db: rollbackRunner })).rejects.toThrow("Forced approval rollback");
    expect(await withTenant(runner, org.id, (tx) => tx.approvalRequest.count({ where: { idempotencyKey: rollbackKey } }))).toBe(0);
    expect(await withTenant(runner, org.id, (tx) => tx.auditLog.count({ where: { action: "approval.requested" } }))).toBe(1);
    expect((await withTenant(runner, org.id, (tx) => tx.approvalRecipient.findMany({ where: { approvalId: id } }))).map((row) => row.userAccountId).sort()).toEqual([approver.id, optedOut.id].sort());
    await Promise.all(Array.from({ length: 3 }, () => deliverNotificationEvent({ ...events[0], status: "PENDING" }, deps)));
    expect(await withTenant(runner, org.id, (tx) => tx.notification.count({ where: { targetId: id } }))).toBe(1);
    expect(await openNotification(actor(approver), rows[0].id, "fr", deps)).toBe(`/fr/app/approvals/${id}`);
    for (const account of [wrongScope, unselected, requester]) await expect(decideApproval(actor(account), { id, decision: "APPROVED", reason: "Unauthorized decision attempt" }, deps)).rejects.toBeInstanceOf(ApprovalAccessError);
    const deniedScope = { ...actor(approver), authContext: ownNotificationContext({ ...actor(approver).authContext, assignments: undefined, scopes: [{ organizationId: org.id, scopeType: "property", scopeId: fixture.second.id }] }, approver.id) };
    await expect(getApproval(deniedScope, id, deps)).rejects.toBeInstanceOf(ApprovalAccessError);
    await expect(decideApproval(deniedScope, { id, decision: "APPROVED", reason: "Wrong property scope denied" }, deps)).rejects.toBeInstanceOf(ApprovalAccessError);
    const deniedPermission = { ...actor(approver), authContext: { ...actor(approver).authContext, permissions: new Set(["property:view", "notification:view"]) } };
    await expect(decideApproval(deniedPermission, { id, decision: "APPROVED", reason: "Missing decision permission denied" }, deps)).rejects.toBeInstanceOf(ApprovalAccessError);
    await readNotification(actor(approver), rows[0].id, deps);
    const readAt = (await withTenant(runner, org.id, (tx) => tx.notification.findFirstOrThrow({ where: { id: rows[0].id } }))).readAt;
    const decision = { id, decision: "APPROVED", reason: "Inspection schedule reviewed and accepted" };
    await Promise.all(Array.from({ length: 3 }, () => decideApproval(actor(approver), decision, deps)));
    expect((await getApproval(actor(approver), id, deps)).state).toBe("APPROVED");
    expect(await withTenant(runner, org.id, (tx) => tx.outboxEvent.count({ where: { idempotencyKey: `approval:${id}:decided` } }))).toBe(1);
    expect(await withTenant(runner, org.id, (tx) => tx.notification.count({ where: { targetId: id, recipientId: requester.id, kind: "approval_decided" } }))).toBe(1);
    expect(await withTenant(runner, org.id, (tx) => tx.notification.findFirstOrThrow({ where: { id: rows[0].id } }))).toMatchObject({ resolution: "APPROVED", readAt, resolvedAt: expect.any(Date) as Date });
    await expect(decideApproval(actor(approver), { ...decision, decision: "REJECTED" }, deps)).rejects.toBeInstanceOf(ApprovalConflictError);
    expect(await withTenant(runner, org.id, (tx) => tx.auditLog.count({ where: { action: "approval.approved", resourceId: id } }))).toBe(1);
    const rejected = await requestApproval(actor(requester), { ...input, idempotencyKey: randomUUID() }, deps);
    await decideApproval(actor(approver), { id: rejected.id, decision: "REJECTED", reason: "Please propose another inspection date" }, deps);
    expect(await withTenant(runner, org.id, (tx) => tx.notification.findFirstOrThrow({ where: { targetId: rejected.id, kind: "approval_requested" } }))).toMatchObject({ resolution: "REJECTED", readAt: expect.any(Date) as Date });
    const foreign = await prisma.organization.create({ data: { name: "Foreign approval tenant" } });
    const foreignActor = { ...actor(approver), organizationId: foreign.id, authContext: { ...actor(approver).authContext, organizationId: foreign.id } };
    await expect(getApproval(foreignActor, id, deps)).rejects.toBeInstanceOf(ApprovalAccessError);
    await expect(decideApproval(foreignActor, decision, deps)).rejects.toBeInstanceOf(ApprovalAccessError);
    await expect(requestApproval(foreignActor, { ...input, idempotencyKey: randomUUID() }, deps)).rejects.toBeInstanceOf(ApprovalAccessError);
    expect(await withTenant(runner, foreign.id, (tx) => tx.approvalRequest.count())).toBe(0);
    await expect(withTenant(runner, foreign.id, (tx) => tx.approvalRecipient.create({ data: { organizationId: foreign.id, approvalId: id, userAccountId: approver.id } }))).rejects.toThrow();
    await expect(withTenant(runner, org.id, (tx) => tx.approvalRequest.delete({ where: { id } }))).rejects.toThrow(/cannot be deleted/u);
  });

  it("validates durable Inngest dispatch references against real tenant isolation", async () => {
    const first = await prisma.organization.create({ data: { name: "Inngest first tenant" } });
    const second = await prisma.organization.create({ data: { name: "Inngest second tenant" } });
    const event = await withTenant(prisma, first.id, tx => new OutboxRepository(tx, first.id).requestDispatch("same-key"));
    expect((await withTenant(prisma, first.id, tx => new OutboxRepository(tx, first.id).requestDispatch("same-key"))).id).toBe(event.id);
    await expect(dispatchRequestOrganization({ organizationId: first.id, outboxEventId: event.id }, prisma)).resolves.toBe(first.id);
    await expect(dispatchRequestOrganization({ organizationId: second.id, outboxEventId: event.id }, prisma)).rejects.toThrow("outbox_dispatch_reference_denied");
    expect(await withTenant(prisma, second.id, tx => tx.outboxEvent.count())).toBe(0);
  });

  it("dispatches only the fresh approved Preview row while earlier due work stays untouched", async () => {
    const first = await prisma.organization.create({ data: { name: "Preview event selection" } });
    const other = await prisma.organization.create({ data: { name: "Separate Preview tenant" } });
    const now = new Date(Date.now() + 60_000), releaseAt = new Date(now.getTime() - 120_000);
    const eventType = "InventoryBelowMinimum";
    const rows = await withTenant(prisma, first.id, async tx => {
      const repo = new OutboxRepository(tx, first.id);
      const earlier = await repo.append(eventType, {}, "earlier", new Date(releaseAt.getTime() - 1));
      const held = await repo.append(eventType, {}, "held", new Date());
      const future = await repo.append(eventType, {}, "future", new Date(), { nextAttemptAt: new Date(now.getTime() + 1) });
      const failed = await repo.append(eventType, {}, "attempted", new Date());
      const retry = await repo.update(failed.id, { attemptCount: 1, processedAt: new Date(), lastError: "uncertain" });
      const approved = await repo.append(eventType, {}, "approved", new Date());
      return { earlier, held, future, retry, approved };
    });
    const received: string[] = [];
    const send = (id: string, organizationId = first.id, type = eventType, cutoff = releaseAt) =>
      dispatchOutboxBatch(prisma, organizationId, { "*": event => {
        received.push(event.id);
        return Promise.resolve();
      } }, { now, selection: { outboxEventId: id, eventType: type, releaseAt: cutoff } });
    for (const row of [rows.earlier, rows.future, rows.retry]) expect((await send(row.id)).dispatched).toBe(0);
    expect((await send(rows.approved.id, other.id)).dispatched).toBe(0);
    expect((await send(rows.approved.id, first.id, "StocktakeVariance")).dispatched).toBe(0);
    expect((await send(rows.approved.id, first.id, eventType, now)).dispatched).toBe(0);
    const attempts = await Promise.all([send(rows.approved.id), send(rows.approved.id)]);
    expect(attempts.map(value => value.dispatched).sort()).toEqual([0, 1]);
    expect((await send(rows.approved.id)).dispatched).toBe(0);
    expect(received).toEqual([rows.approved.id]);
    await withTenant(prisma, first.id, async tx => {
      const repo = new OutboxRepository(tx, first.id);
      for (const row of [rows.earlier, rows.held, rows.future, rows.retry]) expect(await repo.event(row.id)).toEqual(row);
      expect(await repo.event(rows.approved.id)).toMatchObject({ status: "DISPATCHED", processedAt: now });
    });
  });

  it("serializes independent outbox drains and forwards tenant-safe idempotent references once", async () => {
    const first = await prisma.organization.create({ data: { name: "Inngest concurrent first" } });
    const second = await prisma.organization.create({ data: { name: "Inngest concurrent second" } });
    const event = await withTenant(prisma, first.id, tx => new OutboxRepository(tx, first.id).requestDispatch("same-key"));
    const other = await withTenant(prisma, second.id, tx => new OutboxRepository(tx, second.id).requestDispatch("same-key"));
    const received: Array<{ id: string; data: unknown }> = [];
    const transport: InngestTransport = async (_url, input) => {
      received.push(JSON.parse(input.body) as { id: string; data: unknown }); await new Promise(resolve => setTimeout(resolve, 30));
      return { ok: true, status: 200, json: () => Promise.resolve({ ids: ["accepted"], status: 200 }), text: () => Promise.resolve("") };
    };
    const handlers = { "*": async (row: typeof event) => { await createInngestOutboxHandler({ INNGEST_EVENT_KEY: "isolated-test" }, transport)(row); } };
    const results = await Promise.all(Array.from({ length: 3 }, () => dispatchOutboxBatch(prisma, first.id, handlers)));
    expect(results.reduce((count, result) => count + result.dispatched, 0)).toBe(1);
    expect(received).toHaveLength(1); expect(received[0].data).toEqual({ organizationId: first.id, outboxEventId: event.id });
    expect(await withTenant(prisma, second.id, tx => new OutboxRepository(tx, second.id).event(other.id))).toMatchObject({ status: "PENDING", attemptCount: 0 });
    await dispatchOutboxBatch(prisma, second.id, handlers);
    expect(received).toHaveLength(2); expect(received[0].id).not.toBe(received[1].id);
  });

  it("persists malformed Inngest acknowledgements for retry without secrets and retains the same event id", async () => {
    const org = await prisma.organization.create({ data: { name: "Inngest acknowledgement retries" } });
    const event = await withTenant(prisma, org.id, tx => new OutboxRepository(tx, org.id).requestDispatch("ack-retry"));
    let valid = false; const ids: string[] = [];
    const transport: InngestTransport = (_url, input) => { ids.push((JSON.parse(input.body) as { id: string }).id); return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ids: valid ? ["accepted"] : [], status: 200 }), text: () => Promise.resolve("") }); };
    const handlers = { "*": async (row: typeof event) => { await createInngestOutboxHandler({ INNGEST_EVENT_KEY: "isolated-secret" }, transport)(row); } };
    const now = new Date();
    expect(await dispatchOutboxBatch(prisma, org.id, handlers, { now, errorReporter: async () => {} })).toMatchObject({ failed: 1 });
    const failed = await withTenant(prisma, org.id, tx => new OutboxRepository(tx, org.id).event(event.id));
    expect(failed).toMatchObject({ status: "PENDING", attemptCount: 1, lastError: "Inngest event response did not acknowledge delivery", nextAttemptAt: expect.any(Date) as Date });
    valid = true;
    expect(await dispatchOutboxBatch(prisma, org.id, handlers, { now })).toMatchObject({ dispatched: 0 });
    expect(await dispatchOutboxBatch(prisma, org.id, handlers, { now: failed!.nextAttemptAt! })).toMatchObject({ dispatched: 1 });
    expect(ids).toHaveLength(2); expect(ids[0]).toBe(ids[1]);
  });

  it("routes external channels through provider interfaces with durable retries, replay suppression and consent rechecks", async () => {
    const org = await prisma.organization.create({ data: { name: "External notification retries" } });
    const runner = prisma as TenantTransactionRunner;
    const fixture = await withTenant(runner, org.id, async (tx) => {
      const person = await tx.person.create({ data: { organizationId: org.id, displayName: "Consenting recipient", preferredLocale: "fr" } });
      const account = await tx.userAccount.create({ data: { organizationId: org.id, personId: person.id, email: "consenting@example.test" } });
      await tx.notificationPreference.create({ data: { organizationId: org.id, userAccountId: account.id, emailEnabled: true, emailAccount: true, pushEnabled: true, pushAccount: true } });
      await new ConfigRuleRepository(tx, org.id).createVersion({ key: "notification.routing.language_updated", scopeType: "organization", effectiveFrom: new Date(0), value: { roles: [], people: [], assigned: true, channels: ["in_app", "email", "push"] }, reason: "Enable consented external channels" });
      await publishNotification(tx, org.id, { kind: "language_updated", targetId: account.id, recipientId: account.id }, "external-real-source");
      return { account };
    });
    let fail = true; const calls: Array<{ channel: string; key?: string; locale?: string }> = [];
    const channels = Object.fromEntries((["email", "push"] as const).map((channel) => [channel, { notify: (input: { idempotencyKey?: string; locale?: string }) => {
      calls.push({ channel, key: input.idempotencyKey, locale: input.locale });
      if (fail && channel === "email") return Promise.reject(new Error("private transport detail must be redacted"));
      return Promise.resolve({ id: "test-provider-acknowledgement" });
    } }]));
    const provider: EmailProvider = { send: input => channels.email.notify(input) };
    const now = new Date();
    const env = { APP_URL: "https://staging.example.test" };
    const handlers = createInngestOutboxHandlers(env, undefined, provider, { db: runner, now });
    expect(await dispatchOutboxBatch(runner, org.id, handlers, { now, errorReporter: () => Promise.resolve() })).toMatchObject({ failed: 1, dispatched: 1 });
    const failed = await withTenant(runner, org.id, tx => tx.outboxEvent.findFirstOrThrow({ where: { status: "PENDING" } }));
    expect(failed).toMatchObject({ attemptCount: 1, lastError: "email_delivery_retry", nextAttemptAt: expect.any(Date) as Date });
    expect(await dispatchOutboxBatch(runner, org.id, handlers, { now, errorReporter: () => Promise.resolve() })).toMatchObject({ failed: 0, dispatched: 0 });
    fail = false;
    const retryHandlers = createInngestOutboxHandlers(env, undefined, provider, { db: runner, now: failed.nextAttemptAt! });
    expect(await dispatchOutboxBatch(runner, org.id, retryHandlers, { now: failed.nextAttemptAt!, errorReporter: () => Promise.resolve() })).toMatchObject({ failed: 0, dispatched: 1 });
    await Promise.all(Array.from({ length: 3 }, () => retryHandlers[notificationChannelEventType](failed)));
    expect(calls.filter(call => call.channel === "email")).toHaveLength(2);
    expect(new Set(calls.filter(call => call.channel === "email").map(call => call.key)).size).toBe(1);
    expect(calls.every(call => call.locale === "fr")).toBe(true);
    await withTenant(runner, org.id, tx => publishNotification(tx, org.id, { kind: "language_updated", targetId: fixture.account.id, recipientId: fixture.account.id }, "external-consent-revoked"));
    const unconfigured = await withTenant(runner, org.id, tx => tx.outboxEvent.findMany({ where: { type: notificationChannelEventType, status: "PENDING" } }));
    expect(unconfigured).toHaveLength(2);
    const emailEvent = unconfigured.find(event => (event.payload as { channel: string }).channel === "email")!;
    await expect(deliverEmail(emailEvent, { db: runner, env, now })).rejects.toThrow("email_delivery_retry");
    await withTenant(runner, org.id, tx => tx.notificationPreference.updateMany({ where: { userAccountId: fixture.account.id }, data: { emailEnabled: false, pushEnabled: false } }));
    const row = await withTenant(runner, org.id, tx => tx.notificationDelivery.findFirstOrThrow({ where: { eventId: emailEvent.id } }));
    const before = calls.length;
    const consentHandlers = createInngestOutboxHandlers(env, undefined, provider, { db: runner, now: row.nextAttemptAt! });
    expect(await dispatchOutboxBatch(runner, org.id, consentHandlers, { now: row.nextAttemptAt!, errorReporter: () => Promise.resolve() })).toMatchObject({ failed: 0, dispatched: 2 });
    expect(calls).toHaveLength(before);
    expect(await withTenant(runner, org.id, tx => tx.notificationDelivery.findFirstOrThrow({ where: { id: row.id } }))).toMatchObject({ status: "SUPPRESSED", errorCode: "preferences_or_access_changed" });
  });

  it("resolves a concurrently initialized routing rule for every independent source event", async () => {
    const org = await prisma.organization.create({ data: { name: "Concurrent first routing use" } });
    const accounts = await withTenant(prisma, org.id, async (tx) => {
      const result = [];
      for (let index = 0; index < 4; index += 1) {
        const person = await tx.person.create({ data: { organizationId: org.id, displayName: `Concurrent recipient ${index}` } });
        result.push(await tx.userAccount.create({ data: { organizationId: org.id, personId: person.id } }));
      }
      return result;
    });
    await Promise.all(accounts.map((account) => withTenant(prisma, org.id, (tx) => publishNotification(tx, org.id, { kind: "language_updated", recipientId: account.id, targetId: account.id }, `concurrent-initial:${account.id}`))));
    expect(await withTenant(prisma, org.id, (tx) => tx.notification.count())).toBe(4);
    expect(await withTenant(prisma, org.id, (tx) => tx.configRule.count({ where: { key: "notification.routing.language_updated" } }))).toBe(1);
  });

  it("applies all migrations against an empty PostgreSQL database", async () => {
    const rows = await prisma.$queryRaw<Array<{ migration_name: string }>>`
      SELECT migration_name FROM "_prisma_migrations"
      ORDER BY migration_name
    `;

    expect(rows.map((row) => row.migration_name)).toEqual(migrationNames());
  });

  it("dispatches localized invitation emails and persists redacted provider retries in PostgreSQL", async () => {
    const email = `delivery-admin-${randomUUID()}@example.test`;
    const password = "local delivery integration password";
    const runner = prisma as unknown as TenantTransactionRunner;
    const deliveryTenant = await prisma.organization.upsert({
      where: { id: bootstrapOrganizationId },
      update: {},
      create: { id: bootstrapOrganizationId, name: "ALVILLAS SARL" }
    });
    await ensureStandardIdentitySetup(deliveryTenant.id, { db: runner });
    const passwordHash = await hashPassword(password);
    await withTenant(runner, deliveryTenant.id, async (tx) => {
      const person = await tx.person.create({ data: { organizationId: deliveryTenant.id, email, displayName: "Delivery administrator" } });
      const account = await tx.userAccount.create({ data: { organizationId: deliveryTenant.id, personId: person.id, email, passwordHash } });
      await tx.authCredential.create({ data: { organizationId: deliveryTenant.id, userAccountId: account.id, type: "PASSWORD", secretHash: passwordHash } });
      const adminRole = await tx.role.findUniqueOrThrow({
        where: { organizationId_key: { organizationId: deliveryTenant.id, key: "admin" } },
        include: { rolePermissions: { select: { permissionId: true } } }
      });
      const role = await tx.role.create({ data: { organizationId: deliveryTenant.id, key: `delivery-operator-${randomUUID()}`,
        name: "Invitation delivery operator" } });
      await tx.rolePermission.createMany({ data: adminRole.rolePermissions.map(({ permissionId }) =>
        ({ organizationId: deliveryTenant.id, roleId: role.id, permissionId })) });
      await tx.roleAssignment.create({ data: { organizationId: deliveryTenant.id, personId: person.id, userAccountId: account.id,
        roleId: role.id, scopeType: "organization", validFrom: new Date(0) } });
    });
    const first = await authenticatePassword({ email, password, deviceId: "delivery-integration-device", headers: new Headers() });
    if (!first) throw new Error("Expected verified first-factor setup");
    const setup = await identityActorContextFromSession({ user: { ...first, sessionRevoked: false }, expires: new Date(Date.now() + 3600000).toISOString() }, { db: runner });
    if (!setup) throw new Error("Expected own-factor setup context");
    const authenticator = new IntegrationAuthenticator();
    const origin = "https://staging.example.test";
    const registration = await beginPasskeyRegistration(setup, { db: runner, origin });
    await finishPasskeyRegistration(setup, registration.challengeId, authenticator.registration(registration.options, origin), { db: runner, origin });
    const totp = await startTotpEnrollment(setup, { db: runner });
    await confirmTotpEnrollment(setup, totp.credentialId, totpCode(totp.secret), { db: runner });
    const authenticated = await authenticatePassword({ email, password, mfaCode: totpCode(totp.secret), deviceId: "delivery-integration-device", headers: new Headers() });
    if (!authenticated || authenticated.securitySetupRequired) throw new Error("Expected real MFA before requesting delivery");
    const ctx = await identityActorContextFromSession({ user: { ...authenticated, sessionRevoked: false }, expires: new Date(Date.now() + 3600000).toISOString() }, { db: runner });
    if (!ctx) throw new Error("Expected the authenticated delivery actor");
    const organization = { id: authenticated.organizationId };
    const invitation = await createInvitation(ctx, { displayName: "French recipient", email: `delivery-recipient-${randomUUID()}@example.test`,
      roleKey: "field_staff", scopeType: "organization", preferredLocale: "fr", expiresInHours: 24 }, { db: runner, origin: "https://staging.example.test" });
    const requests: Parameters<HttpTransport>[1][] = [];
    const transport: HttpTransport = (_url, request) => {
      requests.push(request);
      const ok = requests.length > 1;
      return Promise.resolve({ ok, status: ok ? 200 : 429, json: () => Promise.resolve({ id: "contract-email-id" }),
        text: () => Promise.resolve('private-recipient@example.test private-recovery-code'), arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
    };
    const provider = new ResendEmailProvider({ RESEND_API_KEY: "transport-contract-key", EMAIL_FROM: "ops@example.test" }, transport);
    const now = new Date();
    const handlers = createInngestOutboxHandlers({ INNGEST_EVENT_KEY: "transport-contract-event-key", APP_URL: "https://staging.example.test" }, undefined, provider, { db: runner, now });
    const rejected = await dispatchOutboxBatch(runner, organization.id, handlers, { now, errorReporter: () => Promise.resolve() });
    expect(rejected).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    const failed = await withTenant(runner, organization.id, (tx) => tx.outboxEvent.findFirstOrThrow({ where: { idempotencyKey: `identity.invitation.delivery:${invitation.invitationId}` } }));
    expect(failed).toMatchObject({ status: "PENDING", attemptCount: 1, lastError: "email_delivery_retry" });
    const diagnostic = await withTenant(runner, organization.id, tx => tx.notificationDelivery.findFirstOrThrow({ where: { eventId: failed.id } }));
    expect(diagnostic).toMatchObject({ status: "PENDING", attemptCount: 1, providerStatus: 429, errorCode: "rate_limited" });
    expect(failed.nextAttemptAt!.getTime()).toBeGreaterThan(now.getTime());
    expect(await dispatchOutboxBatch(runner, organization.id, handlers, { now, errorReporter: () => Promise.resolve() })).toEqual({ dispatched: 0, failed: 0, skipped: 0 });
    const retryHandlers = createInngestOutboxHandlers({ INNGEST_EVENT_KEY: "transport-contract-event-key", APP_URL: "https://staging.example.test" }, undefined, provider, { db: runner, now: failed.nextAttemptAt! });
    expect(await dispatchOutboxBatch(runner, organization.id, retryHandlers, { now: failed.nextAttemptAt!, errorReporter: () => Promise.resolve() })).toEqual({ dispatched: 1, failed: 0, skipped: 0 });
    expect(requests[0]?.headers?.["Idempotency-Key"]).toBe(requests[1]?.headers?.["Idempotency-Key"]);
    const sent: unknown = JSON.parse(requests[1].body!);
    expect(sent).toMatchObject({ subject: "Votre invitation ALVILLAS OS", html: expect.stringContaining(`https://staging.example.test/fr/activate/${invitation.code}`) as unknown });
    const delivered = await withTenant(runner, organization.id, (tx) => tx.outboxEvent.findFirstOrThrow({ where: { id: failed.id } }));
    expect(requests).toHaveLength(2);
    expect(delivered).toMatchObject({ status: "DISPATCHED", attemptCount: 1, lastError: null });
    expect(delivered.processedAt).not.toBeNull();
  });

  it("persists configurable PIN backoff across concurrent transactions and isolates tenant state", async () => {
    const orgA = await prisma.organization.create({ data: { name: "PIN security tenant", baseCurrency: "MAD" } });
    const orgB = await prisma.organization.create({ data: { name: "Other PIN security tenant", baseCurrency: "MAD" } });
    const runner = prisma as unknown as TenantTransactionRunner;
    const phone = "+212699000001";
    const now = new Date();
    await withTenant(runner, orgA.id, async (tx) => {
      await new ConfigRuleRepository(tx, orgA.id).createVersion({ key: pinLockoutConfigKey, scopeType: "organization",
        value: { attempts: 3, initialDelaySeconds: 10, maximumDelaySeconds: 40, resetAfterSeconds: 3600 },
        effectiveFrom: new Date(now.getTime() - 1000), reason: "Integration PIN security policy" });
    });
    await Promise.all(Array.from({ length: 4 }, () => withTenant(runner, orgA.id, async (tx) => {
      const repo = new PinSecurityRepository(tx, orgA.id);
      await repo.lock(phone);
      const state = await repo.state(phone);
      await repo.save(phone, (state?.count ?? 0) + 1, now);
    })));
    await withTenant(runner, orgA.id, async (tx) => {
      const repo = new PinSecurityRepository(tx, orgA.id);
      const state = await repo.state(phone);
      const policy = await repo.policy(now);
      expect(state?.count).toBe(4);
      expect(pinLockoutState(state, policy, now).lockedUntil.getTime() - now.getTime()).toBe(20_000);
      const stored = await tx.rateLimitBucket.findMany();
      expect(stored).toHaveLength(1);
      expect(stored[0].keyHash).not.toContain(phone);
      await repo.save(phone, 0, now);
      expect(pinLockoutState(await repo.state(phone), policy, now).locked).toBe(false);
    });
    await withTenant(runner, orgB.id, async (tx) => {
      expect(await new PinSecurityRepository(tx, orgB.id).state(phone)).toBeNull();
      const wrongTenantRepo = new PinSecurityRepository(tx, orgA.id);
      expect(await wrongTenantRepo.state(phone)).toBeNull();
      await expect(wrongTenantRepo.save(phone, 1, now)).rejects.toThrow(/row-level security/u);
    });
  });

  it("consumes invitation and recovery codes once under concurrency and prevents offboard recovery", async () => {
    if (!adminPrisma) throw new Error("Expected local administrator connection");
    const firstAdminClient = adminPrisma;
    const bootstrapAddresses = [`idn-bootstrap-${randomUUID()}@example.test`, `idn-bootstrap-${randomUUID()}@example.test`];
    await Promise.all(bootstrapAddresses.map((address) =>
      bootstrapFirstAdmin(firstAdminClient, { ADMIN_EMAIL: address, ADMIN_PASSWORD: "local integration bootstrap password" })));
    const runner = prisma as unknown as TenantTransactionRunner;
    const accounts = await withTenant(runner, bootstrapOrganizationId, (tx) =>
      tx.userAccount.findMany({ where: { organizationId: bootstrapOrganizationId, email: { in: bootstrapAddresses } } }));
    expect(accounts).toHaveLength(1);
    const admin = accounts[0];
    const email = admin.email;
    if (!email) throw new Error("Expected a bootstrapped administrator email");
    await withTenant(runner, bootstrapOrganizationId, async (tx) => {
      const assignments = await tx.roleAssignment.findMany({ where: { organizationId: bootstrapOrganizationId, role: { key: "admin" } } });
      expect(assignments).toHaveLength(1);
      expect(assignments[0].userAccountId).toBe(admin.id);
      const auditRows = await tx.auditLog.findMany({ where: { organizationId: bootstrapOrganizationId,
        action: "authorization.role_assignment.create", resourceId: assignments[0].id } });
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0].reason).toBe("First administrator bootstrap");
    });
    const credentialBefore = await withTenant(runner, bootstrapOrganizationId, async (tx) => {
      await tx.person.update({ where: { id: admin.personId }, data: { displayName: "Owner-managed profile" } });
      // This case exercises MFA, not grant activation at the DB/app clock boundary.
      await tx.roleAssignment.updateMany({ where: { userAccountId: admin.id }, data: { validFrom: new Date(0) } });
      return tx.authCredential.findFirstOrThrow({ where: { userAccountId: admin.id, type: "PASSWORD" } });
    });
    const firstFactor = await authenticatePassword({ email, password: "local integration bootstrap password", deviceId: "integration-enrollment-device", headers: new Headers() });
    if (!firstFactor) throw new Error("Expected a real verified first factor");
    expect(firstFactor.securitySetupRequired).toBe(true);
    const setup = await identityActorContextFromSession({ user: { ...firstFactor, sessionRevoked: false }, expires: new Date(Date.now() + 3600000).toISOString() }, { db: runner });
    if (!setup) throw new Error("Expected authenticated own-factor setup");
    expect(setup.authContext.permissions.has("identity:create")).toBe(false);
    await expect(createInvitation(setup, { displayName: "Denied during setup", roleKey: "field_staff", scopeType: "organization", expiresInHours: 1 }, { db: runner })).rejects.toThrow(IdentityAuthorizationError);
    const authenticator = new IntegrationAuthenticator();
    const origin = "https://staging.example.test";
    const registration = await beginPasskeyRegistration(setup, { db: runner, origin });
    await finishPasskeyRegistration(setup, registration.challengeId, authenticator.registration(registration.options, origin), { db: runner, origin });
    const totp = await startTotpEnrollment(setup, { db: runner });
    await confirmTotpEnrollment(setup, totp.credentialId, totpCode(totp.secret), { db: runner });
    const enrolled = await withTenant(runner, bootstrapOrganizationId, (tx) => tx.authCredential.findFirstOrThrow({ where: { id: totp.credentialId } }));
    const settings = await firstAdminClient.organization.update({ where: { id: bootstrapOrganizationId },
      data: { name: "Owner-managed organization settings" } });
    await bootstrapFirstAdmin(adminPrisma, { ADMIN_EMAIL: email, ADMIN_PASSWORD: "must not replace enrolled credentials" });
    const replacementAddress = `replacement-bootstrap-${randomUUID()}@example.test`;
    await bootstrapFirstAdmin(adminPrisma, { ADMIN_EMAIL: replacementAddress, ADMIN_PASSWORD: "must not create another administrator" });
    expect(await firstAdminClient.organization.findUniqueOrThrow({ where: { id: bootstrapOrganizationId } })).toEqual(settings);
    await withTenant(runner, bootstrapOrganizationId, async (tx) => {
      expect(await tx.userAccount.count({ where: { organizationId: bootstrapOrganizationId, email: replacementAddress } })).toBe(0);
      const preserved = await tx.userAccount.findFirstOrThrow({ where: { id: admin.id }, include: { person: true } });
      expect(preserved.passwordHash).toBe(admin.passwordHash);
      expect(preserved.mfaRequired).toBe(true);
      expect(preserved.person.displayName).toBe("Owner-managed profile");
      expect((await tx.authCredential.findFirstOrThrow({ where: { id: credentialBefore.id } })).secretHash).toBe(credentialBefore.secretHash);
      expect((await tx.authCredential.findFirstOrThrow({ where: { id: totp.credentialId } })).secretEncrypted === enrolled.secretEncrypted).toBe(true);
    });
    expect(await validateAuthSession({ organizationId: firstFactor.organizationId, userAccountId: firstFactor.id, sessionId: firstFactor.sessionId, sessionVersion: firstFactor.sessionVersion })).toEqual({ valid: false });
    const assertion = await beginPasskeyAuthentication(email, { db: runner, origin });
    const proof = await verifyPasskeyAuthentication(email, assertion.challengeId, authenticator.authentication(assertion.options, origin), { db: runner, origin });
    const handoff = await beginVerifiedPasskeyLogin({ email, ...proof, deviceId: "integration-enrollment-device" });
    const authenticated = await authenticateMfaChallenge({ email, challengeToken: handoff.challengeToken, deviceId: "integration-enrollment-device", mfaCode: totpCode(totp.secret), headers: new Headers() });
    if (!authenticated) throw new Error("Expected real passkey and TOTP authentication");
    expect(authenticated.securitySetupRequired).toBe(false);
    const claims = {
      organizationId: authenticated.organizationId,
      userId: authenticated.id,
      authSessionId: authenticated.sessionId,
      sessionVersion: authenticated.sessionVersion
    };
    const signedIn = () => validateAuthSession({
      organizationId: claims.organizationId, userAccountId: claims.userId,
      sessionId: claims.authSessionId, sessionVersion: claims.sessionVersion
    });
    await endSignedInSession({ ...claims, organizationId: randomUUID() });
    await endSignedInSession({ ...claims, userId: randomUUID() });
    await endSignedInSession({ ...claims, authSessionId: randomUUID() });
    await endSignedInSession({ ...claims, sessionVersion: claims.sessionVersion + 1 });
    expect((await signedIn()).valid).toBe(true);
    await Promise.all([endSignedInSession(claims), endSignedInSession(claims)]);
    expect((await signedIn()).valid).toBe(false);
    await withTenant(runner, claims.organizationId, async tx => {
      const events = await tx.auditLog.count({ where: {
        organizationId: claims.organizationId, actorId: claims.userId, resourceId: claims.userId,
        action: "identity.session.revoke", after: { path: ["sessionId"], equals: claims.authSessionId }
      } });
      expect(events).toBe(1);
    });
    const ctx = { organizationId: bootstrapOrganizationId, actorId: admin.id, personId: admin.personId,
      authContext: await authContextForAccount(bootstrapOrganizationId, admin.id, { db: runner }) };
    const passwordReset = await issueRecoveryCode(ctx, admin.id, { db: runner });
    expect(await authenticatePassword({ email, password: "local integration bootstrap password", recoveryCode: passwordReset, deviceId: "integration-enrollment-device", headers: new Headers() })).toBeNull();
    const invitedEmail = `idn-invitation-${randomUUID()}@example.test`;
    const invitedPerson = await createPersonProfile(ctx, { displayName: "Identity integration invite", email: invitedEmail, phone: "+212699000002", preferredLocale: "fr" }, { db: runner });
    const invitationInput = { personId: invitedPerson.id, displayName: "Untrusted submitted name", email: "must-not-replace@example.test", phone: "+212699000099", preferredLocale: "ar" as const, roleKey: "field_staff", scopeType: "organization" as const, expiresInHours: 1 };
    const invitation = await createInvitation(ctx, invitationInput, { db: runner });
    const supersededInvitation = await createInvitation(ctx, invitationInput, { db: runner });
    // A wrong phone is rejected but the limiter transaction still commits.
    await expect(activateInvitation({ code: invitation.code, phone: "+212699000099", pin: "654321" }, { db: runner })).rejects.toThrow(/phone verification/u);
    const results = await Promise.allSettled([1, 2].map(() => activateInvitation({ code: invitation.code,
      phone: "+212699000002", pin: "654321", password: "local invitation password" }, { db: runner })));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const account = await withTenant(runner, bootstrapOrganizationId, (tx) => tx.userAccount.findFirstOrThrow({ where: { email: invitedEmail } }));
    expect(account.personId).toBe(invitedPerson.id);
    await expect(activateInvitation({ code: supersededInvitation.code, phone: "+212699000002", pin: "111111" }, { db: runner })).rejects.toThrow(IdentityConflictError);
    await expect(createInvitation(ctx, invitationInput, { db: runner })).rejects.toThrow(IdentityConflictError);
    await withTenant(runner, bootstrapOrganizationId, async tx => {
      expect(await tx.person.count({ where: { email: invitedEmail } })).toBe(1);
      expect(await tx.userAccount.count({ where: { personId: invitedPerson.id } })).toBe(1);
      expect(await tx.authCredential.count({ where: { userAccountId: account.id, type: "PIN", revokedAt: null } })).toBe(1);
      expect(await tx.person.findFirstOrThrow({ where: { id: invitedPerson.id } })).toMatchObject({ displayName: "Identity integration invite", phone: "+212699000002", preferredLocale: "fr" });
    });
    const pendingPerson = await createPersonProfile(ctx, { displayName: "Pending invitation offboarding", phone: "+212699000003", preferredLocale: "en" }, { db: runner });
    const pendingInput = { personId: pendingPerson.id, displayName: "Pending invitation offboarding", roleKey: "field_staff", scopeType: "organization" as const, expiresInHours: 1 };
    const pending = await createInvitation(ctx, pendingInput, { db: runner });
    await offboardTeamMember(ctx, { personId: pendingPerson.id, reason: "Withdraw the pending staff login before activation" }, { db: runner });
    await expect(activateInvitation({ code: pending.code, phone: "+212699000003", pin: "654321" }, { db: runner })).rejects.toThrow(IdentityConflictError);
    expect(await withTenant(runner, bootstrapOrganizationId, tx => tx.userAccount.count({ where: { personId: pendingPerson.id } }))).toBe(0);
    const concurrentPerson = await createPersonProfile(ctx, { displayName: "Concurrent invitations", phone: "+212699000004", preferredLocale: "en" }, { db: runner });
    const competing = await Promise.all([1, 2].map(() => createInvitation(ctx, { ...pendingInput, personId: concurrentPerson.id, displayName: "Concurrent invitations" }, { db: runner })));
    const acceptances = await Promise.allSettled(competing.map(invite => activateInvitation({ code: invite.code, phone: "+212699000004", pin: "654321" }, { db: runner })));
    expect(acceptances.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(await withTenant(runner, bootstrapOrganizationId, tx => tx.userAccount.count({ where: { personId: concurrentPerson.id } }))).toBe(1);
    const stalePerson = await createPersonProfile(ctx, { displayName: "Changed contact invitation", phone: "+212699000005", preferredLocale: "en" }, { db: runner });
    const stale = await createInvitation(ctx, { ...pendingInput, personId: stalePerson.id, displayName: "Changed contact invitation" }, { db: runner });
    await updatePersonProfile(ctx, { personId: stalePerson.id, displayName: "Changed contact invitation", phone: "+212699000006", preferredLocale: "en" }, { db: runner });
    await expect(activateInvitation({ code: stale.code, phone: "+212699000005", pin: "654321" }, { db: runner })).rejects.toThrow(IdentityConflictError);
    expect(await withTenant(runner, bootstrapOrganizationId, tx => tx.userAccount.count({ where: { personId: stalePerson.id } }))).toBe(0);
    const invalidInput = { email: invitedEmail, recoveryCode: "invalid-recovery-code", newPassword: "rejected recovery password" };
    await expect(recoverPassword(invalidInput, { db: runner, ipAddress: "ntf01-invalid" })).rejects.toThrow("Recovery code is invalid");
    const unknownAddress = `unknown-recovery-${randomUUID()}@example.test`;
    await expect(recoverPassword({ ...invalidInput, email: unknownAddress }, { db: runner, ipAddress: "ntf01-invalid" }))
      .rejects.toThrow(new IdentityConflictError("Recovery code is invalid"));
    const expired = await issueRecoveryCode(ctx, account.id, { db: runner, requestId: "ntf01-expired" });
    await withTenant(runner, bootstrapOrganizationId, async tx => {
      const audit = await tx.auditLog.findFirstOrThrow({ where: { requestId: "ntf01-expired", action: "identity.recovery_code.issue" } });
      const id = (audit.after as { authCredentialRecordId: string }).authCredentialRecordId;
      await tx.authCredential.update({ where: { id }, data: { expiresAt: new Date(0) } });
    });
    await expect(recoverPassword({ ...invalidInput, recoveryCode: expired }, { db: runner, ipAddress: "ntf01-expired" })).rejects.toThrow("Recovery code is invalid");
    const foreignOrg = await prisma.organization.create({ data: { name: "Recovery tenant isolation" } });
    const foreignCode = "foreign-tenant-recovery-code";
    await withTenant(runner, foreignOrg.id, async tx => {
      const person = await tx.person.create({ data: { organizationId: foreignOrg.id, displayName: "Foreign recovery" } });
      const foreign = await tx.userAccount.create({ data: { organizationId: foreignOrg.id, personId: person.id, email: invitedEmail } });
      await tx.authCredential.create({ data: { organizationId: foreignOrg.id, userAccountId: foreign.id, type: "RECOVERY_CODE", label: "Recovery code", secretHash: await hashCredentialSecret(foreignCode), expiresAt: new Date(Date.now() + 3600000) } });
    });
    await expect(recoverPassword({ ...invalidInput, recoveryCode: foreignCode }, { db: runner, ipAddress: "ntf01-foreign" })).rejects.toThrow("Recovery code is invalid");
    for (let attempt = 0; attempt < 5; attempt++) await expect(recoverPassword(invalidInput, { db: runner, ipAddress: "ntf01-rate" })).rejects.toThrow("Recovery code is invalid");
    await expect(recoverPassword(invalidInput, { db: runner, ipAddress: "ntf01-rate" })).rejects.toThrow("Too many recovery attempts");
    const recoveryCode = await issueRecoveryCode(ctx, account.id, { db: runner });
    const recovered = await Promise.allSettled([1, 2].map(() => recoverPassword({ email: invitedEmail,
      recoveryCode, newPassword: "local recovered identity password" }, { db: runner })));
    expect(recovered.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    await expect(recoverPassword({ ...invalidInput, recoveryCode }, { db: runner, ipAddress: "ntf01-reused" })).rejects.toThrow("Recovery code is invalid");
    expect(await withTenant(runner, bootstrapOrganizationId, tx => tx.auditLog.count({ where: { resourceId: account.id, action: "identity.account.recover" } }))).toBe(1);
    const credential = await withTenant(runner, bootstrapOrganizationId, (tx) => tx.authCredential.findFirstOrThrow({ where: { userAccountId: account.id, type: "PASSWORD", revokedAt: null } }));
    await revokeCredential(ctx, credential.id, { db: runner });
    await withTenant(runner, bootstrapOrganizationId, async (tx) => {
      expect((await tx.userAccount.findFirstOrThrow({ where: { id: account.id } })).passwordHash).toBeNull();
      expect(await tx.authCredential.count({ where: { userAccountId: account.id, type: "PASSWORD", revokedAt: null } })).toBe(0);
      expect(await tx.authCredential.count({ where: { userAccountId: account.id, type: "PIN" } })).toBe(1);
      const invitationBucket = await tx.rateLimitBucket.findMany({ where: { windowSeconds: 900 } });
      expect(invitationBucket.some((bucket) => bucket.count === 3)).toBe(true);
    });
    const offboardCode = await issueRecoveryCode(ctx, account.id, { db: runner });
    const offboardRace = await Promise.allSettled([
      deactivateAccount(ctx, account.id, { db: runner }),
      recoverPassword({ email: invitedEmail, recoveryCode: offboardCode,
        newPassword: "concurrent recovery must remain offboarded" }, { db: runner })
    ]);
    expect(offboardRace[0].status).toBe("fulfilled");
    await withTenant(runner, bootstrapOrganizationId, async (tx) => {
      expect((await tx.userAccount.findFirstOrThrow({ where: { id: account.id } })).status).toBe("DEACTIVATED");
    });
    await expect(recoverPassword({ email: invitedEmail, recoveryCode: offboardCode,
      newPassword: "must not reactivate offboarded account" }, { db: runner }))
      .rejects.toThrow(new IdentityConflictError("Recovery code is invalid"));
  });

  it("supports password MFA challenges with atomic consumption and tenant isolation", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({ data: { name: "MFA tenant A", baseCurrency: "MAD" } }),
      prisma.organization.create({ data: { name: "MFA tenant B", baseCurrency: "MAD" } })
    ]);
    const challenge = await withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, (tx) =>
      tx.authChallenge.create({ data: {
        organizationId: orgA.id, type: "PASSWORD_MFA", challenge: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000)
      } })
    );
    const wrongTenant = await withTenant(prisma as unknown as TenantTransactionRunner, orgB.id, (tx) =>
      tx.authChallenge.updateMany({ where: { id: challenge.id, consumedAt: null }, data: { consumedAt: new Date() } })
    );
    expect(wrongTenant.count).toBe(0);
    const attempts = await Promise.all([1, 2].map(() =>
      withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, (tx) =>
        tx.authChallenge.updateMany({
          where: { id: challenge.id, consumedAt: null, expiresAt: { gt: new Date() } },
          data: { consumedAt: new Date() }
        })
      )
    ));
    expect(attempts.map((attempt) => attempt.count).sort()).toEqual([0, 1]);
    await expect(withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, (tx) =>
      tx.authChallenge.create({ data: {
        organizationId: orgA.id, type: "UNSUPPORTED", challenge: randomUUID(), expiresAt: new Date()
      } })
    )).rejects.toThrow(/auth_challenge_type_check/u);
  });

  it("enforces audit log append-only behavior", async () => {
    const org = await prisma.organization.create({
      data: { name: "ALVILLAS Test", baseCurrency: "MAD" }
    });
    const audit = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      org.id,
      async (tx) =>
        tx.auditLog.create({
          data: {
            organizationId: org.id,
            action: "test.audit",
            resourceType: "organization",
            resourceId: org.id,
            requestId: "test-request"
          }
        })
    );

    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, org.id, async (tx) =>
        tx.auditLog.update({
          where: { id: audit.id },
          data: { reason: "should fail" }
        })
      )
    ).rejects.toThrow(/append-only|permission denied/u);

    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, org.id, async (tx) =>
        tx.auditLog.delete({
          where: { id: audit.id }
        })
      )
    ).rejects.toThrow(/append-only|permission denied/u);
  });

  it("enforces tenant isolation with PostgreSQL RLS", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: "ALVILLAS RLS A", baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: "ALVILLAS RLS B", baseCurrency: "MAD" }
      })
    ]);

    const audit = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) =>
        tx.auditLog.create({
          data: {
            organizationId: orgA.id,
            action: "test.rls",
            resourceType: "organization",
            resourceId: orgA.id,
            requestId: "test-request-rls"
          }
        })
    );

    const visibleToOrgA = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => tx.auditLog.findFirst({ where: { id: audit.id } })
    );
    const visibleToOrgB = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgB.id,
      async (tx) => tx.auditLog.findFirst({ where: { id: audit.id } })
    );
    const visibleWithoutTenant = await prisma.auditLog.findFirst({ where: { id: audit.id } });

    expect(visibleToOrgA?.id).toBe(audit.id);
    expect(visibleToOrgB).toBeNull();
    expect(visibleWithoutTenant).toBeNull();
  });

  it("redacts sensitive audit payloads through the real PostgreSQL writer", async () => {
    const org = await prisma.organization.create({
      data: { name: "ALVILLAS Audit Redaction", baseCurrency: "MAD" }
    });

    await withTenant(prisma as unknown as TenantTransactionRunner, org.id, async (tx) =>
      writeAuditEvent(tx, {
        organizationId: org.id,
        actorId: null,
        action: "identity.account.recover",
        resourceType: "identity",
        resourceId: org.id,
        ipAddress: "127.0.0.1",
        before: {
          email: "owner@example.test",
          nested: {
            passwordHash: "hash",
            safeValue: "kept"
          }
        },
        after: {
          token: "secret-token",
          publicStatus: "ACTIVE"
        },
        reason: "Redaction integration test",
        requestId: "audit-redaction-test",
        occurredAt: new Date("2026-10-12T10:00:00.000Z")
      })
    );

    const row = await withTenant(prisma as unknown as TenantTransactionRunner, org.id, async (tx) =>
      tx.auditLog.findFirstOrThrow({
        where: {
          organizationId: org.id,
          action: "identity.account.recover"
        }
      })
    );

    expect(row.before).toEqual({
      email: REDACTED_AUDIT_VALUE,
      nested: {
        passwordHash: REDACTED_AUDIT_VALUE,
        safeValue: "kept"
      }
    });
    expect(row.after).toEqual({
      token: REDACTED_AUDIT_VALUE,
      publicStatus: "ACTIVE"
    });
  });

  it("covers every required audit event family with complete PostgreSQL rows", async () => {
    const org = await prisma.organization.create({
      data: { name: "ALVILLAS Audit Coverage", baseCurrency: "MAD" }
    });

    await withTenant(prisma as unknown as TenantTransactionRunner, org.id, async (tx) => {
      for (const eventFamily of requiredAuditEventCoverage) {
        await writeAuditEvent(tx, {
          organizationId: org.id,
          actorId: integrationActorId,
          action: eventFamily.canonicalActions[0],
          resourceType: "audit_coverage",
          resourceId: org.id,
          ipAddress: "127.0.0.1",
          deviceId: "coverage-device",
          before: { category: eventFamily.category, previousState: "before" },
          after: { category: eventFamily.category, nextState: "after" },
          reason: `Coverage for ${eventFamily.label}`,
          requestId: `audit-coverage-${eventFamily.category}`,
          occurredAt: new Date("2026-10-12T11:00:00.000Z")
        });
      }
    });

    const rows = await withTenant(prisma as unknown as TenantTransactionRunner, org.id, async (tx) =>
      tx.auditLog.findMany({
        where: {
          organizationId: org.id,
          resourceType: "audit_coverage"
        },
        orderBy: { requestId: "asc" }
      })
    );

    expect(rows).toHaveLength(requiredAuditEventCoverage.length);
    expect(rows.map((row) => row.action).sort()).toEqual(
      requiredAuditEventCoverage.map((entry) => entry.canonicalActions[0]).sort()
    );
    for (const row of rows) {
      expect(row.actorId).toBe(integrationActorId);
      expect(row.ipAddress).toBe("127.0.0.1");
      expect(row.deviceId).toBe("coverage-device");
      expect(row.reason).toMatch(/^Coverage for /u);
      expect(row.before).toBeTruthy();
      expect(row.after).toBeTruthy();
      expect(row.occurredAt).toBeInstanceOf(Date);
    }
  });

  it("enforces owner and property tenant isolation with PostgreSQL RLS", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: "ALVILLAS Core RLS A", baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: "ALVILLAS Core RLS B", baseCurrency: "MAD" }
      })
    ]);

    const created = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => {
        const actorPerson = await tx.person.create({
          data: {
            id: integrationPersonId,
            organizationId: orgA.id,
            displayName: "Integration Field Worker",
            email: `integration-worker-${randomUUID()}@example.test`,
            preferredLocale: "en"
          }
        });
        await tx.userAccount.create({
          data: {
            id: integrationActorId,
            organizationId: orgA.id,
            personId: actorPerson.id,
            email: `integration-worker-account-${randomUUID()}@example.test`,
            status: "ACTIVE"
          }
        });
        const owner = await tx.owner.create({
          data: {
            organizationId: orgA.id,
            displayName: "Scoped Owner",
            email: "scoped-owner@example.test",
            preferredLocale: "en"
          }
        });
        const property = await tx.property.create({
          data: {
            organizationId: orgA.id,
            name: "Villa Scoped",
            addressLine1: "Route de Fes",
            city: "Marrakech",
            countryCode: "MA",
            propertyType: "Villa",
            bedrooms: 4,
            bathrooms: 4,
            livingSpaces: 2,
            maxGuests: 8,
            timezone: "Africa/Casablanca",
            amenities: ["pool", "garden"],
            photoUrls: [],
            propertyOwners: {
              create: {
                organizationId: orgA.id,
                ownerId: owner.id,
                shareBps: 10000,
                isPrimary: true
              }
            }
          }
        });

        return { owner, property };
      }
    );

    const ownerVisibleToOrgA = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => tx.owner.findFirst({ where: { id: created.owner.id } })
    );
    const ownerVisibleToOrgB = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgB.id,
      async (tx) => tx.owner.findFirst({ where: { id: created.owner.id } })
    );
    const propertyVisibleToOrgB = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgB.id,
      async (tx) => tx.property.findFirst({ where: { id: created.property.id } })
    );
    const linkVisibleWithoutTenant = await prisma.propertyOwner.findFirst({
      where: { propertyId: created.property.id }
    });

    expect(ownerVisibleToOrgA?.id).toBe(created.owner.id);
    expect(ownerVisibleToOrgB).toBeNull();
    expect(propertyVisibleToOrgB).toBeNull();
    expect(linkVisibleWithoutTenant).toBeNull();
  });

  it("manages organization settings with RBAC, RLS, audit and locked base currency", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: `ALVILLAS Organization A ${randomUUID()}`, baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: `ALVILLAS Organization B ${randomUUID()}`, baseCurrency: "MAD" }
      })
    ]);
    const actorId = randomUUID();
    const personId = randomUUID();
    const ctx: OrganizationActorContext = {
      organizationId: orgA.id,
      actorId,
      personId,
      authContext: {
        organizationId: orgA.id,
        userAccountId: actorId,
        personId,
        permissions: new Set([
          permissionKey("organization", "view"),
          permissionKey("organization", "edit"),
          permissionKey("organization", "configure")
        ]),
        scopes: [{ organizationId: orgA.id }]
      }
    };

    const initial = await getOrganizationSettings(ctx, {
      db: prisma as unknown as TenantTransactionRunner
    });
    const updated = await updateOrganizationSettings(
      ctx,
      {
        name: "ALVILLAS Operating Company",
        legalName: "ALVILLAS SARL",
        brandName: "ALVILLAS",
        baseCurrency: "EUR",
        logoUrl: "https://assets.example.test/alvillas-logo.png",
        primaryColor: "#0B6B5F",
        accentColor: "#9F3F1B",
        websiteUrl: "https://www.alvillas.com",
        supportEmail: "support@alvillas.com",
        supportPhone: "+212600000000",
        defaultLocale: "fr",
        timezone: "Africa/Casablanca",
        countryCode: "MA",
        fiscalYearStartMonth: 1
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-organization-settings-update",
        ipAddress: "127.0.0.1"
      }
    );

    expect(initial.brandName).toBe(orgA.name);
    expect(updated).toMatchObject({
      name: "ALVILLAS Operating Company",
      brandName: "ALVILLAS",
      baseCurrency: "EUR",
      supportEmail: "support@alvillas.com",
      baseCurrencyLocked: false
    });

    const stored = await withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) => ({
      organization: await tx.organization.findFirstOrThrow({ where: { id: orgA.id } }),
      profile: await tx.organizationProfile.findFirstOrThrow({ where: { organizationId: orgA.id } }),
      audit: await tx.auditLog.findFirstOrThrow({
        where: {
          organizationId: orgA.id,
          requestId: "integration-organization-settings-update"
        }
      })
    }));
    const profileVisibleToOrgB = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgB.id,
      async (tx) => tx.organizationProfile.findFirst({ where: { organizationId: orgA.id } })
    );
    const profileVisibleWithoutTenant = await prisma.organizationProfile.findFirst({
      where: { organizationId: orgA.id }
    });

    expect(stored.organization.baseCurrency).toBe("EUR");
    expect(stored.profile).toMatchObject({
      brandName: "ALVILLAS",
      defaultLocale: "fr",
      countryCode: "MA",
      createdBy: actorId
    });
    expect(stored.audit).toMatchObject({
      action: "organization.settings.update",
      resourceType: "organization",
      resourceId: orgA.id,
      actorId,
      reason: "Organization settings updated"
    });
    expect(stored.audit.before).toMatchObject({ baseCurrency: "MAD" });
    expect(stored.audit.after).toMatchObject({ baseCurrency: "EUR", brandName: "ALVILLAS" });
    expect(profileVisibleToOrgB).toBeNull();
    expect(profileVisibleWithoutTenant).toBeNull();

    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) =>
        tx.organizationProfile.delete({ where: { organizationId: orgA.id } })
      )
    ).rejects.toThrow(/archived, not deleted|business rows/u);

    const editOnlyCtx: OrganizationActorContext = {
      ...ctx,
      authContext: {
        ...ctx.authContext,
        permissions: new Set([permissionKey("organization", "view"), permissionKey("organization", "edit")])
      }
    };

    await expect(
      updateOrganizationSettings(editOnlyCtx, { ...updated, baseCurrency: "USD" }, {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-organization-currency-denied"
      })
    ).rejects.toBeInstanceOf(OrganizationAuthorizationError);

    await withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) =>
      tx.ledgerAccount.create({
        data: {
          organizationId: orgA.id,
          code: `BANK_${randomUUID().replace(/-/gu, "").slice(0, 8).toUpperCase()}`,
          name: "Currency lock bank",
          accountType: "ASSET_LOCATION",
          normalSide: "DEBIT"
        }
      })
    );
    const locked = await getOrganizationSettings(ctx, {
      db: prisma as unknown as TenantTransactionRunner
    });

    expect(locked.baseCurrencyLocked).toBe(true);
    await expect(
      updateOrganizationSettings(ctx, { ...updated, baseCurrency: "USD" }, {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-organization-currency-locked"
      })
    ).rejects.toBeInstanceOf(OrganizationCurrencyLockedError);
  });

  it("manages regions and cities with RBAC, RLS, audit, immutable rows and property scopes", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: `ALVILLAS Geography A ${randomUUID()}`, baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: `ALVILLAS Geography B ${randomUUID()}`, baseCurrency: "MAD" }
      })
    ]);
    const actorId = randomUUID();
    const personId = randomUUID();
    const geographyCtx: OrganizationActorContext = {
      organizationId: orgA.id,
      actorId,
      personId,
      authContext: {
        organizationId: orgA.id,
        userAccountId: actorId,
        personId,
        permissions: new Set([
          permissionKey("region", "view"),
          permissionKey("region", "create"),
          permissionKey("region", "edit"),
          permissionKey("city", "view"),
          permissionKey("city", "create"),
          permissionKey("city", "edit")
        ]),
        scopes: [{ organizationId: orgA.id }]
      }
    };

    const deniedGeographyCtx: OrganizationActorContext = {
      ...geographyCtx,
      authContext: {
        ...geographyCtx.authContext,
        permissions: new Set([permissionKey("region", "view"), permissionKey("city", "view")])
      }
    };

    await expect(
      createRegion(
        deniedGeographyCtx,
        { name: "Denied Region", code: undefined, sortOrder: 0 },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-geography-denied"
        }
      )
    ).rejects.toBeInstanceOf(GeographyAuthorizationError);

    const region = await createRegion(
      geographyCtx,
      {
        name: "Marrakech-Safi",
        code: "MS",
        description: "Marrakech operating region",
        sortOrder: 10
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-region-create",
        ipAddress: "127.0.0.1"
      }
    );
    const city = await createCity(
      geographyCtx,
      {
        name: "Marrakech",
        regionId: region.id,
        countryCode: "MA",
        timezone: "Africa/Casablanca",
        sortOrder: 10
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-city-create",
        ipAddress: "127.0.0.1"
      }
    );
    const otherCity = await createCity(
      geographyCtx,
      {
        name: "Essaouira",
        regionId: region.id,
        countryCode: "MA",
        timezone: "Africa/Casablanca",
        sortOrder: 20
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-city-create-other"
      }
    );
    const archiveRegionCandidate = await createRegion(
      geographyCtx,
      { name: "Archive Candidate", code: undefined, sortOrder: 99 },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-region-archive-candidate"
      }
    );
    const archiveCityCandidate = await createCity(
      geographyCtx,
      {
        name: "Archive Candidate City",
        regionId: archiveRegionCandidate.id,
        countryCode: "MA",
        timezone: "Africa/Casablanca",
        sortOrder: 99
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-city-archive-candidate"
      }
    );
    const coreCtx: CoreActorContext = {
      organizationId: orgA.id,
      actorId,
      authContext: {
        organizationId: orgA.id,
        userAccountId: actorId,
        personId,
        permissions: new Set([
          permissionKey("owner", "view"),
          permissionKey("owner", "create"),
          permissionKey("property", "view"),
          permissionKey("property", "create")
        ]),
        scopes: [{ organizationId: orgA.id }]
      }
    };
    const owner = await createOwner(
      coreCtx,
      {
        displayName: "Geography Owner",
        preferredLocale: "en",
        representatives: [],
        payoutMethods: []
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-geography-owner-create"
      }
    );
    const property = await createProperty(
      coreCtx,
      {
        ownerId: owner.id,
        cityId: city.id,
        name: "Villa Geography Marrakech",
        addressLine1: "Route de Fes",
        countryCode: "MA",
        propertyType: "Villa",
        bedrooms: 5,
        bathrooms: 5,
        livingSpaces: 2,
        hasPool: true,
        hasGarden: true,
        parkingSpaces: 2,
        maxGuests: 10,
        timezone: "Africa/Casablanca",
        amenities: ["pool", "garden"],
        photoUrls: [],
        status: "DRAFT",
        onboardingProfile: {
          houseRules: []
        }
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-geography-property-create"
      }
    );
    const otherProperty = await createProperty(
      coreCtx,
      {
        ownerId: owner.id,
        cityId: otherCity.id,
        name: "Villa Geography Essaouira",
        addressLine1: "Medina",
        countryCode: "MA",
        propertyType: "Riad",
        bedrooms: 3,
        bathrooms: 3,
        livingSpaces: 1,
        hasPool: false,
        hasGarden: false,
        parkingSpaces: 0,
        maxGuests: 6,
        timezone: "Africa/Casablanca",
        amenities: ["terrace"],
        photoUrls: [],
        status: "DRAFT",
        onboardingProfile: {
          houseRules: []
        }
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-geography-other-property-create"
      }
    );

    expect(property).toMatchObject({
      cityId: city.id,
      regionId: region.id,
      city: "Marrakech",
      region: "Marrakech-Safi"
    });
    expect(otherProperty.cityId).toBe(otherCity.id);

    const cityScopedProperties = await listProperties(
      {
        ...coreCtx,
        authContext: {
          ...coreCtx.authContext,
          scopes: [{ organizationId: orgA.id, scopeType: "city", scopeId: city.id }]
        }
      },
      { db: prisma as unknown as TenantTransactionRunner }
    );

    expect(cityScopedProperties.map((entry) => entry.id)).toEqual([property.id]);
    expect(cityScopedProperties).toEqual([{
      id: property.id,
      name: property.name,
      cityId: city.id,
      regionId: region.id,
      city: city.name,
      propertyType: property.propertyType,
      status: property.status
    }]);
    const fullDirectory = await listProperties(coreCtx, { db: prisma as unknown as TenantTransactionRunner });
    expect(fullDirectory.map(entry => entry.id)).toEqual([otherProperty.id, property.id]);

    const geography = await listGeography(geographyCtx, { db: prisma as unknown as TenantTransactionRunner });
    const stored = await withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) => ({
      region: await tx.region.findFirstOrThrow({ where: { id: region.id } }),
      city: await tx.city.findFirstOrThrow({ where: { id: city.id } }),
      property: await tx.property.findFirstOrThrow({ where: { id: property.id } }),
      auditActions: await tx.auditLog.findMany({
        where: {
          organizationId: orgA.id,
          action: { in: ["region.create", "city.create"] },
          resourceId: { in: [region.id, city.id] }
        },
        orderBy: { action: "asc" }
      })
    }));
    const cityVisibleToOrgB = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgB.id,
      async (tx) => tx.city.findFirst({ where: { id: city.id } })
    );
    const cityVisibleWithoutTenant = await prisma.city.findFirst({ where: { id: city.id } });

    expect(geography.regions.some((entry) => entry.id === region.id)).toBe(true);
    expect(geography.cities.some((entry) => entry.id === city.id)).toBe(true);
    expect(stored.region.organizationId).toBe(orgA.id);
    expect(stored.city.organizationId).toBe(orgA.id);
    expect(stored.property).toMatchObject({
      cityId: city.id,
      regionId: region.id,
      city: "Marrakech",
      region: "Marrakech-Safi"
    });
    expect(stored.auditActions.map((entry) => entry.action).sort()).toEqual(["city.create", "region.create"]);
    expect(cityVisibleToOrgB).toBeNull();
    expect(cityVisibleWithoutTenant).toBeNull();

    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) =>
        tx.city.delete({ where: { id: archiveCityCandidate.id } })
      )
    ).rejects.toThrow(/archived, not deleted|business rows/u);
    await expect(
      archiveCity(geographyCtx, city.id, {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-city-archive-conflict"
      })
    ).rejects.toBeInstanceOf(GeographyConflictError);
    await expect(
      archiveRegion(geographyCtx, region.id, {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-region-archive-conflict"
      })
    ).rejects.toBeInstanceOf(GeographyConflictError);

    const archivedCity = await archiveCity(geographyCtx, archiveCityCandidate.id, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-city-archive"
    });
    const archivedRegion = await archiveRegion(geographyCtx, archiveRegionCandidate.id, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-region-archive"
    });

    expect(archivedCity.archivedAt).toBeInstanceOf(Date);
    expect(archivedRegion.archivedAt).toBeInstanceOf(Date);

    const directProperty = await withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) =>
      tx.property.create({
        data: {
          organizationId: orgA.id,
          name: "Villa Legacy Geography Resolver",
          addressLine1: "Legacy Address",
          city: "Legacy City",
          region: "Legacy Region",
          countryCode: "MA",
          propertyType: "Villa",
          bedrooms: 2,
          bathrooms: 2,
          livingSpaces: 1,
          maxGuests: 4,
          timezone: "Africa/Casablanca",
          amenities: [],
          photoUrls: [],
          propertyOwners: {
            create: {
              organizationId: orgA.id,
              ownerId: owner.id,
              shareBps: 10000,
              isPrimary: true,
              createdBy: actorId
            }
          },
          createdBy: actorId
        }
      })
    );

    expect(directProperty.cityId).toEqual(expect.any(String));
    expect(directProperty.regionId).toEqual(expect.any(String));
  });

  it("creates owner representatives, encrypted payout methods and property onboarding profiles", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: `ALVILLAS ORG Core A ${randomUUID()}`, baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: `ALVILLAS ORG Core B ${randomUUID()}`, baseCurrency: "MAD" }
      })
    ]);
    const actorId = randomUUID();
    const personId = randomUUID();
    const ctx: CoreActorContext = {
      organizationId: orgA.id,
      actorId,
      authContext: {
        organizationId: orgA.id,
        userAccountId: actorId,
        personId,
        permissions: new Set([
          permissionKey("owner", "view"),
          permissionKey("owner", "create"),
          permissionKey("property", "view"),
          permissionKey("property", "create")
        ]),
        scopes: [{ organizationId: orgA.id }]
      }
    };
    const payoutDetails = "IBAN MA64011519000001205000534921 RIB 1234567890";

    const owner = await createOwner(
      ctx,
      {
        displayName: "Owner With Delegate",
        legalName: "Owner With Delegate SARL",
        email: `owner-delegate-${randomUUID()}@example.test`,
        phone: "+212600000000",
        preferredLocale: "en",
        notes: "Owner with representative and encrypted payout method",
        representatives: [
          {
            displayName: "Owner Delegate",
            email: `delegate-${randomUUID()}@example.test`,
            phone: "+212611111111",
            preferredLocale: "fr",
            relationship: "Family office",
            accessNotes: "Can approve owner-facing operating questions",
            validFrom: new Date("2026-01-01T00:00:00.000Z"),
            validTo: new Date("2027-01-01T00:00:00.000Z")
          }
        ],
        payoutMethods: [
          {
            label: "Main MAD bank",
            methodType: "BANK_TRANSFER",
            accountHolderName: "Owner With Delegate SARL",
            currency: "MAD",
            countryCode: "MA",
            detailsPlaintext: payoutDetails,
            isDefault: true
          }
        ]
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-owner-create",
        ipAddress: "127.0.0.1"
      }
    );
    const property = await createProperty(
      ctx,
      {
        ownerId: owner.id,
        name: "Villa ORG Profile",
        addressLine1: "Route de Fes",
        city: "Marrakech",
        countryCode: "MA",
        propertyType: "Villa",
        bedrooms: 5,
        bathrooms: 5,
        livingSpaces: 2,
        hasPool: true,
        hasGarden: true,
        parkingSpaces: 2,
        maxGuests: 10,
        timezone: "Africa/Casablanca",
        amenities: ["pool", "garden", "fiber"],
        photoUrls: ["https://assets.example.test/villa-org-profile.jpg"],
        status: "DRAFT",
        onboardingProfile: {
          headline: "Calm family villa near the Palmeraie",
          description: "Owner-approved onboarding description.",
          publicDirections: "Meet the host at the main gate.",
          internalAccessNotes: "Key safe behind the service entrance.",
          houseRules: ["No parties", "Quiet after 22:00"],
          onboardingNotes: "Wi-Fi and linen inventory still need final confirmation."
        }
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-property-create",
        ipAddress: "127.0.0.1"
      }
    );
    const [ownerDetail, propertyDetail, stored, orgBRepresentative, orgBPayout, orgBProfile] =
      await Promise.all([
        getOwner(ctx, owner.id, { db: prisma as unknown as TenantTransactionRunner }),
        getProperty(ctx, property.id, { db: prisma as unknown as TenantTransactionRunner }),
        withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) => ({
          payout: await tx.ownerPayoutMethod.findFirstOrThrow({
            where: { organizationId: orgA.id, ownerId: owner.id }
          }),
          auditRows: await tx.auditLog.findMany({
            where: {
              organizationId: orgA.id,
              requestId: {
                in: ["integration-org-owner-create", "integration-org-property-create"]
              }
            }
          })
        })),
        withTenant(prisma as unknown as TenantTransactionRunner, orgB.id, async (tx) =>
          tx.ownerRepresentative.findFirst({ where: { ownerId: owner.id } })
        ),
        withTenant(prisma as unknown as TenantTransactionRunner, orgB.id, async (tx) =>
          tx.ownerPayoutMethod.findFirst({ where: { ownerId: owner.id } })
        ),
        withTenant(prisma as unknown as TenantTransactionRunner, orgB.id, async (tx) =>
          tx.propertyOnboardingProfile.findFirst({ where: { propertyId: property.id } })
        )
      ]);

    expect(ownerDetail.representatives).toHaveLength(1);
    expect(ownerDetail.representatives[0]).toMatchObject({
      displayName: "Owner Delegate",
      preferredLocale: "fr",
      relationship: "Family office"
    });
    expect(ownerDetail.payoutMethods).toHaveLength(1);
    expect(ownerDetail.payoutMethods[0]).toMatchObject({
      label: "Main MAD bank",
      maskedAccount: "**** 7890",
      isDefault: true
    });
    expect(stored.payout.detailsEncrypted).not.toContain("1234567890");
    expect(stored.payout.detailsEncrypted).not.toContain("IBAN");
    expect(JSON.stringify(stored.auditRows)).not.toContain("1234567890");
    expect(propertyDetail.onboardingProfile).toMatchObject({
      headline: "Calm family villa near the Palmeraie",
      houseRules: ["No parties", "Quiet after 22:00"],
      photoGallery: [
        {
          url: "https://assets.example.test/villa-org-profile.jpg",
          label: "Photo 1",
          sortOrder: 1
        }
      ]
    });
    expect(orgBRepresentative).toBeNull();
    expect(orgBPayout).toBeNull();
    expect(orgBProfile).toBeNull();
    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) =>
        tx.ownerPayoutMethod.delete({
          where: { id: stored.payout.id }
        })
      )
    ).rejects.toThrow(/archived, not deleted|business rows/u);
  });

  it("manages multiple property owners with audited shares and immutable links", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: `ALVILLAS Owner Shares A ${randomUUID()}`, baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: `ALVILLAS Owner Shares B ${randomUUID()}`, baseCurrency: "MAD" }
      })
    ]);
    const actorId = randomUUID();
    const personId = randomUUID();
    const ctx: CoreActorContext = {
      organizationId: orgA.id,
      actorId,
      authContext: {
        organizationId: orgA.id,
        userAccountId: actorId,
        personId,
        permissions: new Set([
          permissionKey("owner", "view"),
          permissionKey("owner", "create"),
          permissionKey("property", "view"),
          permissionKey("property", "create"),
          permissionKey("property", "edit"),
          permissionKey("financial_transaction", "edit")
        ]),
        scopes: [{ organizationId: orgA.id }]
      }
    };
    const [primaryOwner, coOwner, archivedOwner] = await Promise.all([
      createOwner(
        ctx,
        {
          displayName: "Share Primary Owner",
          email: `share-primary-${randomUUID()}@example.test`,
          preferredLocale: "en",
          representatives: [],
          payoutMethods: []
        },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-org-owner-shares-primary",
          ipAddress: "127.0.0.1"
        }
      ),
      createOwner(
        ctx,
        {
          displayName: "Share Co Owner",
          email: `share-co-${randomUUID()}@example.test`,
          preferredLocale: "fr",
          representatives: [],
          payoutMethods: []
        },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-org-owner-shares-co",
          ipAddress: "127.0.0.1"
        }
      ),
      createOwner(
        ctx,
        {
          displayName: "Share Archived Owner",
          email: `share-archived-${randomUUID()}@example.test`,
          preferredLocale: "fr",
          representatives: [],
          payoutMethods: []
        },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-org-owner-shares-archived",
          ipAddress: "127.0.0.1"
        }
      )
    ]);
    const property = await createProperty(
      ctx,
      {
        ownerId: archivedOwner.id,
        name: "Villa Shared Ownership",
        addressLine1: "Route de Fes",
        city: "Marrakech",
        countryCode: "MA",
        propertyType: "Villa",
        bedrooms: 5,
        bathrooms: 5,
        livingSpaces: 2,
        hasPool: true,
        hasGarden: true,
        parkingSpaces: 2,
        maxGuests: 10,
        timezone: "Africa/Casablanca",
        amenities: ["pool", "garden"],
        photoUrls: [],
        status: "DRAFT",
        onboardingProfile: {
          headline: "Shared owner villa",
          houseRules: []
        }
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-owner-shares-property",
        ipAddress: "127.0.0.1"
      }
    );

    const updated = await updatePropertyOwnership(
      ctx,
      {
        propertyId: property.id,
        reason: "Record the signed co-ownership allocation",
        shares: [
          {
            ownerId: primaryOwner.id,
            shareBps: 6000,
            isPrimary: true
          },
          {
            ownerId: coOwner.id,
            shareBps: 4000,
            isPrimary: false
          }
        ]
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-owner-shares",
        ipAddress: "127.0.0.1"
      }
    );
    const stored = await withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) => ({
      links: await tx.propertyOwner.findMany({
        where: { organizationId: orgA.id, propertyId: property.id },
        orderBy: [{ archivedAt: "asc" }, { shareBps: "desc" }]
      }),
      audit: await tx.auditLog.findFirstOrThrow({
        where: {
          organizationId: orgA.id,
          action: "property.ownership.update",
          resourceId: property.id,
          requestId: "integration-org-owner-shares"
        }
      })
    }));
    const visibleToOrgB = await withTenant(prisma as unknown as TenantTransactionRunner, orgB.id, async (tx) =>
      tx.propertyOwner.findMany({ where: { propertyId: property.id } })
    );

    expect(updated.owners).toEqual([
      expect.objectContaining({
        id: primaryOwner.id,
        shareBps: 6000,
        isPrimary: true
      }),
      expect.objectContaining({
        id: coOwner.id,
        shareBps: 4000,
        isPrimary: false
      })
    ]);
    expect(stored.links.find((link) => link.ownerId === archivedOwner.id)?.archivedAt).toBeInstanceOf(Date);
    expect(visibleToOrgB).toHaveLength(0);
    expect(stored.audit.reason).toBe("Record the signed co-ownership allocation");
    expect(stored.audit.before).toEqual({
      owners: [
        expect.objectContaining({
          id: archivedOwner.id,
          shareBps: 10000,
          isPrimary: true
        })
      ]
    });
    expect(stored.audit.after).toEqual({
      owners: [
        expect.objectContaining({
          id: primaryOwner.id,
          shareBps: 6000,
          isPrimary: true
        }),
        expect.objectContaining({
          id: coOwner.id,
          shareBps: 4000,
          isPrimary: false
        })
      ]
    });

    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) => {
        const primaryLink = stored.links.find((link) => link.ownerId === primaryOwner.id);

        if (!primaryLink) {
          throw new Error("Expected primary owner link");
        }

        await tx.propertyOwner.update({
          where: { id: primaryLink.id },
          data: { shareBps: 5000 }
        });
      })
    ).rejects.toThrow(/shares must total 10000|property owner shares/u);
    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) => {
        const coOwnerLink = stored.links.find((link) => link.ownerId === coOwner.id);

        if (!coOwnerLink) {
          throw new Error("Expected co-owner link");
        }

        await tx.propertyOwner.delete({
          where: { id: coOwnerLink.id }
        });
      })
    ).rejects.toThrow(/archived, not deleted|business rows/u);
  });

  it("manages property operating profiles with audited service automation settings", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: `ALVILLAS Operating Profile A ${randomUUID()}`, baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: `ALVILLAS Operating Profile B ${randomUUID()}`, baseCurrency: "MAD" }
      })
    ]);
    const actorId = randomUUID();
    const ctx: CoreActorContext = {
      organizationId: orgA.id,
      actorId,
      authContext: {
        organizationId: orgA.id,
        userAccountId: actorId,
        permissions: new Set([
          permissionKey("owner", "view"),
          permissionKey("owner", "create"),
          permissionKey("property", "view"),
          permissionKey("property", "create"),
          permissionKey("property", "edit")
        ]),
        scopes: [{ organizationId: orgA.id }]
      }
    };
    const owner = await createOwner(
      ctx,
      {
        displayName: "Operating Profile Owner",
        email: `operating-profile-${randomUUID()}@example.test`,
        preferredLocale: "en",
        representatives: [],
        payoutMethods: []
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-operating-profile-owner",
        ipAddress: "127.0.0.1"
      }
    );
    const property = await createProperty(
      ctx,
      {
        ownerId: owner.id,
        name: "Villa Operating Profile",
        addressLine1: "Route de Fes",
        city: "Marrakech",
        countryCode: "MA",
        propertyType: "Villa",
        bedrooms: 4,
        bathrooms: 4,
        livingSpaces: 2,
        hasPool: true,
        hasGarden: true,
        parkingSpaces: 2,
        maxGuests: 8,
        timezone: "Africa/Casablanca",
        amenities: ["pool", "garden"],
        photoUrls: [],
        status: "DRAFT",
        operatingProfile: {
          cleaningEnabled: true,
          cleaningFrequency: "BETWEEN_STAYS",
          inspectionEnabled: true,
          inspectionFrequency: "CHECKOUT",
          poolServiceEnabled: true,
          poolServiceFrequency: "DAILY",
          gardenServiceEnabled: true,
          gardenServiceFrequency: "WEEKLY",
          laundryManaged: true,
          linenManaged: true,
          maintenanceTrackingEnabled: true,
          preventiveMaintenanceFrequency: "ON_DEMAND",
          midStayCleaningEnabled: true,
          midStayCleaningRuleKey: "ops.mid_stay_threshold",
          breakfastAvailable: true,
          chefAvailable: false,
          transfersAvailable: true,
          groceriesAvailable: false,
          wellnessAvailable: false,
          otherServices: ["hammam"],
          automationNotes: "Initial operating profile"
        },
        onboardingProfile: {
          headline: "Operating profile villa",
          houseRules: []
        }
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-operating-profile-property",
        ipAddress: "127.0.0.1"
      }
    );

    expect(property.operatingProfile).toEqual(expect.objectContaining({
      poolServiceEnabled: true,
      poolServiceFrequency: "DAILY",
      midStayCleaningRuleKey: "ops.mid_stay_threshold"
    }));

    const updated = await updatePropertyOperatingProfile(
      ctx,
      property.id,
      {
        cleaningEnabled: true,
        cleaningFrequency: "BETWEEN_STAYS",
        inspectionEnabled: true,
        inspectionFrequency: "CHECKOUT",
        poolServiceEnabled: true,
        poolServiceFrequency: "DAILY",
        gardenServiceEnabled: true,
        gardenServiceFrequency: "WEEKLY",
        laundryManaged: true,
        linenManaged: true,
        maintenanceTrackingEnabled: true,
        preventiveMaintenanceFrequency: "MONTHLY",
        midStayCleaningEnabled: true,
        midStayCleaningRuleKey: "ops.mid_stay_threshold",
        breakfastAvailable: true,
        chefAvailable: true,
        transfersAvailable: true,
        groceriesAvailable: true,
        wellnessAvailable: true,
        otherServices: ["hammam", "yoga"],
        automationNotes: "Updated automation profile"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-operating-profile-update",
        ipAddress: "127.0.0.1"
      }
    );
    const stored = await withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) => ({
      profile: await tx.propertyOperatingProfile.findUniqueOrThrow({
        where: { propertyId: property.id }
      }),
      audit: await tx.auditLog.findFirstOrThrow({
        where: {
          organizationId: orgA.id,
          action: "property.operating_profile.update",
          resourceId: property.id,
          requestId: "integration-org-operating-profile-update"
        }
      })
    }));
    const visibleToOrgB = await withTenant(prisma as unknown as TenantTransactionRunner, orgB.id, async (tx) =>
      tx.propertyOperatingProfile.findMany({ where: { propertyId: property.id } })
    );

    expect(updated.operatingProfile).toEqual(expect.objectContaining({
      chefAvailable: true,
      groceriesAvailable: true,
      wellnessAvailable: true,
      preventiveMaintenanceFrequency: "MONTHLY",
      otherServices: ["hammam", "yoga"]
    }));
    expect(stored.profile.otherServices).toEqual(["hammam", "yoga"]);
    expect(visibleToOrgB).toHaveLength(0);
    const auditBefore = stored.audit.before as {
      operatingProfile?: { chefAvailable?: boolean; midStayCleaningRuleKey?: string | null };
    };
    const auditAfter = stored.audit.after as {
      operatingProfile?: { chefAvailable?: boolean; groceriesAvailable?: boolean; wellnessAvailable?: boolean };
    };

    expect(auditBefore.operatingProfile).toMatchObject({
      chefAvailable: false,
      midStayCleaningRuleKey: "ops.mid_stay_threshold"
    });
    expect(auditAfter.operatingProfile).toMatchObject({
      chefAvailable: true,
      groceriesAvailable: true,
      wellnessAvailable: true
    });

    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) =>
        tx.propertyOperatingProfile.delete({ where: { propertyId: property.id } })
      )
    ).rejects.toThrow(/archived, not deleted|business rows/u);
  });

  it("configures property booking channels with masked endpoints, audit, and tenant isolation", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: `ALVILLAS Booking Channel A ${randomUUID()}`, baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: `ALVILLAS Booking Channel B ${randomUUID()}`, baseCurrency: "MAD" }
      })
    ]);
    const ctx: CoreActorContext = await activeReservationActor(orgA.id, new Set([
      permissionKey("owner", "view"),
      permissionKey("owner", "create"),
      permissionKey("property", "view"),
      permissionKey("property", "create"),
      permissionKey("property", "edit")
    ]));
    const owner = await createOwner(
      ctx,
      {
        displayName: "Booking Channel Owner",
        email: `booking-channel-${randomUUID()}@example.test`,
        preferredLocale: "en",
        representatives: [],
        payoutMethods: []
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-booking-channel-owner",
        ipAddress: "127.0.0.1"
      }
    );
    const property = await createProperty(
      ctx,
      {
        ownerId: owner.id,
        name: "Villa Booking Channels",
        addressLine1: "Route de Fes",
        city: "Marrakech",
        countryCode: "MA",
        propertyType: "Villa",
        bedrooms: 5,
        bathrooms: 5,
        livingSpaces: 2,
        hasPool: true,
        hasGarden: true,
        parkingSpaces: 2,
        maxGuests: 10,
        timezone: "Africa/Casablanca",
        amenities: ["pool", "garden"],
        photoUrls: ["https://assets.example.test/booking-channel-villa.jpg"],
        status: "DRAFT",
        onboardingProfile: {
          headline: "Booking channel villa",
          houseRules: []
        }
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-booking-channel-property",
        ipAddress: "127.0.0.1"
      }
    );
    const privateEndpoint = "https://calendar.airbnb.com/ical/private-token.ics";

    await expect(
      upsertPropertyBookingChannel(
        {
          ...ctx,
          authContext: {
            ...ctx.authContext,
            permissions: new Set([permissionKey("property", "view")])
          }
        },
        {
          propertyId: property.id,
          sourceKey: "AIRBNB",
          displayName: "Airbnb Palmeraie",
          externalListingId: "airbnb-denied",
          listingUrl: "https://www.airbnb.com/rooms/123456",
          syncMode: "ICAL",
          importEnabled: true,
          exportEnabled: false,
          syncEndpointUrl: privateEndpoint,
          status: "ACTIVE"
        },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-org-booking-channel-denied",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(CoreAuthorizationError);

    const created = await upsertPropertyBookingChannel(
      ctx,
      {
        propertyId: property.id,
        sourceKey: "AIRBNB",
        displayName: "Airbnb Palmeraie",
        externalListingId: "airbnb-123",
        listingUrl: "https://www.airbnb.com/rooms/123456",
        syncMode: "ICAL",
        importEnabled: true,
        exportEnabled: false,
        syncEndpointUrl: privateEndpoint,
        status: "ACTIVE"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-booking-channel-create",
        ipAddress: "127.0.0.1"
      }
    );
    const updated = await upsertPropertyBookingChannel(
      ctx,
      {
        propertyId: property.id,
        sourceKey: "AIRBNB",
        displayName: "Airbnb Palmeraie Direct",
        externalListingId: "airbnb-456",
        listingUrl: "https://www.airbnb.com/rooms/456789",
        syncMode: "ICAL",
        importEnabled: true,
        exportEnabled: true,
        status: "PAUSED"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-booking-channel-update",
        ipAddress: "127.0.0.1"
      }
    );
    const propertyWithChannel = await getProperty(ctx, property.id, {
      db: prisma as unknown as TenantTransactionRunner
    });
    const stored = await withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) => ({
      channel: await tx.bookingChannel.findUniqueOrThrow({
        where: { id: created.id }
      }),
      audits: await tx.auditLog.findMany({
        where: {
          organizationId: orgA.id,
          action: "property.booking_channel.upsert",
          resourceId: created.id
        },
        orderBy: [{ occurredAt: "asc" }]
      })
    }));
    const visibleToOrgB = await withTenant(prisma as unknown as TenantTransactionRunner, orgB.id, async (tx) => ({
      audits: await tx.auditLog.findMany({ where: { resourceId: created.id } }),
      channels: await tx.bookingChannel.findMany({ where: { propertyId: property.id } })
    }));
    const auditJson = JSON.stringify(stored.audits);

    expect(created).toMatchObject({
      sourceKey: "AIRBNB",
      displayName: "Airbnb Palmeraie",
      maskedSyncEndpoint: "https://calendar.airbnb.com/***",
      status: "ACTIVE"
    });
    expect(updated).toMatchObject({
      id: created.id,
      displayName: "Airbnb Palmeraie Direct",
      externalListingId: "airbnb-456",
      exportEnabled: true,
      maskedSyncEndpoint: "https://calendar.airbnb.com/***",
      status: "PAUSED"
    });
    expect(propertyWithChannel.bookingChannels).toHaveLength(1);
    expect(propertyWithChannel.bookingChannels[0]).toMatchObject({
      id: created.id,
      displayName: "Airbnb Palmeraie Direct",
      maskedSyncEndpoint: "https://calendar.airbnb.com/***"
    });
    expect(stored.channel).toMatchObject({
      organizationId: orgA.id,
      propertyId: property.id,
      sourceKey: "AIRBNB",
      status: "PAUSED",
      maskedSyncEndpoint: "https://calendar.airbnb.com/***"
    });
    expect(stored.channel.syncEndpointEncrypted ?? "").not.toContain("private-token");
    expect(stored.channel.syncEndpointEncrypted ?? "").not.toContain("calendar.airbnb.com");
    expect(stored.audits).toHaveLength(2);
    expect(auditJson).toContain("https://calendar.airbnb.com/***");
    expect(auditJson).not.toContain("private-token");
    expect(auditJson).not.toContain("/ical/");
    expect(visibleToOrgB).toEqual({
      audits: [],
      channels: []
    });

    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) =>
        tx.bookingChannel.delete({ where: { id: created.id } })
      )
    ).rejects.toThrow(/archived, not deleted|business rows/u);
  });

  it("creates management agreements as audited agreement-scoped config history", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: `ALVILLAS Management Agreement A ${randomUUID()}`, baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: `ALVILLAS Management Agreement B ${randomUUID()}`, baseCurrency: "MAD" }
      })
    ]);
    const ctx: CoreActorContext = await activeReservationActor(orgA.id, new Set([
          permissionKey("owner", "view"),
          permissionKey("owner", "create"),
          permissionKey("property", "view"),
          permissionKey("property", "create"),
          permissionKey("property", "edit"),
          permissionKey("config_rule", "view"),
          permissionKey("config_rule", "create"),
          permissionKey("config_rule", "configure")
        ,
          ...["finance.commission","finance.expense_treatment","finance.approval_thresholds","finance.payout_schedule"].flatMap(key => financialRuleSourceChecks(orgA.id,key)).map(check => check.resource.type+":"+check.action)
        ]));
    const actorId = ctx.actorId;
    ctx.authContext = {...await authContextForAccount(orgA.id,ctx.actorId,{db:prisma}),personId:ctx.authContext.personId};
    const owner = await createOwner(
      ctx,
      {
        displayName: "Management Agreement Owner",
        email: `management-agreement-${randomUUID()}@example.test`,
        preferredLocale: "en",
        representatives: [],
        payoutMethods: []
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-management-agreement-owner",
        ipAddress: "127.0.0.1"
      }
    );
    const property = await createProperty(
      ctx,
      {
        ownerId: owner.id,
        name: "Villa Management Agreement",
        addressLine1: "Route de Fes",
        city: "Marrakech",
        countryCode: "MA",
        propertyType: "Villa",
        bedrooms: 5,
        bathrooms: 5,
        livingSpaces: 2,
        hasPool: true,
        hasGarden: true,
        parkingSpaces: 2,
        maxGuests: 10,
        timezone: "Africa/Casablanca",
        amenities: ["pool", "garden"],
        photoUrls: [],
        status: "ACTIVE",
        onboardingProfile: {
          headline: "Management agreement villa",
          houseRules: []
        }
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-management-agreement-property",
        ipAddress: "127.0.0.1"
      }
    );
    const input = {
      propertyId: property.id,
      reference: "MA-2026-001",
      status: "ACTIVE" as const,
      effectiveFrom: new Date("2026-02-01T00:00:00.000Z"),
      effectiveTo: new Date("2028-02-01T00:00:00.000Z"),
      commissionRateBps: 1800,
      commissionBasis: "GROSS_ACCOMMODATION" as const,
      commissionAccrualEvent: "ON_CHECKOUT" as const,
      expenseDefaultTreatment: "DEDUCT_FROM_PAYOUT" as const,
      approvalThresholdKey: "maintenance",
      approvalThresholdAmount: "2500.00",
      approvalThresholdCurrency: "MAD",
      approvalRequires: ["manager" as const, "owner" as const],
      payoutCadence: "MONTHLY" as const,
      payoutHoldDays: 7,
      payoutHoldbackBps: 500,
      noticePeriodDays: 60,
      ownerResponsibilities: ["insurance", "major repairs"],
      alvillasResponsibilities: ["guest operations", "owner reporting"],
      specialConditions: ["ramadan staffing plan"],
      reason: "Signed owner management agreement"
    };

    await expect(
      createManagementAgreement(
        {
          ...ctx,
          authContext: {
            ...ctx.authContext,
            permissions: new Set([
              permissionKey("property", "edit"),
              permissionKey("config_rule", "view"),
              permissionKey("config_rule", "create")
            ])
          }
        },
        input,
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-org-management-agreement-denied",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(CoreAuthorizationError);

    const agreement = await createManagementAgreement(ctx, input, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-org-management-agreement-create",
      ipAddress: "127.0.0.1"
    });
    const orgCommissionRule = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) =>
        new ConfigRuleRepository(tx, orgA.id).createVersion({
          key: "finance.commission",
          scopeType: "organization",
          value: {
            rate_bps: 900,
            basis: "NET_OF_OTA_FEES",
            accrual_event: "ON_RECEIPT"
          },
          effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
          lifecycle: "ACTIVE",
          createdBy: actorId,
          reason: "lower-precedence organization commission"
        })
    );
    const stored = await withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) => {
      const agreementRow = await tx.managementAgreement.findUniqueOrThrow({
        where: { id: agreement.id }
      });
      const rules = await tx.configRule.findMany({
        where: {
          organizationId: orgA.id,
          scopeType: "agreement",
          scopeId: agreement.id
        },
        orderBy: [{ key: "asc" }]
      });
      const audit = await tx.auditLog.findFirstOrThrow({
        where: {
          organizationId: orgA.id,
          action: "owner_agreement.changed",
          resourceId: property.id,
          requestId: "integration-org-management-agreement-create"
        }
      });
      const resolvedCommission = await new ConfigRuleRepository(tx, orgA.id).resolve({
        key: "finance.commission",
        asOf: new Date("2026-06-01T00:00:00.000Z"),
        scopes: [
          { scopeType: "agreement", scopeId: agreement.id },
          { scopeType: "property", scopeId: property.id },
          { scopeType: "organization", scopeId: null }
        ]
      });

      return { agreementRow, audit, resolvedCommission, rules };
    });
    const listed = await listPropertyManagementAgreements(ctx, property.id, {
      db: prisma as unknown as TenantTransactionRunner
    });
    const visibleToOrgB = await withTenant(prisma as unknown as TenantTransactionRunner, orgB.id, async (tx) => ({
      agreements: await tx.managementAgreement.findMany({ where: { id: agreement.id } }),
      audits: await tx.auditLog.findMany({ where: { resourceId: property.id } }),
      rules: await tx.configRule.findMany({ where: { scopeId: agreement.id } })
    }));
    const rulesByKey = new Map(stored.rules.map((rule) => [rule.key, rule]));
    const commission = rulesByKey.get("finance.commission")?.value as Record<string, unknown> | undefined;
    const expense = rulesByKey.get("finance.expense_treatment")?.value as Record<string, unknown> | undefined;
    const approval = rulesByKey.get("finance.approval_thresholds")?.value as Record<string, unknown> | undefined;
    const payout = rulesByKey.get("finance.payout_schedule")?.value as Record<string, unknown> | undefined;
    const responsibilities = rulesByKey.get("agreement.responsibilities")?.value as Record<string, unknown> | undefined;
    const notice = rulesByKey.get("agreement.notice")?.value as Record<string, unknown> | undefined;
    const conditions = rulesByKey.get("agreement.special_conditions")?.value as Record<string, unknown> | undefined;
    const firstThreshold = Array.isArray(approval?.thresholds)
      ? (approval.thresholds[0] as Record<string, unknown> | undefined)
      : undefined;
    const auditAfter = stored.audit.after as {
      id?: string;
      propertyId?: string;
      reference?: string;
      ruleIds?: Array<{ key?: string; version?: number }>;
    };

    expect(agreement.rules).toHaveLength(7);
    expect(stored.agreementRow).toMatchObject({
      organizationId: orgA.id,
      propertyId: property.id,
      reference: "MA-2026-001",
      status: "ACTIVE"
    });
    expect(stored.rules).toHaveLength(7);
    expect(stored.rules.every((rule) => rule.version === 1 && rule.lifecycle === "ACTIVE")).toBe(true);
    expect(commission).toMatchObject({
      rate_bps: 1800,
      basis: "GROSS_ACCOMMODATION",
      accrual_event: "ON_CHECKOUT"
    });
    expect(expense).toMatchObject({
      default_treatment: "DEDUCT_FROM_PAYOUT"
    });
    expect(firstThreshold).toMatchObject({
      key: "maintenance",
      amount: "2500.00",
      currency: "MAD",
      requires_approval_from: ["manager", "owner"]
    });
    expect(payout).toMatchObject({
      cadence: "MONTHLY",
      hold_days: 7,
      holdback_bps: 500
    });
    expect(responsibilities).toMatchObject({
      owner: ["insurance", "major repairs"],
      alvillas: ["guest operations", "owner reporting"]
    });
    expect(notice).toMatchObject({
      notice_period_days: 60
    });
    expect(conditions).toMatchObject({
      conditions: ["ramadan staffing plan"]
    });
    expect(stored.resolvedCommission?.id).not.toBe(orgCommissionRule.id);
    expect(stored.resolvedCommission?.scopeType).toBe("agreement");
    expect(stored.resolvedCommission?.scopeId).toBe(agreement.id);
    expect(listed.map((item) => item.id)).toContain(agreement.id);
    expect(auditAfter).toMatchObject({
      id: agreement.id,
      propertyId: property.id,
      reference: "MA-2026-001"
    });
    expect(auditAfter.ruleIds).toHaveLength(7);
    expect(visibleToOrgB).toEqual({
      agreements: [],
      audits: [],
      rules: []
    });

    const amended = await amendManagementAgreement(
      ctx,
      {
        propertyId: property.id,
        agreementId: agreement.id,
        effectiveFrom: new Date("2026-09-01T00:00:00.000Z"),
        effectiveTo: new Date("2028-02-01T00:00:00.000Z"),
        commissionRateBps: 2000,
        commissionBasis: "NET_OF_OTA_FEES",
        commissionAccrualEvent: "ON_RECEIPT",
        expenseDefaultTreatment: "OWNER_PAID",
        approvalThresholdKey: "maintenance",
        approvalThresholdAmount: "3000.00",
        approvalThresholdCurrency: "MAD",
        approvalRequires: ["owner" as const],
        payoutCadence: "MONTHLY",
        payoutHoldDays: 10,
        payoutHoldbackBps: 250,
        noticePeriodDays: 75,
        ownerResponsibilities: ["insurance"],
        alvillasResponsibilities: ["guest operations", "owner reporting"],
        specialConditions: ["summer staffing plan"],
        reason: "Signed amendment v2 with new owner terms"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-management-agreement-amend",
        ipAddress: "127.0.0.1"
      }
    );
    const amendmentStored = await withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) => {
      const rules = await tx.configRule.findMany({
        where: {
          organizationId: orgA.id,
          scopeType: "agreement",
          scopeId: agreement.id,
          key: "finance.commission"
        },
        orderBy: [{ version: "asc" }]
      });
      const historicalCommission = await new ConfigRuleRepository(tx, orgA.id).resolve({
        key: "finance.commission",
        asOf: new Date("2026-06-01T00:00:00.000Z"),
        scopes: [
          { scopeType: "agreement", scopeId: agreement.id },
          { scopeType: "property", scopeId: property.id },
          { scopeType: "organization", scopeId: null }
        ]
      });
      const amendedCommission = await new ConfigRuleRepository(tx, orgA.id).resolve({
        key: "finance.commission",
        asOf: new Date("2026-10-01T00:00:00.000Z"),
        scopes: [
          { scopeType: "agreement", scopeId: agreement.id },
          { scopeType: "property", scopeId: property.id },
          { scopeType: "organization", scopeId: null }
        ]
      });
      const amendmentAudit = await tx.auditLog.findFirstOrThrow({
        where: {
          organizationId: orgA.id,
          action: "owner_agreement.changed",
          resourceId: property.id,
          requestId: "integration-org-management-agreement-amend"
        }
      });
      const agreementRows = await tx.managementAgreement.findMany({
        where: { organizationId: orgA.id, propertyId: property.id }
      });

      return { amendedCommission, amendmentAudit, agreementRows, historicalCommission, rules };
    });

    expect(amended.rules.filter((rule) => rule.key === "finance.commission")).toHaveLength(2);
    expect(amendmentStored.rules.map((rule) => rule.version)).toEqual([1, 2]);
    expect(amendmentStored.rules[0]?.value).toMatchObject({ rate_bps: 1800 });
    expect(amendmentStored.rules[1]?.value).toMatchObject({ rate_bps: 2000 });
    expect(amendmentStored.historicalCommission?.version).toBe(1);
    expect(amendmentStored.amendedCommission?.version).toBe(2);
    expect(amendmentStored.agreementRows).toHaveLength(1);
    expect(amendmentStored.amendmentAudit.before).toBeTruthy();
    expect(amendmentStored.amendmentAudit.after).toBeTruthy();

    const commissionRule = rulesByKey.get("finance.commission");

    if (!commissionRule) {
      throw new Error("commission rule should have been created");
    }

    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) =>
        tx.configRule.update({
          where: { id: commissionRule.id },
          data: { reason: "forbidden agreement history mutation" }
        })
      )
    ).rejects.toThrow(/append-only|permission denied/u);
    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) =>
        tx.managementAgreement.delete({
          where: { id: agreement.id }
        })
      )
    ).rejects.toThrow(/archived, not deleted|business rows/u);
  });

  it("limits concurrent audit exports per authorized actor and tenant before generating the CSV", async () => {
    const organization = await prisma.organization.create({ data: { name: "Audit export rate limit integration" } });
    const foreignOrganization = await prisma.organization.create({ data: { name: "Other audit export organization" } });
    async function exporter(organizationId: string) {
      await ensureStandardIdentitySetup(organizationId, { db: prisma });
      const identities = await withTenant(prisma, organizationId, async (tx) => {
        const permission = await tx.permission.findUniqueOrThrow({
          where: { organizationId_key: { organizationId, key: "audit_log:export" } }
        });
        const role = await tx.role.create({
          data: { organizationId, key: `audit_export_${randomUUID()}`, name: "Authorized audit exporter",
            rolePermissions: { create: { organizationId, permissionId: permission.id } } }
        });
        const person = await tx.person.create({ data: { organizationId, displayName: "Audit exporter" } });
        const account = await tx.userAccount.create({ data: { organizationId, personId: person.id } });
        await tx.roleAssignment.create({
          data: { organizationId, personId: person.id, userAccountId: account.id, roleId: role.id,
            scopeType: "organization", validFrom: new Date(0) }
        });
        return { person, account };
      });
      return { organizationId, actorId: identities.account.id, personId: identities.person.id,
        authContext: await authContextForAccount(organizationId, identities.account.id, { db: prisma }) };
    }
    const first = await exporter(organization.id);
    const colleague = await exporter(organization.id);
    const foreign = await exporter(foreignOrganization.id);
    await withTenant(prisma, organization.id, (tx) => new ConfigRuleRepository(tx, organization.id).createVersion({
      key: auditExportRateLimitKey, scopeType: "organization", value: { requests: 1, window_seconds: 86_400 },
      reason: "Audit export admission regression", effectiveFrom: new Date(0)
    }));

    await expect(exportAuditHistoryCsv({ ...first, organizationId: foreign.organizationId }, {}, { db: prisma }))
      .rejects.toBeInstanceOf(AuditAuthorizationError);
    const attempts = await Promise.allSettled(Array.from({ length: 3 }, () =>
      exportAuditHistoryCsv(first, {}, { db: prisma })));
    const success = attempts.filter((attempt) => attempt.status === "fulfilled");
    expect(success).toHaveLength(1);
    expect(success[0].value).toContain("occurred_at,actor_id,action");
    for (const denied of attempts.filter((attempt) => attempt.status === "rejected")) {
      expect(denied.reason as unknown).toBeInstanceOf(AuditExportRateLimitError);
    }
    expect(await exportAuditHistoryCsv(colleague, {}, { db: prisma })).toContain("occurred_at,actor_id,action");
    expect(await exportAuditHistoryCsv(foreign, {}, { db: prisma })).toContain("occurred_at,actor_id,action");
    const exports = await withTenant(prisma, organization.id, (tx) => tx.auditLog.findMany({
      where: { organizationId: organization.id, action: "audit.export.generated" }, select: { actorId: true }
    }));
    expect(exports.map((row) => row.actorId).sort()).toEqual([first.actorId, colleague.actorId].sort());
    const foreignPolicy = await withTenant(prisma, foreign.organizationId, (tx) =>
      new ConfigRuleRepository(tx, foreign.organizationId).latestScopeMetadata(auditExportRateLimitKey, "organization", null));
    expect(foreignPolicy).toMatchObject({ version: 1, lifecycle: "ACTIVE" });
  });

  it("moves properties through lifecycle states with activation prerequisites and audit history", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: `ALVILLAS Property Lifecycle A ${randomUUID()}`, baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: `ALVILLAS Property Lifecycle B ${randomUUID()}`, baseCurrency: "MAD" }
      })
    ]);
    const ctx: CoreActorContext = await activeReservationActor(orgA.id, new Set([
          permissionKey("owner", "view"),
          permissionKey("owner", "create"),
          permissionKey("property", "view"),
          permissionKey("property", "create"),
          permissionKey("property", "edit"),
          permissionKey("config_rule", "view"),
          permissionKey("config_rule", "create"),
          permissionKey("config_rule", "configure")
        ,
          ...["finance.commission","finance.expense_treatment","finance.approval_thresholds","finance.payout_schedule"].flatMap(key => financialRuleSourceChecks(orgA.id,key)).map(check => check.resource.type+":"+check.action)
        ]));
    ctx.authContext = {...await authContextForAccount(orgA.id,ctx.actorId,{db:prisma}),personId:ctx.authContext.personId};
    const owner = await createOwner(
      ctx,
      {
        displayName: "Lifecycle Owner",
        email: `lifecycle-owner-${randomUUID()}@example.test`,
        preferredLocale: "en",
        representatives: [],
        payoutMethods: []
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-lifecycle-owner",
        ipAddress: "127.0.0.1"
      }
    );
    const property = await createProperty(
      ctx,
      {
        ownerId: owner.id,
        name: "Villa Lifecycle",
        addressLine1: "Route de Fes",
        city: "Marrakech",
        countryCode: "MA",
        propertyType: "Villa",
        bedrooms: 5,
        bathrooms: 5,
        livingSpaces: 2,
        hasPool: true,
        hasGarden: true,
        parkingSpaces: 2,
        maxGuests: 10,
        timezone: "Africa/Casablanca",
        amenities: ["pool", "garden"],
        photoUrls: ["https://assets.example.test/lifecycle-villa.jpg"],
        status: "DRAFT",
        operatingProfile: {
          cleaningEnabled: true,
          cleaningFrequency: "BETWEEN_STAYS",
          inspectionEnabled: true,
          inspectionFrequency: "CHECKOUT",
          poolServiceEnabled: true,
          poolServiceFrequency: "DAILY",
          gardenServiceEnabled: true,
          gardenServiceFrequency: "WEEKLY",
          laundryManaged: true,
          linenManaged: true,
          maintenanceTrackingEnabled: true,
          preventiveMaintenanceFrequency: "MONTHLY",
          midStayCleaningEnabled: true,
          midStayCleaningRuleKey: "ops.mid_stay_threshold",
          breakfastAvailable: true,
          chefAvailable: true,
          transfersAvailable: true,
          groceriesAvailable: true,
          wellnessAvailable: false,
          otherServices: ["hammam"],
          automationNotes: "Lifecycle activation profile"
        },
        onboardingProfile: {
          headline: "Lifecycle-ready villa",
          description: "Owner-approved activation profile.",
          publicDirections: "Meet at the main gate.",
          internalAccessNotes: "Key safe behind service door.",
          houseRules: ["No parties"],
          onboardingNotes: "Ready for activation checks."
        }
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-lifecycle-property",
        ipAddress: "127.0.0.1"
      }
    );

    await expect(
      transitionPropertyLifecycle(
        ctx,
        {
          propertyId: property.id,
          status: "ACTIVE",
          reason: "Attempt to skip onboarding"
        },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-org-lifecycle-invalid-skip",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(CoreValidationError);

    const onboarding = await transitionPropertyLifecycle(
      ctx,
      {
        propertyId: property.id,
        status: "ONBOARDING",
        reason: "Onboarding checklist started"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-lifecycle-onboarding",
        ipAddress: "127.0.0.1"
      }
    );

    expect(onboarding.status).toBe("ONBOARDING");
    await expect(
      transitionPropertyLifecycle(
        ctx,
        {
          propertyId: property.id,
          status: "ACTIVE",
          reason: "Attempt to activate before agreement"
        },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-org-lifecycle-missing-agreement",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(CoreValidationError);

    await createManagementAgreement(
      ctx,
      {
        propertyId: property.id,
        reference: `MA-LIFECYCLE-${randomUUID()}`,
        status: "ACTIVE",
        effectiveFrom: new Date("2026-02-01T00:00:00.000Z"),
        effectiveTo: new Date("2028-02-01T00:00:00.000Z"),
        commissionRateBps: 1800,
        commissionBasis: "GROSS_ACCOMMODATION",
        commissionAccrualEvent: "ON_CHECKOUT",
        expenseDefaultTreatment: "DEDUCT_FROM_PAYOUT",
        approvalThresholdKey: "maintenance",
        approvalThresholdAmount: "2500.00",
        approvalThresholdCurrency: "MAD",
        approvalRequires: ["manager", "owner"],
        payoutCadence: "MONTHLY",
        payoutHoldDays: 7,
        payoutHoldbackBps: 500,
        noticePeriodDays: 60,
        ownerResponsibilities: ["insurance", "major repairs"],
        alvillasResponsibilities: ["guest operations", "owner reporting"],
        specialConditions: ["lifecycle activation"],
        reason: "Signed owner management agreement"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-lifecycle-agreement",
        ipAddress: "127.0.0.1"
      }
    );

    const active = await transitionPropertyLifecycle(
      ctx,
      {
        propertyId: property.id,
        status: "ACTIVE",
        reason: "Activation requirements complete"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-lifecycle-active",
        ipAddress: "127.0.0.1"
      }
    );
    const paused = await transitionPropertyLifecycle(
      ctx,
      {
        propertyId: property.id,
        status: "PAUSED",
        reason: "Owner requested temporary pause"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-lifecycle-paused",
        ipAddress: "127.0.0.1"
      }
    );
    const offboarded = await transitionPropertyLifecycle(
      ctx,
      {
        propertyId: property.id,
        status: "OFFBOARDED",
        reason: "Owner offboarded property"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-org-lifecycle-offboarded",
        ipAddress: "127.0.0.1"
      }
    );

    expect(active.status).toBe("ACTIVE");
    expect(paused.status).toBe("PAUSED");
    expect(offboarded.status).toBe("OFFBOARDED");

    const stored = await withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) => {
      const auditRows = await tx.auditLog.findMany({
        where: {
          organizationId: orgA.id,
          action: "property.lifecycle.transition",
          resourceId: property.id
        },
        orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }]
      });
      const finalProperty = await tx.property.findUniqueOrThrow({ where: { id: property.id } });

      return { auditRows, finalProperty };
    });
    const visibleToOrgB = await withTenant(prisma as unknown as TenantTransactionRunner, orgB.id, async (tx) => ({
      audits: await tx.auditLog.findMany({ where: { resourceId: property.id } }),
      property: await tx.property.findFirst({ where: { id: property.id } })
    }));
    const detail = await getProperty(ctx, property.id, {
      db: prisma as unknown as TenantTransactionRunner
    });
    const activeAudit = stored.auditRows.find((row) => row.requestId === "integration-org-lifecycle-active");
    const activeAuditAfter = activeAudit?.after as
      | { readiness?: Array<{ key?: string; passed?: boolean }>; status?: string }
      | undefined;

    expect(stored.finalProperty.status).toBe("OFFBOARDED");
    expect(stored.auditRows).toHaveLength(4);
    expect(stored.auditRows.map((row) => row.reason)).toEqual([
      "Onboarding checklist started",
      "Activation requirements complete",
      "Owner requested temporary pause",
      "Owner offboarded property"
    ]);
    expect(activeAuditAfter?.status).toBe("ACTIVE");
    expect(activeAuditAfter?.readiness?.every((requirement) => requirement.passed)).toBe(true);
    expect(detail.status).toBe("OFFBOARDED");
    expect(detail.lifecycleEvents.map((event) => event.toStatus)).toEqual([
      "OFFBOARDED",
      "PAUSED",
      "ACTIVE",
      "ONBOARDING"
    ]);
    expect(visibleToOrgB).toEqual({
      audits: [],
      property: null
    });

    if (!activeAudit) {
      throw new Error("Expected ACTIVE lifecycle audit row");
    }

    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) =>
        tx.auditLog.update({
          where: { id: activeAudit.id },
          data: { reason: "forbidden lifecycle audit mutation" }
        })
      )
    ).rejects.toThrow(/append-only|permission denied/u);
  });

  it("offboards identity accounts with PIN reset, device revoke, assignment archive and tenant isolation", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: `ALVILLAS Identity Lifecycle A ${randomUUID()}`, baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: `ALVILLAS Identity Lifecycle B ${randomUUID()}`, baseCurrency: "MAD" }
      })
    ]);

    await ensureStandardIdentitySetup(orgA.id, {
      db: prisma as unknown as TenantTransactionRunner
    });

    const fixture = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => {
        const adminPerson = await tx.person.create({
          data: {
            organizationId: orgA.id,
            displayName: "Identity Lifecycle Admin",
            email: `identity-admin-${randomUUID()}@example.test`,
            preferredLocale: "en"
          }
        });
        const adminAccount = await tx.userAccount.create({
          data: {
            organizationId: orgA.id,
            personId: adminPerson.id,
            email: `identity-admin-account-${randomUUID()}@example.test`,
            status: "ACTIVE"
          }
        });
        const targetPerson = await tx.person.create({
          data: {
            organizationId: orgA.id,
            displayName: "Identity Lifecycle Field",
            email: `identity-field-${randomUUID()}@example.test`,
            phone: `+212610${Date.now().toString().slice(-6)}`,
            preferredLocale: "en"
          }
        });
        const targetAccount = await tx.userAccount.create({
          data: {
            organizationId: orgA.id,
            personId: targetPerson.id,
            email: targetPerson.email,
            phone: targetPerson.phone,
            status: "ACTIVE"
          }
        });
        const role = await tx.role.findFirstOrThrow({
          where: { organizationId: orgA.id, key: "field_staff" }
        });
        const assignment = await tx.roleAssignment.create({
          data: {
            organizationId: orgA.id,
            personId: targetPerson.id,
            userAccountId: targetAccount.id,
            roleId: role.id,
            scopeType: "organization",
            createdBy: adminAccount.id
          }
        });
        const pinCredential = await tx.authCredential.create({
          data: {
            organizationId: orgA.id,
            userAccountId: targetAccount.id,
            type: "PIN",
            label: "Original PIN",
            secretHash: await hashCredentialSecret("123456")
          }
        });
        const device = await tx.authDevice.create({
          data: {
            organizationId: orgA.id,
            userAccountId: targetAccount.id,
            deviceId: "identity-lifecycle-device-a",
            label: "Field tablet",
            platform: "Playwright",
            lastSeenAt: new Date()
          }
        });
        const session = await tx.authSession.create({
          data: {
            organizationId: orgA.id,
            userAccountId: targetAccount.id,
            deviceId: device.deviceId,
            sessionVersion: targetAccount.sessionVersion,
            expiresAt: new Date(Date.now() + 60 * 60 * 1000),
            lastSeenAt: new Date()
          }
        });

        return { adminPerson, adminAccount, targetPerson, targetAccount, assignment, pinCredential, device, session };
      }
    );
    const otherTenantDevice = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgB.id,
      async (tx) => {
        const person = await tx.person.create({
          data: {
            organizationId: orgB.id,
            displayName: "Other Tenant Field",
            email: `other-field-${randomUUID()}@example.test`,
            preferredLocale: "en"
          }
        });
        const account = await tx.userAccount.create({
          data: {
            organizationId: orgB.id,
            personId: person.id,
            email: person.email,
            status: "ACTIVE"
          }
        });

        return tx.authDevice.create({
          data: {
            organizationId: orgB.id,
            userAccountId: account.id,
            deviceId: "identity-lifecycle-other-tenant",
            label: "Other tenant tablet"
          }
        });
      }
    );
    const permissions = new Set([
      permissionKey("identity", "view"),
      permissionKey("identity", "create"),
      permissionKey("identity", "edit"),
      permissionKey("identity", "assign"),
      permissionKey("identity", "override"),
      permissionKey("role", "assign"),
      permissionKey("task", "view"),
      permissionKey("task", "edit"),
      permissionKey("asset", "view"),
      permissionKey("asset", "create"),
      permissionKey("asset", "edit")
    ]);
    const ctx = {
      organizationId: orgA.id,
      actorId: fixture.adminAccount.id,
      personId: fixture.adminPerson.id,
      authContext: {
        organizationId: orgA.id,
        userAccountId: fixture.adminAccount.id,
        personId: fixture.adminPerson.id,
        permissions,
        scopes: [{ organizationId: orgA.id, scopeType: "organization" as const }],
        assignments: [
          {
            roleKey: "admin",
            permissions,
            scope: { organizationId: orgA.id, scopeType: "organization" as const }
          }
        ]
      }
    };
    const duplicatePhone = `+212612${Date.now().toString().slice(-6)}`;
    const profile = await createPersonProfile(
      ctx,
      {
        displayName: "Standalone Person",
        email: `standalone-person-${randomUUID()}@example.test`,
        phone: duplicatePhone,
        preferredLocale: "fr"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-idn-person-create",
        ipAddress: "127.0.0.1"
      }
    );
    await updatePersonProfile(
      ctx,
      {
        personId: profile.id,
        displayName: "Standalone Person Updated",
        email: `standalone-person-updated-${randomUUID()}@example.test`,
        phone: duplicatePhone,
        preferredLocale: "en"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-idn-person-update",
        ipAddress: "127.0.0.1"
      }
    );
    await createPersonProfile(
      ctx,
      {
        displayName: "Duplicate Phone Person",
        email: `duplicate-phone-${randomUUID()}@example.test`,
        phone: duplicatePhone,
        preferredLocale: "en"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-idn-person-duplicate",
        ipAddress: "127.0.0.1"
      }
    );
    const profileDashboard = await listIdentityDashboard(ctx, {
      db: prisma as unknown as TenantTransactionRunner
    });
    const updatedProfile = profileDashboard.people.find((person) => person.id === profile.id);

    expect(updatedProfile?.displayName).toBe("Standalone Person Updated");
    expect(updatedProfile?.accountCount).toBe(0);
    expect(
      profileDashboard.duplicateContacts.some(
        (duplicate) => duplicate.contactType === "phone" && duplicate.value === duplicatePhone
      )
    ).toBe(true);

    const invitation = await createInvitation(
      ctx,
      {
        displayName: "Identity Delivery Invite",
        email: `identity-delivery-${randomUUID()}@example.test`,
        phone: "+212611000000",
        roleKey: "field_staff",
        scopeType: "organization",
        preferredLocale: "fr",
        expiresInHours: 24
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-idn-invitation-delivery",
        ipAddress: "127.0.0.1",
        origin: "https://staging.example.test"
      }
    );
    const recoveryCode = await issueRecoveryCode(ctx, fixture.targetAccount.id, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-idn-recovery-delivery",
      ipAddress: "127.0.0.1",
      origin: "https://staging.example.test"
    });
    const deliveryEvents = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) =>
        tx.outboxEvent.findMany({
          where: {
            organizationId: orgA.id,
            type: {
              in: ["identity.invitation.delivery_requested", "identity.recovery.delivery_requested"]
            }
          }
        })
    );
    const invitationDelivery = deliveryEvents.find((event) =>
      event.idempotencyKey.endsWith(invitation.invitationId)
    );
    const recoveryDelivery = deliveryEvents.find(
      (event) => event.type === "identity.recovery.delivery_requested"
    );
    const invitationPayload = invitationDelivery?.payload as Record<string, unknown> | undefined;
    const recoveryPayload = recoveryDelivery?.payload as Record<string, unknown> | undefined;

    expect(invitationDelivery?.status).toBe("PENDING");
    expect(invitationPayload?.activationCode).toBe(invitation.code);
    expect(invitationPayload?.activationUrl).toBe(`https://staging.example.test/fr/activate/${invitation.code}`);
    expect(invitationPayload?.locale).toBe("fr");
    expect(invitationPayload?.channel).toBe("email");
    expect(recoveryDelivery?.status).toBe("PENDING");
    expect(recoveryPayload?.recoveryCode).toBe(recoveryCode);
    expect(recoveryPayload?.recoveryUrl).toBe("https://staging.example.test/en/recover");

    await expect(
      deactivateAccount(
        { ...ctx, actorId: fixture.targetAccount.id, personId: fixture.targetPerson.id },
        fixture.targetAccount.id,
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-idn-self-deactivate",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(IdentityConflictError);

    await resetAccountPin(
      ctx,
      {
        userAccountId: fixture.targetAccount.id,
        pin: "987654"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-idn-pin-reset",
        ipAddress: "127.0.0.1"
      }
    );

    const afterPinReset = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => ({
        credentials: await tx.authCredential.findMany({
          where: {
            organizationId: orgA.id,
            userAccountId: fixture.targetAccount.id,
            type: "PIN"
          },
          orderBy: { createdAt: "asc" }
        }),
        session: await tx.authSession.findFirstOrThrow({
          where: {
            id: fixture.session.id,
            organizationId: orgA.id
          }
        })
      })
    );
    const activePin = afterPinReset.credentials.find((credential) => !credential.revokedAt);
    const originalPin = afterPinReset.credentials.find((credential) => credential.id === fixture.pinCredential.id);

    expect(activePin?.secretHash).toBeTruthy();
    expect(originalPin?.revokedAt).not.toBeNull();
    expect(afterPinReset.session.revokedAt).not.toBeNull();
    expect(activePin?.secretHash ? await verifyPassword("987654", activePin.secretHash) : false).toBe(true);

    const revocableCredential = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => {
        const credential = await tx.authCredential.create({
          data: {
            organizationId: orgA.id,
            userAccountId: fixture.targetAccount.id,
            type: "PASSWORD",
            label: "Temporary password",
            secretHash: await hashCredentialSecret("temporary-password")
          }
        });
        const session = await tx.authSession.create({
          data: {
            organizationId: orgA.id,
            userAccountId: fixture.targetAccount.id,
            deviceId: "identity-lifecycle-credential-device",
            sessionVersion: fixture.targetAccount.sessionVersion + 1,
            expiresAt: new Date(Date.now() + 60 * 60 * 1000),
            lastSeenAt: new Date()
          }
        });

        return { credential, session };
      }
    );
    const credentialDashboard = await listIdentityDashboard(ctx, {
      db: prisma as unknown as TenantTransactionRunner
    });
    const targetAccountWithCredentials = credentialDashboard.accounts.find(
      (account) => account.id === fixture.targetAccount.id
    );

    expect(
      targetAccountWithCredentials?.credentials.some(
        (credential) => credential.id === revocableCredential.credential.id
      )
    ).toBe(true);

    await revokeCredential(ctx, revocableCredential.credential.id, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-idn-credential-revoke",
      ipAddress: "127.0.0.1"
    });

    const afterCredentialRevoke = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => ({
        credential: await tx.authCredential.findFirstOrThrow({
          where: { id: revocableCredential.credential.id, organizationId: orgA.id }
        }),
        session: await tx.authSession.findFirstOrThrow({
          where: { id: revocableCredential.session.id, organizationId: orgA.id }
        })
      })
    );

    expect(afterCredentialRevoke.credential.revokedAt).not.toBeNull();
    expect(afterCredentialRevoke.session.revokedAt).not.toBeNull();

    const revocable = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => {
        const device = await tx.authDevice.create({
          data: {
            organizationId: orgA.id,
            userAccountId: fixture.targetAccount.id,
            deviceId: "identity-lifecycle-device-b",
            label: "Supervisor phone",
            lastSeenAt: new Date()
          }
        });
        const session = await tx.authSession.create({
          data: {
            organizationId: orgA.id,
            userAccountId: fixture.targetAccount.id,
            deviceId: device.deviceId,
            sessionVersion: fixture.targetAccount.sessionVersion + 1,
            expiresAt: new Date(Date.now() + 60 * 60 * 1000),
            lastSeenAt: new Date()
          }
        });

        return { device, session };
      }
    );

    await expect(
      revokeDevice(ctx, otherTenantDevice.id, {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-idn-cross-tenant-device",
        ipAddress: "127.0.0.1"
      })
    ).rejects.toThrow();

    await revokeDevice(ctx, revocable.device.id, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-idn-device-revoke",
      ipAddress: "127.0.0.1"
    });

    const afterDeviceRevoke = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => ({
        device: await tx.authDevice.findFirstOrThrow({
          where: { id: revocable.device.id, organizationId: orgA.id }
        }),
        session: await tx.authSession.findFirstOrThrow({
          where: { id: revocable.session.id, organizationId: orgA.id }
        })
      })
    );

    expect(afterDeviceRevoke.device.revokedAt).not.toBeNull();
    expect(afterDeviceRevoke.session.revokedAt).not.toBeNull();

    const activeForOffboard = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => {
        const device = await tx.authDevice.create({
          data: {
            organizationId: orgA.id,
            userAccountId: fixture.targetAccount.id,
            deviceId: "identity-lifecycle-device-c",
            label: "Offboard tablet",
            lastSeenAt: new Date()
          }
        });
        const session = await tx.authSession.create({
          data: {
            organizationId: orgA.id,
            userAccountId: fixture.targetAccount.id,
            deviceId: device.deviceId,
            sessionVersion: fixture.targetAccount.sessionVersion + 1,
            expiresAt: new Date(Date.now() + 60 * 60 * 1000),
            lastSeenAt: new Date()
          }
        });

        return { device, session };
      }
    );

    await deactivateAccount(ctx, fixture.targetAccount.id, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-idn-deactivate",
      ipAddress: "127.0.0.1"
    });

    const afterDeactivate = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => ({
        account: await tx.userAccount.findFirstOrThrow({
          where: { id: fixture.targetAccount.id, organizationId: orgA.id }
        }),
        activeSessionCount: await tx.authSession.count({
          where: {
            organizationId: orgA.id,
            userAccountId: fixture.targetAccount.id,
            revokedAt: null
          }
        }),
        activeDeviceCount: await tx.authDevice.count({
          where: {
            organizationId: orgA.id,
            userAccountId: fixture.targetAccount.id,
            revokedAt: null
          }
        }),
        assignment: await tx.roleAssignment.findFirstOrThrow({
          where: { id: fixture.assignment.id, organizationId: orgA.id }
        }),
        offboardSession: await tx.authSession.findFirstOrThrow({
          where: { id: activeForOffboard.session.id, organizationId: orgA.id }
        }),
        offboardDevice: await tx.authDevice.findFirstOrThrow({
          where: { id: activeForOffboard.device.id, organizationId: orgA.id }
        }),
        auditActions: await tx.auditLog.findMany({
          where: {
            organizationId: orgA.id,
            resourceType: "identity",
            resourceId: fixture.targetAccount.id,
            action: {
              in: [
                "identity.pin.reset",
                "identity.credential.revoke",
                "identity.device.revoke",
                "identity.account.deactivate"
              ]
            }
          },
          select: { action: true }
        })
      })
    );

    expect(afterDeactivate.account.status).toBe("DEACTIVATED");
    expect(afterDeactivate.account.deactivatedAt).not.toBeNull();
    expect(afterDeactivate.activeSessionCount).toBe(0);
    expect(afterDeactivate.activeDeviceCount).toBe(0);
    expect(afterDeactivate.assignment.archivedAt).not.toBeNull();
    expect(afterDeactivate.offboardSession.revokedAt).not.toBeNull();
    expect(afterDeactivate.offboardDevice.revokedAt).not.toBeNull();
    expect(afterDeactivate.auditActions.map((row) => row.action).sort()).toEqual([
      "identity.account.deactivate",
      "identity.credential.revoke",
      "identity.device.revoke",
      "identity.pin.reset"
    ]);
  });

  it("enforces scoped RBAC, ABAC, simulator and field masking from PostgreSQL assignments", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: `ALVILLAS Authorization A ${randomUUID()}`, baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: `ALVILLAS Authorization B ${randomUUID()}`, baseCurrency: "MAD" }
      })
    ]);

    await ensureStandardIdentitySetup(orgA.id, {
      db: prisma as unknown as TenantTransactionRunner
    });

    const fixture = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => {
        const person = await tx.person.create({
          data: {
            organizationId: orgA.id,
            displayName: "Scoped Co-host",
            email: `cohost-${randomUUID()}@example.test`,
            preferredLocale: "en"
          }
        });
        const account = await tx.userAccount.create({
          data: {
            organizationId: orgA.id,
            personId: person.id,
            email: `cohost-account-${randomUUID()}@example.test`,
            status: "ACTIVE"
          }
        });
        const customPerson = await tx.person.create({
          data: {
            organizationId: orgA.id,
            displayName: "Custom Scoped User",
            email: `custom-role-${randomUUID()}@example.test`,
            preferredLocale: "en"
          }
        });
        const customAccount = await tx.userAccount.create({
          data: {
            organizationId: orgA.id,
            personId: customPerson.id,
            email: `custom-role-account-${randomUUID()}@example.test`,
            status: "ACTIVE"
          }
        });
        const expiredPerson = await tx.person.create({
          data: {
            organizationId: orgA.id,
            displayName: "Expired Scoped User",
            email: `expired-role-${randomUUID()}@example.test`,
            preferredLocale: "en"
          }
        });
        const expiredAccount = await tx.userAccount.create({
          data: {
            organizationId: orgA.id,
            personId: expiredPerson.id,
            email: `expired-role-account-${randomUUID()}@example.test`,
            status: "ACTIVE"
          }
        });
        const delegatedPerson = await tx.person.create({
          data: {
            organizationId: orgA.id,
            displayName: "Delegated Scoped User",
            email: `delegated-role-${randomUUID()}@example.test`,
            preferredLocale: "en"
          }
        });
        const delegatedAccount = await tx.userAccount.create({
          data: {
            organizationId: orgA.id,
            personId: delegatedPerson.id,
            email: `delegated-role-account-${randomUUID()}@example.test`,
            status: "ACTIVE"
          }
        });
        const owner = await tx.owner.create({
          data: {
            organizationId: orgA.id,
            displayName: "Authorization Owner",
            email: `auth-owner-${randomUUID()}@example.test`,
            preferredLocale: "en"
          }
        });
        const assignedProperty = await tx.property.create({
          data: {
            organizationId: orgA.id,
            name: "Villa Scoped Co-host",
            addressLine1: "Route de Fes",
            city: "Marrakech",
            countryCode: "MA",
            propertyType: "Villa",
            bedrooms: 4,
            bathrooms: 4,
            livingSpaces: 2,
            maxGuests: 8,
            timezone: "Africa/Casablanca",
            amenities: ["pool"],
            photoUrls: [],
            propertyOwners: {
              create: {
                organizationId: orgA.id,
                ownerId: owner.id,
                shareBps: 10000,
                isPrimary: true,
                createdBy: account.id
              }
            },
            createdBy: account.id
          }
        });
        const otherProperty = await tx.property.create({
          data: {
            organizationId: orgA.id,
            name: "Villa Other Scope",
            addressLine1: "Route de Fes",
            city: "Marrakech",
            countryCode: "MA",
            propertyType: "Villa",
            bedrooms: 3,
            bathrooms: 3,
            livingSpaces: 1,
            maxGuests: 6,
            timezone: "Africa/Casablanca",
            amenities: [],
            photoUrls: [],
            propertyOwners: {
              create: {
                organizationId: orgA.id,
                ownerId: owner.id,
                shareBps: 10000,
                isPrimary: true,
                createdBy: account.id
              }
            },
            createdBy: account.id
          }
        });
        const coHostRole = await tx.role.findFirstOrThrow({
          where: { organizationId: orgA.id, key: "co_host" }
        });
        await tx.roleAssignment.create({
          data: {
            organizationId: orgA.id,
            personId: person.id,
            userAccountId: account.id,
            roleId: coHostRole.id,
            scopeType: "property",
            scopeId: assignedProperty.id,
            createdBy: account.id
          }
        });

        return {
          person,
          account,
          customPerson,
          customAccount,
          expiredPerson,
          expiredAccount,
          delegatedPerson,
          delegatedAccount,
          owner,
          assignedProperty,
          otherProperty
        };
      }
    );

    const adminPermissions = new Set([
      permissionKey("role", "create"),
      permissionKey("role", "edit"),
      permissionKey("role", "assign"),
      permissionKey("role", "override"),
      permissionKey("property", "view"),
      permissionKey("reservation", "view"),
      permissionKey("task", "view"),
      permissionKey("task", "edit")
    ]);
    // Persist only the administrative action at this actual Property; co-host data scopes stay intact.
    await withTenant(prisma as unknown as TenantTransactionRunner,orgA.id,async tx=>{
      const permissions=await tx.permission.findMany({where:{organizationId:orgA.id,key:{in:[permissionKey("role","assign"),permissionKey("role","override")]}}}),role=await tx.role.create({data:{organizationId:orgA.id,key:"actual_property_delegator_"+randomUUID(),name:"Actual Property role delegation",rolePermissions:{create:permissions.map(permission=>({organizationId:orgA.id,permissionId:permission.id}))}}});
      expect(permissions).toHaveLength(2);await tx.roleAssignment.create({data:{organizationId:orgA.id,roleId:role.id,personId:fixture.person.id,userAccountId:fixture.account.id,scopeType:"property",scopeId:fixture.assignedProperty.id,validFrom:new Date("2020-01-01")}});
    });
    const adminIdentityCtx = {
      organizationId: orgA.id,
      actorId: fixture.account.id,
      personId: fixture.person.id,
      authContext: {
        organizationId: orgA.id,
        userAccountId: fixture.account.id,
        personId: fixture.person.id,
        permissions: adminPermissions,
        scopes: [{ organizationId: orgA.id, scopeType: "organization" as const }],
        assignments: [
          {
            roleKey: "admin",
            permissions: adminPermissions,
            scope: { organizationId: orgA.id, scopeType: "organization" as const }
          }
        ]
      }
    };
    const customRoleKey = `custom_ops_${randomUUID().replaceAll("-", "").slice(0, 8)}`;
    const customRole = await createCustomRole(
      adminIdentityCtx,
      {
        key: customRoleKey,
        name: "Custom scoped operations",
        description: "Property-scoped operational role",
        permissionKeys: [
          permissionKey("property", "view"),
          permissionKey("reservation", "view"),
          permissionKey("task", "view")
        ]
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-auz-custom-role",
        ipAddress: "127.0.0.1"
      }
    );
    await updateCustomRole(
      adminIdentityCtx,
      {
        roleId: customRole.id,
        key: customRoleKey,
        name: "Custom scoped operations edited",
        description: "Property-scoped operational role edited",
        permissionKeys: [
          permissionKey("property", "view"),
          permissionKey("reservation", "view"),
          permissionKey("task", "view"),
          permissionKey("task", "edit")
        ]
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-auz-custom-role-edit",
        ipAddress: "127.0.0.1"
      }
    );
    const assignment = await assignRoleToAccount(
      adminIdentityCtx,
      {
        userAccountId: fixture.customAccount.id,
        roleId: customRole.id,
        scopeType: "property",
        scopeId: fixture.assignedProperty.id,
        assignedToMe: false,
        statuses: [],
        conditionStartsAt: new Date("2020-01-01T00:00:00.000Z"),
        conditionEndsAt: new Date("2099-12-31T23:59:59.000Z"),
        validFrom: new Date("2026-01-01T00:00:00.000Z"),
        validTo: undefined
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-auz-assignment",
        ipAddress: "127.0.0.1"
      }
    );
    await assignRoleToAccount(
      adminIdentityCtx,
      {
        userAccountId: fixture.expiredAccount.id,
        roleId: customRole.id,
        scopeType: "property",
        scopeId: fixture.assignedProperty.id,
        assignedToMe: false,
        statuses: [],
        conditionStartsAt: undefined,
        conditionEndsAt: undefined,
        validFrom: new Date("2026-01-01T00:00:00.000Z"),
        validTo: new Date("2026-01-02T00:00:00.000Z")
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-auz-expired-assignment",
        ipAddress: "127.0.0.1"
      }
    );
    await expect(
      createCustomRole(
        {
          organizationId: orgA.id,
          actorId: fixture.customAccount.id,
          personId: fixture.customPerson.id,
          authContext: {
            organizationId: orgA.id,
            userAccountId: fixture.customAccount.id,
            personId: fixture.customPerson.id,
            permissions: new Set([permissionKey("role", "create")]),
            scopes: [{ organizationId: orgA.id, scopeType: "organization" as const }],
            assignments: [
              {
                roleKey: "limited-role-admin",
                permissions: new Set([permissionKey("role", "create")]),
                scope: { organizationId: orgA.id, scopeType: "organization" as const }
              }
            ]
          }
        },
        {
          key: `bad_finance_${randomUUID().replaceAll("-", "").slice(0, 8)}`,
          name: "Bad finance grant",
          description: "Privilege escalation attempt",
          permissionKeys: [permissionKey("financial_transaction", "view")]
        },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-auz-privilege-escalation",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(IdentityAuthorizationError);
    const adminRole = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) =>
        tx.role.findFirstOrThrow({
          where: {
            organizationId: orgA.id,
            key: "admin",
            archivedAt: null
          },
          select: { id: true }
        })
    );
    await expect(
      assignRoleToAccount(
        {
          organizationId: orgA.id,
          actorId: fixture.customAccount.id,
          personId: fixture.customPerson.id,
          authContext: {
            organizationId: orgA.id,
            userAccountId: fixture.customAccount.id,
            personId: fixture.customPerson.id,
            permissions: new Set([permissionKey("role", "assign")]),
            scopes: [{ organizationId: orgA.id, scopeType: "organization" as const }],
            assignments: [
              {
                roleKey: "limited-role-assigner",
                permissions: new Set([permissionKey("role", "assign")]),
                scope: { organizationId: orgA.id, scopeType: "organization" as const }
              }
            ]
          }
        },
        {
          userAccountId: fixture.expiredAccount.id,
          roleId: adminRole.id,
          scopeType: "organization",
          assignedToMe: false,
          statuses: [],
          conditionStartsAt: undefined,
          conditionEndsAt: undefined,
          validFrom: undefined,
          validTo: undefined
        },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-auz-role-assignment-escalation",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(IdentityAuthorizationError);
    const propertyScopedAssignerPermissions = new Set([
      permissionKey("role", "assign"),
      permissionKey("property", "view"),
      permissionKey("reservation", "view"),
      permissionKey("task", "view"),
      permissionKey("task", "edit")
    ]);
    const propertyScopedAssigner = {
      organizationId: orgA.id,
      actorId: fixture.account.id,
      personId: fixture.person.id,
      authContext: {
        organizationId: orgA.id,
        userAccountId: fixture.account.id,
        personId: fixture.person.id,
        permissions: propertyScopedAssignerPermissions,
        scopes: [{ organizationId: orgA.id, scopeType: "property" as const, scopeId: fixture.assignedProperty.id }],
        assignments: [
          {
            roleKey: "property-role-assigner",
            permissions: propertyScopedAssignerPermissions,
            scope: { organizationId: orgA.id, scopeType: "property" as const, scopeId: fixture.assignedProperty.id }
          }
        ]
      }
    };
    const delegatedAssignment = await assignRoleToAccount(
      propertyScopedAssigner,
      {
        userAccountId: fixture.delegatedAccount.id,
        roleId: customRole.id,
        scopeType: "property",
        scopeId: fixture.assignedProperty.id,
        assignedToMe: false,
        statuses: [],
        conditionStartsAt: undefined,
        conditionEndsAt: undefined,
        validFrom: undefined,
        validTo: undefined
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-auz-property-scoped-assignment",
        ipAddress: "127.0.0.1"
      }
    );
    await expect(
      assignRoleToAccount(
        propertyScopedAssigner,
        {
          userAccountId: fixture.delegatedAccount.id,
          roleId: customRole.id,
          scopeType: "organization",
          assignedToMe: false,
          statuses: [],
          conditionStartsAt: undefined,
          conditionEndsAt: undefined,
          validFrom: undefined,
          validTo: undefined
        },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-auz-scope-escalation",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(IdentityAuthorizationError);

    const authContext = await authContextForAccount(orgA.id, fixture.account.id, {
      db: prisma as unknown as TenantTransactionRunner
    });
    const customAuthContext = await authContextForAccount(orgA.id, fixture.customAccount.id, {
      db: prisma as unknown as TenantTransactionRunner
    });
    const expiredAuthContext = await authContextForAccount(orgA.id, fixture.expiredAccount.id, {
      db: prisma as unknown as TenantTransactionRunner
    });

    expect(assignment.created).toBe(true);
    expect(delegatedAssignment.created).toBe(true);
    expect(customAuthContext.permissions.has(permissionKey("task", "edit"))).toBe(true);
    expect(expiredAuthContext.permissions.size).toBe(0);

    expect(
      authorize(authContext, "view", {
        type: "property",
        organizationId: orgA.id,
        id: fixture.assignedProperty.id,
        propertyId: fixture.assignedProperty.id
      })
    ).toBe(true);
    expect(
      authorize(authContext, "view", {
        type: "property",
        organizationId: orgA.id,
        id: fixture.otherProperty.id,
        propertyId: fixture.otherProperty.id
      })
    ).toBe(false);
    expect(
      authorize(authContext, "view", {
        type: "reservation",
        organizationId: orgA.id,
        id: "018f0a0b-0000-7000-9000-00000000a001",
        propertyId: fixture.assignedProperty.id
      })
    ).toBe(true);
    expect(
      authorize(authContext, "view", {
        type: "financial_transaction",
        organizationId: orgA.id,
        id: "018f0a0b-0000-7000-9000-00000000a002",
        propertyId: fixture.assignedProperty.id,
        amount: "8000.00",
        dataClass: "financial"
      })
    ).toBe(false);
    expect(
      authorize(authContext, "view", {
        type: "wallet",
        organizationId: orgA.id,
        id: "018f0a0b-0000-7000-9000-00000000a003",
        walletId: "018f0a0b-0000-7000-9000-00000000a003",
        propertyId: fixture.otherProperty.id
      })
    ).toBe(false);
    expect(
      authorize(authContext, "view", {
        type: "property",
        organizationId: orgB.id,
        id: fixture.assignedProperty.id,
        propertyId: fixture.assignedProperty.id
      })
    ).toBe(false);
    expect(
      authorize(customAuthContext, "view", {
        type: "property",
        organizationId: orgA.id,
        id: fixture.assignedProperty.id,
        propertyId: fixture.assignedProperty.id
      })
    ).toBe(true);
    expect(
      authorize(customAuthContext, "view", {
        type: "property",
        organizationId: orgA.id,
        id: fixture.otherProperty.id,
        propertyId: fixture.otherProperty.id
      })
    ).toBe(false);
    expect(
      authorize(customAuthContext, "view", {
        type: "property",
        organizationId: orgB.id,
        id: fixture.assignedProperty.id,
        propertyId: fixture.assignedProperty.id
      })
    ).toBe(false);
    expect(
      authorize(customAuthContext, "view", {
        type: "financial_transaction",
        organizationId: orgA.id,
        id: "018f0a0b-0000-7000-9000-00000000a007",
        propertyId: fixture.assignedProperty.id,
        amount: "8000.00",
        dataClass: "financial"
      })
    ).toBe(false);
    expect(
      authorize(customAuthContext, "edit", {
        type: "task",
        organizationId: orgA.id,
        id: "018f0a0b-0000-7000-9000-00000000a008",
        propertyId: fixture.assignedProperty.id,
        occurredAt: "2026-06-15T12:00:00.000Z"
      })
    ).toBe(true);
    expect(
      authorize(customAuthContext, "edit", {
        type: "task",
        organizationId: orgA.id,
        id: "018f0a0b-0000-7000-9000-00000000a009",
        propertyId: fixture.assignedProperty.id,
        occurredAt: "2100-01-01T00:00:00.000Z"
      })
    ).toBe(false);

    const assignmentCountBefore = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => tx.roleAssignment.count({ where: { organizationId: orgA.id } })
    );
    const simulation = simulateAccess(
      authContext,
      coHostSpecScenarios({
        organizationId: orgA.id,
        assignedPropertyId: fixture.assignedProperty.id,
        otherPropertyId: fixture.otherProperty.id,
        reservationId: "018f0a0b-0000-7000-9000-00000000a004",
        walletId: "018f0a0b-0000-7000-9000-00000000a005"
      })
    );
    const assignmentCountAfter = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => tx.roleAssignment.count({ where: { organizationId: orgA.id } })
    );

    expect(simulation.filter((result) => result.allowed).map((result) => result.key).sort()).toEqual([
      "assigned-property",
      "assigned-reservations",
      "assigned-tasks"
    ]);
    expect(assignmentCountAfter).toBe(assignmentCountBefore);

    type ReservationPreview = {
      id: string;
      guestFirstName: string;
      revenue: string;
      passportUrl: string;
    };
    const policy: FieldPolicy<ReservationPreview> = {
      revenue: { dataClass: "financial" },
      passportUrl: { dataClass: "sensitive", mask: "omit" }
    };
    const presented = present(
      {
        ...authContext,
        visibleDataClasses: new Set<DataClass>(["operational", "guest"])
      } satisfies PresentationContext,
      "view",
      {
        type: "reservation",
        organizationId: orgA.id,
        id: "018f0a0b-0000-7000-9000-00000000a006",
        propertyId: fixture.assignedProperty.id,
        data: {
          id: "018f0a0b-0000-7000-9000-00000000a006",
          guestFirstName: "Nadia",
          revenue: "8000.00 MAD",
          passportUrl: "https://signed.example/passport"
        }
      },
      policy
    );

    expect(presented).toEqual({
      id: "018f0a0b-0000-7000-9000-00000000a006",
      guestFirstName: "Nadia",
      revenue: maskedValue
    });
  });

  it("creates manual reservations with idempotent task generation, overlap detection, and tenant isolation", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: `ALVILLAS Reservations A ${randomUUID()}`, baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: `ALVILLAS Reservations B ${randomUUID()}`, baseCurrency: "MAD" }
      })
    ]);

    const property = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => {
        const owner = await tx.owner.create({
          data: {
            organizationId: orgA.id,
            displayName: "Reservation Owner",
            email: `reservation-owner-${randomUUID()}@example.test`,
            preferredLocale: "en"
          }
        });
        const createdProperty = await tx.property.create({
          data: {
            organizationId: orgA.id,
            name: "Villa Reservation Flow",
            addressLine1: "Route de Fes",
            city: "Marrakech",
            countryCode: "MA",
            propertyType: "Villa",
            bedrooms: 4,
            bathrooms: 4,
            livingSpaces: 2,
            maxGuests: 8,
            timezone: "Africa/Casablanca",
            amenities: ["pool"],
            photoUrls: [],
            propertyOwners: {
              create: {
                organizationId: orgA.id,
                ownerId: owner.id,
                shareBps: 10000,
                isPrimary: true,
                createdBy: integrationActorId
              }
            },
            createdBy: integrationActorId
          }
        });

        await tx.configRule.create({
          data: {
            organizationId: orgA.id,
            key: "ops.reservation_task_templates",
            scopeType: "organization",
            scopeId: null,
            value: {
              tasks: [
                {
                  key: "arrival",
                  type: "ARRIVAL_PREPARATION",
                  title: {
                    en: "Arrival preparation",
                    fr: "Preparation arrivee"
                  },
                  due: "CHECK_IN",
                  priority: "NORMAL",
                  checklist: [
                    {
                      key: "bedrooms",
                      label: {
                        en: "Bedrooms ready",
                        fr: "Chambres pretes"
                      }
                    },
                    {
                      key: "bathrooms",
                      label: {
                        en: "Bathrooms ready",
                        fr: "Salles de bain pretes"
                      }
                    }
                  ]
                },
                {
                  key: "checkout",
                  type: "CHECKOUT_CLEANING",
                  title: {
                    en: "Checkout cleaning",
                    fr: "Menage depart"
                  },
                  due: "CHECK_OUT",
                  priority: "NORMAL",
                  checklist: [
                    {
                      key: "linen",
                      label: {
                        en: "Linen collected",
                        fr: "Linge collecte"
                      }
                    },
                    {
                      key: "cleaning",
                      label: {
                        en: "Cleaning completed",
                        fr: "Menage termine"
                      }
                    }
                  ]
                }
              ]
            },
            effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
            version: 1,
            createdBy: integrationActorId,
            reason: "Integration reservation task templates"
          }
        });

        return createdProperty;
      }
    );

    const ctx = await activeReservationActor(orgA.id);
    const firstInput = {
      propertyId: property.id,
      guestName: "S3 Guest One",
      guestEmail: "s3.guest.one@example.test",
      source: "MANUAL" as const,
      checkIn: "2027-03-10",
      checkOut: "2027-03-14",
      adultCount: 2,
      childCount: 1,
      notes: "Manual reservation integration flow",
      idempotencyKey: randomUUID()
    };
    const first = await createManualReservation(ctx, firstInput, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-reservation-first",
      ipAddress: "127.0.0.1"
    });

    expect(first.idempotent).toBe(false);
    expect(first.reservation.reference).toBe("RES-0001");
    expect(first.conflictCount).toBe(0);
    expect(first.tasks.map((task) => task.title.en).sort()).toEqual([
      "Arrival preparation",
      "Checkout cleaning"
    ]);

    const replay = await createManualReservation(ctx, firstInput, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-reservation-replay",
      ipAddress: "127.0.0.1"
    });

    expect(replay.idempotent).toBe(true);
    expect(replay.reservation.id).toBe(first.reservation.id);
    expect(replay.tasks).toHaveLength(2);

    const overlapping = await createManualReservation(
      ctx,
      {
        ...firstInput,
        guestName: "S3 Guest Two",
        guestEmail: "s3.guest.two@example.test",
        checkIn: "2027-03-12",
        checkOut: "2027-03-16",
        idempotencyKey: randomUUID()
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-reservation-overlap",
        ipAddress: "127.0.0.1"
      }
    );

    expect(overlapping.conflictCount).toBe(1);

    const tasks = await listOperationTasks(ctx, {
      db: prisma as unknown as TenantTransactionRunner
    });
    expect(tasks).toHaveLength(4);
    expect(tasks.every((task) => task.assignedToUserAccountId === ctx.actorId)).toBe(true);

    const fieldTasks = await listAssignedFieldTasks(ctx, {
      db: prisma as unknown as TenantTransactionRunner
    });
    expect(fieldTasks).toHaveLength(4);
    expect(fieldTasks[0]?.checklistItems).toHaveLength(2);

    const completed = await completeAssignedFieldTask(
      ctx,
      {
        taskId: fieldTasks[0].id,
        idempotencyKey: "018f0a0b-0000-7000-9000-000000000801",
        checklistItemIds: fieldTasks[0].checklistItems.map((item) => item.id),
        note: "Integration field completion"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-field-complete",
        ipAddress: "127.0.0.1"
      }
    );

    expect(completed.state).toBe("COMPLETED");
    expect(completed.completedByUserAccountId).toBe(ctx.actorId);
    expect(completed.completionIdempotencyKey).toBe("018f0a0b-0000-7000-9000-000000000801");
    expect(completed.checklistItems.every((item) => item.completedAt)).toBe(true);

    const syncTask = fieldTasks[1];
    const syncPush = {
      device_id: "integration-device-field-01",
      organization_id: ctx.organizationId,
      actor_user_id: ctx.actorId,
      op_schema_version: 1 as const,
      ops: [
        {
          client_op_id: "018f0a0b-0000-7000-9000-000000000802",
          type: "field_task.complete" as const,
          payload: {
            taskId: syncTask.id,
            checklistItemIds: syncTask.checklistItems.map((item) => item.id),
            note: "Integration queued completion"
          },
          client_created_at: "2026-10-11T12:00:00.000Z"
        }
      ]
    };
    const synced = await pushSyncOps(ctx, syncPush, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-field-sync",
      ipAddress: "127.0.0.1"
    });
    const duplicate = await pushSyncOps(ctx, syncPush, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-field-sync-duplicate",
      ipAddress: "127.0.0.1"
    });

    expect(synced.results[0]).toMatchObject({
      client_op_id: "018f0a0b-0000-7000-9000-000000000802",
      status: "APPLIED"
    });
    expect(duplicate.results[0]).toMatchObject({
      client_op_id: "018f0a0b-0000-7000-9000-000000000802",
      status: "DUPLICATE"
    });

    const counts = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => ({
        reservations: await tx.reservation.count({ where: { propertyId: property.id } }),
        tasks: await tx.operationTask.count({ where: { propertyId: property.id } }),
        checkItems: await tx.operationTaskChecklistItem.count({ where: { organizationId: orgA.id } }),
        syncOps: await tx.syncOp.count({ where: { organizationId: orgA.id } }),
        conflicts: await tx.reservationConflict.count({
          where: { reservationId: overlapping.reservation.id }
        }),
        audits: await tx.auditLog.findMany({
          where: {
            action: {
              in: ["reservation.create", "reservation.conflict.detected", "task.create", "task.complete"]
            }
          },
          select: { action: true },
          orderBy: { occurredAt: "asc" }
        })
      })
    );

    expect(counts).toMatchObject({
      reservations: 2,
      tasks: 4,
      checkItems: 8,
      syncOps: 1,
      conflicts: 1
    });
    expect(counts.audits.map((audit) => audit.action).sort()).toEqual([
      "reservation.conflict.detected",
      "reservation.create",
      "reservation.create",
      "task.complete",
      "task.complete",
      "task.create",
      "task.create",
      "task.create",
      "task.create"
    ]);

    const reservationVisibleToOrgB = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgB.id,
      async (tx) => tx.reservation.findFirst({ where: { id: first.reservation.id } })
    );
    const taskVisibleToOrgB = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgB.id,
      async (tx) => tx.operationTask.findFirst({ where: { reservationId: first.reservation.id } })
    );
    const conflictVisibleWithoutTenant = await prisma.reservationConflict.findFirst({
      where: { reservationId: overlapping.reservation.id }
    });
    const checklistVisibleWithoutTenant = await prisma.operationTaskChecklistItem.findFirst({
      where: { taskId: completed.id }
    });

    expect(reservationVisibleToOrgB).toBeNull();
    expect(taskVisibleToOrgB).toBeNull();
    expect(conflictVisibleWithoutTenant).toBeNull();
    expect(checklistVisibleWithoutTenant).toBeNull();

    await expect(
      completeAssignedFieldTask(
        actorForOrganization(orgB.id),
        {
          taskId: completed.id,
          idempotencyKey: "018f0a0b-0000-7000-9000-000000000803",
          checklistItemIds: completed.checklistItems.map((item) => item.id)
        },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-field-cross-tenant",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(ReservationNotFoundError);

    await expect(
      createManualReservation(actorForOrganization(orgB.id), firstInput, {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-reservation-cross-tenant",
        ipAddress: "127.0.0.1"
      })
    ).rejects.toBeInstanceOf(ReservationNotFoundError);
  });

  it("resolves configurable rules by precedence, effective dates, snapshots and tenant boundaries", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: `ALVILLAS CFG A ${randomUUID()}`, baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: `ALVILLAS CFG B ${randomUUID()}`, baseCurrency: "MAD" }
      })
    ]);
    const actorId = randomUUID();
    const personId = randomUUID();
    const fixture = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => {
        const person = await tx.person.create({
          data: {
            id: personId,
            organizationId: orgA.id,
            displayName: "CFG Integration Admin",
            email: `cfg-admin-${randomUUID()}@example.test`,
            preferredLocale: "en"
          }
        });
        const account = await tx.userAccount.create({
          data: {
            id: actorId,
            organizationId: orgA.id,
            personId: person.id,
            email: `cfg-admin-account-${randomUUID()}@example.test`,
            status: "ACTIVE"
          }
        });
        const owner = await tx.owner.create({
          data: {
            organizationId: orgA.id,
            displayName: "CFG Owner",
            email: `cfg-owner-${randomUUID()}@example.test`,
            preferredLocale: "en"
          }
        });
        const property = await tx.property.create({
          data: {
            organizationId: orgA.id,
            name: "Villa CFG",
            addressLine1: "Route de Fes",
            city: "Marrakech",
            countryCode: "MA",
            propertyType: "Villa",
            bedrooms: 5,
            bathrooms: 5,
            livingSpaces: 2,
            maxGuests: 10,
            timezone: "Africa/Casablanca",
            amenities: ["pool"],
            photoUrls: [],
            propertyOwners: {
              create: {
                organizationId: orgA.id,
                ownerId: owner.id,
                shareBps: 10000,
                isPrimary: true,
                createdBy: actorId
              }
            },
            createdBy: actorId
          }
        });

        return { account, property };
      }
    );
    const configCtx: ConfigActorContext = {
      organizationId: orgA.id,
      actorId,
      personId,
      authContext: {
        organizationId: orgA.id,
        userAccountId: actorId,
        personId,
        permissions: new Set([
          permissionKey("config_rule", "view"),
          permissionKey("config_rule", "create"),
          permissionKey("config_rule", "configure")
        ]),
        scopes: [{ organizationId: orgA.id }]
      }
    };
    const reservationCtx: ReservationActorContext = {
      organizationId: orgA.id,
      actorId,
      personId,
      authContext: {
        organizationId: orgA.id,
        userAccountId: actorId,
        personId,
        permissions: new Set([
          permissionKey("reservation", "view"),
          permissionKey("reservation", "create"),
          permissionKey("guest", "create"),
          permissionKey("guest", "view"),
          permissionKey("task", "view"),
          permissionKey("task", "create")
        ]),
        scopes: [{ organizationId: orgA.id }]
      }
    };
    const taskValue = (key: string, title: string) => ({
      tasks: [
        {
          key,
          type: "ARRIVAL_PREPARATION",
          title: { en: title, fr: title },
          due: "CHECK_IN",
          priority: "NORMAL",
          checklist: []
        }
      ]
    });

    await ensureStandardIdentitySetup(orgA.id, { db: prisma });
    await withTenant(prisma, orgA.id, async tx => {
      const permissions = await tx.permission.findMany({ where: { organizationId: orgA.id, key: { in: [...configCtx.authContext.permissions] } } });
      expect(permissions).toHaveLength(configCtx.authContext.permissions.size);
      const role = await tx.role.create({ data: { organizationId: orgA.id, key: "actual_operational_configuration_writer", name: "Actual operational configuration writer",
        rolePermissions: { create: permissions.map(permission => ({ organizationId: orgA.id, permissionId: permission.id })) } } });
      await tx.roleAssignment.create({ data: { organizationId: orgA.id, personId, userAccountId: actorId, roleId: role.id, scopeType: "organization", validFrom: new Date("2020-01-01") } });
    });
    const orgRuleV1 = await createConfigRuleVersion(
      configCtx,
      {
        key: "ops.reservation_task_templates",
        scopeType: "organization",
        lifecycle: "ACTIVE",
        valueJson: JSON.stringify(taskValue("arrival", "Organization arrival")),
        effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
        reason: "CFG integration organization v1"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-cfg-org-v1",
        ipAddress: "127.0.0.1"
      }
    );
    const orgRuleV2 = await createConfigRuleVersion(
      configCtx,
      {
        key: "ops.reservation_task_templates",
        scopeType: "organization",
        lifecycle: "ACTIVE",
        valueJson: JSON.stringify(taskValue("checkout", "Organization checkout")),
        effectiveFrom: new Date("2026-03-01T00:00:00.000Z"),
        reason: "CFG integration organization v2"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-cfg-org-v2",
        ipAddress: "127.0.0.1"
      }
    );
    const propertyRule = await createConfigRuleVersion(
      configCtx,
      {
        key: "ops.reservation_task_templates",
        scopeType: "property",
        scopeId: fixture.property.id,
        lifecycle: "ACTIVE",
        valueJson: JSON.stringify(taskValue("inspection", "Property inspection")),
        effectiveFrom: new Date("2026-02-01T00:00:00.000Z"),
        reason: "CFG integration property override"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-cfg-property",
        ipAddress: "127.0.0.1"
      }
    );

    await expect(
      createConfigRuleVersion(
        configCtx,
        {
          key: "finance.payout_schedule",
          scopeType: "organization",
          lifecycle: "ACTIVE",
          valueJson: JSON.stringify({ cadence: "EVERY_WHENEVER" }),
          effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
          reason: "CFG invalid payout"
        },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-cfg-invalid",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(ConfigValidationError);
    await expect(
      createConfigRuleVersion(
        {
          ...configCtx,
          authContext: {
            ...configCtx.authContext,
            permissions: new Set([permissionKey("config_rule", "view"), permissionKey("config_rule", "create")])
          }
        },
        {
          key: "finance.approval_thresholds",
          scopeType: "organization",
          lifecycle: "ACTIVE",
          valueJson: JSON.stringify({
            thresholds: [
              {
                key: "maintenance",
                amount: "1000.00",
                currency: "MAD",
                requires_approval_from: ["manager"]
              }
            ]
          }),
          effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
          reason: "CFG denied create"
        },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-cfg-denied",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(ConfigAuthorizationError);

    const resolved = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => {
        const repository = new ConfigRuleRepository(tx, orgA.id);
        const january = await repository.resolve({
          key: "ops.reservation_task_templates",
          asOf: new Date("2026-01-15T00:00:00.000Z"),
          scopes: [
            { scopeType: "property", scopeId: fixture.property.id },
            { scopeType: "organization", scopeId: null }
          ]
        });
        const april = await repository.resolve({
          key: "ops.reservation_task_templates",
          asOf: new Date("2026-04-01T00:00:00.000Z"),
          scopes: [
            { scopeType: "property", scopeId: fixture.property.id },
            { scopeType: "organization", scopeId: null }
          ]
        });

        return { january, april };
      }
    );

    expect(resolved.january?.id).toBe(orgRuleV1.id);
    expect(resolved.april?.id).toBe(propertyRule.id);

    const reservation = await createManualReservation(
      reservationCtx,
      {
        propertyId: fixture.property.id,
        guestName: "CFG Guest",
        guestEmail: "cfg.guest@example.test",
        source: "MANUAL",
        checkIn: "2027-06-10",
        checkOut: "2027-06-13",
        adultCount: 2,
        childCount: 0,
        notes: "CFG snapshot reservation",
        idempotencyKey: randomUUID()
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-cfg-reservation",
        ipAddress: "127.0.0.1"
      }
    );

    expect(reservation.tasks.map((task) => task.title.en)).toEqual(["Property inspection"]);

    const snapshot = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) =>
        tx.reservationConfigSnapshot.findUnique({
          where: {
            organizationId_reservationId_key: {
              organizationId: orgA.id,
              reservationId: reservation.reservation.id,
              key: "ops.reservation_task_templates"
            }
          }
        })
    );

    expect(snapshot?.configRuleId).toBe(propertyRule.id);
    expect(snapshot?.version).toBe(propertyRule.version);
    expect(snapshot?.snapshotValue).toMatchObject({
      config_rule_id: propertyRule.id,
      config_rule_scope_type: "property"
    });

    await retireConfigRuleVersion(
      configCtx,
      {
        ruleId: propertyRule.id,
        effectiveFrom: new Date("2026-05-01T00:00:00.000Z"),
        reason: "CFG integration retire property override"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-cfg-retire",
        ipAddress: "127.0.0.1"
      }
    );

    const afterRetire = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) =>
        new ConfigRuleRepository(tx, orgA.id).resolve({
          key: "ops.reservation_task_templates",
          asOf: new Date("2026-06-01T00:00:00.000Z"),
          scopes: [
            { scopeType: "property", scopeId: fixture.property.id },
            { scopeType: "organization", scopeId: null }
          ]
        })
    );
    const orgBRule = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgB.id,
      async (tx) => tx.configRule.findFirst({ where: { id: propertyRule.id } })
    );
    const orgBSnapshot = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgB.id,
      async (tx) => tx.reservationConfigSnapshot.findFirst({ where: { id: snapshot?.id } })
    );

    expect(orgRuleV2.version).toBe(2);
    expect(afterRetire?.id).toBe(orgRuleV2.id);
    expect(orgBRule).toBeNull();
    expect(orgBSnapshot).toBeNull();
  });

  it("applies finance and feature-flag configuration through real consumers", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: `ALVILLAS CFG Consumers A ${randomUUID()}`, baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: `ALVILLAS CFG Consumers B ${randomUUID()}`, baseCurrency: "MAD" }
      })
    ]);
    const actorId = randomUUID();
    const personId = randomUUID();
    const fixture = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => {
        const person = await tx.person.create({
          data: {
            id: personId,
            organizationId: orgA.id,
            displayName: "CFG Consumer Admin",
            email: `cfg-consumer-admin-${randomUUID()}@example.test`,
            preferredLocale: "en"
          }
        });
        const account = await tx.userAccount.create({
          data: {
            id: actorId,
            organizationId: orgA.id,
            personId: person.id,
            email: `cfg-consumer-account-${randomUUID()}@example.test`,
            status: "ACTIVE"
          }
        });
        const owner = await tx.owner.create({
          data: {
            organizationId: orgA.id,
            displayName: "CFG Consumer Owner",
            email: `cfg-consumer-owner-${randomUUID()}@example.test`,
            preferredLocale: "en"
          }
        });
        const property = await tx.property.create({
          data: {
            organizationId: orgA.id,
            name: "Villa CFG Consumers",
            addressLine1: "Route de Fes",
            city: "Marrakech",
            countryCode: "MA",
            propertyType: "Villa",
            bedrooms: 4,
            bathrooms: 4,
            livingSpaces: 2,
            maxGuests: 8,
            timezone: "Africa/Casablanca",
            amenities: ["pool"],
            photoUrls: [],
            propertyOwners: {
              create: {
                organizationId: orgA.id,
                ownerId: owner.id,
                shareBps: 10000,
                isPrimary: true,
                createdBy: actorId
              }
            },
            createdBy: actorId
          }
        });

        return { account, owner, property };
      }
    );
    const configCtx: ConfigActorContext = {
      organizationId: orgA.id,
      actorId,
      personId,
      authContext: {
        organizationId: orgA.id,
        userAccountId: actorId,
        personId,
        permissions: new Set([
          permissionKey("config_rule", "view"),
          permissionKey("config_rule", "create"),
          permissionKey("config_rule", "configure")
        ]),
        scopes: [{ organizationId: orgA.id }]
      }
    };
    configCtx.authContext.permissions = new Set([...configCtx.authContext.permissions, "expense:view", "financial_transaction:view", "owner_statement:view"]);
    configCtx.authContext.scopes = [{ organizationId: orgA.id, scopeType: "organization" }];
    await ensureStandardIdentitySetup(orgA.id, { db: prisma });
    await withTenant(prisma, orgA.id, async tx => {
      const permissions = await tx.permission.findMany({ where: { organizationId: orgA.id, key: { in: [...configCtx.authContext.permissions] } } });
      expect(permissions).toHaveLength(configCtx.authContext.permissions.size);
      const role = await tx.role.create({ data: { organizationId: orgA.id, key: "actual_financial_configuration_consumer", name: "Actual financial configuration consumer",
        rolePermissions: { create: permissions.map(permission => ({ organizationId: orgA.id, permissionId: permission.id })) } } });
      await tx.roleAssignment.create({ data: { organizationId: orgA.id, personId, userAccountId: actorId, roleId: role.id, scopeType: "organization", validFrom: new Date("2020-01-01") } });
    });
    const financeCtx = {
      organizationId: orgA.id,
      actorId,
      authContext: {
        organizationId: orgA.id,
        userAccountId: actorId,
        personId,
        permissions: new Set([permissionKey("financial_transaction", "view")]),
        scopes: [{ organizationId: orgA.id }]
      }
    };
    const asOf = new Date("2026-03-15T00:00:00.000Z");
    const expenseRule = await createConfigRuleVersion(
      configCtx,
      {
        key: "finance.expense_allocation",
        scopeType: "property",
        scopeId: fixture.property.id,
        lifecycle: "ACTIVE",
        valueJson: JSON.stringify({
          default_treatment: "ALVILLAS_PAID",
          categories: {
            maintenance: {
              treatment: "SHARED",
              owner_share_bps: 3000,
              alvillas_share_bps: 7000,
              approval_rule_key: "maintenance-high"
            }
          }
        }),
        effectiveFrom: new Date("2026-02-01T00:00:00.000Z"),
        reason: "CFG consumer expense allocation"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-cfg-consumer-expense-v1",
        ipAddress: "127.0.0.1"
      }
    );
    const expenseRuleV2 = await createConfigRuleVersion(
      configCtx,
      {
        key: "finance.expense_allocation",
        scopeType: "property",
        scopeId: fixture.property.id,
        lifecycle: "ACTIVE",
        valueJson: JSON.stringify({
          default_treatment: "ALVILLAS_PAID",
          categories: {
            maintenance: {
              treatment: "SHARED",
              owner_share_bps: 4000,
              alvillas_share_bps: 6000,
              approval_rule_key: "maintenance-high"
            }
          }
        }),
        effectiveFrom: new Date("2026-04-01T00:00:00.000Z"),
        reason: "CFG consumer expense allocation v2"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-cfg-consumer-expense-v2",
        ipAddress: "127.0.0.1"
      }
    );
    await createConfigRuleVersion(
      configCtx,
      {
        key: "finance.approval_thresholds",
        scopeType: "property",
        scopeId: fixture.property.id,
        lifecycle: "ACTIVE",
        valueJson: JSON.stringify({
          thresholds: [
            {
              key: "maintenance-high",
              category: "maintenance",
              amount: "1000.00",
              currency: "MAD",
              emergency_bypass_owner: true,
              requires_approval_from: ["manager_owner"]
            }
          ]
        }),
        effectiveFrom: new Date("2026-02-01T00:00:00.000Z"),
        reason: "CFG consumer approval thresholds"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-cfg-consumer-approval",
        ipAddress: "127.0.0.1"
      }
    );
    await createConfigRuleVersion(
      configCtx,
      {
        key: "finance.payout_schedule",
        scopeType: "property",
        scopeId: fixture.property.id,
        lifecycle: "ACTIVE",
        valueJson: JSON.stringify({
          cadence: "AFTER_CHECKOUT",
          hold_days: 3,
          holdback_amount: "100.00",
          holdback_currency: "MAD",
          holdback_bps: 1000
        }),
        effectiveFrom: new Date("2026-02-01T00:00:00.000Z"),
        reason: "CFG consumer payout schedule"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-cfg-consumer-payout",
        ipAddress: "127.0.0.1"
      }
    );
    const orgFlag = await createConfigRuleVersion(
      configCtx,
      {
        key: "feature_flag",
        customFeatureFlagKey: "owner_portal",
        scopeType: "organization",
        lifecycle: "ACTIVE",
        valueJson: JSON.stringify({ enabled: false, variant: "dark" }),
        effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
        reason: "CFG consumer owner portal dark"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-cfg-consumer-flag-org",
        ipAddress: "127.0.0.1"
      }
    );
    const propertyFlag = await createConfigRuleVersion(
      configCtx,
      {
        key: "feature_flag",
        customFeatureFlagKey: "owner_portal",
        scopeType: "property",
        scopeId: fixture.property.id,
        lifecycle: "ACTIVE",
        valueJson: JSON.stringify({ enabled: true, variant: "pilot", payload: { surface: "owner" } }),
        effectiveFrom: new Date("2026-02-01T00:00:00.000Z"),
        reason: "CFG consumer owner portal pilot"
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-cfg-consumer-flag-property",
        ipAddress: "127.0.0.1"
      }
    );

    const expenseDecision = await evaluateExpensePolicy(
      financeCtx,
      {
        propertyId: fixture.property.id,
        ownerId: fixture.owner.id,
        category: "maintenance",
        amount: "1500.00",
        currency: "MAD",
        emergency: true,
        asOf
      },
      { db: prisma as unknown as TenantTransactionRunner }
    );
    const payoutPlan = await planOwnerPayout(
      financeCtx,
      {
        propertyId: fixture.property.id,
        ownerId: fixture.owner.id,
        availableBalance: "10000.00",
        currency: "MAD",
        checkoutDate: new Date("2028-04-14T00:00:00.000Z"),
        triggeredAt: new Date("2028-04-15T00:00:00.000Z"),
        asOf
      },
      { db: prisma as unknown as TenantTransactionRunner }
    );
    const disabledFlag = await resolveFeatureFlag(
      {
        organizationId: orgA.id,
        key: "owner_portal",
        propertyId: fixture.property.id,
        asOf: new Date("2026-01-15T00:00:00.000Z"),
        defaultEnabled: false
      },
      { db: prisma as unknown as TenantTransactionRunner }
    );
    const enabledFlag = await resolveFeatureFlag(
      {
        organizationId: orgA.id,
        key: "owner_portal",
        propertyId: fixture.property.id,
        asOf,
        defaultEnabled: false
      },
      { db: prisma as unknown as TenantTransactionRunner }
    );
    const orgBFlag = await resolveFeatureFlag(
      {
        organizationId: orgB.id,
        key: "owner_portal",
        propertyId: fixture.property.id,
        asOf,
        defaultEnabled: false
      },
      { db: prisma as unknown as TenantTransactionRunner }
    );

    expect(expenseDecision.allocationRule.configRuleId).toBe(expenseRule.id);
    expect(expenseDecision.allocation.ownerAmount.toJSON().amount).toBe("450.00");
    expect(expenseDecision.allocation.alvillasAmount.toJSON().amount).toBe("1050.00");
    expect(expenseDecision.approval).toMatchObject({
      matchedThresholdKey: "maintenance-high",
      requiredSteps: ["manager"],
      postHocOwnerNotificationRequired: true
    });
    expect(payoutPlan.payoutRule.key).toBe("finance.payout_schedule");
    expect(payoutPlan.payout.eligibleOn.toISOString()).toBe("2028-04-17T00:00:00.000Z");
    expect(payoutPlan.payout.holdbackAmount.toJSON().amount).toBe("1100.00");
    expect(payoutPlan.payout.payableAmount.toJSON().amount).toBe("8900.00");
    const agreementRules = await withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async tx => {
      const first = await tx.managementAgreement.create({ data: { organizationId: orgA.id, propertyId: fixture.property.id,
        reference: `CFG-PAYOUT-A-${randomUUID()}`, status: "ACTIVE", effectiveFrom: new Date("2026-03-01"), effectiveTo: new Date("2026-03-20") } });
      const next = await tx.managementAgreement.create({ data: { organizationId: orgA.id, propertyId: fixture.property.id,
        reference: `CFG-PAYOUT-B-${randomUUID()}`, status: "ACTIVE", effectiveFrom: new Date("2026-03-20"), effectiveTo: new Date("2026-04-01") } });
      const rules = new ConfigRuleRepository(tx, orgA.id);
      const original = await rules.createVersion({ key: "finance.payout_schedule", scopeType: "agreement", scopeId: first.id,
        effectiveFrom: new Date("2026-03-01"), reason: "Dedicated payout agreement terms", value: { cadence: "AFTER_CHECKOUT", hold_days: 3, holdback_amount: "250.00", holdback_currency: "MAD", holdback_bps: 2000 } });
      const revised = await rules.createVersion({ key: "finance.payout_schedule", scopeType: "agreement", scopeId: first.id,
        effectiveFrom: new Date("2026-03-16"), reason: "Dedicated future payout agreement version", value: { cadence: "AFTER_CHECKOUT", hold_days: 4, holdback_amount: "250.00", holdback_currency: "MAD", holdback_bps: 4000 } });
      const replacement = await rules.createVersion({ key: "finance.payout_schedule", scopeType: "agreement", scopeId: next.id,
        effectiveFrom: new Date("2026-03-20"), reason: "Dedicated replacement agreement payout terms", value: { cadence: "AFTER_CHECKOUT", hold_days: 5, holdback_bps: 3000 } });
      return { original, revised, replacement };
    });
    const payoutAt = (at: string) => planOwnerPayout(financeCtx, { propertyId: fixture.property.id, ownerId: fixture.owner.id,
      availableBalance: "10000.00", currency: "MAD", checkoutDate: new Date("2028-04-14"), triggeredAt: new Date("2028-04-15"), asOf: new Date(at) },
    { db: prisma as unknown as TenantTransactionRunner });
    const agreed = await payoutAt("2026-03-15"), revised = await payoutAt("2026-03-16"), replacement = await payoutAt("2026-03-20");
    expect(agreed.payoutRule.configRuleId).toBe(agreementRules.original.id);
    expect(agreed.payout.holdbackAmount.toJSON().amount).toBe("2250.00");expect(agreed.payout.payableAmount.toJSON().amount).toBe("7750.00");
    expect(revised.payoutRule.configRuleId).toBe(agreementRules.revised.id);expect(revised.payout.payableAmount.toJSON().amount).toBe("5750.00");
    expect(replacement.payoutRule.configRuleId).toBe(agreementRules.replacement.id);expect(replacement.payout.payableAmount.toJSON().amount).toBe("7000.00");
    expect((await payoutAt("2026-02-28")).payout.payableAmount.toJSON().amount).toBe("8900.00");
    expect((await payoutAt("2026-04-01")).payout.payableAmount.toJSON().amount).toBe("8900.00");
    expect(disabledFlag.configRuleId).toBe(orgFlag.id);
    expect(disabledFlag.enabled).toBe(false);
    expect(enabledFlag.configRuleId).toBe(propertyFlag.id);
    expect(enabledFlag.enabled).toBe(true);
    expect(enabledFlag.variant).toBe("pilot");
    expect(orgBFlag.configRuleId).toBeNull();
    expect(orgBFlag.enabled).toBe(false);

    await expect(
      evaluateExpensePolicy(
        {
          ...financeCtx,
          authContext: {
            ...financeCtx.authContext,
            permissions: new Set([])
          }
        },
        {
          propertyId: fixture.property.id,
          category: "maintenance",
          amount: "1500.00",
          currency: "MAD",
          asOf
        },
        { db: prisma as unknown as TenantTransactionRunner }
      )
    ).rejects.toBeInstanceOf(FinanceConfigAuthorizationError);

    const model = await getConfigAdminModel(configCtx, {}, {
      db: prisma as unknown as TenantTransactionRunner
    });
    const expenseV2History = model.rules.find((rule) => rule.id === expenseRuleV2.id);
    expect(expenseV2History?.changedPaths).toContain("categories");

    const auditRows = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) =>
        tx.auditLog.findMany({
          where: {
            organizationId: orgA.id,
            action: "config_rule.version.created",
            requestId: {
              in: [
                "integration-cfg-consumer-expense-v1",
                "integration-cfg-consumer-expense-v2",
                "integration-cfg-consumer-approval",
                "integration-cfg-consumer-payout",
                "integration-cfg-consumer-flag-org",
                "integration-cfg-consumer-flag-property"
              ]
            }
          }
        })
    );
    const orgBRule = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgB.id,
      async (tx) => tx.configRule.findFirst({ where: { id: expenseRule.id } })
    );

    expect(auditRows).toHaveLength(6);
    expect(orgBRule).toBeNull();
    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) =>
        tx.configRule.update({
          where: { id: expenseRule.id },
          data: { reason: "CFG consumer forbidden mutation" }
        })
      )
    ).rejects.toThrow(/append-only|permission denied/u);
    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) =>
        tx.configRule.delete({
          where: { id: expenseRule.id }
        })
      )
    ).rejects.toThrow(/append-only|permission denied/u);
  });

  it("derives owner portal statements from PostgreSQL ledger postings and owner scopes", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: `ALVILLAS Owner Portal A ${randomUUID()}`, baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: `ALVILLAS Owner Portal B ${randomUUID()}`, baseCurrency: "MAD" }
      })
    ]);
    const ownerUser = {
      personId: randomUUID(),
      userAccountId: randomUUID(),
      email: `owner-a-${randomUUID()}@example.test`
    };
    const otherOwnerUser = {
      personId: randomUUID(),
      userAccountId: randomUUID(),
      email: `owner-b-${randomUUID()}@example.test`
    };
    const tenantUser = {
      personId: randomUUID(),
      userAccountId: randomUUID(),
      email: `tenant-${randomUUID()}@example.test`
    };
    const orgBUser = {
      personId: randomUUID(),
      userAccountId: randomUUID(),
      email: `owner-org-b-${randomUUID()}@example.test`
    };

    const fixture = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => {
        const ownerPerson = await tx.person.create({
          data: {
            id: ownerUser.personId,
            organizationId: orgA.id,
            displayName: "Owner Portal Owner",
            email: ownerUser.email,
            preferredLocale: "en"
          }
        });
        const ownerAccount = await tx.userAccount.create({
          data: {
            id: ownerUser.userAccountId,
            organizationId: orgA.id,
            personId: ownerPerson.id,
            email: ownerUser.email,
            status: "ACTIVE"
          }
        });
        const otherPerson = await tx.person.create({
          data: {
            id: otherOwnerUser.personId,
            organizationId: orgA.id,
            displayName: "Other Owner Portal Owner",
            email: otherOwnerUser.email,
            preferredLocale: "en"
          }
        });
        const otherAccount = await tx.userAccount.create({
          data: {
            id: otherOwnerUser.userAccountId,
            organizationId: orgA.id,
            personId: otherPerson.id,
            email: otherOwnerUser.email,
            status: "ACTIVE"
          }
        });
        const tenantPerson = await tx.person.create({
          data: {
            id: tenantUser.personId,
            organizationId: orgA.id,
            displayName: "Tenant User Without Owner Scope",
            email: tenantUser.email,
            preferredLocale: "en"
          }
        });
        await tx.userAccount.create({
          data: {
            id: tenantUser.userAccountId,
            organizationId: orgA.id,
            personId: tenantPerson.id,
            email: tenantUser.email,
            status: "ACTIVE"
          }
        });
        const [owner, otherOwner] = await Promise.all([
          tx.owner.create({
            data: {
              organizationId: orgA.id,
              displayName: "Owner Portal Owner",
              email: ownerUser.email,
              preferredLocale: "en"
            }
          }),
          tx.owner.create({
            data: {
              organizationId: orgA.id,
              displayName: "Other Owner",
              email: otherOwnerUser.email,
              preferredLocale: "en"
            }
          })
        ]);
        const [property, otherProperty] = await Promise.all([
          tx.property.create({
            data: {
              organizationId: orgA.id,
              name: "Villa Ledger Scope",
              addressLine1: "Route de Fes",
              city: "Marrakech",
              countryCode: "MA",
              propertyType: "Villa",
              bedrooms: 4,
              bathrooms: 4,
              livingSpaces: 2,
              maxGuests: 8,
              timezone: "Africa/Casablanca",
              amenities: [],
              photoUrls: [],
              propertyOwners: {
                create: {
                  organizationId: orgA.id,
                  ownerId: owner.id,
                  shareBps: 10000,
                  isPrimary: true
                }
              }
            }
          }),
          tx.property.create({
            data: {
              organizationId: orgA.id,
              name: "Villa Other Owner",
              addressLine1: "Route de Fes",
              city: "Marrakech",
              countryCode: "MA",
              propertyType: "Villa",
              bedrooms: 5,
              bathrooms: 5,
              livingSpaces: 2,
              maxGuests: 10,
              timezone: "Africa/Casablanca",
              amenities: [],
              photoUrls: [],
              propertyOwners: {
                create: {
                  organizationId: orgA.id,
                  ownerId: otherOwner.id,
                  shareBps: 10000,
                  isPrimary: true
                }
              }
            }
          })
        ]);
        await Promise.all([
          tx.ownerPortalAccess.create({
            data: {
              organizationId: orgA.id,
              ownerId: owner.id,
              userAccountId: ownerAccount.id
            }
          }),
          tx.ownerPortalAccess.create({
            data: {
              organizationId: orgA.id,
              ownerId: otherOwner.id,
              userAccountId: otherAccount.id
            }
          })
        ]);
        const [bank, ownerPayable, commissionRevenue] = await Promise.all([
          tx.ledgerAccount.create({
            data: {
              organizationId: orgA.id,
              code: "BANK_A_INTERNAL",
              name: "Operating bank",
              accountType: "ASSET_LOCATION",
              normalSide: "DEBIT"
            }
          }),
          tx.ledgerAccount.create({
            data: {
              organizationId: orgA.id,
              code: "OWNER_PAYABLE",
              name: "Owner payable",
              accountType: "CLAIM_OWNERSHIP",
              normalSide: "CREDIT"
            }
          }),
          tx.ledgerAccount.create({
            data: {
              organizationId: orgA.id,
              code: "ALVILLAS_COMMISSION_REVENUE",
              name: "ALVILLAS commission revenue",
              accountType: "ALVILLAS_OWN",
              normalSide: "CREDIT"
            }
          })
        ]);
        const dimensions = {
          owner_id: owner.id,
          property_id: property.id,
          reservation_reference: "RES-OWNER-PORTAL",
          source: "DIRECT"
        };

        async function createOwnerPostingTransaction(input: {
          reference: string;
          occurredAt: Date;
          ownerSide: "DEBIT" | "CREDIT";
          amount: string;
          bucket: string;
          offsetAccountId: string;
          offsetSide: "DEBIT" | "CREDIT";
        }) {
          return tx.financialTransaction.create({
            data: {
              organizationId: orgA.id,
              reference: input.reference,
              occurredAt: input.occurredAt,
              description: input.bucket,
              postings: {
                create: [
                  {
                    organizationId: orgA.id,
                    ledgerAccountId: input.offsetAccountId,
                    side: input.offsetSide,
                    amount: input.amount,
                    currency: "MAD",
                    bucket: input.bucket,
                    dimensions
                  },
                  {
                    organizationId: orgA.id,
                    ledgerAccountId: ownerPayable.id,
                    side: input.ownerSide,
                    amount: input.amount,
                    currency: "MAD",
                    bucket: input.bucket,
                    dimensions
                  }
                ]
              }
            },
            include: {
              postings: true
            }
          });
        }

        await createOwnerPostingTransaction({
          reference: "TX-OPENING",
          occurredAt: new Date("2027-03-25T12:00:00.000Z"),
          ownerSide: "CREDIT",
          amount: "1000.00",
          bucket: "OWNER_REVENUE",
          offsetAccountId: bank.id,
          offsetSide: "DEBIT"
        });
        const revenue = await createOwnerPostingTransaction({
          reference: "TX-REVENUE",
          occurredAt: new Date("2027-04-05T12:00:00.000Z"),
          ownerSide: "CREDIT",
          amount: "8000.00",
          bucket: "OWNER_REVENUE",
          offsetAccountId: bank.id,
          offsetSide: "DEBIT"
        });
        await createOwnerPostingTransaction({
          reference: "TX-SERVICE",
          occurredAt: new Date("2027-04-06T12:00:00.000Z"),
          ownerSide: "CREDIT",
          amount: "500.00",
          bucket: "OWNER_SERVICES",
          offsetAccountId: bank.id,
          offsetSide: "DEBIT"
        });
        await createOwnerPostingTransaction({
          reference: "TX-COMMISSION",
          occurredAt: new Date("2027-04-07T12:00:00.000Z"),
          ownerSide: "DEBIT",
          amount: "1600.00",
          bucket: "COMMISSION",
          offsetAccountId: commissionRevenue.id,
          offsetSide: "CREDIT"
        });
        await createOwnerPostingTransaction({
          reference: "TX-EXPENSE",
          occurredAt: new Date("2027-04-08T12:00:00.000Z"),
          ownerSide: "DEBIT",
          amount: "600.00",
          bucket: "OWNER_EXPENSE",
          offsetAccountId: bank.id,
          offsetSide: "CREDIT"
        });
        await createOwnerPostingTransaction({
          reference: "TX-PAYOUT",
          occurredAt: new Date("2027-04-20T12:00:00.000Z"),
          ownerSide: "DEBIT",
          amount: "2000.00",
          bucket: "PAYOUT",
          offsetAccountId: bank.id,
          offsetSide: "CREDIT"
        });

        const revenueOwnerPostingId = revenue.postings.find(
          (posting) => posting.ledgerAccountId === ownerPayable.id
        )?.id;

        if (!revenueOwnerPostingId) {
          throw new Error("Owner payable posting was not created");
        }

        return {
          owner,
          property,
          otherProperty,
          revenueOwnerPostingId
        };
      }
    );

    const ownerSession = sessionForOwnerPortal({
      organizationId: orgA.id,
      userAccountId: ownerUser.userAccountId,
      personId: ownerUser.personId,
      email: ownerUser.email
    });
    const ownerCtx = await ownerPortalActorContextFromSession(ownerSession, {
      db: prisma as unknown as TenantTransactionRunner
    });

    expect(ownerCtx).not.toBeNull();

    const properties = await listOwnerPortalProperties(ownerCtx!, {
      db: prisma as unknown as TenantTransactionRunner
    });
    expect(properties.map((property) => property.propertyId)).toEqual([fixture.property.id]);

    await withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, tx => new ConfigRuleRepository(tx, orgA.id).createVersion({
      key: "finance.accounting_periods", scopeType: "organization", effectiveFrom: new Date(0), createdBy: ownerUser.userAccountId,
      value: { timezone: "UTC", allow_early_close: false, max_reopen_seconds: 60 }, reason: "Explicit original owner statement fixture calendar" }));
    const statement = await getOwnerStatement(
      ownerCtx!,
      fixture.property.id,
      { from: "2027-04-01", to: "2027-04-30" },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-owner-statement",
        ipAddress: "127.0.0.1"
      }
    );

    expect(statement.openingBalance.toJSON().amount).toBe("1000.00");
    expect(statement.periodCreditTotal.toJSON().amount).toBe("8500.00");
    expect(statement.periodDebitTotal.toJSON().amount).toBe("4200.00");
    expect(statement.closingBalance.toJSON().amount).toBe("5300.00");
    expect(statement.lines.map((line) => line.bucket).sort()).toEqual([
      "COMMISSION",
      "OWNER_EXPENSE",
      "OWNER_REVENUE",
      "OWNER_SERVICES",
      "PAYOUT"
    ]);

    const postingRows = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) =>
        tx.$queryRaw<Array<{ side: string; amount: string }>>`
          SELECT p.side, p.amount::text AS amount
          FROM posting p
          INNER JOIN ledger_account la ON la.id = p.ledger_account_id
          INNER JOIN financial_transaction ft ON ft.id = p.transaction_id
          WHERE p.organization_id = ${orgA.id}::uuid
            AND la.code = 'OWNER_PAYABLE'
            AND p.dimensions @> jsonb_build_object(
              'owner_id', ${fixture.owner.id},
              'property_id', ${fixture.property.id}
            )
            AND ft.occurred_at >= ${new Date("2027-04-01T00:00:00.000Z")}
            AND ft.occurred_at < ${new Date("2027-05-01T00:00:00.000Z")}
        `
    );
    const postingCreditTotal = postingRows
      .filter((row) => row.side === "CREDIT")
      .reduce((sum, row) => sum.plus(row.amount), new Decimal(0));
    const postingDebitTotal = postingRows
      .filter((row) => row.side === "DEBIT")
      .reduce((sum, row) => sum.plus(row.amount), new Decimal(0));
    const postingNet = postingRows
      .map(signedLedgerAmount)
      .reduce((sum, amount) => sum.plus(amount), new Decimal(1000));

    expect(statement.periodCreditTotal.toJSON().amount).toBe(postingCreditTotal.toFixed(2));
    expect(statement.periodDebitTotal.toJSON().amount).toBe(postingDebitTotal.toFixed(2));
    expect(statement.closingBalance.toJSON().amount).toBe(postingNet.toFixed(2));

    await expect(
      getOwnerStatement(
        ownerCtx!,
        fixture.otherProperty.id,
        { from: "2027-04-01", to: "2027-04-30" },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-owner-statement-other-owner",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(OwnerPortalAuthorizationError);

    const tenantSession = sessionForOwnerPortal({
      organizationId: orgA.id,
      userAccountId: tenantUser.userAccountId,
      personId: tenantUser.personId,
      email: tenantUser.email
    });
    await expect(
      ownerPortalActorContextFromSession(tenantSession, {
        db: prisma as unknown as TenantTransactionRunner
      })
    ).resolves.toBeNull();

    await withTenant(prisma as unknown as TenantTransactionRunner, orgB.id, async (tx) => {
      const person = await tx.person.create({
        data: {
          id: orgBUser.personId,
          organizationId: orgB.id,
          displayName: "Org B Owner",
          email: orgBUser.email,
          preferredLocale: "en"
        }
      });
      await tx.userAccount.create({
        data: {
          id: orgBUser.userAccountId,
          organizationId: orgB.id,
          personId: person.id,
          email: orgBUser.email,
          status: "ACTIVE"
        }
      });
    });
    const revenueVisibleToOrgB = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgB.id,
      async (tx) => tx.posting.findFirst({ where: { id: fixture.revenueOwnerPostingId } })
    );
    const audit = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) =>
        tx.auditLog.findFirst({
          where: {
            action: "owner_statement.view",
            resourceId: fixture.property.id
          }
        })
    );

    expect(revenueVisibleToOrgB).toBeNull();
    expect(audit?.resourceId).toBe(fixture.property.id);
  });

  it("posts manual reservation revenue to owner and ALVILLAS ledgers exactly once", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: `ALVILLAS Revenue Posting A ${randomUUID()}`, baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: `ALVILLAS Revenue Posting B ${randomUUID()}`, baseCurrency: "MAD" }
      })
    ]);
    const financePermissions = new Set([
      permissionKey("reservation", "view"),
      permissionKey("reservation", "create"),
          permissionKey("guest", "create"),
          permissionKey("guest", "view"),
      permissionKey("task", "view"),
      permissionKey("task", "create"),
      permissionKey("financial_transaction", "view"),
      permissionKey("financial_transaction", "create"),
      permissionKey("financial_transaction", "void")
    ]);
    const ownerUser = {
      personId: randomUUID(),
      userAccountId: randomUUID(),
      email: `s6-owner-${randomUUID()}@example.test`
    };
    const fixture = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => {
        const ownerPerson = await tx.person.create({
          data: {
            id: ownerUser.personId,
            organizationId: orgA.id,
            displayName: "S6 Owner Portal Owner",
            email: ownerUser.email,
            preferredLocale: "en"
          }
        });
        const ownerAccount = await tx.userAccount.create({
          data: {
            id: ownerUser.userAccountId,
            organizationId: orgA.id,
            personId: ownerPerson.id,
            email: ownerUser.email,
            status: "ACTIVE"
          }
        });
        const owner = await tx.owner.create({
          data: {
            organizationId: orgA.id,
            displayName: "S6 Revenue Owner",
            email: ownerUser.email,
            preferredLocale: "en"
          }
        });
        const property = await tx.property.create({
          data: {
            organizationId: orgA.id,
            name: "Villa S6 Revenue",
            addressLine1: "Route de Fes",
            city: "Marrakech",
            countryCode: "MA",
            propertyType: "Villa",
            bedrooms: 4,
            bathrooms: 4,
            livingSpaces: 2,
            maxGuests: 8,
            timezone: "Africa/Casablanca",
            amenities: ["pool"],
            photoUrls: [],
            propertyOwners: {
              create: {
                organizationId: orgA.id,
                ownerId: owner.id,
                shareBps: 10000,
                isPrimary: true,
                createdBy: integrationActorId
              }
            },
            createdBy: integrationActorId
          }
        });
        await tx.ownerPortalAccess.create({
          data: {
            organizationId: orgA.id,
            ownerId: owner.id,
            userAccountId: ownerAccount.id
          }
        });
        const bank = await tx.ledgerAccount.create({
          data: {
            organizationId: orgA.id,
            code: "BANK_S6_REVENUE",
            name: "S6 operating bank",
            accountType: "ASSET_LOCATION",
            normalSide: "DEBIT"
          }
        });
        await tx.configRule.create({
          data: {
            organizationId: orgA.id,
            key: "ops.reservation_task_templates",
            scopeType: "organization",
            scopeId: null,
            value: {
              tasks: [
                {
                  key: "arrival",
                  type: "ARRIVAL_PREPARATION",
                  title: {
                    en: "Arrival preparation",
                    fr: "Preparation arrivee"
                  },
                  due: "CHECK_IN",
                  priority: "NORMAL",
                  checklist: []
                }
              ]
            },
            effectiveFrom: new Date("2000-01-01T00:00:00.000Z"),
            version: 1,
            createdBy: integrationActorId,
            reason: "S6 task templates"
          }
        });
        await tx.configRule.create({
          data: {
            organizationId: orgA.id,
            key: "finance.commission",
            scopeType: "organization",
            scopeId: null,
            value: {
              rate_bps: 1000,
              basis: "GROSS_ACCOMMODATION",
              accrual_event: "ON_RECEIPT"
            },
            effectiveFrom: new Date("2000-01-01T00:00:00.000Z"),
            version: 1,
            createdBy: integrationActorId,
            reason: "S6 organization commission fallback"
          }
        });
        const propertyCommissionRule = await tx.configRule.create({
          data: {
            organizationId: orgA.id,
            key: "finance.commission",
            scopeType: "property",
            scopeId: property.id,
            value: {
              rate_bps: 2000,
              basis: "GROSS_ACCOMMODATION",
              accrual_event: "ON_RECEIPT"
            },
            effectiveFrom: new Date("2000-01-01T00:00:00.000Z"),
            version: 1,
            createdBy: integrationActorId,
            reason: "S6 property commission"
          }
        });
        await tx.configRule.create({
          data: {
            organizationId: orgA.id,
            key: "finance.commission",
            scopeType: "property",
            scopeId: property.id,
            value: {
              rate_bps: 3000,
              basis: "GROSS_ACCOMMODATION",
              accrual_event: "ON_RECEIPT"
            },
            effectiveFrom: new Date("2099-01-01T00:00:00.000Z"),
            version: 2,
            createdBy: integrationActorId,
            reason: "S6 future commission change"
          }
        });

        return {
          owner,
          property,
          bank,
          propertyCommissionRule
        };
      }
    );
    const ctx = await activeReservationActor(orgA.id, financePermissions);
    const reservation = await createManualReservation(
      ctx,
      {
        propertyId: fixture.property.id,
        guestName: "S6 Revenue Guest",
        guestEmail: "s6.revenue.guest@example.test",
        source: "MANUAL",
        checkIn: "2028-04-10",
        checkOut: "2028-04-14",
        adultCount: 2,
        childCount: 0,
        notes: "S6 reservation revenue posting",
        idempotencyKey: randomUUID()
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-s6-reservation",
        ipAddress: "127.0.0.1"
      }
    );
    const recordInput = {
      reservationId: reservation.reservation.id,
      amount: "8000.00",
      currency: "MAD",
      receivedAccountId: fixture.bank.id,
      idempotencyKey: randomUUID()
    };

    await expect(
      recordReservationAccommodationRevenue(
        actorForOrganization(
          orgA.id,
          new Set([permissionKey("reservation", "view"), permissionKey("financial_transaction", "view")])
        ),
        recordInput,
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-s6-denied",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(ReservationRevenueAuthorizationError);

    const posted = await recordReservationAccommodationRevenue(ctx, recordInput, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-s6-record",
      ipAddress: "127.0.0.1"
    });

    expect(posted.idempotent).toBe(false);
    expect(posted.commissionTotal.toJSON().amount).toBe("1600.00");
    expect(posted.ownerNetTotal.toJSON().amount).toBe("6400.00");

    const afterPost = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => ({
        transactionCount: await tx.financialTransaction.count({
          where: { organizationId: orgA.id }
        }),
        snapshot: await tx.commissionSnapshot.findFirstOrThrow({
          where: {
            reservationId: reservation.reservation.id,
            ownerId: fixture.owner.id
          }
        }),
        postings: await tx.posting.findMany({
          where: {
            transactionId: {
              in: [posted.revenueTransactionId, posted.commissionTransactionId!]
            }
          },
          include: {
            ledgerAccount: true
          }
        }),
        balances: await tx.$queryRaw<Array<{ transactionId: string; balance: string }>>`
          SELECT
            transaction_id AS "transactionId",
            sum(CASE WHEN side = 'DEBIT' THEN amount ELSE -amount END)::text AS balance
          FROM posting
          WHERE organization_id = ${orgA.id}::uuid
            AND transaction_id IN (${posted.revenueTransactionId}::uuid, ${posted.commissionTransactionId!}::uuid)
          GROUP BY transaction_id
        `
      })
    );

    expect(afterPost.transactionCount).toBe(2);
    expect(afterPost.snapshot.configRuleId).toBe(fixture.propertyCommissionRule.id);
    expect(afterPost.snapshot.commissionRateBps).toBe(2000);
    expect(afterPost.snapshot.commissionBasis).toBe("GROSS_ACCOMMODATION");
    expect(afterPost.balances.every((row) => new Decimal(row.balance).eq(0))).toBe(true);
    expect(
      afterPost.postings.find(
        (posting) => posting.ledgerAccount.code === "BANK_S6_REVENUE" && posting.side === "DEBIT"
      )?.amount.toString()
    ).toBe("8000");
    expect(
      afterPost.postings.find(
        (posting) =>
          posting.ledgerAccount.code === "OWNER_PAYABLE" &&
          posting.bucket === "OWNER_REVENUE" &&
          posting.side === "CREDIT"
      )?.amount.toString()
    ).toBe("8000");
    expect(
      afterPost.postings.find(
        (posting) =>
          posting.ledgerAccount.code === "OWNER_PAYABLE" &&
          posting.bucket === "COMMISSION" &&
          posting.side === "DEBIT"
      )?.amount.toString()
    ).toBe("1600");
    expect(
      afterPost.postings.find(
        (posting) =>
          posting.ledgerAccount.code === "ALVILLAS_COMMISSION_REVENUE" &&
          posting.side === "CREDIT"
      )?.amount.toString()
    ).toBe("1600");

    const replay = await recordReservationAccommodationRevenue(ctx, recordInput, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-s6-record-replay",
      ipAddress: "127.0.0.1"
    });
    const transactionCountAfterReplay = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => tx.financialTransaction.count({ where: { organizationId: orgA.id } })
    );

    expect(replay.idempotent).toBe(true);
    expect(transactionCountAfterReplay).toBe(2);
    await expect(
      recordReservationAccommodationRevenue(
        ctx,
        {
          ...recordInput,
          idempotencyKey: randomUUID()
        },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-s6-record-conflict",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(ReservationRevenueConflictError);

    const ownerCtx = await ownerPortalActorContextFromSession(
      sessionForOwnerPortal({
        organizationId: orgA.id,
        userAccountId: ownerUser.userAccountId,
        personId: ownerUser.personId,
        email: ownerUser.email
      }),
      {
        db: prisma as unknown as TenantTransactionRunner
      }
    );
    expect(ownerCtx).not.toBeNull();
    await withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, tx => new ConfigRuleRepository(tx, orgA.id).createVersion({
      key: "finance.accounting_periods", scopeType: "organization", effectiveFrom: new Date(0), createdBy: ownerUser.userAccountId,
      value: { timezone: "UTC", allow_early_close: false, max_reopen_seconds: 60 }, reason: "Explicit original reservation statement fixture calendar" }));
    const postedStatement = await getOwnerStatement(
      ownerCtx!,
      fixture.property.id,
      { from: "2000-01-01", to: "2099-12-31" },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-s6-statement-posted",
        ipAddress: "127.0.0.1"
      }
    );

    expect(postedStatement.closingBalance.toJSON().amount).toBe("6400.00");

    await expect(
      recordReservationAccommodationRevenue(actorForOrganization(orgB.id, financePermissions), recordInput, {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-s6-cross-tenant",
        ipAddress: "127.0.0.1"
      })
    ).rejects.toBeInstanceOf(ReservationRevenueNotFoundError);

    const reversalInput = {
      reservationId: reservation.reservation.id,
      reason: "Integration S6 reversal",
      idempotencyKey: randomUUID()
    };
    await assertFinancialRevocationWhileWaiting(ctx, reservation.reservation.id, () => reverseReservationAccommodationRevenue(ctx, reversalInput, {
      db: prisma, requestId: "integration-s6-reversal-revoked-after-wait", ipAddress: "127.0.0.1"
    }), ReservationRevenueAuthorizationError);
    await assertFinancialRevocationWhileWaiting(ctx, reservation.reservation.id, () => reverseReservationAccommodationRevenue(ctx, reversalInput, {
      db: prisma, requestId: "integration-s6-reversal-revoked-during-period-wait", ipAddress: "127.0.0.1"
    }), ReservationRevenueAuthorizationError, "period");
    const reversalAttempts = await Promise.all(Array.from({ length: 4 }, (_, index) => reverseReservationAccommodationRevenue(ctx, {
      ...reversalInput, idempotencyKey: index ? reversalInput.idempotencyKey : reversalInput.idempotencyKey.toUpperCase()
    }, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-s6-reversal",
      ipAddress: "127.0.0.1"
    })));
    expect(reversalAttempts.filter(result => !result.idempotent)).toHaveLength(1);
    expect(new Set(reversalAttempts.map(result => result.reversalTransactionIds.join(","))).size).toBe(1);
    const reversed = reversalAttempts.find(result => !result.idempotent)!;
    const transactionCountAfterReverse = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => tx.financialTransaction.count({ where: { organizationId: orgA.id } })
    );

    expect(reversed.idempotent).toBe(false);
    expect(reversed.reversalTransactionIds).toHaveLength(2);
    expect(transactionCountAfterReverse).toBe(4);
    const reversedStatement = await getOwnerStatement(
      ownerCtx!,
      fixture.property.id,
      { from: "2000-01-01", to: "2099-12-31" },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-s6-statement-reversed",
        ipAddress: "127.0.0.1"
      }
    );

    expect(reversedStatement.closingBalance.toJSON().amount).toBe("0.00");

    const reversalReplay = await reverseReservationAccommodationRevenue(ctx, reversalInput, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-s6-reversal-replay",
      ipAddress: "127.0.0.1"
    });
    const transactionCountAfterReversalReplay = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => tx.financialTransaction.count({ where: { organizationId: orgA.id } })
    );

    expect(reversalReplay.idempotent).toBe(true);
    expect(transactionCountAfterReversalReplay).toBe(4);
    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      for (const date of ["1990-01-01", "2099-01-01"]) {
        vi.setSystemTime(new Date(date));
        expect((await reverseReservationAccommodationRevenue(ctx, reversalInput, { db: prisma, requestId: "s6-clock-proof", ipAddress: "127.0.0.1" })).idempotent).toBe(true);
      }
    } finally { vi.useRealTimers(); }
    await expect(reverseReservationAccommodationRevenue(ctx, { ...reversalInput, reason: "Changed reversal intent" }, {
      db: prisma as unknown as TenantTransactionRunner, requestId: "integration-s6-reversal-changed-reason", ipAddress: "127.0.0.1"
    })).rejects.toBeInstanceOf(ReservationRevenueConflictError);
    await expect(
      reverseReservationAccommodationRevenue(
        ctx,
        {
          ...reversalInput,
          idempotencyKey: randomUUID()
        },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-s6-reversal-conflict",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(ReservationRevenueConflictError);
  });

  it("imports and reconciles Airbnb settlement CSV rows without duplicate postings", async () => {
    const [orgA, orgB] = await Promise.all([
      prisma.organization.create({
        data: { name: `ALVILLAS Airbnb Settlement A ${randomUUID()}`, baseCurrency: "MAD" }
      }),
      prisma.organization.create({
        data: { name: `ALVILLAS Airbnb Settlement B ${randomUUID()}`, baseCurrency: "MAD" }
      })
    ]);
    const financePermissions = new Set([
      permissionKey("reservation", "view"),
      permissionKey("reservation", "create"),
          permissionKey("guest", "create"),
          permissionKey("guest", "view"),
      permissionKey("task", "view"),
      permissionKey("task", "create"),
      permissionKey("financial_transaction", "view"),
      permissionKey("financial_transaction", "create"),
      permissionKey("financial_transaction", "void"),
      permissionKey("financial_transaction", "reconcile")
    ]);
    const externalId = `HM-${randomUUID()}`;
    const sourceTransactionId = `TX-${randomUUID()}`;
    const fixture = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => {
        const owner = await tx.owner.create({
          data: {
            organizationId: orgA.id,
            displayName: "S7 Airbnb Owner",
            email: `s7-airbnb-owner-${randomUUID()}@example.test`,
            preferredLocale: "en"
          }
        });
        const property = await tx.property.create({
          data: {
            organizationId: orgA.id,
            name: "Villa S7 Airbnb",
            addressLine1: "Route de Fes",
            city: "Marrakech",
            countryCode: "MA",
            propertyType: "Villa",
            bedrooms: 4,
            bathrooms: 4,
            livingSpaces: 2,
            maxGuests: 8,
            timezone: "Africa/Casablanca",
            amenities: ["pool"],
            photoUrls: [],
            propertyOwners: {
              create: {
                organizationId: orgA.id,
                ownerId: owner.id,
                shareBps: 10000,
                isPrimary: true,
                createdBy: integrationActorId
              }
            },
            createdBy: integrationActorId
          }
        });
        const bank = await tx.ledgerAccount.create({
          data: {
            organizationId: orgA.id,
            code: "BANK_S7_AIRBNB",
            name: "S7 Airbnb settlement bank",
            accountType: "ASSET_LOCATION",
            normalSide: "DEBIT"
          }
        });
        await tx.configRule.create({
          data: {
            organizationId: orgA.id,
            key: "ops.reservation_task_templates",
            scopeType: "organization",
            scopeId: null,
            value: {
              tasks: [
                {
                  key: "arrival",
                  type: "ARRIVAL_PREPARATION",
                  title: {
                    en: "Arrival preparation",
                    fr: "Preparation arrivee"
                  },
                  due: "CHECK_IN",
                  priority: "NORMAL",
                  checklist: []
                }
              ]
            },
            effectiveFrom: new Date("2000-01-01T00:00:00.000Z"),
            version: 1,
            createdBy: integrationActorId,
            reason: "S7 task templates"
          }
        });

        return { owner, property, bank };
      }
    );
    const ctx = await activeReservationActor(orgA.id, financePermissions);
    const reservation = await createManualReservation(
      ctx,
      {
        propertyId: fixture.property.id,
        guestName: "S7 Airbnb Guest",
        guestEmail: "s7.airbnb.guest@example.test",
        source: "AIRBNB",
        externalId,
        checkIn: "2028-05-10",
        checkOut: "2028-05-14",
        adultCount: 2,
        childCount: 0,
        notes: "S7 Airbnb settlement reconciliation",
        idempotencyKey: randomUUID()
      },
      {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-s7-reservation",
        ipAddress: "127.0.0.1"
      }
    );
    const csv = [
      "source_reservation_id,source_payout_id,source_transaction_id,currency,gross_amount,platform_fee,expected_payout,actual_receipt,reason,action",
      `${externalId},PO-S7,${sourceTransactionId},MAD,5500.00,300.00,5200.00,5150.00,Bank fee,Review payout`
    ].join("\n");
    const importInput = {
      csv,
      receivedAccountId: fixture.bank.id,
      idempotencyKey: randomUUID()
    };

    await expect(
      importAirbnbSettlementCsv(
        actorForOrganization(
          orgA.id,
          new Set([
            permissionKey("reservation", "view"),
            permissionKey("financial_transaction", "view"),
            permissionKey("financial_transaction", "create")
          ])
        ),
        importInput,
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-s7-denied",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(AirbnbSettlementAuthorizationError);

    const imported = await importAirbnbSettlementCsv(ctx, importInput, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-s7-import",
      ipAddress: "127.0.0.1"
    });
    const importedItem = imported.imported[0];

    expect(importedItem?.idempotent).toBe(false);
    expect(importedItem?.reservationId).toBe(reservation.reservation.id);
    expect(importedItem?.expectedPayout.toJSON().amount).toBe("5200.00");
    expect(importedItem?.actualReceipt.toJSON().amount).toBe("5150.00");
    expect(importedItem?.varianceAmount.toJSON().amount).toBe("50.00");
    expect(importedItem?.varianceId).not.toBeNull();
    const varianceId = importedItem.varianceId;
    if (!varianceId) {
      throw new Error("Expected Airbnb settlement import to create a variance");
    }

    const afterImport = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => ({
        transactionCount: await tx.financialTransaction.count({
          where: { organizationId: orgA.id }
        }),
        settlementCount: await tx.airbnbSettlement.count({
          where: { organizationId: orgA.id }
        }),
        varianceCount: await tx.variance.count({
          where: { organizationId: orgA.id, sourceType: "AIRBNB_SETTLEMENT" }
        }),
        postings: await tx.posting.findMany({
          where: {
            transactionId: {
              in: [importedItem.expectedTransactionId, importedItem.receiptTransactionId]
            }
          },
          include: {
            ledgerAccount: true
          }
        }),
        balances: await tx.$queryRaw<Array<{ transactionId: string; balance: string }>>`
          SELECT
            transaction_id AS "transactionId",
            sum(CASE WHEN side = 'DEBIT' THEN amount ELSE -amount END)::text AS balance
          FROM posting
          WHERE organization_id = ${orgA.id}::uuid
            AND transaction_id IN (${importedItem.expectedTransactionId}::uuid, ${importedItem.receiptTransactionId}::uuid)
          GROUP BY transaction_id
        `
      })
    );

    expect(afterImport.transactionCount).toBe(2);
    expect(afterImport.settlementCount).toBe(1);
    expect(afterImport.varianceCount).toBe(1);
    expect(afterImport.balances).toHaveLength(2);
    expect(afterImport.balances.every((row) => new Decimal(row.balance).eq(0))).toBe(true);
    expect(
      afterImport.postings.find(
        (posting) =>
          posting.ledgerAccount.code === "OTA_CLEARING_AIRBNB" &&
          posting.side === "DEBIT" &&
          posting.bucket === "OTA_SETTLEMENT"
      )?.amount.toString()
    ).toBe("5200");
    expect(
      afterImport.postings.find(
        (posting) =>
          posting.ledgerAccount.code === "OWNER_PAYABLE" &&
          posting.side === "DEBIT" &&
          posting.bucket === "OTA_FEE"
      )?.amount.toString()
    ).toBe("300");
    expect(
      afterImport.postings.find(
        (posting) =>
          posting.ledgerAccount.code === "OWNER_PAYABLE" &&
          posting.side === "CREDIT" &&
          posting.bucket === "OWNER_REVENUE"
      )?.amount.toString()
    ).toBe("5500");
    expect(
      afterImport.postings.find(
        (posting) =>
          posting.ledgerAccount.code === "BANK_S7_AIRBNB" &&
          posting.side === "DEBIT" &&
          posting.bucket === "OTA_RECEIPT"
      )?.amount.toString()
    ).toBe("5150");
    expect(
      afterImport.postings.find(
        (posting) =>
          posting.ledgerAccount.code === "VARIANCE_SUSPENSE" &&
          posting.side === "DEBIT" &&
          posting.bucket === "VARIANCE"
      )?.amount.toString()
    ).toBe("50");

    const variances = await listAirbnbSettlementVariances(ctx, {
      db: prisma as unknown as TenantTransactionRunner
    });
    expect(variances).toHaveLength(1);
    expect(variances[0]?.expectedAmount.toJSON().amount).toBe("5200.00");
    expect(variances[0]?.actualAmount.toJSON().amount).toBe("5150.00");
    expect(variances[0]?.varianceAmount.toJSON().amount).toBe("50.00");
    expect(variances[0]?.reason).toBe("Bank fee");
    expect(variances[0]?.action).toBe("Review payout");

    const replay = await importAirbnbSettlementCsv(ctx, importInput, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-s7-import-replay",
      ipAddress: "127.0.0.1"
    });
    const transactionCountAfterReplay = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => tx.financialTransaction.count({ where: { organizationId: orgA.id } })
    );

    expect(replay.imported[0]?.idempotent).toBe(true);
    expect(transactionCountAfterReplay).toBe(2);
    await expect(
      importAirbnbSettlementCsv(
        ctx,
        {
          ...importInput,
          csv: csv.replace("5150.00", "5140.00"),
          idempotencyKey: randomUUID()
        },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-s7-import-conflict",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(AirbnbSettlementConflictError);

    await expect(
      importAirbnbSettlementCsv(actorForOrganization(orgB.id, financePermissions), importInput, {
        db: prisma as unknown as TenantTransactionRunner,
        requestId: "integration-s7-cross-tenant",
        ipAddress: "127.0.0.1"
      })
    ).rejects.toBeInstanceOf(AirbnbSettlementNotFoundError);

    const settlementVisibleToOrgB = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgB.id,
      async (tx) => tx.airbnbSettlement.findFirst({ where: { id: importedItem.settlementId } })
    );
    const varianceVisibleToOrgB = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgB.id,
      async (tx) => tx.variance.findFirst({ where: { id: varianceId } })
    );

    expect(settlementVisibleToOrgB).toBeNull();
    expect(varianceVisibleToOrgB).toBeNull();

    const reversalInput = {
      settlementId: importedItem.settlementId,
      reason: "Integration S7 reversal",
      idempotencyKey: randomUUID()
    };
    await expect(
      reverseAirbnbSettlement(
        actorForOrganization(
          orgA.id,
          new Set([
            permissionKey("financial_transaction", "view"),
            permissionKey("financial_transaction", "reconcile")
          ])
        ),
        reversalInput,
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-s7-reversal-denied",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(AirbnbSettlementAuthorizationError);

    const postingToMutate = afterImport.postings[0];
    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, orgA.id, async (tx) =>
        tx.posting.update({
          where: { id: postingToMutate.id },
          data: { amount: "1.00" }
        })
      )
    ).rejects.toThrow();

    await assertFinancialRevocationWhileWaiting(ctx, reservation.reservation.id, () => reverseAirbnbSettlement(ctx, reversalInput, {
      db: prisma, requestId: "integration-s7-reversal-revoked-after-wait", ipAddress: "127.0.0.1"
    }), AirbnbSettlementAuthorizationError);
    await assertFinancialRevocationWhileWaiting(ctx, reservation.reservation.id, () => reverseAirbnbSettlement(ctx, reversalInput, {
      db: prisma, requestId: "integration-s7-reversal-revoked-during-period-wait", ipAddress: "127.0.0.1"
    }), AirbnbSettlementAuthorizationError, "period");
    const reversalAttempts = await Promise.all(Array.from({ length: 4 }, (_, index) => reverseAirbnbSettlement(ctx, {
      ...reversalInput, idempotencyKey: index ? reversalInput.idempotencyKey : reversalInput.idempotencyKey.toUpperCase()
    }, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-s7-reversal",
      ipAddress: "127.0.0.1"
    })));
    expect(reversalAttempts.filter(result => !result.idempotent)).toHaveLength(1);
    expect(new Set(reversalAttempts.map(result => result.reversalTransactionIds.join(","))).size).toBe(1);
    const reversed = reversalAttempts.find(result => !result.idempotent)!;
    const transactionCountAfterReverse = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => tx.financialTransaction.count({ where: { organizationId: orgA.id } })
    );

    expect(reversed.idempotent).toBe(false);
    expect(reversed.reversalTransactionIds).toHaveLength(2);
    expect(transactionCountAfterReverse).toBe(4);

    const reversalReplay = await reverseAirbnbSettlement(ctx, reversalInput, {
      db: prisma as unknown as TenantTransactionRunner,
      requestId: "integration-s7-reversal-replay",
      ipAddress: "127.0.0.1"
    });
    const transactionCountAfterReversalReplay = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      orgA.id,
      async (tx) => tx.financialTransaction.count({ where: { organizationId: orgA.id } })
    );

    expect(reversalReplay.idempotent).toBe(true);
    expect(transactionCountAfterReversalReplay).toBe(4);
    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      for (const date of ["1990-01-01", "2099-01-01"]) {
        vi.setSystemTime(new Date(date));
        expect((await reverseAirbnbSettlement(ctx, reversalInput, { db: prisma, requestId: "s7-clock-proof", ipAddress: "127.0.0.1" })).idempotent).toBe(true);
      }
    } finally { vi.useRealTimers(); }
    await expect(reverseAirbnbSettlement(ctx, { ...reversalInput, reason: "Changed settlement reversal intent" }, {
      db: prisma as unknown as TenantTransactionRunner, requestId: "integration-s7-reversal-changed-reason", ipAddress: "127.0.0.1"
    })).rejects.toBeInstanceOf(AirbnbSettlementConflictError);
    await expect(
      reverseAirbnbSettlement(
        ctx,
        {
          ...reversalInput,
          idempotencyKey: randomUUID()
        },
        {
          db: prisma as unknown as TenantTransactionRunner,
          requestId: "integration-s7-reversal-conflict",
          ipAddress: "127.0.0.1"
        }
      )
    ).rejects.toBeInstanceOf(AirbnbSettlementConflictError);
  });

  it("allocates tenant-scoped reference numbers under RLS", async () => {
    const org = await prisma.organization.create({
      data: { name: "ALVILLAS References", baseCurrency: "MAD" }
    });

    const sequence = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      org.id,
      async (tx) =>
        tx.referenceSequence.create({
          data: {
            organizationId: org.id,
            prefix: "RES",
            nextValue: 2,
            width: 4
          }
        })
    );

    await expect(
      prisma.referenceSequence.findUnique({
        where: { organizationId_prefix: { organizationId: org.id, prefix: "RES" } }
      })
    ).resolves.toBeNull();

    expect(sequence.nextValue).toBe(2n);
  });

  it("enforces balanced append-only ledger transactions", async () => {
    const org = await prisma.organization.create({
      data: { name: "ALVILLAS Ledger", baseCurrency: "MAD" }
    });

    const { bank, ownerPayable, transaction } = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      org.id,
      async (tx) => {
        const createdBank = await tx.ledgerAccount.create({
          data: {
            organizationId: org.id,
            code: "BANK_A",
            name: "Bank A",
            accountType: "ASSET_LOCATION",
            normalSide: "DEBIT"
          }
        });
        const createdOwnerPayable = await tx.ledgerAccount.create({
          data: {
            organizationId: org.id,
            code: "OWNER_PAYABLE",
            name: "Owner Payable",
            accountType: "CLAIM_OWNERSHIP",
            normalSide: "CREDIT"
          }
        });
        const createdTransaction = await tx.financialTransaction.create({
          data: {
            organizationId: org.id,
            reference: "TX-0001",
            occurredAt: new Date("2026-10-11T00:00:00.000Z"),
            postings: {
              create: [
                {
                  organizationId: org.id,
                  ledgerAccountId: createdBank.id,
                  side: "DEBIT",
                  amount: "8000.00",
                  currency: "MAD",
                  bucket: "OWNER_REVENUE"
                },
                {
                  organizationId: org.id,
                  ledgerAccountId: createdOwnerPayable.id,
                  side: "CREDIT",
                  amount: "8000.00",
                  currency: "MAD",
                  bucket: "OWNER_REVENUE"
                }
              ]
            }
          }
        });

        return {
          bank: createdBank,
          ownerPayable: createdOwnerPayable,
          transaction: createdTransaction
        };
      }
    );
    const posting = await withTenant(
      prisma as unknown as TenantTransactionRunner,
      org.id,
      async (tx) => tx.posting.findFirstOrThrow({ where: { transactionId: transaction.id } })
    );

    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, org.id, async (tx) =>
        tx.posting.update({
          where: { id: posting.id },
          data: { amount: "1.00" }
        })
      )
    ).rejects.toThrow();

    await expect(
      withTenant(prisma as unknown as TenantTransactionRunner, org.id, async (tx) =>
        tx.financialTransaction.create({
          data: {
            organizationId: org.id,
            reference: "TX-0002",
            occurredAt: new Date("2026-10-11T01:00:00.000Z"),
            postings: {
              create: [
                {
                  organizationId: org.id,
                  ledgerAccountId: bank.id,
                  side: "DEBIT",
                  amount: "100.00",
                  currency: "MAD"
                },
                {
                  organizationId: org.id,
                  ledgerAccountId: ownerPayable.id,
                  side: "CREDIT",
                  amount: "99.99",
                  currency: "MAD"
                }
              ]
            }
          }
        })
      )
    ).rejects.toThrow(/not balanced/u);

    expect(transaction.reference).toBe("TX-0001");
  });
  async function reservationManagementFixture(assignTasks = false) {
    const organization = await prisma.organization.create({ data: { name: `Reservation acceptance ${randomUUID()}` } });
    const ctx = await activeReservationActor(organization.id, new Set([...(assignTasks ? ["task:assign"] : []), "property:view", "property:edit", "reservation:view", "reservation:create", "reservation:edit", "reservation:configure", "task:view", "task:create", "task:edit", "guest:view", "guest:create", "guest:edit", "financial_transaction:view", "financial_transaction:create", "financial_transaction:void", "financial_transaction:reconcile"]));
    const setup = await withTenant(prisma, organization.id, async tx => {
      const owner = await tx.owner.create({ data: { organizationId: organization.id, displayName: "Reservation financial owner" } });
      const property = await tx.property.create({ data: { organizationId: organization.id, name: "Reservation acceptance villa", addressLine1: "Marrakech", city: "Marrakech", propertyType: "Villa", bedrooms: 2, bathrooms: 2, maxGuests: 4, amenities: [], photoUrls: [],
        propertyOwners: { create: { organizationId: organization.id, ownerId: owner.id, shareBps: 10000, isPrimary: true } } } });
      const otherProperty = await tx.property.create({ data: { organizationId: organization.id, name: "Private second villa", addressLine1: "Marrakech", city: "Marrakech", propertyType: "Villa", bedrooms: 2, bathrooms: 2, maxGuests: 4, amenities: [], photoUrls: [] } });
      for (const [key, value] of [
        ["ops.reservation_task_templates", { tasks: [{ key: "arrival", type: "ARRIVAL_PREPARATION", due: "CHECK_IN", title: { en: "Arrival", fr: "Arrivée" }, checklist: [{ key: "ready", label: { en: "Ready", fr: "Prêt" } }] }, { key: "checkout", type: "CHECKOUT_CLEANING", due: "CHECK_OUT", title: { en: "Checkout", fr: "Départ" }, checklist: [{ key: "clean", label: { en: "Clean", fr: "Propre" } }] }] }],
        ["reservation.sync_policy", { interval_minutes: 15, missing_uid_runs: 2, stale_after_minutes: 60 }],
        ["finance.commission", { rate_bps: 2000, basis: "GROSS_ACCOMMODATION", accrual_event: "ON_CHECKOUT" }]
      ] as const) await tx.configRule.create({ data: { organizationId: organization.id, key, scopeType: "organization", value: value as never, effectiveFrom: new Date("2020-01-01"), version: 1, reason: "Reservation acceptance configuration" } });
      return { property, otherProperty, owner };
    });
    const deps = { db: prisma, requestId: `reservation-acceptance:${randomUUID()}` };
    const manual = (overrides: Record<string, unknown> = {}) => createManualReservation(ctx, { propertyId: setup.property.id, source: "DIRECT", guestName: "Repeat Guest", guestEmail: "repeat@example.test", checkIn: "2029-04-10", checkOut: "2029-04-14", adultCount: 2, childCount: 0, idempotencyKey: randomUUID(), ...overrides } as never, deps);
    const feed = () => connectReservationFeed(ctx, { propertyId: setup.property.id, source: "AIRBNB", name: "Acceptance calendar", url: "https://www.airbnb.com/calendar/ical/acceptance.ics?private=never-log", idempotencyKey: randomUUID() }, deps);
    const ical = (events: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...events.map(event => `BEGIN:VEVENT\r\n${event}\r\nEND:VEVENT`), "END:VCALENDAR"].join("\r\n");
    const event = "UID:stable-ota\r\nDTSTART;VALUE=DATE:20290410\r\nDTEND;VALUE=DATE:20290414\r\nSUMMARY:Reserved";
    return { organization, ctx, ...setup, deps, manual, feed, ical, event };
  }

  it("F-QA-01 audits task generation and date adjustments before scheduling for direct and imported stays", async () => {
    const f = await reservationManagementFixture(true);
    const assertHistory = async (reservationId: string, actions: string[]) => {
      await withTenant(prisma, f.organization.id, async tx => {
        const tasks = await tx.operationTask.findMany({ where: { reservationId, propertyId: f.property.id } });
        expect(tasks).toHaveLength(2);
        const events = await tx.auditLog.findMany({
          where: { resourceId: { in: tasks.map(task => task.id) }, resourceType: "task" },
          orderBy: [{ occurredAt: "asc" }, { id: "asc" }]
        });
        for (const task of tasks) {
          const history = events.filter(row => row.resourceId === task.id);
          expect(history.map(row => row.action)).toEqual(actions);
          const versions = await tx.operationTaskEvent.findMany({
            where: { organizationId: f.organization.id, taskId: task.id },
            orderBy: { version: "asc" }
          });
          expect(versions).toHaveLength(history.length);
          expect(versions[0].occurredAt.getTime()).toBeGreaterThanOrEqual(task.createdAt.getTime());
          for (const [index, row] of history.entries()) {
            expect(versions[index]).toMatchObject({
              version: index + 1, actorId: row.actorId, requestId: row.requestId, reason: row.reason,
              after: { id: task.id, reservation_id: reservationId, property_id: f.property.id }
            });
            if (index) {
              expect(versions[index].before).toEqual(versions[index - 1].after);
              expect(versions[index].occurredAt.getTime()).toBeGreaterThanOrEqual(versions[index - 1].occurredAt.getTime());
            }
          }
          // Compare in PostgreSQL so millisecond rounding cannot hide a transaction-start timestamp.
          const [clock] = await tx.$queryRaw<Array<{ afterCreation: boolean; ordered: boolean }>>`
            SELECT bool_and(occurred_at >= (after->>'created_at')::timestamptz) AS "afterCreation",
                   bool_and(occurred_at > prior) AS ordered
            FROM (SELECT occurred_at, after, lag(occurred_at) OVER (ORDER BY version) AS prior
                  FROM operation_task_event
                  WHERE organization_id = ${f.organization.id}::uuid AND task_id = ${task.id}::uuid) h
          `;
          expect(clock).toEqual({ afterCreation: true, ordered: true });
          expect(history[0].after).toMatchObject({ state: "PLANNED", assignedToUserAccountId: null });
          expect(history[1].before).toMatchObject({ state: "PLANNED", assignedToUserAccountId: null });
          expect(history[1].after).toMatchObject({ state: "ASSIGNED", assignedToUserAccountId: f.ctx.actorId });
          for (const row of history) {
            expect(row).toMatchObject({ organizationId: f.organization.id, propertyScopeId: f.property.id,
              actorId: f.ctx.actorId, requestId: f.deps.requestId });
            expect(row.reason).toMatch(/\S/u);
          }
        }
      });
    };
    const created = ["task.create", "task.assigned"];
    const idempotencyKey = randomUUID();
    const direct = await f.manual({ idempotencyKey });
    expect((await f.manual({ idempotencyKey })).idempotent).toBe(true);
    await assertHistory(direct.reservation.id, created);
    await changeReservation(f.ctx, {
      reservationId: direct.reservation.id, expectedVersion: 1, operation: "MODIFY",
      checkIn: "2029-04-17", checkOut: "2029-04-21", reason: "Reschedule the entire stay", idempotencyKey: randomUUID()
    }, f.deps);
    await assertHistory(direct.reservation.id, [...created, "task.reservation_adjusted", "task.assigned"]);

    const externalId = randomUUID();
    await importReservationCsv(f.ctx, { propertyId: f.property.id, source: "BOOKING", idempotencyKey: randomUUID(),
      csv: "external_id,check_in,check_out,status\n" + externalId + ",2029-05-10,2029-05-15,imported" }, f.deps);
    const draft = await withTenant(prisma, f.organization.id, tx => tx.reservation.findFirstOrThrow({
      where: { externalId, propertyId: f.property.id, status: "IMPORTED" }
    }));
    await changeReservation(f.ctx, { reservationId: draft.id, expectedVersion: draft.version, operation: "TRANSITION",
      status: "CONFIRMED", reason: "Confirm the imported stay", idempotencyKey: randomUUID() }, f.deps);
    await assertHistory(draft.id, created);
  });

  it("attributes an Airbnb receipt and commission to the original confirmed owner after an agreement change", async () => {
    const f = await reservationManagementFixture(), organizationId = f.organization.id;
    const rule = { organizationId, key: "finance.commission", scopeType: "property", scopeId: f.property.id };
    const original = await withTenant(prisma, organizationId, tx => tx.configRule.create({ data: { ...rule,
      effectiveFrom: new Date("2020-01-01"), version: 1, reason: "Original net Airbnb commission",
      value: { rate_bps: 1750, basis: "NET_OF_OTA_FEES", accrual_event: "ON_RECEIPT" }
    } }));
    const externalId = `OTA-RECEIPT-${randomUUID()}`;
    const confirmed = await f.manual({ source: "AIRBNB", externalId });
    const bank = await withTenant(prisma, organizationId, async tx => {
      await tx.configRule.create({ data: { ...rule, effectiveFrom: new Date("2020-01-02"), version: 2,
        value: { rate_bps: 3000, basis: "NET_OF_OTA_FEES", accrual_event: "ON_RECEIPT" }, reason: "New terms apply to later confirmations" } });
      return tx.ledgerAccount.create({ data: { organizationId, code: "BANK_ORIGINAL_OTA_CLAIM", name: "Private bank for original OTA receipts",
        accountType: "ASSET_LOCATION", normalSide: "DEBIT" } });
    });
    const sourceId = `OTA-TX-${randomUUID()}`;
    const command = { csv: ["source_reservation_id,source_payout_id,source_transaction_id,currency,gross_amount,platform_fee,expected_payout,actual_receipt,reason,action",
      `${externalId},PAYOUT-OTA,${sourceId},MAD,5500.00,300.00,5200.00,5150.00,Bank fee,Review payout`].join("\n"), receivedAccountId: bank.id, idempotencyKey: randomUUID() };
    const received = (await importAirbnbSettlementCsv(f.ctx, command, f.deps)).imported[0];
    expect((await importAirbnbSettlementCsv(f.ctx, { ...command, idempotencyKey: randomUUID() }, f.deps)).imported[0]).toMatchObject({
      settlementId: received.settlementId, idempotent: true
    });
    const journals = await withTenant(prisma, organizationId, async tx => {
      const snapshot = await tx.commissionSnapshot.findFirstOrThrow({ where: { reservationId: confirmed.reservation.id, ownerId: f.owner.id } });
      expect(snapshot.configRuleId).toBe(original.id);
      const posted = await tx.posting.findMany({ where: { transactionId: { in: [received.expectedTransactionId, received.receiptTransactionId] } }, include: { ledgerAccount: true } });
      const lines = posted.filter(line => ["OWNER_PAYABLE", "ALVILLAS_COMMISSION_REVENUE"].includes(line.ledgerAccount.code));
      expect(lines.map(line => [line.bucket, line.side, line.amount.toFixed(2)])).toEqual(expect.arrayContaining([
        ["OWNER_REVENUE", "CREDIT", "5500.00"], ["OTA_FEE", "DEBIT", "300.00"], ["COMMISSION", "DEBIT", "910.00"], ["COMMISSION", "CREDIT", "910.00"]
      ]));
      expect(lines).toHaveLength(4);
      for (const line of lines) expect(line.dimensions).toMatchObject({ owner_id: f.owner.id, commission_snapshot_id: snapshot.id });
      expect(received.varianceAmount.toJSON().amount).toBe("50.00");
      return tx.financialTransaction.findMany({ where: { organizationId }, orderBy: { id: "asc" }, include: { postings: { orderBy: { id: "asc" } } } });
    });
    expect(journals).toHaveLength(2);
    const reversal = await reverseAirbnbSettlement(f.ctx, { settlementId: received.settlementId, idempotencyKey: randomUUID(), reason: "Reverse both exact original settlements" }, f.deps);
    expect(reversal.reversalTransactionIds).toHaveLength(2);
    await withTenant(prisma, organizationId, async tx => {
      expect(await tx.financialTransaction.findMany({ where: { id: { in: journals.map(journal => journal.id) } }, orderBy: { id: "asc" }, include: { postings: { orderBy: { id: "asc" } } } })).toEqual(journals);
      const reversed = await tx.posting.findMany({ where: { transactionId: { in: reversal.reversalTransactionIds }, bucket: "COMMISSION" } });
      expect(reversed.map(line => [line.side, line.amount.toFixed(2)])).toEqual(expect.arrayContaining([["DEBIT", "910.00"], ["CREDIT", "910.00"]]));
      expect(reversed).toHaveLength(2);
    });
  });

  it("native finance session denies an operational employee before any financial mutation", async () => {
    const f = await reservationManagementFixture(), stay = await f.manual();
    const worker = await withTenant(prisma, f.organization.id, async tx => {
      const person = await tx.person.create({ data: { organizationId: f.organization.id, displayName: "Restricted finance regression employee" } });
      const account = await tx.userAccount.create({ data: { organizationId: f.organization.id, personId: person.id } });
      const role = await tx.role.findFirstOrThrow({ where: { key: "field_staff" } });
      await tx.roleAssignment.create({ data: { organizationId: f.organization.id, personId: person.id, userAccountId: account.id, roleId: role.id, scopeType: "property", scopeId: f.property.id } });
      const bank = await tx.ledgerAccount.create({ data: { organizationId: f.organization.id, code: "BANK_FINANCE_GUARD", name: "Isolated finance guard bank", accountType: "ASSET_LOCATION", normalSide: "DEBIT" } });
      return { person, account, bank };
    });
    const signedIn = sessionForOwnerPortal({ organizationId: f.organization.id, userAccountId: worker.account.id, personId: worker.person.id, email: "restricted-finance@example.test" });
    const ctx = await financeActorContextFromSession(signedIn, { db: prisma }); expect(ctx).not.toBeNull();
    const before = await withTenant(prisma, f.organization.id, async tx => ({ transactions: await tx.financialTransaction.count(), audits: await tx.auditLog.count() }));
    let failure: unknown;
    try { await recordReservationAccommodationRevenue(ctx!, { reservationId: stay.reservation.id, amount: "500.00", currency: "MAD", receivedAccountId: worker.bank.id, idempotencyKey: randomUUID() }, f.deps); }
    catch (error) { failure = error; }
    const after = await withTenant(prisma, f.organization.id, async tx => ({ transactions: await tx.financialTransaction.count(), audits: await tx.auditLog.count() }));
    expect({ denied: failure instanceof ReservationRevenueAuthorizationError, transactionDelta: after.transactions - before.transactions, auditDelta: after.audits - before.audits })
      .toEqual({ denied: true, transactionDelta: 0, auditDelta: 0 });
    await expect(importAirbnbSettlementCsv(ctx!, { csv: "private input must not be parsed before permission checks", receivedAccountId: worker.bank.id, idempotencyKey: randomUUID() }, f.deps)).rejects.toBeInstanceOf(AirbnbSettlementAuthorizationError);
    await withTenant(prisma, f.organization.id, async tx => {
      const finance = await tx.role.findFirstOrThrow({ where: { key: "finance" } });
      await tx.roleAssignment.create({ data: { organizationId: f.organization.id, personId: worker.person.id, userAccountId: worker.account.id, roleId: finance.id, scopeType: "organization" } });
    });
    const enrollmentPending = await financeActorContextFromSession(signedIn, { db: prisma }); expect(enrollmentPending).not.toBeNull();
    expect(enrollmentPending!.authContext.permissions.has("financial_transaction:create")).toBe(false);
    await expect(recordReservationAccommodationRevenue(enrollmentPending!, { reservationId: stay.reservation.id, amount: "500.00", currency: "MAD", receivedAccountId: worker.bank.id, idempotencyKey: randomUUID() }, f.deps)).rejects.toBeInstanceOf(ReservationRevenueAuthorizationError);
    expect(await financeActorContextFromSession({ ...signedIn, user: { ...signedIn.user, securitySetupRequired: true } }, { db: prisma })).toBeNull();
    expect(await financeActorContextFromSession({ ...signedIn, user: { ...signedIn.user, sessionRevoked: true } }, { db: prisma })).toBeNull();
  });

  it("native finance session rechecks stored grant expiry for an existing signed-in account", async () => {
    const f = await reservationManagementFixture(), first = await f.manual(), second = await f.manual({ checkIn: "2029-05-10", checkOut: "2029-05-14", guestEmail: "second-finance@example.test" });
    const bank = await withTenant(prisma, f.organization.id, tx => tx.ledgerAccount.create({ data: { organizationId: f.organization.id, code: "BANK_FINANCE_EXPIRY", name: "Isolated current grant bank", accountType: "ASSET_LOCATION", normalSide: "DEBIT" } }));
    const signedIn = sessionForOwnerPortal({ organizationId: f.organization.id, userAccountId: f.ctx.actorId, personId: f.ctx.personId, email: "current-finance@example.test" });
    const current = await financeActorContextFromSession(signedIn, { db: prisma }); expect(current).not.toBeNull();
    const posted = await recordReservationAccommodationRevenue(current!, { reservationId: first.reservation.id, amount: "8000.00", currency: "MAD", receivedAccountId: bank.id, idempotencyKey: randomUUID() }, f.deps);
    expect(posted.grossAmount.toJSON().amount).toBe("8000.00");
    await withTenant(prisma, f.organization.id, tx => tx.roleAssignment.updateMany({ where: { userAccountId: f.ctx.actorId, role: { key: "reservation-integration-operator" } }, data: { validTo: new Date("2020-01-02") } }));
    const expired = await financeActorContextFromSession(signedIn, { db: prisma }); expect(expired).not.toBeNull();
    const before = await withTenant(prisma, f.organization.id, tx => tx.financialTransaction.count()); let failure: unknown;
    try { await recordReservationAccommodationRevenue(expired!, { reservationId: second.reservation.id, amount: "500.00", currency: "MAD", receivedAccountId: bank.id, idempotencyKey: randomUUID() }, f.deps); }
    catch (error) { failure = error; }
    const after = await withTenant(prisma, f.organization.id, tx => tx.financialTransaction.count());
    expect({ denied: failure instanceof ReservationRevenueAuthorizationError, transactionDelta: after - before }).toEqual({ denied: true, transactionDelta: 0 });
  });

  it("native business contexts do not grant owner creation to a field employee", async () => {
    const f = await reservationManagementFixture();
    const worker = await withTenant(prisma, f.organization.id, async tx => {
      const person = await tx.person.create({ data: { organizationId: f.organization.id, displayName: "Core scope regression employee" } });
      const account = await tx.userAccount.create({ data: { organizationId: f.organization.id, personId: person.id } });
      const role = await tx.role.findFirstOrThrow({ where: { key: "field_staff" } });
      await tx.roleAssignment.create({ data: { organizationId: f.organization.id, personId: person.id, userAccountId: account.id, roleId: role.id, scopeType: "property", scopeId: f.property.id } });
      return { person, account };
    });
    const signedIn = sessionForOwnerPortal({ organizationId: f.organization.id, userAccountId: worker.account.id, personId: worker.person.id, email: "restricted-core@example.test" });
    const ctx = await coreActorContextFromSession(signedIn, { db: prisma }); expect(ctx).not.toBeNull();
    const before = await withTenant(prisma, f.organization.id, tx => tx.owner.count()); let failure: unknown;
    try { await createOwner(ctx!, ownerInputSchema.parse({ displayName: "Unauthorized fictional owner" }), f.deps); } catch (error) { failure = error; }
    const after = await withTenant(prisma, f.organization.id, tx => tx.owner.count());
    expect({ denied: failure instanceof CoreAuthorizationError, ownerDelta: after - before }).toEqual({ denied: true, ownerDelta: 0 });
  });

  it("native business contexts never replace expired grants with configuration or agreement permissions", async () => {
    const f = await reservationManagementFixture();
    await withTenant(prisma, f.organization.id, tx => tx.roleAssignment.updateMany({ where: { userAccountId: f.ctx.actorId }, data: { validTo: new Date("2020-01-02") } }));
    const signedIn = sessionForOwnerPortal({ organizationId: f.organization.id, userAccountId: f.ctx.actorId, personId: f.ctx.personId, email: "expired-core@example.test" });
    const ctx = await configActorContextFromSession(signedIn, { db: prisma }); expect(ctx).not.toBeNull();
    const before = await withTenant(prisma, f.organization.id, tx => tx.configRule.count()); let failure: unknown;
    try { await createConfigRuleVersion(ctx!, { key: `feature_flag.expired_${randomUUID().replaceAll("-", "")}`, scopeType: "organization", lifecycle: "DRAFT", valueJson: '{"enabled":true}', effectiveFrom: new Date("2020-01-01"), reason: "Expired grant must not create a version" }, f.deps); }
    catch (error) { failure = error; }
    const after = await withTenant(prisma, f.organization.id, tx => tx.configRule.count());
    const agreement = await agreementActorContextFromSession(signedIn, { db: prisma }); expect(agreement).not.toBeNull();
    expect({ denied: failure instanceof ConfigAuthorizationError, versionDelta: after - before,
      agreementAllowed: authorize(agreement!.authContext, "create", { type: "config_rule", organizationId: f.organization.id, propertyId: f.property.id }) })
      .toEqual({ denied: true, versionDelta: 0, agreementAllowed: false });
  });

  it("native business contexts bind scoped creation to the new resource while preserving an allowed own-property edit", async () => {
    const f = await reservationManagementFixture();
    const worker = await withTenant(prisma, f.organization.id, async tx => {
      const person = await tx.person.create({ data: { organizationId: f.organization.id, displayName: "Scoped creation regression employee" } });
      const account = await tx.userAccount.create({ data: { organizationId: f.organization.id, personId: person.id } });
      const role = await tx.role.create({ data: { organizationId: f.organization.id, key: "scoped-core-writer", name: "Explicit scoped core writer" } });
      for (const key of ["owner:view", "owner:create", "property:view", "property:create", "property:edit"]) {
        const permission = await tx.permission.findFirstOrThrow({ where: { key } });
        await tx.rolePermission.create({ data: { organizationId: f.organization.id, roleId: role.id, permissionId: permission.id } });
      }
      await tx.roleAssignment.create({ data: { organizationId: f.organization.id, personId: person.id, userAccountId: account.id, roleId: role.id, scopeType: "property", scopeId: f.property.id } });
      return { person, account };
    });
    const ctx = await coreActorContextFromSession(sessionForOwnerPortal({ organizationId: f.organization.id, userAccountId: worker.account.id, personId: worker.person.id, email: "scoped-creation@example.test" }), { db: prisma }); expect(ctx).not.toBeNull();
    const before = await withTenant(prisma, f.organization.id, async tx => ({ owners: await tx.owner.count(), properties: await tx.property.count() }));
    let ownerFailure: unknown, propertyFailure: unknown;
    try { await createOwner(ctx!, ownerInputSchema.parse({ displayName: "Out-of-scope fictional owner" }), f.deps); } catch (error) { ownerFailure = error; }
    try { await createProperty(ctx!, propertyInputSchema.parse({ ownerId: f.owner.id, name: "Out-of-scope fictional property", addressLine1: "Local fixture", city: "Marrakech", propertyType: "Villa", bedrooms: 2, bathrooms: 2, maxGuests: 4 }), f.deps); } catch (error) { propertyFailure = error; }
    const ownershipBefore = await withTenant(prisma, f.organization.id, tx => tx.propertyOwner.findMany({ where: { propertyId: f.property.id }, orderBy: { ownerId: "asc" } }));
    let ownershipFailure: unknown;
    try { await updatePropertyOwnership(ctx!, { propertyId: f.property.id, reason: "Operational grants must not alter ownership", shares: [{ ownerId: f.owner.id, shareBps: 10000, isPrimary: true }] }, f.deps); } catch (error) { ownershipFailure = error; }
    expect(ownershipFailure).toBeInstanceOf(CoreAuthorizationError);
    expect(await withTenant(prisma, f.organization.id, tx => tx.propertyOwner.findMany({ where: { propertyId: f.property.id }, orderBy: { ownerId: "asc" } }))).toEqual(ownershipBefore);
    expect((await transitionPropertyLifecycle(ctx!, { propertyId: f.property.id, status: "ONBOARDING", reason: "Explicit permitted own-property transition" }, f.deps)).status).toBe("ONBOARDING");
    const after = await withTenant(prisma, f.organization.id, async tx => ({ owners: await tx.owner.count(), properties: await tx.property.count() }));
    expect({ ownerDenied: ownerFailure instanceof CoreAuthorizationError, propertyDenied: propertyFailure instanceof CoreAuthorizationError,
      ownerDelta: after.owners - before.owners, propertyDelta: after.properties - before.properties }).toEqual({ ownerDenied: true, propertyDenied: true, ownerDelta: 0, propertyDelta: 0 });
  });

  it("F-RES-11 records an imported booking party size without replacing its original financial snapshot", async () => {
    const f = await reservationManagementFixture(), feed = await f.feed();
    await syncReservationFeed(f.ctx, feed.id, { ...f.deps, transport: () => Promise.resolve({ status: 200, content: f.ical([f.event]), etag: null, lastModified: null }) });
    const before = await withTenant(prisma, f.organization.id, tx => tx.reservation.findFirstOrThrow({ where: { externalId: "stable-ota" } }));
    expect(before).toMatchObject({ adultCount: 0, childCount: 0 });
    const snapshots = () => withTenant(prisma, f.organization.id, tx => tx.reservationFinancialSnapshot.findMany({ where: { reservationId: before.id }, orderBy: { version: "asc" } }));
    const retained = await snapshots();
    expect(retained).toHaveLength(1);

    const command = { reservationId: before.id, expectedVersion: before.version, operation: "MODIFY", adultCount: 2, childCount: 1, idempotencyKey: randomUUID(), reason: "Record the confirmed booking party size" };
    await expect(changeReservation(f.ctx, { ...command, adultCount: f.property.maxGuests + 1 }, f.deps)).rejects.toThrow("party_exceeds_property_capacity");
    const after = await changeReservation(f.ctx, command, f.deps);
    expect(after).toMatchObject({ adultCount: 2, childCount: 1, version: before.version + 1, status: before.status });
    expect(await changeReservation(f.ctx, command, f.deps)).toMatchObject({ id: after.id, version: after.version });
    await expect(changeReservation(f.ctx, { ...command, childCount: 0 }, f.deps)).rejects.toBeInstanceOf(ReservationConflictError);
    expect(await snapshots()).toEqual(retained);
  });

  it("F-RES scheduled-feed persistence: idempotent resync, conditional 304, missing UIDs, changed dates and reviewed cancellations", async () => {
    const f = await reservationManagementFixture(), feed = await f.feed();
    let content = f.ical([f.event, "DTSTART;VALUE=DATE:20290420\r\nDTEND;VALUE=DATE:20290422\r\nSUMMARY:Not available"]), status = 200;
    const seenConditionals: unknown[] = [];
    const transport: FeedTransport = (_url, conditional) => { seenConditionals.push(conditional); return Promise.resolve({ status, content, etag: '"v1"', lastModified: "Mon, 01 Oct 2026 10:00:00 GMT" }); };
    const sync = () => syncReservationFeed(f.ctx, feed.id, { ...f.deps, transport, now: new Date("2026-10-18T12:00:00Z") });
    expect(await sync()).toMatchObject({ status: "SUCCESS", imported: 2 });
    const first = await withTenant(prisma, f.organization.id, async tx => ({ reservation: await tx.reservation.findFirstOrThrow({ where: { externalId: "stable-ota" } }), blocks: await tx.calendarBlock.count(), guests: await tx.guestRecord.count(), tasks: await tx.operationTask.findMany({ orderBy: { dueDate: "asc" } }), snapshots: await tx.reservationFinancialSnapshot.findMany(), revisions: await tx.reservationRevision.count() }));
    expect(first.reservation.guestName).toBe(""); expect(first.reservation.guestEmail).toBeNull(); expect(first.blocks).toBe(1); expect(first.guests).toBe(1); expect(first.tasks).toHaveLength(2); expect(first.snapshots[0].amount).toBeNull();
    expect(await sync()).toMatchObject({ imported: 0, modified: 0 });
    expect(seenConditionals[1]).toMatchObject({ etag: '"v1"' });
    status = 304; expect(await sync()).toMatchObject({ status: "NOT_MODIFIED", suspected: 0 });
    await upsertPropertyBookingChannel(f.ctx, { propertyId: f.property.id, sourceKey: "AIRBNB", displayName: "Rotated calendar", status: "ACTIVE", syncMode: "ICAL", importEnabled: true, exportEnabled: false, syncEndpointUrl: "https://www.airbnb.com/calendar/ical/rotated.ics?private=do-not-log" }, f.deps);
    const rotated = await withTenant(prisma, f.organization.id, tx => tx.reservationFeed.findUniqueOrThrow({ where: { id: feed.id } }));
    expect(rotated.lastSuccessAt).toBeNull(); expect(rotated.etag).toBeNull(); expect(rotated.lastModified).toBeNull();
    status = 200; expect(await sync()).toMatchObject({ imported: 0, modified: 0 }); expect(seenConditionals.at(-1)).toEqual({ etag: null, lastModified: null });
    status = 200; content = f.ical([f.event.replace("20290414", "20290416")]);
    expect(await sync()).toMatchObject({ modified: 1 });
    const modified = await withTenant(prisma, f.organization.id, async tx => ({ reservation: await tx.reservation.findUniqueOrThrow({ where: { id: first.reservation.id } }), tasks: await tx.operationTask.findMany({ where: { reservationId: first.reservation.id }, orderBy: { dueDate: "asc" } }), revisions: await tx.reservationRevision.findMany({ where: { reservationId: first.reservation.id }, orderBy: { version: "asc" } }) }));
    expect(modified.reservation.version).toBe(2); expect(modified.tasks).toHaveLength(2); expect(modified.tasks[1].dueDate.toISOString().slice(0, 10)).toBe("2029-04-16"); expect(JSON.stringify(modified.revisions[0].after)).toContain("2029-04-14");
    content = f.ical([]); await sync(); await sync();
    const suspected = await withTenant(prisma, f.organization.id, async tx => ({ r: await tx.reservation.findUniqueOrThrow({ where: { id: first.reservation.id } }), issues: await tx.reservationException.findMany({ where: { kind: "MISSING_FEED_ENTRY", status: "OPEN" } }), missing: await tx.reservationFeedEntry.findMany({ orderBy: { externalKey: "asc" } }) }));
    expect(suspected.r.status).toBe("CONFIRMED"); expect(suspected.r.cancellationSuspectedAt).not.toBeNull(); expect(suspected.issues).toHaveLength(2);
    content = f.ical([f.event.replace("20290414", "20290416")]); await sync();
    expect((await withTenant(prisma, f.organization.id, tx => tx.reservation.findUniqueOrThrow({ where: { id: first.reservation.id } }))).cancellationSuspectedAt).toBeNull();
    content = f.ical([]); await sync(); await sync();
    const issue = await withTenant(prisma, f.organization.id, tx => tx.reservationException.findFirstOrThrow({ where: { reservationId: first.reservation.id, kind: "MISSING_FEED_ENTRY", status: "OPEN" } }));
    await reviewMissingFeedEntry(f.ctx, { exceptionId: issue.id, decision: "CANCEL", reason: "Host confirmed OTA cancellation" }, f.deps);
    const cancelled = await withTenant(prisma, f.organization.id, async tx => ({ r: await tx.reservation.findUniqueOrThrow({ where: { id: first.reservation.id } }), tasks: await tx.operationTask.findMany({ where: { reservationId: first.reservation.id } }), snapshots: await tx.reservationFinancialSnapshot.findMany({ where: { reservationId: first.reservation.id }, orderBy: { version: "asc" } }) }));
    expect(cancelled.r.status).toBe("CANCELLED"); expect(cancelled.tasks.every(t => t.state === "CANCELLED")).toBe(true); expect(cancelled.snapshots[0]).toEqual(first.snapshots[0]);
    await expect(withTenant(prisma, f.organization.id, tx => tx.reservationFinancialSnapshot.update({ where: { id: first.snapshots[0].id }, data: { amount: "5000" } }))).rejects.toThrow();
    await expect(withTenant(prisma, f.organization.id, tx => tx.reservationRevision.delete({ where: { id: modified.revisions[0].id } }))).rejects.toThrow();
  });

  it("F-RES sync failures and explicit cancellations never fabricate or delete reservations", async () => {
    const f = await reservationManagementFixture(), feed = await f.feed();
    const success: FeedTransport = () => Promise.resolve({ status: 200, content: f.ical([f.event]), etag: null, lastModified: null });
    await syncReservationFeed(f.ctx, feed.id, { ...f.deps, transport: success });
    for (const response of [{ status: 503, content: "private upstream diagnostic" }, { status: 200, content: "truncated calendar" }]) {
      expect(await syncReservationFeed(f.ctx, feed.id, { ...f.deps, transport: () => Promise.resolve({ ...response, etag: null, lastModified: null }) })).toMatchObject({ status: "FAILED", imported: 0 });
    }
    const failed = await withTenant(prisma, f.organization.id, async tx => ({ feed: await tx.reservationFeed.findUniqueOrThrow({ where: { id: feed.id } }), run: await tx.feedSyncRun.findMany(), r: await tx.reservation.findFirstOrThrow(), missing: await tx.reservationFeedEntry.findFirstOrThrow(), exceptions: await tx.reservationException.findMany() }));
    expect(failed.feed.consecutiveFailures).toBe(2); expect(failed.r.status).toBe("CONFIRMED"); expect(failed.missing.missingRuns).toBe(0); expect(JSON.stringify(failed.run)).not.toContain("private upstream diagnostic"); expect(JSON.stringify(failed.exceptions)).not.toContain("never-log");
    expect(await syncReservationFeed(f.ctx, feed.id, { ...f.deps, transport: () => Promise.resolve({ status: 200, content: f.ical([`${f.event}\r\nSTATUS:CANCELLED`]), etag: null, lastModified: null }) })).toMatchObject({ status: "SUCCESS", modified: 1 });
    expect((await withTenant(prisma, f.organization.id, tx => tx.reservation.findFirstOrThrow())).status).toBe("CANCELLED");
  });

  it("F-QA-03 rejects an ambiguous reservation file before writing bookings, blocks or a batch", async () => {
    const f = await reservationManagementFixture();
    const input = { propertyId: f.property.id, source: "AIRBNB", idempotencyKey: randomUUID() };
    const first = "external_id,check_in,check_out,status\nA,2029-04-10,2029-04-14,confirmed\nB,2029-04-15,2029-04-18,blocked\n";
    for (const last of ["C,2029-04-19,2029-04-21,not cancelled", "A,2029-04-10,2029-04-14,cancelled"]) {
      await expect(importReservationCsv(f.ctx, { ...input, csv: first + last }, f.deps)).rejects.toThrow(/csv_(unknown_status|conflicting_identity)/u);
      const where = { propertyId: f.property.id };
      expect(await withTenant(prisma, f.organization.id, async tx => [
        await tx.reservation.count({ where }), await tx.calendarBlock.count({ where }), await tx.reservationImportBatch.count({ where })
      ])).toEqual([0, 0, 0]);
    }
    const corrected = { ...input, csv: first + "C,2029-04-19,2029-04-21,pending" };
    expect(await importReservationCsv(f.ctx, corrected, f.deps)).toMatchObject({ imported: 3 });
    expect(await importReservationCsv(f.ctx, corrected, f.deps)).toMatchObject({ imported: 0, duplicates: 3 });
  });

  it("F-RES CSV normalization deduplicates source identities, retains batches, and isolates tenants and property scopes", async () => {
    const f = await reservationManagementFixture();
    const csv = "Confirmation code,Start date,End date,Guest,Guest email,Currency,Gross earnings\nHM-CSV,2029-04-10,2029-04-14,CSV Guest,csv@example.test,MAD,5000.25";
    const input = { propertyId: f.property.id, source: "AIRBNB", csv, idempotencyKey: randomUUID() };
    expect(await importReservationCsv(f.ctx, input, f.deps)).toMatchObject({ imported: 1, modified: 0 });
    expect(await importReservationCsv(f.ctx, { ...input, idempotencyKey: randomUUID() }, f.deps)).toMatchObject({ imported: 0, duplicates: 1 });
    const changed = csv.replace("2029-04-14", "2029-04-16");
    expect(await importReservationCsv(f.ctx, { ...input, csv: changed, idempotencyKey: randomUUID() }, f.deps)).toMatchObject({ imported: 0, modified: 1 });
    const r = await withTenant(prisma, f.organization.id, tx => tx.reservation.findFirstOrThrow({ where: { externalId: "HM-CSV" } }));
    expect(await withTenant(prisma, f.organization.id, tx => tx.reservation.count())).toBe(1);
    await expect(importReservationCsv(f.ctx, { ...input, csv: "check_in,check_out\n2029-04-31,2029-05-01", idempotencyKey: randomUUID() }, f.deps)).rejects.toThrow();
    await expect(importReservationCsv(f.ctx, { ...input, csv: changed }, f.deps)).rejects.toThrow();
    const otherTenant = await prisma.organization.create({ data: { name: "Foreign reservation tenant" } }), foreign = await activeReservationActor(otherTenant.id, f.ctx.authContext.permissions as Set<string>);
    await expect(getReservationDetail(foreign, r.id, f.deps)).rejects.toThrow();
    await expect(importReservationCsv(foreign, input, f.deps)).rejects.toThrow();
    const wrongScope = { ...f.ctx, authContext: { ...f.ctx.authContext, scopes: [{ organizationId: f.organization.id, scopeType: "property" as const, scopeId: f.otherProperty.id }] } };
    await expect(getReservationDetail(wrongScope, r.id, f.deps)).rejects.toThrow();
    expect((await getReservationWorkspace(wrongScope, { start: "2029-04-01", end: "2029-05-01" }, f.deps)).reservations).toEqual([]);
    await expect(importReservationCsv(wrongScope, { ...input, idempotencyKey: randomUUID() }, f.deps)).rejects.toThrow();
    const noMoney = { ...f.ctx, authContext: { ...f.ctx.authContext, permissions: new Set(["reservation:view", "reservation:create", "reservation:edit", "task:create", "guest:create", "guest:edit"]) } };
    const redacted = await getReservationDetail(noMoney, r.id, f.deps);
    expect(JSON.stringify(redacted)).not.toContain("5000.25"); expect(redacted.reservation.guestName).toBe("••••••"); expect(redacted.reservation.guestEmail).toBeUndefined();
    await expect(importReservationCsv(noMoney, { ...input, csv: csv.replace("HM-CSV", "HM-OTHER"), idempotencyKey: randomUUID() }, f.deps)).rejects.toThrow();
    await expect(withTenant(prisma, otherTenant.id, tx => tx.reservationFinancialSnapshot.create({ data: { organizationId: otherTenant.id, reservationId: r.id, version: 99, rules: {} } }))).rejects.toThrow();
  });

  it("F-RES concurrent overlap detection, immutable confirmation rules, price revisions, turnovers and lifecycle task generation", async () => {
    const f = await reservationManagementFixture();
    const [a, b] = await Promise.all([f.manual({ quote: { amount: "8000.00", currency: "MAD" } }), f.manual({ guestName: "Other Guest", guestEmail: "other@example.test", checkIn: "2029-04-12", checkOut: "2029-04-15" })]);
    const query = { start: "2029-04-01", end: "2029-05-01" };
    expect((await getReservationWorkspace(f.ctx, query, f.deps)).exceptions.some(e => e.kind === "DOUBLE_BOOKING")).toBe(true);
    const original = await withTenant(prisma, f.organization.id, tx => tx.reservationFinancialSnapshot.findFirstOrThrow({ where: { reservationId: a.reservation.id } }));
    await withTenant(prisma, f.organization.id, tx => tx.configRule.create({ data: { organizationId: f.organization.id, key: "finance.commission", scopeType: "organization", value: { rate_bps: 3000, basis: "GROSS_ACCOMMODATION", accrual_event: "ON_CHECKOUT" }, effectiveFrom: new Date(), version: 2, reason: "Future commission change" } }));
    const amended = await changeReservation(f.ctx, { reservationId: a.reservation.id, expectedVersion: 1, operation: "MODIFY", quote: { amount: "9000.01", currency: "MAD" }, reason: "Guest adds accommodation", idempotencyKey: randomUUID() }, f.deps);
    const snapshots = await withTenant(prisma, f.organization.id, tx => tx.reservationFinancialSnapshot.findMany({ where: { reservationId: a.reservation.id }, orderBy: { version: "asc" } }));
    expect(snapshots[0]).toEqual(original); expect(snapshots[1].amount?.toString()).toBe("9000.01"); expect(snapshots[1].rules).toEqual(original.rules);
    expect((await withTenant(prisma, f.organization.id, tx => tx.commissionSnapshot.findFirstOrThrow({ where: { reservationId: a.reservation.id } }))).commissionRateBps).toBe(2000);
    await expect(changeReservation(f.ctx, { reservationId: a.reservation.id, expectedVersion: 1, operation: "TRANSITION", status: "CANCELLED", reason: "Stale browser should not write", idempotencyKey: randomUUID() }, f.deps)).rejects.toThrow();
    await changeReservation(f.ctx, { reservationId: b.reservation.id, expectedVersion: 1, operation: "TRANSITION", status: "CANCELLED", reason: "Guest cancels duplicate dates", idempotencyKey: randomUUID() }, f.deps);
    expect((await getReservationWorkspace(f.ctx, query, f.deps)).exceptions.some(e => e.kind === "DOUBLE_BOOKING")).toBe(false);
    const repeat = await f.manual({ checkIn: "2029-04-14", checkOut: "2029-04-18" });
    expect((await getReservationWorkspace(f.ctx, query, f.deps)).turnovers).toContainEqual(expect.objectContaining({ departureId: a.reservation.id, arrivalId: repeat.reservation.id }));
    expect((await getReservationDetail(f.ctx, a.reservation.id, f.deps)).stays).toHaveLength(2);
    const draft = await importReservationCsv(f.ctx, { propertyId: f.property.id, source: "BOOKING", idempotencyKey: randomUUID(), csv: "external_id,check_in,check_out,status\nDRAFT,2029-05-10,2029-05-15,imported" }, f.deps);
    expect(draft.imported).toBe(1);
    const pending = await withTenant(prisma, f.organization.id, tx => tx.reservation.findFirstOrThrow({ where: { externalId: "DRAFT" } }));
    expect(pending.status).toBe("IMPORTED"); expect(await withTenant(prisma, f.organization.id, tx => tx.operationTask.count({ where: { reservationId: pending.id } }))).toBe(0);
    await changeReservation(f.ctx, { reservationId: pending.id, expectedVersion: 1, operation: "TRANSITION", status: "CONFIRMED", reason: "Booking verified with channel", idempotencyKey: randomUUID() }, f.deps);
    expect(await withTenant(prisma, f.organization.id, tx => tx.operationTask.count({ where: { reservationId: pending.id } }))).toBe(2);
    await expect(changeReservation(f.ctx, { reservationId: a.reservation.id, expectedVersion: amended.version, operation: "TRANSITION", status: "CLOSED", reason: "Cannot skip stay workflow", idempotencyKey: randomUUID() }, f.deps)).rejects.toThrow();
  });

  it("F-RES owner and maintenance blocks participate in conflicts without auto-resolving reservations", async () => {
    const f = await reservationManagementFixture(); const stay = await f.manual();
    const block = await createCalendarBlock(f.ctx, { propertyId: f.property.id, kind: "MAINTENANCE", checkIn: "2029-04-11", checkOut: "2029-04-12", reason: "Planned pool repair", idempotencyKey: randomUUID() }, f.deps);
    expect((await getReservationWorkspace(f.ctx, { start: "2029-04-01", end: "2029-05-01" }, f.deps)).exceptions.some(e => e.kind === "BLOCK_OVERLAP")).toBe(true);
    expect((await getReservationDetail(f.ctx, stay.reservation.id, f.deps)).reservation.status).toBe("CONFIRMED");
    await releaseCalendarBlock(f.ctx, { blockId: block.id, reason: "Repair moved outside the stay" }, f.deps);
    expect((await getReservationWorkspace(f.ctx, { start: "2029-04-01", end: "2029-05-01" }, f.deps)).exceptions.some(e => e.kind === "BLOCK_OVERLAP")).toBe(false);
    const csv = "external_id,check_in,check_out,status\nOTA-BLOCK,2029-04-20,2029-04-22,blocked";
    const imported = { propertyId: f.property.id, source: "VRBO", csv, idempotencyKey: randomUUID() };
    expect(await importReservationCsv(f.ctx, imported, f.deps)).toMatchObject({ imported: 1 });
    expect(await importReservationCsv(f.ctx, { ...imported, csv: csv.replace("2029-04-22", "2029-04-24"), idempotencyKey: randomUUID() }, f.deps)).toMatchObject({ imported: 0, modified: 1 });
    expect(await importReservationCsv(f.ctx, { ...imported, csv: csv.replace("blocked", "blocked cancelled"), idempotencyKey: randomUUID() }, f.deps)).toMatchObject({ imported: 0, modified: 1 });
    expect(await withTenant(prisma, f.organization.id, tx => tx.calendarBlock.count({ where: { externalId: "OTA-BLOCK" } }))).toBe(1);
  });

  it("F-RES financial snapshot resolution honors owner, agreement and booking-source rules at confirmation", async () => {
    const f = await reservationManagementFixture(); await f.feed();
    await withTenant(prisma, f.organization.id, async tx => {
      const agreement = await tx.managementAgreement.create({ data: { organizationId: f.organization.id, propertyId: f.property.id, reference: "AGR-RES", status: "ACTIVE", effectiveFrom: new Date("2020-01-01") } });
      const channel = await tx.bookingChannel.findFirstOrThrow({ where: { propertyId: f.property.id, sourceKey: "AIRBNB" } });
      for (const [scopeType, scopeId, rate] of [["owner", f.owner.id, 2500], ["agreement", agreement.id, 3000], ["booking_source_property", channel.id, 4500]] as const) await tx.configRule.create({ data: { organizationId: f.organization.id, key: "finance.commission", scopeType, scopeId, value: { rate_bps: rate, basis: "GROSS_ACCOMMODATION", accrual_event: "ON_CHECKOUT" }, effectiveFrom: new Date("2020-01-01"), version: 1, reason: "Reservation financial specificity" } });
    });
    const ota = await f.manual({ source: "AIRBNB", externalId: "HM-SPECIFIC", quote: { amount: "10000.00", currency: "MAD" } });
    const direct = await f.manual({ checkIn: "2029-05-10", checkOut: "2029-05-14" });
    const rates = await withTenant(prisma, f.organization.id, tx => tx.commissionSnapshot.findMany({ where: { reservationId: { in: [ota.reservation.id, direct.reservation.id] } } }));
    expect(rates.find(row => row.reservationId === ota.reservation.id)?.commissionRateBps).toBe(4500);
    expect(rates.find(row => row.reservationId === direct.reservation.id)?.commissionRateBps).toBe(3000);
    expect(JSON.stringify((await getReservationDetail(f.ctx, ota.reservation.id, f.deps)).reservation.financialSnapshots)).toContain("booking_source_property");
  });

  it("F-RES cancellation and refund append compensating postings without rewriting financial history", async () => {
    const f = await reservationManagementFixture(), created = await f.manual({ quote: { amount: "8000.00", currency: "MAD" } });
    const bank = await withTenant(prisma, f.organization.id, tx => tx.ledgerAccount.create({ data: { organizationId: f.organization.id, code: "RESERVATION_BANK", name: "Reservation refund bank", accountType: "ASSET_LOCATION", normalSide: "DEBIT" } }));
    const posted = await recordReservationAccommodationRevenue(f.ctx, { reservationId: created.reservation.id, receivedAccountId: bank.id, amount: "8000.00", currency: "MAD", idempotencyKey: randomUUID() }, f.deps);
    const originalPostings = await withTenant(prisma, f.organization.id, tx => tx.posting.findMany({ where: { transactionId: { in: [posted.revenueTransactionId, posted.commissionTransactionId!] } }, orderBy: { id: "asc" } }));
    await changeReservation(f.ctx, { reservationId: created.reservation.id, operation: "TRANSITION", status: "CANCELLED", expectedVersion: 1, reason: "Guest cancels paid booking", idempotencyKey: randomUUID() }, f.deps);
    const key = randomUUID();
    const refund = { reservationId: created.reservation.id, operation: "REFUND", expectedVersion: 2, reason: "Full accommodation refund approved", idempotencyKey: key };
    await changeReservation(f.ctx, refund, f.deps); await changeReservation(f.ctx, { ...refund, idempotencyKey: refund.idempotencyKey.toUpperCase() }, f.deps);
    await expect(changeReservation(f.ctx, { ...refund, reason: "Changed financial refund intent" }, f.deps)).rejects.toBeInstanceOf(ReservationConflictError);
    const current = await withTenant(prisma, f.organization.id, async tx => ({ original: await tx.posting.findMany({ where: { transactionId: { in: [posted.revenueTransactionId, posted.commissionTransactionId!] } }, orderBy: { id: "asc" } }), reversals: await tx.financialTransaction.findMany({ where: { reversesTransactionId: { in: [posted.revenueTransactionId, posted.commissionTransactionId!] } }, include: { postings: true } }), revision: await tx.reservation.findUniqueOrThrow({ where: { id: created.reservation.id } }) }));
    expect(current.original).toEqual(originalPostings); expect(current.reversals).toHaveLength(2); expect(current.revision.version).toBe(3);
    const sums = new Map<string, Decimal>();
    for (const posting of [...originalPostings, ...current.reversals.flatMap(row => row.postings)]) sums.set(posting.ledgerAccountId, (sums.get(posting.ledgerAccountId) ?? new Decimal(0)).add(new Decimal(posting.amount).mul(posting.side === "DEBIT" ? 1 : -1)));
    expect([...sums.values()].every(amount => amount.eq(0))).toBe(true);
  });

  it("F-RES OTA refunds reverse expected payout, fees, receipt and variance with scoped reconciliation permission", async () => {
    const f = await reservationManagementFixture(), sourceId = `OTA-REFUND-${randomUUID()}`;
    const created = await f.manual({ source: "AIRBNB", externalId: sourceId, quote: { amount: "5500.00", currency: "MAD" } });
    const bank = await withTenant(prisma, f.organization.id, tx => tx.ledgerAccount.create({ data: { organizationId: f.organization.id, code: "OTA_REFUND_BANK", name: "OTA refund acceptance bank", accountType: "ASSET_LOCATION", normalSide: "DEBIT" } }));
    await importAirbnbSettlementCsv(f.ctx, { receivedAccountId: bank.id, idempotencyKey: randomUUID(), csv: `source_reservation_id,source_payout_id,source_transaction_id,currency,gross_amount,platform_fee,expected_payout,actual_receipt,reason,action\n${sourceId},PO-REFUND,TX-REFUND,MAD,5500.00,300.00,5200.00,5150.00,Bank fee,Review payout` }, f.deps);
    const original = await withTenant(prisma, f.organization.id, tx => tx.financialTransaction.findMany({ include: { postings: { orderBy: { id: "asc" } } }, orderBy: { id: "asc" } }));
    expect(original).toHaveLength(2);
    await changeReservation(f.ctx, { reservationId: created.reservation.id, operation: "TRANSITION", status: "CANCELLED", expectedVersion: 1, reason: "Cancelled OTA stay", idempotencyKey: randomUUID() }, f.deps);
    const refund = { reservationId: created.reservation.id, operation: "REFUND", expectedVersion: 2, reason: "Full OTA settlement refund recorded", idempotencyKey: randomUUID() };
    const denied = { ...f.ctx, authContext: { ...f.ctx.authContext, permissions: new Set([...f.ctx.authContext.permissions].filter(key => key !== "financial_transaction:reconcile")) } };
    await expect(changeReservation(denied, refund, f.deps)).rejects.toThrow();
    await changeReservation(f.ctx, refund, f.deps); await changeReservation(f.ctx, refund, f.deps);
    const transactions = await withTenant(prisma, f.organization.id, tx => tx.financialTransaction.findMany({ include: { postings: { orderBy: { id: "asc" } } }, orderBy: { id: "asc" } }));
    expect(transactions.filter(row => !row.reversesTransactionId)).toEqual(original); expect(transactions.filter(row => row.reversesTransactionId)).toHaveLength(2);
    const sums = new Map<string, Decimal>();
    for (const posting of transactions.flatMap(row => row.postings)) sums.set(`${posting.ledgerAccountId}:${posting.currency}`, (sums.get(`${posting.ledgerAccountId}:${posting.currency}`) ?? new Decimal(0)).add(posting.amount.mul(posting.side === "DEBIT" ? 1 : -1)));
    expect([...sums.values()].every(amount => amount.eq(0))).toBe(true);
  });

  it("F-RES no-show, early checkout and explicit guest merging preserve performed work and repeat-guest history", async () => {
    const f = await reservationManagementFixture(), stay = await f.manual({ checkIn: "2026-10-10", checkOut: "2026-10-30" });
    for (const [index, state] of ["GUEST_PREPARATION", "CHECKED_IN", "STAYING"].entries()) await changeReservation(f.ctx, { reservationId: stay.reservation.id, operation: "TRANSITION", status: state, expectedVersion: index + 1, reason: "Recorded actual stay lifecycle", idempotencyKey: randomUUID() }, f.deps);
    const task = await withTenant(prisma, f.organization.id, async tx => {
      const arrival = await tx.operationTask.findFirstOrThrow({ where: { reservationId: stay.reservation.id, type: "ARRIVAL_PREPARATION" } });
      return tx.operationTask.update({ where: { id: arrival.id }, data: { state: "COMPLETED", completedAt: new Date(), completedByUserAccountId: f.ctx.actorId, completedByPersonId: f.ctx.personId } });
    });
    await changeReservation(f.ctx, { reservationId: stay.reservation.id, operation: "EARLY_CHECKOUT", checkOut: "2026-10-18", expectedVersion: 4, reason: "Guest leaves earlier than planned", idempotencyKey: randomUUID() }, f.deps);
    const after = await withTenant(prisma, f.organization.id, async tx => ({ arrival: await tx.operationTask.findUniqueOrThrow({ where: { id: task.id } }), checkout: await tx.operationTask.findFirstOrThrow({ where: { reservationId: stay.reservation.id, type: "CHECKOUT_CLEANING" } }) }));
    expect(after.arrival).toEqual(task); expect(after.checkout.dueDate.toISOString().slice(0, 10)).toBe("2026-10-18");
    const noShow = await f.manual({ guestName: "Duplicate Guest", guestEmail: "duplicate@example.test", checkIn: "2029-06-10", checkOut: "2029-06-14" });
    await changeReservation(f.ctx, { reservationId: noShow.reservation.id, operation: "TRANSITION", status: "NO_SHOW", expectedVersion: 1, reason: "Guest did not arrive", idempotencyKey: randomUUID() }, f.deps);
    expect((await withTenant(prisma, f.organization.id, tx => tx.operationTask.findMany({ where: { reservationId: noShow.reservation.id } }))).every(row => row.state === "CANCELLED")).toBe(true);
    const [from, to] = await Promise.all([getReservationDetail(f.ctx, noShow.reservation.id, f.deps), getReservationDetail(f.ctx, stay.reservation.id, f.deps)]);
    const scoped = { ...f.ctx, authContext: { ...f.ctx.authContext, scopes: [{ organizationId: f.organization.id, scopeType: "property" as const, scopeId: f.property.id }] } };
    const merge = { fromId: from.reservation.guestId, toId: to.reservation.guestId, reason: "Verified the same guest using contact records" };
    await expect(mergeReservationGuests(scoped, merge, f.deps)).rejects.toThrow();
    await mergeReservationGuests(f.ctx, merge, f.deps);
    expect((await getReservationDetail(f.ctx, stay.reservation.id, f.deps)).stays).toHaveLength(2);
    expect((await withTenant(prisma, f.organization.id, tx => tx.guestRecord.findUniqueOrThrow({ where: { id: String(merge.fromId) } }))).mergedIntoId).toBe(merge.toId);
    expect(await withTenant(prisma, f.organization.id, tx => tx.auditLog.count({ where: { action: "guest.merged" } }))).toBe(1);
  });

  it("F-RES-02 drains 500 due feeds across checkpoints without admitting later, foreign or already claimed work", async () => {
    const f = await reservationManagementFixture(), control = await reservationManagementFixture();
    const sample = await f.feed(), foreign = await control.feed(), now = new Date();
    const organizationId = f.organization.id;
    const channels = Array.from({ length: 500 }, (_, index) => ({ id: randomUUID(), sourceKey: `TEST_${index}` }));
    await withTenant(prisma, organizationId, async tx => {
      const { channel: original } = await tx.reservationFeed.findUniqueOrThrow({ where: { id: sample.id }, include: { channel: true } });
      await tx.bookingChannel.createMany({ data: channels.map(channel => ({
        ...channel, organizationId, propertyId: f.property.id, displayName: "Calendar", syncMode: "ICAL", importEnabled: true,
        syncEndpointEncrypted: original.syncEndpointEncrypted, maskedSyncEndpoint: original.maskedSyncEndpoint
      })) });
      await tx.reservationFeed.createMany({ data: channels.map((channel, index) => ({
        organizationId, propertyId: f.property.id, source: "AIRBNB", name: "Calendar", bookingChannelId: channel.id,
        createdBy: f.ctx.actorId, idempotencyKey: randomUUID(), nextSyncAt: index === 499 ? new Date(now.getTime() + 1000) : now
      })) });
    });
    // Revoke the fixture's grants after connecting the feeds. Recheck before any fetch.
    await withTenant(prisma, organizationId, tx => tx.roleAssignment.updateMany({
      where: { organizationId, userAccountId: f.ctx.actorId }, data: { validTo: now }
    }));
    const transport = vi.fn(() => Promise.reject(new Error("unexpected fetch")));
    const page = () => scheduleReservationSyncs(organizationId, { ...f.deps, now: new Date(now.getTime() + 2000), dueThrough: now, transport });
    for (let index = 0; index < 5; index++) {
      expect(await page()).toEqual({ more: index < 4, attempted: 100, failed: 100 });
    }
    expect(await page()).toEqual({ more: false, attempted: 0, failed: 0 });
    await withTenant(prisma, organizationId, async tx => {
      expect(await tx.feedSyncRun.count({ where: { organizationId, status: "FAILED" } })).toBe(500);
      expect(await tx.auditLog.count({ where: { organizationId, action: "reservation.feed.failed" } })).toBe(500);
      expect(await tx.reservationFeed.count({ where: { organizationId, consecutiveFailures: 1, leaseToken: null } })).toBe(500);
    });
    expect(await withTenant(prisma, control.organization.id, tx => tx.feedSyncRun.count({ where: { feedId: foreign.id } }))).toBe(0);
    expect(transport).not.toHaveBeenCalled();
  });

  it("F-QA-01 applies one reviewed feed occurrence to the original stay and rejects cross-scope, altered and replayed work", async () => {
    const f = await reservationManagementFixture(true);
    const organizationId = f.organization.id, propertyId = f.property.id;
    const original = await f.manual({ source: "AIRBNB", externalId: "stable-ota" });
    const other = await f.manual({ checkIn: "2029-04-15", checkOut: "2029-04-19" });
    const content = f.ical(["UID:stable-ota\r\nDTSTART;TZID=Africa/Casablanca:20290411T001000\r\nDTEND;TZID=Africa/Casablanca:20290416T103000\r\nSUMMARY:Reserved"]);
    const digest = (value: string) => createHash("sha256").update(value).digest("hex");
    const connect = async () => {
      const feed = await f.feed();
      const connection = await withTenant(prisma, organizationId, tx => tx.auditLog.findFirstOrThrow({
        where: { resourceId: feed.id, action: "reservation.feed.connected" }, orderBy: [{ createdAt: "desc" }, { id: "desc" }]
      }));
      return { organizationId, propertyId, reservationId: original.reservation.id, reservationVersion: 1,
        connectionAuditId: connection.id, feedId: feed.id, deploymentId: "dpl_reviewed",
        releaseAt: new Date(connection.createdAt.getTime() - 60_000),
        endpointSha256: digest("https://www.airbnb.com/calendar/ical/acceptance.ics?private=never-log"),
        contentSha256: digest(content) };
    };
    const input = await connect();
    const transport = vi.fn(() => Promise.resolve({ status: 200, content, etag: null, lastModified: null }));
    const run = (ref: typeof input) => syncPreviewFeedOccurrence(ref, { ...f.deps, transport });
    for (const invalid of [
      { organizationId: randomUUID() }, { propertyId: f.otherProperty.id }, { reservationId: other.reservation.id },
      { reservationVersion: 2 }, { feedId: randomUUID() }, { connectionAuditId: randomUUID() },
      { releaseAt: new Date(Date.now() + 60_000) }, { endpointSha256: digest("other") }
    ]) await expect(run({ ...input, ...invalid })).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
    await expect(run({ ...input, contentSha256: digest("different") })).resolves.toMatchObject({ status: "FAILED" });
    await expect(run(input)).resolves.toMatchObject({ status: "BUSY" });
    expect(transport).toHaveBeenCalledTimes(1);
    const wrong = await connect();
    const different = content.replace("stable-ota", "different-stay");
    await expect(syncPreviewFeedOccurrence({ ...wrong, contentSha256: digest(different) }, {
      ...f.deps, transport: () => Promise.resolve({ status: 200, content: different, etag: null, lastModified: null })
    })).resolves.toMatchObject({ status: "FAILED" });
    const ref = await connect();
    const concurrent = await Promise.all([run(ref), run(ref)]);
    expect(concurrent.map(x => x.status).sort()).toEqual(["BUSY", "SUCCESS"]);
    expect(concurrent.find(x => x.status === "SUCCESS")).toMatchObject({ imported: 0, modified: 1, suspected: 0 });
    await expect(run(ref)).resolves.toMatchObject({ status: "BUSY" });
    expect(transport).toHaveBeenCalledTimes(2);
    await withTenant(prisma, organizationId, async tx => {
      const reservationId = ref.reservationId;
      expect(await tx.reservation.count()).toBe(2);
      expect(await tx.reservationFeedEntry.findMany({ where: { feedId: ref.feedId } })).toMatchObject([{ reservationId }]);
      const stored = await tx.reservation.findUniqueOrThrow({ where: { id: reservationId } });
      expect(stored.version).toBe(2);
      const tasks = await tx.operationTask.findMany({ where: { reservationId }, orderBy: { dueDate: "asc" } });
      expect(tasks.map(t => t.dueDate.toISOString().slice(0, 10))).toEqual(["2029-04-11", "2029-04-16"]);
      expect(await tx.reservationConflict.count({ where: { propertyId, status: "OPEN" } })).toBe(1);
      const audits = await tx.auditLog.findMany({ where: { resourceId: ref.feedId, requestId: "scheduled-feed:" + ref.connectionAuditId },
        orderBy: [{ occurredAt: "asc" }, { id: "asc" }] });
      expect(audits.map(a => a.action)).toEqual(["reservation.feed.occurrence_claimed", "reservation.feed.synced"]);
      expect(audits[0].after).toMatchObject({ reservationId, connectionAuditId: ref.connectionAuditId, deploymentId: ref.deploymentId });
      expect(audits.every(a => a.actorId === f.ctx.actorId && a.propertyScopeId === propertyId && a.reason?.trim())).toBe(true);
      expect(JSON.stringify(audits)).not.toContain("never-log");
    });
    const stale = await connect();
    const fresh = await connect();
    await expect(run({ ...stale, reservationVersion: 2 })).rejects.toThrow();
    await withTenant(prisma, organizationId, tx => tx.roleAssignment.updateMany({
      where: { organizationId, userAccountId: f.ctx.actorId }, data: { validTo: new Date() }
    }));
    await expect(run({ ...fresh, reservationVersion: 2 })).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("F-RES scheduled synchronization reuses canonical feeds, enforces current permissions and reports revocation", async () => {
    const f = await reservationManagementFixture(), feed = await f.feed();
    await withTenant(prisma, f.organization.id, async tx => {
      const role = await tx.role.create({ data: { organizationId: f.organization.id, key: "reservation-sync-operator", name: "Reservation sync operator" } });
      for (const key of f.ctx.authContext.permissions) {
        const [resource, action] = key.split(":"); const permission = await tx.permission.upsert({ where: { organizationId_key: { organizationId: f.organization.id, key } }, update: {}, create: { organizationId: f.organization.id, resource, action, key } });
        await tx.rolePermission.create({ data: { organizationId: f.organization.id, roleId: role.id, permissionId: permission.id } });
      }
      await tx.roleAssignment.create({ data: { organizationId: f.organization.id, roleId: role.id, personId: f.ctx.personId, userAccountId: f.ctx.actorId, scopeType: "property", scopeId: f.property.id } });
    });
    const now = new Date();
    const scheduled = await scheduleReservationSyncs(f.organization.id, { ...f.deps, now, transport: () => Promise.resolve({ status: 200, content: f.ical([f.event]), etag: null, lastModified: null }) });
    expect(scheduled).toMatchObject({ attempted: 1, failed: 0 });
    const staleTransport = vi.fn(() => Promise.reject(new Error("stale claim must not fetch")));
    await expect(syncReservationFeed(f.ctx, feed.id, { ...f.deps, now, dueThrough: now, transport: staleTransport })).resolves.toMatchObject({ status: "BUSY" });
    expect(staleTransport).not.toHaveBeenCalled();
    expect(await withTenant(prisma, f.organization.id, tx => tx.reservation.count())).toBe(1);
    expect((await withTenant(prisma, f.organization.id, tx => tx.bookingChannel.findFirstOrThrow({ where: { propertyId: f.property.id } }))).syncEndpointEncrypted).not.toContain("never-log");
    await withTenant(prisma, f.organization.id, tx => tx.roleAssignment.updateMany({ where: { userAccountId: f.ctx.actorId }, data: { validTo: new Date() } }));
    await scheduleReservationSyncs(f.organization.id, { ...f.deps, now: new Date(now.getTime() + 16 * 60000), transport: () => Promise.reject(new Error("revoked scheduled actor must not fetch")) });
    const denied = await withTenant(prisma, f.organization.id, tx => tx.reservationFeed.findUniqueOrThrow({ where: { id: feed.id } }));
    expect(denied.lastError).toBe("feed_scheduling_not_authorized");
    expect(await withTenant(prisma, f.organization.id, tx => tx.reservationException.count({ where: { kind: "FEED_SYNC_FAILED", status: "OPEN" } }))).toBe(1);
  });

  it("F-RES calendar counts, blocks and exceptions honor status and reservation scopes across 500 properties without N+1 queries", async () => {
    const f = await reservationManagementFixture(), first = await f.manual(), second = await f.manual({ checkIn: "2029-04-20", checkOut: "2029-04-24" });
    await changeReservation(f.ctx, { reservationId: second.reservation.id, expectedVersion: 1, operation: "TRANSITION", status: "CANCELLED", reason: "Cancellation for scoped calendar", idempotencyKey: randomUUID() }, f.deps);
    await createCalendarBlock(f.ctx, { propertyId: f.property.id, kind: "OWNER", checkIn: "2029-04-11", checkOut: "2029-04-12", reason: "Owner use", idempotencyKey: randomUUID() }, f.deps);
    const query = { start: "2029-04-01", end: "2029-05-01" };
    const conditional = { ...f.ctx, authContext: { ...f.ctx.authContext, assignments: [{ scope: { organizationId: f.organization.id }, permissions: new Set(["reservation:view"]), conditions: { statuses: ["CANCELLED"] } }] } };
    const limited = await getReservationWorkspace(conditional, query, f.deps);
    expect(limited.total).toBe(1); expect(limited.reservations.map(row => row.id)).toEqual([second.reservation.id]);
    const scoped = { ...f.ctx, authContext: { ...f.ctx.authContext, scopes: [{ organizationId: f.organization.id, scopeType: "reservation" as const, scopeId: first.reservation.id }] } };
    const single = await getReservationWorkspace(scoped, query, f.deps);
    expect(single.total).toBe(1); expect(single.reservations[0].id).toBe(first.reservation.id); expect(single.blocks).toEqual([]); expect(single.feeds).toEqual([]);
    const measured = new PrismaClient({ datasources: { db: { url: notificationTestDatabaseUrl } }, log: [{ emit: "event", level: "query" }] });
    let queries = 0; measured.$on("query", () => { queries++; });
    try {
      await getReservationWorkspace(f.ctx, query, { ...f.deps, db: measured }); const baseline = queries;
      const extra = Array.from({ length: 500 }, (_, index) => ({ id: randomUUID(), organizationId: f.organization.id, name: `Portfolio ${index}`, addressLine1: "Test portfolio", city: "Marrakech", propertyType: "Villa", bedrooms: 2, bathrooms: 2, maxGuests: 4, amenities: [], photoUrls: [] }));
      await withTenant(prisma, f.organization.id, async tx => {
        await tx.property.createMany({ data: extra });
        const channels = [f.otherProperty.id, ...extra.map(property => property.id)].map(propertyId => ({ id: randomUUID(), organizationId: f.organization.id, propertyId, sourceKey: "VRBO", displayName: "Portfolio feed", syncMode: "ICAL" }));
        await tx.bookingChannel.createMany({ data: channels });
        await tx.reservationFeed.createMany({ data: channels.map(channel => ({ organizationId: f.organization.id, propertyId: channel.propertyId, bookingChannelId: channel.id, source: "VRBO", name: "Portfolio feed", enabled: false, idempotencyKey: randomUUID() })) });
        await tx.calendarBlock.createMany({ data: extra.map(property => ({ organizationId: f.organization.id, propertyId: property.id, kind: "OWNER", source: "MANUAL", checkIn: new Date("2029-04-20"), checkOut: new Date("2029-04-22"), idempotencyKey: randomUUID() })) });
      });
      queries = 0;
      const portfolio = await getReservationWorkspace(f.ctx, query, { ...f.deps, db: measured });
      expect(portfolio.properties).toHaveLength(502); expect(portfolio.total).toBe(2); expect(queries).toBeLessThanOrEqual(baseline + 1); expect(queries).toBeLessThan(25);
      expect(portfolio.blockTotal).toBe(501); expect(portfolio.blocks).toHaveLength(50); expect(portfolio.feedTotal).toBe(501); expect(portfolio.feeds).toHaveLength(50);
      const last = await getReservationWorkspace(f.ctx, { ...query, page: 11, feedPage: 11 }, f.deps);
      expect(last.blocks).toHaveLength(1); expect(last.feeds).toHaveLength(1); expect(last.reservations).toEqual([]);
    } finally { await measured.$disconnect(); }
  });

  it.each([true, false])("F-RES revenue preserves the confirmed owner after ownership changes (initial commission configured: %s)", async configured => {
    const f = await reservationManagementFixture();
    if (!configured) await withTenant(prisma, f.organization.id, tx => tx.configRule.create({ data: { organizationId: f.organization.id, key: "finance.commission", scopeType: "organization", lifecycle: "RETIRED", value: { rate_bps: 2000, basis: "GROSS_ACCOMMODATION", accrual_event: "ON_CHECKOUT" }, effectiveFrom: new Date("2020-01-01"), version: 2, reason: "Missing configuration at confirmation" } }));
    const stay = await f.manual({ quote: { amount: "8000.00", currency: "MAD" } });
    const original = await withTenant(prisma, f.organization.id, tx => tx.reservationFinancialSnapshot.findFirstOrThrow({ where: { reservationId: stay.reservation.id } }));
    if (!configured) await withTenant(prisma, f.organization.id, tx => tx.configRule.create({ data: { organizationId: f.organization.id, key: "finance.commission", scopeType: "organization", lifecycle: "ACTIVE", value: { rate_bps: 2000, basis: "GROSS_ACCOMMODATION", accrual_event: "ON_CHECKOUT" }, effectiveFrom: new Date("2020-01-01"), version: 3, reason: "Explicit audited historical financial configuration correction" } }));
    const bank = await withTenant(prisma, f.organization.id, async tx => {
      const next = await tx.owner.create({ data: { organizationId: f.organization.id, displayName: "Subsequent owner" } });
      await tx.propertyOwner.updateMany({ where: { organizationId: f.organization.id, propertyId: f.property.id }, data: { archivedAt: new Date() } });
      await tx.propertyOwner.create({ data: { organizationId: f.organization.id, propertyId: f.property.id, ownerId: next.id, shareBps: 10000, isPrimary: true } });
      return tx.ledgerAccount.create({ data: { organizationId: f.organization.id, code: "FROZEN_OWNER_BANK", name: "Frozen owner receipt", accountType: "ASSET_LOCATION", normalSide: "DEBIT" } });
    });
    const receipt = await recordReservationAccommodationRevenue(f.ctx, { reservationId: stay.reservation.id, receivedAccountId: bank.id, amount: "8000.00", currency: "MAD", idempotencyKey: randomUUID() }, f.deps);
    const postings = await withTenant(prisma, f.organization.id, tx => tx.posting.findMany({ where: { transactionId: receipt.revenueTransactionId } }));
    expect(postings.filter(row => row.dimensions && typeof row.dimensions === "object" && !Array.isArray(row.dimensions) && row.dimensions.owner_id).every(row => JSON.stringify(row.dimensions).includes(f.owner.id))).toBe(true);
    expect(postings.some(row => JSON.stringify(row.dimensions).includes(f.owner.id))).toBe(true);
    expect(await withTenant(prisma, f.organization.id, tx => tx.reservationFinancialSnapshot.findUniqueOrThrow({ where: { id: original.id } }))).toEqual(original);
  });
});
