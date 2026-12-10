import {randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {resolve} from "node:path";
import {readFile} from "node:fs/promises";
import {PrismaClient} from "@prisma/client";
import {z} from "zod";
import {test,expect} from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import {nativePrivateReplies} from "./support/native-service-replies";
import {withTenant} from "@/platform/db/tenant";
import {bootstrapOrganizationId} from "@/platform/identity/bootstrap";
import {inventoryProcurementListSchema} from "@/modules/inventory/domain/procurement-list";
import {inventoryProcurementExportRateLimitKey} from "@/platform/rate-limit/export-policy";
import {e2eEmail,ensureE2EAccount,waitForE2EAdminLoginWindow,completeE2EAdminMfa} from "./support/auth";
import {exhaustExportAllowance} from "./support/exhaust-export-allowance";
import en from "../../messages/en.json" with {type:"json"};
import fr from "../../messages/fr.json" with {type:"json"};
import ar from "../../messages/ar.json" with {type:"json"};
test.describe.configure({retries:0});
const messages={en,fr,ar},fixtureSchema=z.object({sourceId:z.uuid(),sourceLabel:z.string(),itemKey:z.string(),financialCount:z.number()}).passthrough();
for(const locale of["en","fr","ar"]as const)test("Actual procurement shortage and authorized current CSV export in "+locale,async({page},info)=>{
 test.setTimeout(600000);const target=new URL(process.env.DATABASE_URL??"invalid:");if(process.env.VERCEL||process.env.VERCEL_ENV||!["127.0.0.1","localhost"].includes(target.hostname)||!(target.pathname==="/alvillas_automation_inventory_movements_20261117"||process.env.GITHUB_ACTIONS==="true"&&target.pathname==="/alvillas_os"))throw Error("Owned migrated procurement browser database required");
 const reply=await nativePrivateReplies(page,"/api/inventory/procurement/"),db=new PrismaClient(),email=e2eEmail("native-procurement-"+locale+"-"+randomUUID(),info.project.name),password=process.env.ADMIN_PASSWORD??"correct horse battery staple",m=messages[locale].InventoryProcurement,pickerCopy=messages[locale].InventoryMovements,errors:string[]=[];page.on("pageerror",error=>errors.push(error.name));page.setDefaultTimeout(30000);if(info.project.name==="field-mobile")await page.setViewportSize({width:360,height:800});
 try{
  await ensureE2EAccount(email,password,{permissionKeys:["inventory_movement:view","inventory_movement:create","inventory_item:view","inventory_location:view","property:view","config_rule:view","config_rule:configure","issue:create","inventory_movement:export","inventory_item:export","inventory_location:export","config_rule:export"],page});const account=await withTenant(db,bootstrapOrganizationId,tx=>tx.userAccount.findUniqueOrThrow({where:{organizationId_email:{organizationId:bootstrapOrganizationId,email}}})),output=info.outputPath("native-procurement-fixture.private.json");await promisify(execFile)(process.execPath,[resolve("node_modules/tsx/dist/cli.mjs"),resolve("tests/e2e/support/inventory-movement-fixture-worker.ts"),JSON.stringify({organizationId:bootstrapOrganizationId,accountId:account.id,personId:account.personId,guestLocale:locale,reorder:true,output})],{env:process.env,windowsHide:true,timeout:120000,maxBuffer:2*1024*1024});const f=fixtureSchema.parse(JSON.parse(await readFile(output,"utf8")));
  await page.goto("/en/login");await waitForE2EAdminLoginWindow(page,email);await page.getByTestId("login-email").fill(email);await page.getByTestId("login-password").fill(password);await page.getByTestId("login-submit").click();await Promise.all([page.waitForURL(/\/en\/app/u),completeE2EAdminMfa(page,email)]);await page.goto("/"+locale+"/app/inventory/procurement");const panel=page.getByTestId("inventory-procurement-manager");
  async function choose(){await panel.getByRole("button",{name:m.chooseLocation,exact:true}).click();const picker=page.getByTestId("inventory-movement-source-picker");await picker.getByLabel(pickerCopy.search,{exact:true}).fill(f.sourceLabel);await picker.getByRole("button",{name:pickerCopy.searchAction,exact:true}).click();const response=reply("page");await picker.getByRole("button").filter({hasText:f.sourceLabel}).click();const actual=await response;expect(actual.status()).toBe(200);expect(actual.headers()["cache-control"]).toContain("no-store");return inventoryProcurementListSchema.parse(await actual.json());}
  expect((await choose()).items.find(row=>row.key===f.itemKey)).toMatchObject({condition:"READY",requirement:{basis:"AVAILABLE",current:"14",suggestedQuantity:"6"}});await expect(panel.getByTestId("inventory-procurement-row")).toHaveCount(1);expect((await new AxeBuilder({page}).analyze()).violations).toEqual([]);expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:info.outputPath("native-procurement-"+locale+".png"),fullPage:true});
  const response=reply("export"),download=page.waitForEvent("download");await panel.getByRole("button",{name:m.download,exact:true}).click();expect((await response).status()).toBe(200);const saved=await download;expect(saved.suggestedFilename()).toBe(m.filename);const path=info.outputPath("native-procurement.csv");await saved.saveAs(path);const csv=await readFile(path,"utf8");expect(csv).toContain(f.itemKey);expect(csv).toContain('"6"');expect(csv).toContain(m.quantity);
  const allowance = await exhaustExportAllowance({
   organizationId: bootstrapOrganizationId, ruleKey: inventoryProcurementExportRateLimitKey, actorBucket: `inventory.procurement.export:${account.id}`
  });
  const throttled = reply("export");
  await panel.getByRole("button", { name: m.download, exact: true }).click();
  const limited = await throttled;
  expect(limited.status()).toBe(429);
  expect(await limited.json()).toEqual({ error: "rate_limited" });
  expect(Number(limited.headers()["retry-after"])).toBeGreaterThan(0);
  expect(Number(limited.headers()["retry-after"])).toBeLessThanOrEqual(allowance);
  await expect(panel.getByTestId("inventory-procurement-export-feedback")).toHaveText(m.exportRateLimited);
  await expect(panel.getByTestId("inventory-procurement-row")).toHaveCount(1);
  expect(await withTenant(db, bootstrapOrganizationId, tx => tx.auditLog.count({ where: {
   actorId: account.id, action: "inventory.procurement.exported", resourceId: f.sourceId
  } }))).toBe(1);
  expect(await withTenant(db,bootstrapOrganizationId,tx=>tx.financialTransaction.count({where:{organizationId:bootstrapOrganizationId}}))).toBe(f.financialCount);await page.context().setOffline(true);await expect(panel).toContainText(m.states.offline);await expect(panel).not.toContainText(f.itemKey);await page.context().setOffline(false);await expect(panel).toContainText(m.chooseHelp);await choose();const scope=bootstrapOrganizationId+"."+account.id;expect((await page.request.post("/api/inventory/procurement/page",{data:{locationId:f.sourceId},headers:{"x-alvillas-inventory-scope":scope,Origin:"https://foreign.invalid"}})).status()).toBe(403);await withTenant(db,bootstrapOrganizationId,tx=>tx.roleAssignment.updateMany({where:{organizationId:bootstrapOrganizationId,userAccountId:account.id},data:{archivedAt:new Date()}}));const denied=reply("page");await panel.getByRole("button",{name:m.refresh,exact:true}).click();expect((await denied).status()).toBe(403);await expect(panel).toContainText(m.states.forbidden);await expect(panel).not.toContainText(f.itemKey);expect(await page.evaluate(()=>JSON.stringify({local:{...localStorage},session:{...sessionStorage}}))).not.toContain(f.itemKey);expect(errors).toEqual([]);
 }finally{await page.context().setOffline(false);await db.$disconnect();}
});
