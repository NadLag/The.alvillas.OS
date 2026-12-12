import {expect,test} from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import {withTenant} from "@/platform/db/tenant";
import {formatCurrencyAmount} from "@/i18n/format";
import {receivableAgingPageSchema} from "@/modules/finance/domain/receivable-aging";
import {receivableCollectionReceiptSchema} from "@/modules/finance/domain/receivable-collection";
import {actualReceivableAgingFixture,agingDate} from "../integration/support/receivable-aging";
import {openFieldFixture} from "./support/field-fixture";
import {datetimeLocalValue} from "./support/datetime-local";

test.use({serviceWorkers:"allow",timezoneId:"UTC",actionTimeout:30000,navigationTimeout:60000});
for(const locale of ["en","fr","ar"] as const)test(`Native current aging retains actual due dates, receipts and private state in ${locale}`,async({page,context},info)=>{
 test.skip(!process.env.DATABASE_URL,"Real local PostgreSQL required");test.setTimeout(300000);
 const field=await openFieldFixture(page,info,locale),origin=new URL(page.url()).origin;
 try{
  const account=await withTenant(field.db,field.organizationId,async tx=>{const task=await tx.operationTask.findUniqueOrThrow({where:{id:field.taskId}});return tx.userAccount.findUniqueOrThrow({where:{id:task.assignedToUserAccountId!}});}),f=await actualReceivableAgingFixture(field.db,field.db,{organizationId:field.organizationId,accountId:account.id}),purpose="Actual native overdue aging claim "+f.marker,
   first=await f.assign("100.01",agingDate(f.on,-3),purpose);await f.assign("7.00",null,"Actual native unscheduled claim "+f.marker);await f.assign("9.99",agingDate(f.on,1),"Actual native future claim "+f.marker);await f.collect(first.id,"33.33");
  const financial=()=>withTenant(field.db,field.organizationId,async tx=>({journals:await tx.$queryRaw<Array<{hash:string}>>`SELECT md5(to_jsonb(t)::text||t.xmin::text) hash FROM financial_transaction t ORDER BY 1`,postings:await tx.$queryRaw<Array<{hash:string}>>`SELECT md5(to_jsonb(t)::text||t.xmin::text) hash FROM posting t ORDER BY 1`,assignments:await tx.$queryRaw<Array<{hash:string}>>`SELECT md5(to_jsonb(t)::text||t.xmin::text) hash FROM receivable_assignment t ORDER BY 1`})),before=await financial(),path="/api/finance/receivables/aging",headers={Origin:origin};
  const response=await page.request.post(path,{headers,data:{currency:"MAD"}});expect(response.status()).toBe(200);expect(response.headers()["cache-control"]).toBe("private, no-store");expect(receivableAgingPageSchema.parse(await response.json()).source).toMatchObject({totalOutstanding:{amount:"83.67",currency:"MAD"},totalCount:"3"});
  await page.goto(`/${locale}/app`);await page.getByTestId("receivables-link").click();await page.setViewportSize({width:360,height:900});
  const view=page.getByTestId("receivable-aging-workspace"),total=view.getByTestId("receivable-aging-total"),amount=(value:string)=>formatCurrencyAmount(locale,value,"MAD");
  await expect(total).toHaveText(amount("83.67"));await expect(view.getByTestId("receivable-aging-item")).toHaveCount(3);await view.getByTestId("receivable-aging-band").selectOption("first_week");await view.getByTestId("receivable-aging-apply").click();await expect(total).toHaveText(amount("66.68"));await expect(view.getByTestId("receivable-aging-item")).toHaveCount(1);await expect(view.getByText(purpose,{exact:true})).toBeVisible();expect(await financial()).toEqual(before);
  await view.getByTestId("receivable-aging-refresh").click();await expect(total).toHaveText(amount("83.67"));
  await view.getByTestId("receivable-aging-search").fill(purpose);
  await view.getByTestId("receivable-aging-band").selectOption("first_week");
  await view.getByTestId("receivable-aging-apply").click();
  await expect(total).toHaveText(amount("66.68"));
  const collection=page.getByTestId("receivable-collection-workspace");await collection.getByTestId("receivable-collection-search").fill(purpose);await collection.getByTestId("receivable-collection-search-submit").click();await collection.getByTestId("receivable-collection-assignment").selectOption(first.id);await collection.getByTestId("receivable-collection-amount").fill("0.01");await collection.getByTestId("receivable-collection-method").selectOption("actual_bank");await collection.getByTestId("receivable-collection-destination").selectOption(f.bank.id);await collection.getByTestId("receivable-collection-at").fill(datetimeLocalValue(new Date(Date.now()-2000)));await collection.getByTestId("receivable-collection-purpose").fill("Actual native aging receipt "+f.marker);await collection.getByTestId("receivable-collection-review").click();await expect(collection.getByTestId("receivable-collection-evidence")).toBeVisible();await collection.getByTestId("receivable-collection-reason").fill("Confirm actual native aging receipt "+f.marker);await collection.getByTestId("receivable-collection-confirm").check();
  const pending=page.waitForResponse(reply=>new URL(reply.url()).pathname==="/api/finance/receivables/collections"&&reply.request().method()==="POST");await collection.getByTestId("receivable-collection-submit").click();const posted=await pending;expect(posted.status()).toBe(200);const receipt=receivableCollectionReceiptSchema.parse(await posted.json());
  await expect(total).toHaveText(amount("66.67"));
  await expect(view.getByTestId("receivable-aging-band")).toHaveValue("first_week");
  await expect(view.getByTestId("receivable-aging-search")).toHaveValue(purpose);
  await expect(view.getByTestId("receivable-aging-item")).toHaveCount(1);
  await view.getByTestId("receivable-aging-refresh").click();
  await expect(total).toHaveText(amount("83.66"));
  await f.correct(receipt.collection.id);await view.getByTestId("receivable-aging-refresh").click();await expect(total).toHaveText(amount("83.67"));const after=await financial();expect(after.journals).toHaveLength(before.journals.length+2);expect(after.journals).toEqual(expect.arrayContaining(before.journals));expect(after.postings).toHaveLength(before.postings.length+4);expect(after.postings).toEqual(expect.arrayContaining(before.postings));expect(after.assignments).toEqual(before.assignments);
  await page.addStyleTag({content:'[data-testid="receivable-page"] { font-size:200%; } [data-testid="receivable-page"] input,[data-testid="receivable-page"] select,[data-testid="receivable-page"] button { font-size:200%; }'});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth)).toBe(true);expect((await new AxeBuilder({page}).include('[data-testid="receivable-aging-workspace"]').analyze()).violations).toEqual([]);await expect(page.locator("html")).toHaveAttribute("dir",locale==="ar"?"rtl":"ltr");await page.screenshot({path:info.outputPath("receivable-current-aging.png"),fullPage:true});
  expect(await page.evaluate(marker=>Object.keys(sessionStorage).map(key=>sessionStorage.getItem(key)??"").some(value=>value.includes(marker)||value.includes("100.01")),f.marker)).toBe(false);
  await context.setOffline(true);await page.evaluate(()=>window.dispatchEvent(new Event("offline")));await expect(total).toHaveCount(0);await expect(view.getByTestId("receivable-aging-item")).toHaveCount(0);await context.setOffline(false);await page.evaluate(()=>window.dispatchEvent(new Event("online")));await expect(total).toHaveText(amount("83.67"));
  await withTenant(field.db,field.organizationId,tx=>tx.roleAssignment.updateMany({where:{userAccountId:account.id,archivedAt:null},data:{validTo:new Date(Date.now()-1000)}}));await page.evaluate(()=>window.dispatchEvent(new Event("focus")));await expect(total).toHaveCount(0);await expect(view.getByTestId("receivable-aging-item")).toHaveCount(0);expect((await page.request.post(path,{headers,data:{currency:"MAD"}})).status()).toBe(403);
 }finally{await field.db.$disconnect();}
});
