import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { withTenant } from "@/platform/db/tenant";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";
import { cutoverHeaders, planCutover } from "@/platform/imports/cutover";
import { cutoverPacket } from "../support/cutover-source";
import { completeE2EAdminMfa, e2eEmail, ensureE2EAdmin, waitForE2EAdminLoginWindow } from "./support/auth";

test("rehearsal requires a local signed-in operator and returns only the rolled-back receipt",async({page},info)=>{
  test.setTimeout(180_000);
  const target=new URL(process.env.DATABASE_URL??"about:blank");
  if(!["127.0.0.1","localhost"].includes(target.hostname) ||
    !(target.pathname.startsWith("/alvillas_automation_") || (process.env.GITHUB_ACTIONS==="true"&&target.pathname==="/alvillas_os"))) {
    throw new Error("Isolated database required");
  }
  const org=bootstrapOrganizationId,db=new PrismaClient();
  const email=e2eEmail("source-"+randomUUID().slice(0,8),info.project.name);
  const password=randomUUID()+"-Qa!";
  try {
    await ensureE2EAdmin(email,password);
    await page.goto("/en/login");
    const origin=new URL(page.url()).origin;
    const post=(data:unknown,from=origin)=>page.request.post(origin+"/api/operations/cutover/rehearse",{
      headers:{origin:from},data,maxRedirects:0
    });
    expect((await post({})).status()).toBe(401);
    await waitForE2EAdminLoginWindow(page,email);
    await page.getByTestId("login-email").fill(email);
    await page.getByTestId("login-password").fill(password);
    await page.getByTestId("login-submit").click();
    await completeE2EAdminMfa(page,email);
    await expect(page).toHaveURL(/\/en\/app$/u);
    const packet=await withTenant(db,org,async tx=>{
      const owner=await tx.owner.create({data:{organizationId:org,displayName:"Source "+randomUUID()}});
      const city=await tx.city.create({data:{organizationId:org,name:"Source "+randomUUID()}});
      return cutoverPacket({org,owner:owner.id,city:city.id});
    });
    const name="Atlas "+randomUUID();
    packet.properties=packet.properties.replace("Villa, Atlas",name);
    packet.openings=cutoverHeaders.openings;
    packet.stock=cutoverHeaders.stock;
    packet.prices=cutoverHeaders.prices;
    packet.manifest={...packet.manifest,openingRows:0,controls:[],stockRows:0,usable:"0",damaged:"0",prices:0};
    const digest=planCutover(packet).digest;
    const count=()=>withTenant(db,org,tx=>tx.property.count({where:{organizationId:org,name}}));
    expect(await count()).toBe(0);
    expect((await post(packet,"https://foreign.invalid")).status()).toBe(404);
    expect((await post(cutoverPacket())).status()).toBe(403);
    const bad=await post({...packet,ownership:packet.ownership.replace("10000","9999")});
    expect(bad.status()).toBe(400);
    expect(await bad.json()).toEqual({error:"rehearsal_unavailable"});
    for(let attempt=0;attempt<2;attempt++){
      const receipt=await post(packet);
      expect(receipt.status()).toBe(200);
      expect(receipt.headers()["cache-control"]).toContain("no-store");
      expect(await receipt.json()).toEqual({rolledBack:true,digest,properties:1,inventory:0,priceLists:0,journals:0,postings:0});
      expect(await count()).toBe(0);
    }
  } finally { await db.$disconnect(); }
});
