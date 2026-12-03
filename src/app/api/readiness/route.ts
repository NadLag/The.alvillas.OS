import { NextResponse } from "next/server";
import { checkReadiness } from "@/platform/health/readiness";

export const runtime = "nodejs";

export async function GET() {
  const { status, service, checks } = await checkReadiness();
  return NextResponse.json({
    status,
    service,
    checks: checks.map(({ name, status, required }) => ({ name, status, required }))
  }, {
    status: status === "ready" ? 200 : 503,
    headers: { "Cache-Control": "no-store" }
  });
}
