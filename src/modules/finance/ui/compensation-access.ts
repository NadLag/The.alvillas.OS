import "server-only";
import { redirect } from "next/navigation";
import { renderSession } from "@/platform/auth/render-session";
import { financeActorContextFromSession } from "../application/finance-access";

export async function requireCompensationSession(locale:string){
  const actor=await financeActorContextFromSession(await renderSession());if(!actor)redirect(`/${locale}/login`);return actor;
}
