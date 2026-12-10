import { randomUUID } from "node:crypto";
import type { TenantTransaction } from "@/platform/db/tenant";

export async function createIndependentFixtureGrants(tx: TenantTransaction, identity: {
  organizationId: string;
  personId: string;
  userAccountId: string;
}, fixture: {
  rolePrefix: string;
  roleName: string;
  scopes: { key: string; propertyId: string | null }[];
}) {
  const { organizationId, personId, userAccountId } = identity;
  const permissions = await tx.permission.findMany({
    where: { organizationId, key: { in: fixture.scopes.map(scope => scope.key) } },
    select: { key: true, id: true }
  });
  const permissionIds = new Map(permissions.map(permission => [permission.key, permission.id]));
  const planned = fixture.scopes.map(scope => {
    const permissionId = permissionIds.get(scope.key);
    if (!permissionId) throw new Error(`Fixture permission is missing: ${scope.key}`);
    return { ...scope, permissionId, roleKey: fixture.rolePrefix + randomUUID() };
  });
  const roles = await tx.role.createManyAndReturn({
    data: planned.map(scope => ({ organizationId, key: scope.roleKey, name: fixture.roleName + scope.key })),
    select: { id: true, key: true }
  });
  const roleIds = new Map(roles.map(role => [role.key, role.id]));
  const links = planned.map(scope => {
    const roleId = roleIds.get(scope.roleKey);
    if (!roleId) throw new Error(`Fixture role is missing: ${scope.key}`);
    return { ...scope, roleId };
  });
  await tx.rolePermission.createMany({
    data: links.map(({ roleId, permissionId }) => ({ organizationId, roleId, permissionId }))
  });
  const validFrom = new Date("2020-01-01");
  const assignments = await tx.roleAssignment.createManyAndReturn({
    data: links.map(({ roleId, propertyId }) => ({ organizationId, roleId, personId, userAccountId,
      scopeType: propertyId ? "property" : "organization", scopeId: propertyId, validFrom })),
    select: { id: true, roleId: true }
  });
  const assignmentIds = new Map(assignments.map(assignment => [assignment.roleId, assignment.id]));
  return Object.fromEntries(links.map(({ key, roleId }) => {
    const assignmentId = assignmentIds.get(roleId);
    if (!assignmentId) throw new Error(`Fixture assignment is missing: ${key}`);
    return [key, assignmentId] as const;
  }));
}
