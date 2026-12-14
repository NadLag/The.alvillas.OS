import {randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {resolve} from "node:path";
import {readFile} from "node:fs/promises";
import {PrismaClient} from "@prisma/client";
import {z} from "zod";
import {test,expect} from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import {withTenant} from "@/platform/db/tenant";
import {bootstrapOrganizationId} from "@/platform/identity/bootstrap";
import {chefShoppingResponseSchema} from "@/modules/services/domain/chef-shopping";
import {formatNumber} from "@/i18n/format";
import {chefCompensationContextSchema} from "@/modules/services/domain/chef-compensation";
import {chefMenuSchema} from "@/platform/config/chef-menu-policy";
import {chefTaskResponseSchema} from "@/modules/services/domain/chef-menu-view";
import {serviceCatalogPageResponseSchema,serviceCatalogPreviewResponseSchema} from "@/modules/services/domain/service-catalog-view";
import {e2eEmail,ensureE2EAccount,waitForE2EAdminLoginWindow,completeE2EAdminMfa} from "./support/auth";
import {nativeLeadBrowserFinancial,privateNativeLeadBrowserStorage} from "./support/crm-document-fixtures";
import {fieldBrowser} from "./support/field-browser";
import {storedFieldData} from "./support/field-storage";
import {fieldWorkSnapshotSchema} from "@/modules/reservations/domain/field-pull";
import {nativeServiceReplies} from "./support/native-service-replies";
import en from "../../messages/en.json" with {type:"json"};
import fr from "../../messages/fr.json" with {type:"json"};
import ar from "../../messages/ar.json" with {type:"json"};
const messages={en,fr,ar},fixtureSchema=z.object({organizationId:z.uuid(),propertyId:z.uuid(),orderId:z.uuid(),taskId:z.uuid(),taskViewGrantId:z.uuid(),emptyGrantId:z.uuid(),chefPersonId:z.uuid(),chefAssignmentId:z.uuid(),menu:chefMenuSchema}).strict();
for(const locale of["en","fr","ar"]as const)test("Canonical chef menu authoring and original assigned recipe in "+locale,async({page},info)=>{
 test.setTimeout(600000);const target=new URL(process.env.DATABASE_URL??"invalid:");if(process.env.VERCEL||process.env.VERCEL_ENV||!["127.0.0.1","localhost"].includes(target.hostname)||!(target.pathname==="/alvillas_automation_chef_menu_20261116"||process.env.GITHUB_ACTIONS==="true"&&target.pathname==="/alvillas_os"))throw Error("Owned migrated chef menu browser database required");
 const db=new PrismaClient(),email=e2eEmail("native-chef-menu-"+locale+"-"+randomUUID(),info.project.name),password=process.env.ADMIN_PASSWORD??"correct horse battery staple",m=messages[locale].ServiceCatalog,c=messages[locale].ChefMenu,o=messages[locale].ServiceOrders,errors:string[]=[];page.on("pageerror",error=>errors.push(error.name));page.setDefaultTimeout(30000);if(info.project.name==="field-mobile")await page.setViewportSize({width:360,height:800});
 try{
  await ensureE2EAccount(email,password,{permissionKeys:[],page});const account=await withTenant(db,bootstrapOrganizationId,tx=>tx.userAccount.findUniqueOrThrow({where:{organizationId_email:{organizationId:bootstrapOrganizationId,email}}}));await page.goto("/en/login");await waitForE2EAdminLoginWindow(page,email);await page.getByTestId("login-email").fill(email);await page.getByTestId("login-password").fill(password);await page.getByTestId("login-submit").click();await Promise.all([page.waitForURL(/\/en\/app/u,{timeout:30000}),completeE2EAdminMfa(page,email)]);
  const output=info.outputPath("native-chef-menu-fixture.private.json");await promisify(execFile)(process.execPath,[resolve("node_modules/tsx/dist/cli.mjs"),resolve("tests/e2e/support/chef-menu-fixture-worker.ts"),JSON.stringify({organizationId:bootstrapOrganizationId,accountId:account.id,personId:account.personId,guestLocale:locale,compensation:true,output})],{env:process.env,windowsHide:true,timeout:120000,maxBuffer:2*1024*1024});const f=fixtureSchema.parse(JSON.parse(await readFile(output,"utf8"))),before=await nativeLeadBrowserFinancial(db),reply=await nativeServiceReplies(page,"catalog"),orders=await nativeServiceReplies(page,"orders","chefTask"),reason="Actual private reviewed menu change "+randomUUID();
  let received=reply("page");await page.goto(`/${locale}/app/properties/${f.propertyId}/services`);expect((await received).status()).toBe(200);received=reply("page");await page.getByRole("button",{name:c.menuOnly,exact:true}).click();const menuPage=serviceCatalogPageResponseSchema.parse(await(await received).json());expect(menuPage.items).toHaveLength(1);expect(menuPage.items[0].orderTerms?.chef_menu).toEqual(f.menu);const details=page.getByTestId("chef-menu-details");await details.locator("summary").click();await expect(details).toContainText(f.menu.preparation[locale]);await expect(details).toContainText(f.menu.allergens[0].name[locale]);
  await page.getByRole("button",{name:m.edit,exact:true}).click();const editor=page.getByTestId("service-catalog-editor"),fields=editor.getByTestId("chef-menu-fields");await fields.getByRole("spinbutton",{name:c.servings,exact:true}).fill("6");const nextPreparation={en:"New separately reviewed cooking instructions",fr:"Nouvelles instructions de préparation approuvées",ar:"تعليمات تحضير جديدة تمت مراجعتها"};for(const language of["en","fr","ar"]as const)await fields.getByRole("textbox",{name:c.preparation[language],exact:true}).fill(nextPreparation[language]);await editor.getByRole("checkbox",{name:m.reviewCurrentRules,exact:true}).check();await editor.getByRole("textbox",{name:m.fields.reason,exact:true}).fill(reason);received=reply("review");await editor.getByRole("button",{name:m.review,exact:true}).click();const reviewed=serviceCatalogPreviewResponseSchema.parse(await(await received).json());expect(reviewed.entry.orderTerms?.chef_menu?.serving_quantity).toBe(6);expect(reviewed.entry.orderTerms?.chef_menu?.preparation).toEqual(nextPreparation);expect((await new AxeBuilder({page}).include('[data-testid="service-catalog-editor"]').analyze()).violations).toEqual([]);received=reply("publish");await editor.getByRole("button",{name:m.publish,exact:true}).click();expect((await received).status()).toBe(200);await expect(page.getByText(m.saved,{exact:true})).toBeVisible();expect(await nativeLeadBrowserFinancial(db)).toEqual(before);expect(await privateNativeLeadBrowserStorage(page)).not.toContain(reason);
  await page.goto("/"+locale+"/app/properties/"+f.propertyId+"/services/orders");const shopping=page.getByTestId("chef-shopping-list"),s=messages[locale].ChefShopping;await shopping.getByLabel(s.from,{exact:true}).fill("2031-05-01");await shopping.getByLabel(s.through,{exact:true}).fill("2031-05-03");received=orders("chefShopping");await shopping.getByRole("button",{name:s.generate,exact:true}).click();const listResponse=await received;expect(listResponse.status()).toBe(200);expect(listResponse.headers()["cache-control"]).toContain("no-store");const list=chefShoppingResponseSchema.parse(await listResponse.json());expect(list.items[0].quantity).toBe("0.200002");expect(list.orders).toEqual([expect.objectContaining({id:f.orderId,servings:"8",pricedUnits:"2"})]);await expect(shopping.locator("article")).toContainText(formatNumber(locale,"0.200002",{maximumFractionDigits:6}));expect((await new AxeBuilder({page}).include('[data-testid="chef-shopping-list"]').analyze()).violations).toEqual([]);expect(await nativeLeadBrowserFinancial(db)).toEqual(before);
  const manager=page.getByTestId("service-order-manager"),salary=messages[locale].ChefCompensation,team=messages[locale].Team;await manager.getByRole("button",{name:o.open,exact:true}).click();received=orders("original");await manager.getByRole("button",{name:o.readOriginal,exact:true}).click();expect((await received).status()).toBe(200);const contractAccess=manager.getByTestId("chef-compensation");received=orders("chefCompensation");await contractAccess.getByRole("button",{name:salary.read,exact:true}).click();const linked=chefCompensationContextSchema.parse(await(await received).json());expect(linked.personId).toBe(f.chefPersonId);await contractAccess.getByRole("link",{name:salary.configure,exact:true}).click();await expect(page).toHaveURL(new RegExp("/"+locale+"/app/team/"+f.chefPersonId+"$","u"));for(const[version,mode]of["PER_JOB","PER_HOUR","PER_MONTH","PERCENTAGE"].entries()){const assignment=page.getByTestId("team-assignment").filter({has:page.locator('input[name="assignmentId"][value="'+f.chefAssignmentId+'"]')});await assignment.getByText(team.changeCompensation,{exact:true}).click();const form=assignment.getByTestId("team-compensation-form");await form.locator('[name="mode"]').selectOption(mode);await form.locator('[name="amount"]').fill("30.00");await form.locator('[name="currency"]').fill("MAD");await form.locator('[name="effectiveFrom"]').fill("2020-01-0"+String(version+2));await form.locator('[name="reason"]').fill("Actual original Chef "+mode+" contract for browser acceptance");await form.getByRole("button",{name:team.save,exact:true}).click();await expect(form).toContainText(team.result.saved);await expect.poll(()=>withTenant(db,f.organizationId,tx=>tx.teamCompensation.count({where:{assignmentId:f.chefAssignmentId}}))).toBe(version+1);await page.reload();}
  const memberPage=page.getByTestId("team-member-page");
  await expect(memberPage.getByRole("heading",{level:1})).toBeVisible();
  await expect(memberPage.getByText("Actual original Chef PERCENTAGE contract for browser acceptance",{exact:true})).toBeVisible();
  expect(await nativeLeadBrowserFinancial(db)).toEqual(before);expect((await new AxeBuilder({page}).analyze()).violations).toEqual([]);
  await page.goto(`/${locale}/app/operations/${f.taskId}`);const panel=page.getByTestId("chef-task-recipe");received=orders("chefTask");await panel.getByRole("button",{name:c.readRecipe,exact:true}).click();const originalResponse=await received;expect(originalResponse.headers()["cache-control"]).toContain("no-store");const original=chefTaskResponseSchema.parse(await originalResponse.json());expect(original.menu.preparation).toEqual(f.menu.preparation);expect(original.menu.serving_quantity).toBe(f.menu.serving_quantity);expect(original.requirements).toMatchObject({servings:"8",ingredients:[{quantity:"0.200002"}]});expect(JSON.stringify(original)).not.toMatch(/internal_cost|approval_reference|allocation_rule_id|tax_rule_id|providers|totalAmount|financialPolicy/);await expect(panel).toContainText(f.menu.preparation[locale]);await expect(panel).not.toContainText(nextPreparation[locale]);expect((await new AxeBuilder({page}).include('[data-testid="chef-task-recipe"]').analyze()).violations).toEqual([]);expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:info.outputPath("native-chef-menu-"+locale+".png"),fullPage:true});
  await page.context().setOffline(true);await expect(panel).toContainText(o.states.offline);await expect(panel.locator("article")).toHaveCount(0);await page.context().setOffline(false);await expect(panel.getByRole("button",{name:c.readRecipe,exact:true})).toBeEnabled();received=orders("chefTask");await panel.getByRole("button",{name:c.readRecipe,exact:true}).click();expect((await received).status()).toBe(200);
  const native=await fieldBrowser(info);
  try {
   await native.context.addCookies(await page.context().cookies());
   await native.page.goto("/"+locale+"/app/field/validate/"+f.taskId);
   await expect.poll(async()=>z.array(z.object({task:fieldWorkSnapshotSchema})).parse(await storedFieldData(native.page,"proxyJobs")).find(row=>row.task.id===f.taskId)?.task.chefRecipe?.menu.preparation).toEqual(f.menu.preparation);
   await expect.poll(()=>native.page.evaluate(()=>Boolean(navigator.serviceWorker.controller))).toBe(true);
   await native.context.setOffline(true); await native.page.reload();
   await expect(native.page).toHaveURL(new RegExp("/"+locale+"/offline/field\\?view=supervised&task="+f.taskId+"$","u"));
   const cached=native.page.getByTestId("field-chef-recipe");
   await expect(cached).toContainText(f.menu.preparation[locale]);
   await expect(cached).not.toContainText(nextPreparation[locale]);await expect(cached.getByTestId("chef-order-requirements")).toContainText(formatNumber(locale,"0.200002",{maximumFractionDigits:6}));
   expect((await new AxeBuilder({page:native.page}).analyze()).violations).toEqual([]);
   expect(await native.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
   await native.page.screenshot({path:info.outputPath("native-chef-offline-"+locale+".png"),fullPage:true});
  } finally {await native.context.setOffline(false); await native.close();}
  const assigned = await fieldBrowser(info);
  const originalAssignment = await withTenant(db, f.organizationId, async tx => {
   const where = { id: f.taskId, organizationId: f.organizationId };
   const original = await tx.operationTask.findFirstOrThrow({ where, select: { assignedToUserAccountId: true, assignedToPersonId: true } });
   await tx.operationTask.update({ where, data: { assignedToUserAccountId: account.id, assignedToPersonId: account.personId } });
   return original;
  });
  try {
   await assigned.context.addCookies(await page.context().cookies());
   await assigned.page.goto(`/${locale}/app/field/${f.taskId}`);
   const onlineRecipe = assigned.page.getByTestId("chef-task-recipe");
   const openRecipe = onlineRecipe.getByRole("button", { name: c.readRecipe, exact: true });
   await expect(openRecipe).toBeEnabled();
   const [response] = await Promise.all([
    assigned.page.waitForResponse(reply => new URL(reply.url()).pathname === "/api/services/orders/chefTask" &&
     reply.request().method() === "POST"),
    openRecipe.click(),
   ]);
   expect(response.status()).toBe(200);
   expect(response.headers()["cache-control"]).toContain("no-store");
   await expect(onlineRecipe).toContainText(f.menu.preparation[locale]);
   await expect(onlineRecipe).not.toContainText(nextPreparation[locale]);
   await expect(onlineRecipe.getByTestId("chef-order-requirements")).toContainText(formatNumber(locale, "0.200002", { maximumFractionDigits: 6 }));
   expect((await new AxeBuilder({ page: assigned.page }).include('[data-testid="chef-task-recipe"]').analyze()).violations).toEqual([]);
   expect(await assigned.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
   await expect.poll(async () => z.array(z.object({ task: fieldWorkSnapshotSchema })).parse(await storedFieldData(assigned.page, "jobs"))
    .find(row => row.task.id === f.taskId)?.task.chefRecipe?.menu.preparation).toEqual(f.menu.preparation);
   await expect.poll(() => assigned.page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
   await assigned.context.setOffline(true);
   await assigned.page.reload();
   await expect(assigned.page).toHaveURL(new RegExp(`/${locale}/offline/field\\?task=${f.taskId}$`, "u"));
   const offlineRecipe = assigned.page.getByTestId("field-chef-recipe");
   await expect(offlineRecipe).toContainText(f.menu.preparation[locale]);
   await expect(offlineRecipe.getByTestId("chef-order-requirements")).toContainText(formatNumber(locale, "0.200002", { maximumFractionDigits: 6 }));
  } finally {
   try { await assigned.close(); } finally {
    await withTenant(db, f.organizationId, tx => tx.operationTask.update({
     where: { id: f.taskId, organizationId: f.organizationId }, data: originalAssignment,
    }));
   }
  }
  await page.bringToFront();await page.reload();received=orders("chefTask");await panel.getByRole("button",{name:c.readRecipe,exact:true}).click();expect((await received).status()).toBe(200);
  await expect(panel.locator("article")).toContainText(f.menu.preparation[locale]);
  await expect(panel.getByRole("button",{name:c.refreshRecipe,exact:true})).toBeEnabled();
  await withTenant(db,f.organizationId,tx=>tx.roleAssignment.updateMany({where:{organizationId:f.organizationId,userAccountId:account.id,id:{notIn:[f.taskViewGrantId,f.emptyGrantId]}},data:{archivedAt:new Date()}}));received=orders("chefTask");await panel.getByRole("button",{name:c.refreshRecipe,exact:true}).click();expect((await received).status()).toBe(200);await expect(panel).toContainText(f.menu.preparation[locale]);await withTenant(db,f.organizationId,tx=>tx.roleAssignment.update({where:{id:f.taskViewGrantId},data:{archivedAt:new Date()}}));received=orders("chefTask");await panel.getByRole("button",{name:c.refreshRecipe,exact:true}).click();expect((await received).status()).toBe(403);await expect(panel.locator("article")).toHaveCount(0);await expect(panel).toContainText(o.states.forbidden);expect(await privateNativeLeadBrowserStorage(page)).not.toContain(reason);expect(await nativeLeadBrowserFinancial(db)).toEqual(before);expect(errors).toEqual([]);
 }finally{await db.$disconnect();}
});
