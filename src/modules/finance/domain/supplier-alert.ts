import { authorize, authorizeCollection, type AuthContext, type Resource } from "@/platform/authz/authorize";
import { authorizeOrganizationSource, authorizeUnconditionalSource } from "@/platform/authz/organization-authority";
import { laundryPricingSupplierId } from "@/platform/config/laundry-pricing-policy";

export type SupplierAlertKind = "supplier_prices_changed" | "supplier_performance_alert";
export function canReadSupplierAlert(ctx: AuthContext, kind: SupplierAlertKind, target: Resource, now = new Date()) {
  if (target.type !== "supplier" || !authorizeOrganizationSource(ctx, "view", target, now)) return false;
  if (kind === "supplier_prices_changed") {
    if (!authorizeOrganizationSource(ctx, "view", {
      organizationId: target.organizationId, type: "supplier_invoice", dataClass: "financial"
    }, now)) return false;
    const supplierId = target.ruleKey ? laundryPricingSupplierId(target.ruleKey) : null;
    if (!supplierId) return !target.propertyId;
    if (supplierId !== target.id) return false;
    if (!authorizeCollection(ctx, "view", "config_rule") || !authorizeOrganizationSource(ctx, "view", {
      organizationId: target.organizationId, type: "inventory_item", dataClass: "operational"
    }, now)) return false;
    const rule = { ...target, type: "config_rule", id: target.ruleKey, dataClass: "financial" as const };
    if (!target.propertyId) return authorizeOrganizationSource(ctx, "view", rule, now);
    return authorize(ctx, "view", rule, now) && authorizeUnconditionalSource(ctx, "view", {
      ...target, type: "property", id: target.propertyId, dataClass: "operational"
    }, now);
  }
  const resource = { ...target, dataClass: "operational" as const };
  return Boolean(target.propertyId && target.taskId &&
    authorize(ctx, "view", { ...resource, type: "property", id: target.propertyId }, now) &&
    authorize(ctx, "view", { ...resource, type: "task", id: target.taskId }, now));
}

export function supplierAlertResource(organizationId: string, row: {
  supplierId: string; taskId?: string; propertyId?: string | null; city?: string | null; region?: string | null; status?: string; ruleKey?: string
}): Resource {
  const { supplierId, ...scope } = row;
  return { organizationId, type: "supplier", id: supplierId, dataClass: "personal",
    taskId: scope.taskId, propertyId: scope.propertyId ?? undefined, region: scope.region, city: scope.city,
    status: scope.status, ruleKey: scope.ruleKey };
}
