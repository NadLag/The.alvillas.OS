import { z } from "zod";

export const auditExportRateLimitKey = "audit.export_rate_limit";
export const inventoryProcurementExportRateLimitKey = "inventory.procurement_export_rate_limit";

export const exportRateLimitSchema = z.strictObject({
  requests: z.number().int().min(1).max(60),
  window_seconds: z.number().int().min(1).max(86_400)
});

export const initialExportRateLimit = { requests: 5, window_seconds: 60 };
