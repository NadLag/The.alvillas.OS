import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { PrismaClient } from "@prisma/client";
import { writeAuditEvent } from "../src/platform/audit/audit-writer";
import { hashPassword } from "../src/platform/auth/password";
import { withTenant, type TenantTransactionRunner } from "../src/platform/db/tenant";
import { readEnv, type AppEnv } from "../src/platform/env/env";
import { bootstrapOrganizationId } from "../src/platform/identity/bootstrap";
import { ensureStandardIdentitySetup } from "../src/modules/identity/application/identity-service";
import { IdentityRepository } from "../src/modules/identity/infrastructure/identity-repository";
import { reservationTaskTemplatesConfigKey } from "../src/platform/config/rule-registry";

export { bootstrapOrganizationId };

type BootstrapEnv = Pick<AppEnv, "ADMIN_EMAIL" | "ADMIN_PASSWORD">;

type BootstrapOptions = {
  timeoutMs?: number;
};

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function bootstrapFirstAdmin(
  client: TenantTransactionRunner,
  env: BootstrapEnv,
  options: BootstrapOptions = {}
): Promise<void> {
  if (!env.ADMIN_EMAIL) {
    throw new Error("ADMIN_EMAIL is required for first-admin bootstrap");
  }

  if (!env.ADMIN_PASSWORD) {
    throw new Error("ADMIN_PASSWORD is required for first-admin bootstrap");
  }

  const email = normalizeEmail(env.ADMIN_EMAIL);
  const password = env.ADMIN_PASSWORD;

  await withTenant(client, bootstrapOrganizationId, async (tx) => {
    const identityRepository = new IdentityRepository(tx, bootstrapOrganizationId);
    await identityRepository.lockIdentityOperation("first-admin");
    // Prior grants still count after revocation. Account recovery and role
    // management own all later changes, including an administrator email change.
    if (await identityRepository.hasOrganizationAdminGrantHistory()) return;
    if (await identityRepository.findAccountIdByEmail(email)) return;

    const organization = await identityRepository.ensureBootstrapOrganization("ALVILLAS SARL", "MAD");
    const passwordHash = await hashPassword(password);
    const account = await identityRepository.createBootstrapAccount(email, passwordHash);

    await ensureStandardIdentitySetup(organization.id, {
      db: { $transaction: (callback) => callback(tx) }
    });

    const adminRole = await identityRepository.findRoleByKey("admin");
    if (!adminRole) throw new Error("Standard administrator role is required to bootstrap");

    const assignment = await identityRepository.assignRole({
      personId: account.personId,
      userAccountId: account.id,
      roleId: adminRole.id,
      scopeType: "organization",
      actorId: account.id
    });
    await writeAuditEvent(tx, {
      organizationId: organization.id,
      actorId: null,
      action: "authorization.role_assignment.create",
      resourceType: "role_assignment",
      resourceId: assignment.id,
      after: { userAccountId: account.id, roleId: adminRole.id, scopeType: "organization" },
      reason: "First administrator bootstrap",
      requestId: randomUUID(),
      occurredAt: new Date()
    });

    const syncPolicy = await tx.configRule.findFirst({ where: { organizationId: organization.id, key: "reservation.sync_policy" } });
    if (!syncPolicy) await tx.configRule.create({ data: { organizationId: organization.id, key: "reservation.sync_policy", scopeType: "organization", value: { interval_minutes: 15, missing_uid_runs: 2, stale_after_minutes: 60 }, effectiveFrom: new Date(), version: 1, reason: "Editable reservation sync defaults", createdBy: account.id } });

    const existingReservationTaskConfig = await tx.configRule.findFirst({
      where: {
        organizationId: organization.id,
        key: reservationTaskTemplatesConfigKey,
        scopeType: "organization",
        scopeId: null,
        archivedAt: null
      }
    });

    if (!existingReservationTaskConfig) {
      await tx.configRule.create({
        data: {
          organizationId: organization.id,
          key: reservationTaskTemplatesConfigKey,
          scopeType: "organization",
          scopeId: null,
          value: {
            tasks: [
              {
                key: "arrival",
                type: "ARRIVAL_PREPARATION",
                title: {
                  en: "Arrival preparation",
                  fr: "Preparation arrivee",
                  ar: "Arrival preparation"
                },
                due: "CHECK_IN",
                priority: "NORMAL",
                checklist: [
                  {
                    key: "bedrooms",
                    label: {
                      en: "Bedrooms ready",
                      fr: "Chambres pretes",
                      ar: "Bedrooms ready"
                    }
                  },
                  {
                    key: "bathrooms",
                    label: {
                      en: "Bathrooms ready",
                      fr: "Salles de bain pretes",
                      ar: "Bathrooms ready"
                    }
                  },
                  {
                    key: "supplies",
                    label: {
                      en: "Guest supplies placed",
                      fr: "Fournitures voyageurs en place",
                      ar: "Guest supplies placed"
                    }
                  }
                ]
              },
              {
                key: "checkout",
                type: "CHECKOUT_CLEANING",
                title: {
                  en: "Checkout cleaning",
                  fr: "Menage depart",
                  ar: "Checkout cleaning"
                },
                due: "CHECK_OUT",
                priority: "NORMAL",
                checklist: [
                  {
                    key: "linen",
                    label: {
                      en: "Linen collected",
                      fr: "Linge collecte",
                      ar: "Linen collected"
                    }
                  },
                  {
                    key: "cleaning",
                    label: {
                      en: "Cleaning completed",
                      fr: "Menage termine",
                      ar: "Cleaning completed"
                    }
                  },
                  {
                    key: "inspection",
                    label: {
                      en: "Damage check completed",
                      fr: "Controle dommages termine",
                      ar: "Damage check completed"
                    }
                  }
                ]
              }
            ]
          },
          effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
          version: 1,
          createdBy: account.id,
          reason: "Bootstrap standard reservation task templates"
        }
      });
    }
  }, { timeout: options.timeoutMs ?? 120000, isolationLevel: "ReadCommitted" });
}

async function main(): Promise<void> {
  const env = readEnv();
  const prisma = new PrismaClient();

  try {
    await bootstrapFirstAdmin(prisma, env);
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
