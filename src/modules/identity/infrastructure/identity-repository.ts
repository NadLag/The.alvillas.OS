import { Prisma } from "@prisma/client";
import type { FieldPolicyCatalogEntry } from "@/platform/authz/catalog";
import type { TenantTransaction } from "@/platform/db/tenant";
import type { AppLocale } from "@/i18n/routing";

function securityAccountSelect(now:Date,assignmentIds?:string[]){
  return {id:true,sessionVersion:true,mfaRequired:true,person:{select:{preferredLocale:true}},
    authCredentials:{where:{revokedAt:null},select:{type:true,expiresAt:true,revokedAt:true}},
    roleAssignments:{where:{archivedAt:null,...(assignmentIds?{id:{in:assignmentIds}}:{validFrom:{lte:now},OR:[{validTo:null},{validTo:{gt:now}}]})},select:{role:{select:{key:true}}}}
  } satisfies Prisma.UserAccountSelect;
}

export type IdentityAccountSummary = {
  id: string;
  personId: string;
  displayName: string;
  email: string | null;
  phone: string | null;
  status: string;
  mfaRequired: boolean;
  passkeyCount: number;
  credentials: CredentialSummary[];
  activeSessionCount: number;
  activeDeviceCount: number;
  recentSessions: SessionSummary[];
  devices: DeviceSummary[];
  roles: string[];
  lastLoginAt: Date | null;
};

export type PersonProfileSummary = {
  id: string;
  displayName: string;
  email: string | null;
  phone: string | null;
  preferredLocale: string;
  accountCount: number;
  openInvitationCount: number;
  activeAssignmentCount: number;
};

export type DuplicateContactSummary = {
  contactType: "email" | "phone";
  value: string;
  personIds: string[];
  displayNames: string[];
};

export type InvitationSummary = {
  id: string;
  personName: string;
  email: string | null;
  phone: string | null;
  roleKey: string;
  scopeType: string;
  code: string;
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
};

export type SessionSummary = {
  id: string;
  deviceId: string;
  userAgent: string | null;
  ipAddress: string | null;
  expiresAt: Date;
  revokedAt: Date | null;
  lastSeenAt: Date;
};

export type DeviceSummary = {
  id: string;
  deviceId: string;
  label: string | null;
  platform: string | null;
  trusted: boolean;
  registeredAt: Date;
  lastSeenAt: Date | null;
  revokedAt: Date | null;
};

export type CredentialSummary = {
  id: string;
  type: string;
  label: string | null;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
};

export type AccountSessionSummary = SessionSummary;

export type RoleCatalogSummary = {
  id: string;
  key: string;
  name: string;
  description: string | null;
  isSystem: boolean;
  permissionKeys: string[];
  permissionCount: number;
  assignmentCount: number;
};

export type PermissionCatalogSummary = {
  id: string;
  key: string;
  resource: string;
  action: string;
  description: string | null;
};

export type RoleAssignmentSummary = {
  id: string;
  personId: string;
  userAccountId: string | null;
  displayName: string;
  email: string | null;
  roleId: string;
  roleKey: string;
  roleName: string;
  scopeType: string;
  scopeId: string | null;
  conditions: Prisma.JsonValue | null;
  validFrom: Date;
  validTo: Date | null;
  compensationRef: string | null;
};

type AccountRow = Prisma.UserAccountGetPayload<{
  include: {
    person: true;
    authCredentials: true;
    authSessions: true;
    authDevices: true;
    roleAssignments: {
      include: {
        role: true;
      };
    };
  };
}>;

function activeNow(validFrom: Date, validTo: Date | null): boolean {
  const now = Date.now();

  return validFrom.getTime() <= now && (!validTo || validTo.getTime() > now);
}

function accountToSummary(account: AccountRow): IdentityAccountSummary {
  const sessions = [...account.authSessions]
    .sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime())
    .slice(0, 5)
    .map(sessionToSummary);
  const devices = [...account.authDevices]
    .sort((a, b) => (b.lastSeenAt ?? b.registeredAt).getTime() - (a.lastSeenAt ?? a.registeredAt).getTime())
    .slice(0, 5)
    .map(deviceToSummary);
  const credentials = [...account.authCredentials]
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .slice(0, 8)
    .map(credentialToSummary);

  return {
    id: account.id,
    personId: account.personId,
    displayName: account.person.displayName,
    email: account.email,
    phone: account.phone,
    status: account.status,
    mfaRequired: account.mfaRequired,
    passkeyCount: account.authCredentials.filter(
      (credential) => credential.type === "PASSKEY" && !credential.revokedAt
    ).length,
    credentials,
    activeSessionCount: account.authSessions.filter(
      (session) => !session.revokedAt && session.expiresAt.getTime() > Date.now()
    ).length,
    activeDeviceCount: account.authDevices.filter((device) => !device.revokedAt).length,
    recentSessions: sessions,
    devices,
    roles: account.roleAssignments
      .filter((assignment) => !assignment.archivedAt && activeNow(assignment.validFrom, assignment.validTo))
      .map((assignment) => assignment.role.key),
    lastLoginAt: account.lastLoginAt
  };
}

function credentialToSummary(credential: AccountRow["authCredentials"][number]): CredentialSummary {
  return {
    id: credential.id,
    type: credential.type,
    label: credential.label,
    lastUsedAt: credential.lastUsedAt,
    expiresAt: credential.expiresAt,
    revokedAt: credential.revokedAt,
    createdAt: credential.createdAt
  };
}

function sessionToSummary(session: AccountRow["authSessions"][number]): SessionSummary {
  return {
    id: session.id,
    deviceId: session.deviceId,
    userAgent: session.userAgent,
    ipAddress: session.ipAddress,
    expiresAt: session.expiresAt,
    revokedAt: session.revokedAt,
    lastSeenAt: session.lastSeenAt
  };
}

function deviceToSummary(device: AccountRow["authDevices"][number]): DeviceSummary {
  return {
    id: device.id,
    deviceId: device.deviceId,
    label: device.label,
    platform: device.platform,
    trusted: device.trusted,
    registeredAt: device.registeredAt,
    lastSeenAt: device.lastSeenAt,
    revokedAt: device.revokedAt
  };
}

function duplicateContacts(people: PersonProfileSummary[]): DuplicateContactSummary[] {
  const groups = new Map<string, PersonProfileSummary[]>();

  for (const person of people) {
    for (const [contactType, value] of [
      ["email", person.email],
      ["phone", person.phone]
    ] as const) {
      if (!value) {
        continue;
      }

      const key = `${contactType}:${value}`;
      groups.set(key, [...(groups.get(key) ?? []), person]);
    }
  }

  return [...groups.entries()]
    .filter(([, group]) => group.length > 1)
    .map(([key, group]) => {
      const [contactType, value] = key.split(":", 2) as ["email" | "phone", string];

      return {
        contactType,
        value,
        personIds: group.map((person) => person.id),
        displayNames: group.map((person) => person.displayName)
      };
    });
}

export class IdentityRepository {
  maintenancePerson(id:string){return this.tx.person.findFirst({where:{organizationId:this.organizationId,id},select:{id:true,displayName:true,archivedAt:true,updatedAt:true}});}
  constructor(
    private readonly tx: TenantTransaction,
    private readonly organizationId: string
  ) {}

  findAccountIdByEmail(email: string) {
    return this.tx.userAccount.findUnique({
      where: { organizationId_email: { organizationId: this.organizationId, email } }, select: { id: true }
    });
  }

  async hasOrganizationAdminGrantHistory(): Promise<boolean> {
    const grant = await this.tx.roleAssignment.findFirst({
      where: {
        organizationId: this.organizationId,
        scopeType: "organization",
        userAccountId: { not: null },
        role: { organizationId: this.organizationId, key: "admin" }
      },
      select: { id: true }
    });
    return grant !== null;
  }

  ensureBootstrapOrganization(name: string, baseCurrency: string) {
    return this.tx.organization.upsert({
      where: { id: this.organizationId },
      update: {},
      create: { id: this.organizationId, name, baseCurrency },
      select: { id: true }
    });
  }

  async createBootstrapAccount(email: string, passwordHash: string) {
    const organizationId = this.organizationId;
    const person = await this.tx.person.upsert({
      where: { organizationId_email: { organizationId, email } },
      update: {},
      create: { organizationId, displayName: "ALVILLAS Admin", email, preferredLocale: "en" },
      select: { id: true }
    });
    const account = await this.tx.userAccount.create({
      data: { organizationId, personId: person.id, email, passwordHash, status: "ACTIVE" },
      select: { id: true, personId: true }
    });
    await this.tx.authCredential.create({
      data: { organizationId, userAccountId: account.id, type: "PASSWORD", label: "Password", secretHash: passwordHash }
    });
    return account;
  }

  async lockIdentityOperation(key: string): Promise<void> {
    await this.tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.organizationId}:${key}`}, 0))`);
  }

  async updateAccountEmail(input: { accountId: string; personId: string; email: string; expectedEmail: string }) {
    await this.lockIdentityOperation(`account-email:${input.email}`);
    await this.tx.$queryRaw(Prisma.sql`SELECT id FROM user_account WHERE organization_id = ${this.organizationId}::uuid AND id = ${input.accountId}::uuid FOR UPDATE`);
    const before = await this.tx.userAccount.findFirst({ where: { organizationId: this.organizationId, id: input.accountId, personId: input.personId, status: "ACTIVE", person: { archivedAt: null } }, select: { id: true, personId: true, email: true } });
    if (!before) throw new Error("Account was not found");
    if (before.email === input.email) return { before, after: before, changed: false };
    if (before.email?.toLowerCase() !== input.expectedEmail) throw new Error("Account contact changed");
    const duplicate = await this.tx.userAccount.findFirst({ where: { organizationId: this.organizationId, id: { not: input.accountId }, email: { equals: input.email, mode: "insensitive" } }, select: { id: true } });
    if (duplicate) throw new Error("Account email already exists");
    const after = await this.tx.userAccount.update({ where: { organizationId: this.organizationId, id: before.id }, data: { email: input.email }, select: { id: true, personId: true, email: true } });
    return { before, after, changed: true };
  }

  async authorizationState(id: string) {
    const batch=await this.authorizationStates([id]),state=batch.states.get(id);
    return {account:state?.account??null,assignments:state?.assignments??[],now:batch.now};
  }

  async authorizationObservation(ids:readonly string[]) {
    const [clock] = await this.tx.$queryRaw<Array<{ now: Date; ids: string[] }>>(Prisma.sql`
      WITH checked AS MATERIALIZED (SELECT clock_timestamp() AS at)
      SELECT date_trunc('milliseconds',checked.at) AS now, ARRAY(
        SELECT a.id::text FROM role_assignment a JOIN role r ON r.id=a.role_id AND r.organization_id=a.organization_id
        WHERE a.organization_id=${this.organizationId}::uuid AND ${ids.length?Prisma.sql`a.user_account_id IN (${Prisma.join(ids.map(id=>Prisma.sql`${id}::uuid`))})`:Prisma.sql`FALSE`}
          AND a.archived_at IS NULL AND r.archived_at IS NULL AND a.valid_from<=checked.at AND (a.valid_to IS NULL OR a.valid_to>checked.at)
      ) AS ids FROM checked`);
    return clock;
  }

  async authorizationStates(ids:readonly string[]) {
    type Assignment = { scopeType: string; scopeId: string | null; conditions: Prisma.JsonValue; validFrom: string; validTo: string | null;
      role: { id: string; key: string; permissionKeys: string[] } };
    type Credential = { type: string; expiresAt: string | null; revokedAt: null };
    // One database snapshot supplies both enrollment and grants. Separate relation reads
    // duplicate the same roles and can observe a revocation between their statements.
    const rows = await this.tx.$queryRaw<Array<{ now: Date; id: string | null; sessionVersion: number; mfaRequired: boolean;
      preferredLocale: string; credentials: Credential[]; assignments: Assignment[] }>>(Prisma.sql`
      WITH checked AS MATERIALIZED (SELECT clock_timestamp() AS at),
      accounts AS MATERIALIZED (
        SELECT u.id,u.session_version,u.mfa_required,p.preferred_locale
        FROM user_account u JOIN person p ON p.id=u.person_id AND p.organization_id=u.organization_id
        WHERE u.organization_id=${this.organizationId}::uuid AND u.status='ACTIVE'
          AND ${ids.length ? Prisma.sql`u.id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))})` : Prisma.sql`FALSE`}
      ), grants AS MATERIALIZED (
        SELECT a.*,r.key AS role_key FROM role_assignment a
        JOIN role r ON r.id=a.role_id AND r.organization_id=a.organization_id
        JOIN accounts u ON u.id=a.user_account_id CROSS JOIN checked
        WHERE a.organization_id=${this.organizationId}::uuid AND a.archived_at IS NULL AND r.archived_at IS NULL
          AND a.valid_from<=checked.at AND (a.valid_to IS NULL OR a.valid_to>checked.at)
      ), assigned_permissions AS MATERIALIZED (
        SELECT rp.role_id, array_agg(rp.permission_id) AS permission_ids
        FROM role_permission rp
        WHERE rp.organization_id=${this.organizationId}::uuid
          AND rp.role_id=ANY(ARRAY(SELECT DISTINCT role_id FROM grants))
        GROUP BY rp.role_id
      ), role_keys AS MATERIALIZED (
        -- Resolve each assigned role once. A join across all grants can rescan the entire catalog under RLS.
        SELECT rp.role_id, ARRAY(
          SELECT p.key FROM permission p
          WHERE p.organization_id=${this.organizationId}::uuid AND p.id=ANY(rp.permission_ids)
          ORDER BY p.key
        ) AS permissions
        FROM assigned_permissions rp
      )
      SELECT date_trunc('milliseconds',checked.at) AS now,u.id,u.session_version AS "sessionVersion",u.mfa_required AS "mfaRequired",u.preferred_locale AS "preferredLocale",
        COALESCE((SELECT jsonb_agg(jsonb_build_object('type',c.type,'expiresAt',c.expires_at,'revokedAt',NULL) ORDER BY c.id)
          FROM auth_credential c WHERE c.organization_id=${this.organizationId}::uuid AND c.user_account_id=u.id AND c.revoked_at IS NULL),'[]'::jsonb) AS credentials,
        COALESCE((SELECT json_agg(json_build_object('scopeType',a.scope_type,'scopeId',a.scope_id,'conditions',a.conditions,
          'validFrom',a.valid_from,'validTo',a.valid_to,'role',json_build_object('id',a.role_id,'key',a.role_key,'permissionKeys',
            COALESCE(keys.permissions,ARRAY[]::text[]))) ORDER BY a.id)
          FROM grants a LEFT JOIN role_keys keys ON keys.role_id=a.role_id
          WHERE a.user_account_id=u.id),'[]'::json) AS assignments
      FROM checked LEFT JOIN accounts u ON TRUE ORDER BY u.id`);
    const states = new Map(rows.filter(row => row.id !== null).map(row => {
      const assignments = row.assignments.map(({ role, ...assignment }) => ({
        ...assignment,
        validFrom: new Date(assignment.validFrom),
        validTo: assignment.validTo ? new Date(assignment.validTo) : null,
        role: { id: role.id, key: role.key, rolePermissions: role.permissionKeys.map(key => ({ permission: { key } })) }
      }));
      return [row.id!, { account: { id: row.id!, sessionVersion: row.sessionVersion, mfaRequired: row.mfaRequired,
        person: { preferredLocale: row.preferredLocale }, roleAssignments: assignments.map(assignment => ({ role: { key: assignment.role.key } })),
        authCredentials: row.credentials.map(credential => ({ ...credential, expiresAt: credential.expiresAt ? new Date(credential.expiresAt) : null })) }, assignments }] as const;
    }));
    return { states, now: rows[0].now };
  }

  findSessionSecurityAccount(id: string, now = new Date(), assignmentIds?: string[]) {
    return this.tx.userAccount.findFirst({
      where: { id, organizationId: this.organizationId, status: "ACTIVE" },
      select:securityAccountSelect(now,assignmentIds)
    });
  }

  private activeSession(input: { sessionId: string; userAccountId: string; sessionVersion: number }, now: Date) {
    return {
      id: input.sessionId,
      organizationId: this.organizationId,
      userAccountId: input.userAccountId,
      sessionVersion: input.sessionVersion,
      revokedAt: null,
      expiresAt: { gt: now }
    };
  }

  activeSessionDevice(input: { sessionId: string; userAccountId: string; sessionVersion: number; personId: string }, now: Date) {
    return this.tx.authSession.findFirst({
      where: { ...this.activeSession(input, now), userAccount: {
        organizationId: this.organizationId, status: "ACTIVE", personId: input.personId, sessionVersion: input.sessionVersion
      } },
      select: { deviceId: true }
    });
  }

  async signOutSession(input: { sessionId: string; userAccountId: string; sessionVersion: number }, now: Date) {
    const result = await this.tx.authSession.updateMany({
      where: this.activeSession(input, now),
      data: { revokedAt: now }
    });
    return result.count === 1;
  }

  async validateActiveSession(input: { sessionId: string; userAccountId: string; sessionVersion: number }, now: Date) {
    const where = this.activeSession(input, now);
    const session = await this.tx.authSession.findFirst({ where, select: { lastSeenAt: true } });
    if (!session) return false;

    // Refresh device activity periodically so recent session checks can use a read.
    const activityCutoff = new Date(now.getTime() - 30_000);
    if (session.lastSeenAt >= activityCutoff) return true;

    const updated = await this.tx.authSession.updateMany({
      where: { ...where, lastSeenAt: { lt: activityCutoff } },
      data: { lastSeenAt: now }
    });
    if (updated.count === 1) return true;

    // Another request may have refreshed the same timestamp. Recheck its current validity.
    return (await this.tx.authSession.count({ where: { ...where, expiresAt: { gt: new Date() } } })) === 1;
  }

  async confirmTotpCredential(id: string, userAccountId: string, now: Date) {
    const confirmed = await this.tx.authCredential.count({ where: {
      organizationId: this.organizationId, userAccountId, type: "TOTP", revokedAt: null, expiresAt: null
    } });
    await this.tx.authCredential.update({ where: { id }, data: { expiresAt: null, lastUsedAt: now } });
    await this.tx.userAccount.update({ where: { id: userAccountId }, data: {
      mfaRequired: true, ...(confirmed === 0 ? { sessionVersion: { increment: 1 } } : {})
    } });
    const revoked = confirmed === 0 ? await this.tx.authSession.updateMany({
      where: { organizationId: this.organizationId, userAccountId, revokedAt: null }, data: { revokedAt: now }
    }) : { count: 0 };
    return { firstEnrollment: confirmed === 0, revokedSessionCount: revoked.count };
  }

  findActivePinAccount(phone: string, now: Date) {
    return this.tx.userAccount.findFirst({
      where: { organizationId: this.organizationId, phone, status: "ACTIVE" },
      include: {
        person: true,
        authCredentials: { where: { revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } },
        roleAssignments: { include: { role: true }, where: {
          archivedAt: null, validFrom: { lte: now }, OR: [{ validTo: null }, { validTo: { gt: now } }]
        } }
      }
    });
  }

  async lockActiveAccount(userAccountId: string, sessionVersion: number): Promise<boolean> {
    const rows = await this.tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM user_account
      WHERE organization_id = ${this.organizationId}::uuid AND id = ${userAccountId}::uuid
        AND status = 'ACTIVE' AND session_version = ${sessionVersion}
      FOR UPDATE
    `);
    return rows.length === 1;
  }

  async lockRecoverableAccount(email: string): Promise<boolean> {
    const rows = await this.tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM user_account WHERE organization_id = ${this.organizationId}::uuid
        AND email = ${email} AND status <> 'DEACTIVATED' FOR UPDATE
    `);
    return rows.length === 1;
  }

  async ensurePermission(input: string | {
    key: string;
    resource?: string;
    action?: string;
    description?: string;
  }): Promise<{ id: string }> {
    const key = typeof input === "string" ? input : input.key;
    const [parsedResource, parsedAction] = key.split(":");
    const resource = typeof input === "string" ? parsedResource : input.resource ?? parsedResource;
    const action = typeof input === "string" ? parsedAction : input.action ?? parsedAction;
    const description = typeof input === "string" ? undefined : input.description;

    return this.tx.permission.upsert({
      where: {
        organizationId_key: {
          organizationId: this.organizationId,
          key
        }
      },
      update: {
        resource: resource ?? key,
        action: action ?? "view",
        description
      },
      create: {
        organizationId: this.organizationId,
        key,
        resource: resource ?? key,
        action: action ?? "view",
        description
      },
      select: { id: true }
    });
  }

  async ensureRole(input: {
    key: string;
    name: string;
    description?: string | null;
    permissions: readonly string[];
    isSystem?: boolean;
  }): Promise<{ id: string }> {
    const role = await this.tx.role.upsert({
      where: {
        organizationId_key: {
          organizationId: this.organizationId,
          key: input.key
        }
      },
      update: {
        name: input.name,
        description: input.description ?? null,
        isSystem: input.isSystem ?? true,
        archivedAt: null
      },
      create: {
        organizationId: this.organizationId,
        key: input.key,
        name: input.name,
        description: input.description ?? null,
        isSystem: input.isSystem ?? true
      },
      select: { id: true }
    });

    for (const permissionKey of input.permissions) {
      const permission = await this.ensurePermission(permissionKey);
      await this.tx.rolePermission.upsert({
        where: {
          organizationId_roleId_permissionId: {
            organizationId: this.organizationId,
            roleId: role.id,
            permissionId: permission.id
          }
        },
        update: {},
        create: {
          organizationId: this.organizationId,
          roleId: role.id,
          permissionId: permission.id
        }
      });
    }

    return role;
  }

  async listRoles(): Promise<RoleCatalogSummary[]> {
    const roles = await this.tx.role.findMany({
      where: {
        organizationId: this.organizationId,
        archivedAt: null
      },
      orderBy: [{ isSystem: "desc" }, { name: "asc" }],
      include: {
        rolePermissions: {
          include: {
            permission: true
          }
        },
        roleAssignments: {
          where: { archivedAt: null },
          select: { id: true }
        }
      }
    });

    return roles.map((role) => ({
      id: role.id,
      key: role.key,
      name: role.name,
      description: role.description,
      isSystem: role.isSystem,
      permissionKeys: role.rolePermissions.map((rolePermission) => rolePermission.permission.key).sort(),
      permissionCount: role.rolePermissions.length,
      assignmentCount: role.roleAssignments.length
    }));
  }

  listPermissions(): Promise<PermissionCatalogSummary[]> {
    return this.tx.permission.findMany({
      where: {
        organizationId: this.organizationId
      },
      orderBy: [{ resource: "asc" }, { action: "asc" }],
      select: {
        id: true,
        key: true,
        resource: true,
        action: true,
        description: true
      }
    });
  }

  async createCustomRole(input: {
    key: string;
    name: string;
    description?: string | null;
    permissionKeys: readonly string[];
  }): Promise<RoleCatalogSummary> {
    const role = await this.tx.role.create({
      data: {
        organizationId: this.organizationId,
        key: input.key,
        name: input.name,
        description: input.description ?? null,
        isSystem: false
      },
      select: { id: true }
    });

    await this.replaceRolePermissions(role.id, input.permissionKeys);

    const created = await this.findRoleSummaryById(role.id);

    if (!created) {
      throw new Error("Created role was not found");
    }

    return created;
  }

  async updateCustomRole(input: {
    roleId: string;
    name: string;
    description?: string | null;
    permissionKeys: readonly string[];
  }): Promise<RoleCatalogSummary> {
    const role = await this.tx.role.findFirst({
      where: {
        id: input.roleId,
        organizationId: this.organizationId,
        archivedAt: null
      },
      select: { id: true, isSystem: true }
    });

    if (!role || role.isSystem) {
      throw new Error("Custom role was not found");
    }

    await this.tx.role.update({
      where: { id: input.roleId },
      data: {
        name: input.name,
        description: input.description ?? null
      }
    });
    await this.replaceRolePermissions(input.roleId, input.permissionKeys);

    const updated = await this.findRoleSummaryById(input.roleId);

    if (!updated) {
      throw new Error("Updated role was not found");
    }

    return updated;
  }

  private async replaceRolePermissions(roleId: string, permissionKeys: readonly string[]): Promise<void> {
    const permissions = await this.tx.permission.findMany({
      where: {
        organizationId: this.organizationId,
        key: { in: [...new Set(permissionKeys)] }
      },
      select: { id: true, key: true }
    });

    if (permissions.length !== new Set(permissionKeys).size) {
      throw new Error("Unknown permission");
    }

    await this.tx.rolePermission.deleteMany({
      where: {
        organizationId: this.organizationId,
        roleId,
        permissionId: { notIn: permissions.map((permission) => permission.id) }
      }
    });

    for (const permission of permissions) {
      await this.tx.rolePermission.upsert({
        where: {
          organizationId_roleId_permissionId: {
            organizationId: this.organizationId,
            roleId,
            permissionId: permission.id
          }
        },
        update: {},
        create: {
          organizationId: this.organizationId,
          roleId,
          permissionId: permission.id
        }
      });
    }
  }

  async findRoleSummaryById(roleId: string): Promise<RoleCatalogSummary | null> {
    const role = await this.tx.role.findFirst({
      where: {
        id: roleId,
        organizationId: this.organizationId,
        archivedAt: null
      },
      include: {
        rolePermissions: {
          include: {
            permission: true
          }
        },
        roleAssignments: {
          where: { archivedAt: null },
          select: { id: true }
        }
      }
    });

    return role
      ? {
          id: role.id,
          key: role.key,
          name: role.name,
          description: role.description,
          isSystem: role.isSystem,
          permissionKeys: role.rolePermissions
            .map((rolePermission) => rolePermission.permission.key)
            .sort(),
          permissionCount: role.rolePermissions.length,
          assignmentCount: role.roleAssignments.length
        }
      : null;
  }

  async ensureFieldPolicies(policies: readonly FieldPolicyCatalogEntry[]): Promise<void> {
    if (policies.length === 0) return;

    const values = policies.map(policy => Prisma.sql`(
      ${this.organizationId}::uuid, ${policy.resource}, ${policy.field},
      ${policy.dataClass}, ${policy.requiredPermission}, ${policy.mask}
    )`);

    await this.tx.$executeRaw(Prisma.sql`
      INSERT INTO public.field_policy AS existing
        (organization_id, resource, field, data_class, required_permission, mask)
      VALUES ${Prisma.join(values)}
      ON CONFLICT (organization_id, resource, field) DO UPDATE
      SET data_class = EXCLUDED.data_class,
          required_permission = EXCLUDED.required_permission,
          mask = EXCLUDED.mask,
          updated_at = CURRENT_TIMESTAMP
      WHERE (existing.data_class, existing.required_permission, existing.mask)
        IS DISTINCT FROM (EXCLUDED.data_class, EXCLUDED.required_permission, EXCLUDED.mask)
    `);
  }

  findRoleByKey(key: string): Promise<{ id: string; key: string } | null> {
    return this.tx.role.findFirst({
      where: { organizationId: this.organizationId, key, archivedAt: null },
      select: { id: true, key: true }
    });
  }

  async findRolePermissionsByKey(key: string) {
    const role = await this.tx.role.findFirst({
      where: {
        organizationId: this.organizationId,
        key,
        archivedAt: null
      },
      select: { id: true, key: true, rolePermissions: { select: { permission: { select: { key: true } } } } }
    });
    return role ? { id: role.id, key: role.key, permissionKeys: role.rolePermissions.map(({ permission }) => permission.key).sort() } : null;
  }

  async assignRole(input: {
    personId: string;
    userAccountId?: string | null;
    roleId: string;
    scopeType: string;
    scopeId?: string | null;
    conditions?: Prisma.InputJsonValue | null;
    validFrom?: Date;
    validTo?: Date | null;
    compensationRef?: string | null;
    actorId?: string | null;
  }): Promise<{ id: string; created: boolean }> {
    const existing = await this.tx.roleAssignment.findFirst({
      where: {
        organizationId: this.organizationId,
        personId: input.personId,
        userAccountId: input.userAccountId ?? null,
        roleId: input.roleId,
        scopeType: input.scopeType,
        scopeId: input.scopeId ?? null,
        validTo: input.validTo ?? null,
        archivedAt: null
      },
      select: { id: true }
    });

    if (existing) {
      return { id: existing.id, created: false };
    }

    const created = await this.tx.roleAssignment.create({
      data: {
        organizationId: this.organizationId,
        personId: input.personId,
        userAccountId: input.userAccountId ?? null,
        roleId: input.roleId,
        scopeType: input.scopeType,
        scopeId: input.scopeId ?? null,
        conditions: input.conditions ?? undefined,
        validFrom: input.validFrom ?? undefined,
        validTo: input.validTo ?? null,
        compensationRef: input.compensationRef ?? null,
        createdBy: input.actorId ?? null
      },
      select: { id: true }
    });

    return { id: created.id, created: true };
  }

  async assignRoleToAccount(input: {
    userAccountId: string;
    roleId: string;
    scopeType: string;
    scopeId?: string | null;
    conditions?: Prisma.InputJsonValue | null;
    validFrom?: Date;
    validTo?: Date | null;
    compensationRef?: string | null;
    actorId?: string | null;
  }): Promise<{ id: string; created: boolean }> {
    const account = await this.tx.userAccount.findFirst({
      where: {
        id: input.userAccountId,
        organizationId: this.organizationId
      },
      select: {
        id: true,
        personId: true
      }
    });

    if (!account) {
      throw new Error("Account was not found");
    }

    return this.assignRole({
      personId: account.personId,
      userAccountId: account.id,
      roleId: input.roleId,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      conditions: input.conditions,
      validFrom: input.validFrom,
      validTo: input.validTo,
      compensationRef: input.compensationRef,
      actorId: input.actorId
    });
  }

  async listRoleAssignments(): Promise<RoleAssignmentSummary[]> {
    const assignments = await this.tx.roleAssignment.findMany({
      where: {
        organizationId: this.organizationId,
        archivedAt: null
      },
      orderBy: [{ createdAt: "desc" }],
      take: 100,
      include: {
        person: true,
        userAccount: true,
        role: true
      }
    });

    return assignments.map((assignment) => ({
      id: assignment.id,
      personId: assignment.personId,
      userAccountId: assignment.userAccountId,
      displayName: assignment.person.displayName,
      email: assignment.userAccount?.email ?? assignment.person.email,
      roleId: assignment.roleId,
      roleKey: assignment.role.key,
      roleName: assignment.role.name,
      scopeType: assignment.scopeType,
      scopeId: assignment.scopeId,
      conditions: assignment.conditions,
      validFrom: assignment.validFrom,
      validTo: assignment.validTo,
      compensationRef: assignment.compensationRef
    }));
  }

  async listAccounts(input:{query?:string;after?:string;take?:number}={}): Promise<IdentityAccountSummary[]> {
    const cursor=input.after?await this.tx.userAccount.findFirst({where:{id:input.after,organizationId:this.organizationId},select:{id:true,createdAt:true}}):null;
    if(input.after&&!cursor)return [];
    return this.tx.userAccount
      .findMany({
        where: {
          organizationId: this.organizationId,
          AND:[...(cursor?[{OR:[{createdAt:{lt:cursor.createdAt}},{createdAt:cursor.createdAt,id:{lt:cursor.id}}]}]:[]),
            ...(input.query?[{OR:[{email:{contains:input.query,mode:"insensitive" as const}},{phone:{contains:input.query,mode:"insensitive" as const}},{person:{displayName:{contains:input.query,mode:"insensitive" as const}}}]}]:[])]
        },
        orderBy: [{ createdAt: "desc" },{id:"desc"}],
        take: input.take??100,
        include: {
          person: true,
          authCredentials: true,
          authSessions: true,
          authDevices: true,
          roleAssignments: {
            include: {
              role: true
            }
          }
        }
      })
      .then((accounts) => accounts.map(accountToSummary));
  }

  async listPeople(): Promise<PersonProfileSummary[]> {
    const people = await this.tx.person.findMany({
      where: {
        organizationId: this.organizationId,
        archivedAt: null
      },
      orderBy: [{ updatedAt: "desc" }],
      take: 150,
      include: {
        userAccounts: {
          select: { id: true }
        },
        invitations: {
          where: {
            acceptedAt: null,
            revokedAt: null
          },
          select: { id: true }
        },
        roleAssignments: {
          where: {
            archivedAt: null,
            validFrom: { lte: new Date() },
            OR: [{ validTo: null }, { validTo: { gt: new Date() } }]
          },
          select: { id: true }
        }
      }
    });

    return people.map((person) => ({
      id: person.id,
      displayName: person.displayName,
      email: person.email,
      phone: person.phone,
      preferredLocale: person.preferredLocale,
      accountCount: person.userAccounts.length,
      openInvitationCount: person.invitations.length,
      activeAssignmentCount: person.roleAssignments.length
    }));
  }

  async listDuplicateContacts(): Promise<DuplicateContactSummary[]> {
    return duplicateContacts(await this.listPeople());
  }

  listSessions(userAccountId: string): Promise<SessionSummary[]> {
    return this.tx.authSession.findMany({
      where: {
        organizationId: this.organizationId,
        userAccountId
      },
      orderBy: [{ lastSeenAt: "desc" }],
      take: 20
    });
  }

  async invitationProfile(personId: string) {
    const person = await this.tx.person.findFirst({
      where: { id: personId, organizationId: this.organizationId, archivedAt: null },
      select: { id: true, displayName: true, email: true, phone: true, preferredLocale: true, userAccounts: { select: { id: true } } }
    });
    return person ? { id: person.id, displayName: person.displayName, email: person.email, phone: person.phone, preferredLocale: person.preferredLocale, accountCount: person.userAccounts.length } : null;
  }

  accountEmailExists(email: string) {
    return this.tx.userAccount.count({ where: { organizationId: this.organizationId, email } }).then(count => count > 0);
  }

  createInvitationAccount(input: { personId: string; email: string | null; phone: string }) {
    return this.tx.userAccount.create({ data: { organizationId: this.organizationId, personId: input.personId, email: input.email, phone: input.phone, status: "ACTIVE" } });
  }

  revokeOtherInvitations(personId: string, acceptedId: string) {
    return this.tx.invitation.updateMany({ where: { organizationId: this.organizationId, personId, id: { not: acceptedId }, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
  }

  async createPerson(input: {
    displayName: string;
    email?: string | null;
    phone?: string | null;
    preferredLocale?: AppLocale;
  }): Promise<{ id: string; preferredLocale: string }> {
    if (input.email) {
      return this.tx.person.upsert({
        where: {
          organizationId_email: {
            organizationId: this.organizationId,
            email: input.email
          }
        },
        update: {
          displayName: input.displayName,
          phone: input.phone ?? undefined,
          preferredLocale: input.preferredLocale
        },
        create: {
          organizationId: this.organizationId,
          displayName: input.displayName,
          email: input.email,
          phone: input.phone ?? null,
          preferredLocale: input.preferredLocale ?? "en"
        },
        select: { id: true, preferredLocale: true }
      });
    }

    return this.tx.person.create({
      data: {
        organizationId: this.organizationId,
        displayName: input.displayName,
        phone: input.phone ?? null,
        preferredLocale: input.preferredLocale ?? "en"
      },
      select: { id: true, preferredLocale: true }
    });
  }

  findRecoveryDeliveryAccount(id: string) {
    return this.tx.userAccount.findFirst({
      where: { id, organizationId: this.organizationId },
      include: { person: { select: { preferredLocale: true } } }
    });
  }

  createStandalonePerson(input: {
    displayName: string;
    email?: string | null;
    phone?: string | null;
    preferredLocale: string;
  }): Promise<PersonProfileSummary> {
    return this.tx.person
      .create({
        data: {
          organizationId: this.organizationId,
          displayName: input.displayName,
          email: input.email ?? null,
          phone: input.phone ?? null,
          preferredLocale: input.preferredLocale
        },
        include: {
          userAccounts: { select: { id: true } },
          invitations: { select: { id: true } },
          roleAssignments: { select: { id: true } }
        }
      })
      .then((person) => ({
        id: person.id,
        displayName: person.displayName,
        email: person.email,
        phone: person.phone,
        preferredLocale: person.preferredLocale,
        accountCount: person.userAccounts.length,
        openInvitationCount: person.invitations.length,
        activeAssignmentCount: person.roleAssignments.length
      }));
  }

  async updatePersonProfile(input: {
    personId: string;
    displayName: string;
    email?: string | null;
    phone?: string | null;
    preferredLocale: string;
  }): Promise<{
    before: PersonProfileSummary;
    after: PersonProfileSummary;
  }> {
    const before = await this.tx.person.findFirst({
      where: {
        id: input.personId,
        organizationId: this.organizationId,
        archivedAt: null
      },
      include: {
        userAccounts: { select: { id: true } },
        invitations: {
          where: {
            acceptedAt: null,
            revokedAt: null
          },
          select: { id: true }
        },
        roleAssignments: {
          where: { archivedAt: null },
          select: { id: true }
        }
      }
    });

    if (!before) {
      throw new Error("Person was not found");
    }

    const after = await this.tx.person.update({
      where: { id: input.personId },
      data: {
        displayName: input.displayName,
        email: input.email ?? null,
        phone: input.phone ?? null,
        preferredLocale: input.preferredLocale
      },
      include: {
        userAccounts: { select: { id: true } },
        invitations: {
          where: {
            acceptedAt: null,
            revokedAt: null
          },
          select: { id: true }
        },
        roleAssignments: {
          where: { archivedAt: null },
          select: { id: true }
        }
      }
    });

    const toSummary = (person: typeof before): PersonProfileSummary => ({
      id: person.id,
      displayName: person.displayName,
      email: person.email,
      phone: person.phone,
      preferredLocale: person.preferredLocale,
      accountCount: person.userAccounts.length,
      openInvitationCount: person.invitations.length,
      activeAssignmentCount: person.roleAssignments.length
    });

    return {
      before: toSummary(before),
      after: toSummary(after)
    };
  }

  async updatePersonPreferredLocale(
    personId: string,
    preferredLocale: string
  ): Promise<{ id: string; before: string; after: string }> {
    const person = await this.tx.person.findFirst({
      where: {
        id: personId,
        organizationId: this.organizationId
      },
      select: {
        id: true,
        preferredLocale: true
      }
    });

    if (!person) {
      throw new Error("Person was not found");
    }

    if (person.preferredLocale === preferredLocale) {
      return {
        id: person.id,
        before: person.preferredLocale,
        after: person.preferredLocale
      };
    }

    const updated = await this.tx.person.update({
      where: { id: person.id },
      data: { preferredLocale },
      select: {
        id: true,
        preferredLocale: true
      }
    });

    return {
      id: updated.id,
      before: person.preferredLocale,
      after: updated.preferredLocale
    };
  }

  createInvitation(input: {
    personId: string;
    roleId: string;
    scopeType: string;
    scopeId?: string | null;
    email?: string | null;
    phone?: string | null;
    codeHash: string;
    expiresAt: Date;
    actorId: string;
  }): Promise<{ id: string }> {
    return this.tx.invitation.create({
      data: {
        organizationId: this.organizationId,
        personId: input.personId,
        roleId: input.roleId,
        scopeType: input.scopeType,
        scopeId: input.scopeId ?? null,
        email: input.email ?? null,
        phone: input.phone ?? null,
        codeHash: input.codeHash,
        expiresAt: input.expiresAt,
        createdBy: input.actorId
      },
      select: { id: true }
    });
  }

  async listOpenInvitations(codeByInvitationId: ReadonlyMap<string, string>): Promise<InvitationSummary[]> {
    const invitations = await this.tx.invitation.findMany({
      where: {
        organizationId: this.organizationId,
        acceptedAt: null,
        revokedAt: null
      },
      include: {
        person: true,
        role: true
      },
      orderBy: [{ createdAt: "desc" }],
      take: 25
    });

    return invitations.map((invitation) => ({
      id: invitation.id,
      personName: invitation.person.displayName,
      email: invitation.email,
      phone: invitation.phone,
      roleKey: invitation.role.key,
      scopeType: invitation.scopeType,
      code: codeByInvitationId.get(invitation.id) ?? "",
      expiresAt: invitation.expiresAt,
      acceptedAt: invitation.acceptedAt,
      revokedAt: invitation.revokedAt
    }));
  }
}
