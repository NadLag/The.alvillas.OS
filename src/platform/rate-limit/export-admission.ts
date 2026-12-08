import { writeAuditEvent } from "@/platform/audit/audit-writer";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import type { TenantTransaction } from "@/platform/db/tenant";
import { exportRateLimitSchema, initialExportRateLimit } from "./export-policy";

export async function resolveExportRateLimit(
  tx: TenantTransaction,
  input: { organizationId: string; key: string; requestId: string; reason: string }
) {
  const { organizationId, key, requestId, reason } = input;
  const repository = new ConfigRuleRepository(tx, organizationId);
  const resolve = () => repository.resolve({ key, scopes: [{ scopeType: "organization", scopeId: null }] });
  const current = await resolve();
  if (current) return exportRateLimitSchema.parse(current.parsedValue);

  await repository.lockVersion(key, "organization");
  const existing = await resolve();
  if (existing) return exportRateLimitSchema.parse(existing.parsedValue);
  if (await repository.latestScopeMetadata(key, "organization", null)) return null;

  const now = new Date();
  const rule = await repository.createVersion({
    key, scopeType: "organization", value: initialExportRateLimit, effectiveFrom: now, reason
  });
  await writeAuditEvent(tx, {
    organizationId, actorId: null, action: "config_rule.version.created", resourceType: "config_rule",
    resourceId: rule.id, after: { key: rule.key, version: rule.version }, reason: rule.reason,
    requestId, occurredAt: now
  });
  return exportRateLimitSchema.parse(rule.value);
}
