import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/platform/auth/session";
import { accountActorContextFromSession } from "@/platform/authz/session-context";
import { prisma } from "@/platform/db/client";
import { isSameOriginContentType } from "@/platform/http/same-origin";
import { readBoundedJsonRequest } from "@/platform/http/read-exact-response";
import { CutoverAccessError, rehearseCutover } from "@/platform/imports/cutover-rehearsal";
import { CutoverInputError } from "@/platform/imports/cutover";

const headers={"Cache-Control":"private, no-store"};
const fail=(status:number)=>NextResponse.json({error:"rehearsal_unavailable"},{status,headers});
const local=(host:string)=>["localhost","127.0.0.1","[::1]"].includes(host);

export async function POST(request:NextRequest) {
  // A local restore is sufficient for a rehearsal. Never expose the operator tool on a deployed site.
  const database=URL.parse(process.env.DATABASE_URL??"");
  if (process.env.VERCEL || !database || !local(database.hostname) || !local(request.nextUrl.hostname) ||
      !local(URL.parse(request.headers.get("origin")??"")?.hostname??"")) return fail(404);
  if (request.nextUrl.search || !isSameOriginContentType(request,"application/json")) return fail(403);
  const actor=await accountActorContextFromSession(await auth());
  if (!actor) return fail(401);
  let input:unknown;
  try { input=await readBoundedJsonRequest(request,8*1024*1024); }
  catch { return fail(400); }
  try { return NextResponse.json(await rehearseCutover(actor,input,prisma),{headers}); }
  catch (error) {
    if (error instanceof CutoverAccessError) return fail(403);
    if (error instanceof CutoverInputError) return fail(400);
    return fail(409);
  }
}
