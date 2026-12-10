import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { withTenant, type TenantTransactionRunner } from "@/platform/db/tenant";
import { configuredWebsiteOrganization } from "./website-environment";
import { websiteLegalPageSchema, websiteLegalPolicyKey, websiteLegalPolicySchema } from "./website-policy";

export async function readWebsiteLegalPublication(db: TenantTransactionRunner, options: {
  env?: Parameters<typeof configuredWebsiteOrganization>[0]; now?: Date;
} = {}) {
  const organizationId = configuredWebsiteOrganization(options.env);
  if (!organizationId) return [];

  return withTenant(db, organizationId, async tx => {
    const rule = await new ConfigRuleRepository(tx, organizationId).resolve({
      key: websiteLegalPolicyKey,
      scopes: [{ scopeType: "organization", scopeId: null }],
      asOf: options.now ?? new Date()
    });
    const policy = websiteLegalPolicySchema.safeParse(rule?.parsedValue);
    if (rule?.lifecycle !== "ACTIVE" || !rule.createdBy || !policy.success) return [];

    return websiteLegalPageSchema.options.flatMap(document => {
      const copy = policy.data.pages[document];
      if (!copy) return [];
      return [{ document, en: copy.en, fr: copy.fr, ar: copy.ar }];
    });
  });
}
