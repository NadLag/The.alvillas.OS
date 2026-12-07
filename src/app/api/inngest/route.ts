import { serve } from "inngest/next";
import { inngest, inngestFunctions } from "@/platform/events/inngest-functions";
import { inngestRuntime } from "@/platform/events/inngest-runtime";

export const runtime = "nodejs";
export const maxDuration = 300;
const handlers = serve({ client: inngest, functions: inngestFunctions,
  serveOrigin: process.env.APP_URL, servePath: "/api/inngest" });

function available<T extends (...args: never[]) => Promise<Response>>(handler: T) {
  return (...args: Parameters<T>) => inngestRuntime() === "disabled"
    ? Promise.resolve(new Response(null, { status: 404 }))
    : handler(...args);
}

export const GET = available(handlers.GET);
export const POST = available(handlers.POST);
export const PUT = available(handlers.PUT);
