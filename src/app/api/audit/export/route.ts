import type { NextRequest } from "next/server";
import { auditActorContextFromSession } from "@/modules/audit/application/audit-access";
import {
  AuditAuthorizationError,
  AuditExportConfigurationError,
  AuditExportRateLimitError,
  exportAuditHistoryCsv,
  parseAuditFilters
} from "@/modules/audit/application/audit-service";
import { auth } from "@/platform/auth/session";

export async function GET(request: NextRequest): Promise<Response> {
  const session = await auth();
  const ctx = await auditActorContextFromSession(session);

  if (!ctx) {
    return new Response("Unauthorized", { status: 401 });
  }

  const filters = parseAuditFilters({
    action: request.nextUrl.searchParams.get("action") ?? "",
    resourceType: request.nextUrl.searchParams.get("resourceType") ?? "",
    actorId: request.nextUrl.searchParams.get("actorId") ?? "",
    resourceId: request.nextUrl.searchParams.get("resourceId") ?? "",
    propertyScopeId: request.nextUrl.searchParams.get("propertyScopeId") ?? "",
    from: request.nextUrl.searchParams.get("from") ?? "",
    to: request.nextUrl.searchParams.get("to") ?? ""
  });

  try {
    const csv = await exportAuditHistoryCsv(ctx, filters, {
      requestId: request.headers.get("x-request-id") ?? crypto.randomUUID(),
      ipAddress: request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null
    });

    return new Response(csv, {
      headers: {
        "content-disposition": `attachment; filename="audit-history-${new Date().toISOString().slice(0, 10)}.csv"`,
        "content-type": "text/csv; charset=utf-8",
        "cache-control": "private, no-store"
      }
    });
  } catch (error) {
    if (error instanceof AuditAuthorizationError) {
      return new Response("Forbidden", { status: 403 });
    }
    if (error instanceof AuditExportRateLimitError) {
      return Response.json({ error: "rate_limited" }, {
        status: 429,
        headers: {
          "cache-control": "private, no-store",
          "retry-after": String(Math.max(1, Math.ceil((error.resetAt.getTime() - Date.now()) / 1000)))
        }
      });
    }
    if (error instanceof AuditExportConfigurationError) {
      return Response.json({ error: "configuration_unavailable" }, {
        status: 503, headers: { "cache-control": "private, no-store" }
      });
    }

    throw error;
  }
}
