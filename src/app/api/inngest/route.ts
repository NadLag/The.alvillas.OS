import { serve } from "inngest/next";
import { inngest, inngestFunctions } from "@/platform/events/inngest-functions";
import { isQaAcceptance } from "@/platform/env/qa";

export const runtime = "nodejs";
export const maxDuration = 300;
const unavailable = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
export const { GET, POST, PUT } = isQaAcceptance()
  ? { GET: unavailable, POST: unavailable, PUT: unavailable }
  : serve({ client: inngest, functions: inngestFunctions, serveOrigin: process.env.APP_URL, servePath: "/api/inngest" });
