import { NextResponse, type NextRequest } from "next/server";
import { ZodError } from "zod";
import { auth } from "@/platform/auth/session";
import { accountActorContextFromSession } from "@/platform/authz/session-context";
import { readBoundedJsonRequest } from "@/platform/http/read-exact-response";
import { isSameOriginContentType } from "@/platform/http/same-origin";
import { GuestPrivacyConflict, GuestPrivacyDenied } from "@/modules/reservations/application/guest-privacy-access";
import { processGuestPrivacy } from "@/modules/reservations/application/guest-privacy-service";

const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
const fail = (status: number) => NextResponse.json({ error: "unavailable" }, { status, headers });

export async function POST(request: NextRequest, { params }: { params: Promise<{ operation: string }> }) {
  if (request.nextUrl.search || !isSameOriginContentType(request, "application/json")) return fail(403);
  const { operation } = await params;
  if (operation !== "request" && operation !== "decision" && operation !== "download") return fail(404);
  const actor = await accountActorContextFromSession(await auth());
  if (!actor) return fail(401);
  let input: unknown;
  try { input = await readBoundedJsonRequest(request, 4096); } catch { return fail(400); }
  try {
    const result = await processGuestPrivacy(actor, operation, input);
    return result.status === "DOWNLOADED"
      ? NextResponse.json(result.contacts, { headers: { ...headers, "Content-Disposition": 'attachment; filename="guest-contact.json"' } })
      : NextResponse.json(result, { headers });
  } catch (error) {
    if (error instanceof ZodError) return fail(400);
    if (error instanceof GuestPrivacyDenied) return fail(403);
    if (error instanceof GuestPrivacyConflict) return fail(409);
    return fail(503);
  }
}
