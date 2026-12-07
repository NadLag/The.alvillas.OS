import {randomUUID} from "node:crypto";
import {expect,test} from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import {withTenant} from "@/platform/db/tenant";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {FinanceRepository} from "@/modules/finance/infrastructure/finance-repository";
import {propertyFinanceViewSchema} from "@/modules/finance/domain/property-finance";
import {accountantExportPolicyKey} from "@/modules/finance/domain/accountant-export-policy";
import {formatCurrencyAmount} from "@/i18n/format";
import {openFieldFixture} from "./support/field-fixture";
import {selectPaymentAccount} from "./support/payment-account-picker";
import en from "../../messages/en.json" with{type:"json"};
import fr from "../../messages/fr.json" with{type:"json"};
import ar from "../../messages/ar.json" with{type:"json"};

test.use({serviceWorkers:"allow",timezoneId:"UTC",actionTimeout:30000,navigationTimeout:60000});
for(const locale of["en","fr","ar"]as const)test(`Native property mortgage positions preserve exact source and opposite history in ${locale}`,async({page,context,browser},info)=>{
 test.skip(!process.env.DATABASE_URL,"Real local PostgreSQL required");test.setTimeout(240000);
 const catalog={en,fr,ar}[locale];
 const f=await openFieldFixture(page,info,locale),marker=randomUUID().slice(0,8),messages=catalog.PropertyFinance,origin=new URL(page.url()).origin,endpoint="/api/finance/property-finance/read",anonymous=await browser.newContext({baseURL:origin,storageState:{cookies:[],origins:[]}});
 try{
  const source=await withTenant(f.db,f.organizationId,async tx=>{
   const task=await tx.operationTask.findUniqueOrThrow({where:{id:f.taskId}}),account=await tx.userAccount.findUniqueOrThrow({where:{id:task.assignedToUserAccountId!}});await tx.property.update({where:{id:task.propertyId},data:{timezone:"UTC"}});
   const owner=await tx.owner.create({data:{organizationId:f.organizationId,displayName:"Actual property mortgage owner "+marker}});await tx.propertyOwner.create({data:{organizationId:f.organizationId,propertyId:task.propertyId,ownerId:owner.id}});
   const bank=await new FinanceRepository(tx,f.organizationId).ensureLedgerAccount({code:"PROPERTY_FINANCE_"+marker.toUpperCase(),name:"Actual mortgage bank "+marker,accountType:"ASSET_LOCATION",normalSide:"DEBIT"}),rules=new ConfigRuleRepository(tx,f.organizationId);
   for(const[key,value]of[["finance.expense_treatment",{default_treatment:"OWNER_PAID"}],["finance.approval_thresholds",{thresholds:[]}]]as const)await rules.createVersion({key,scopeType:"property",scopeId:task.propertyId,effectiveFrom:new Date("2020-01-01"),createdBy:account.id,value,reason:"Actual configured property mortgage accounting source"});
   await rules.createVersion({key:"finance.accounting_periods",scopeType:"organization",effectiveFrom:new Date("2020-01-01"),createdBy:account.id,value:{timezone:"UTC",allow_early_close:false,max_reopen_seconds:60},reason:"Actual property financial calendar for native posting"});
   await rules.createVersion({
     key: accountantExportPolicyKey, scopeType: "organization", effectiveFrom: new Date("2020-01-01"), createdBy: account.id,
     value: { source: "ORIGINAL_POSTED_FINANCIAL_SOURCES", reports: ["OWNER_STATEMENTS"], formats: ["CSV"],
       classifications: { income: { buckets: ["OWNER_REVENUE"], account_types: ["CLAIM_OWNERSHIP"], sides: ["CREDIT"] },
         expenses: { buckets: ["OWNER_EXPENSE"], account_types: ["CLAIM_OWNERSHIP"], sides: ["DEBIT"] } },
       capacity: { CSV: 1000, EXCEL: 1000, PDF: 1000 }, rate_limit: { requests: 20, window_seconds: 300 } },
     reason: "Explicit native KPI export authorization for the original property posting",
   });
   const now = await new FinanceRepository(tx, f.organizationId).clock();
   return { propertyId: task.propertyId, accountId: account.id, ownerId: owner.id, bankId: bank.id, bankName: bank.name,
     on: now.toISOString().slice(0, 10) };
  });
  const input={propertyId:source.propertyId,fromOn:source.on,toOn:source.on,currency:"MAD"},path=`/${locale}/app/properties/${source.propertyId}/finance`;
  expect((await anonymous.request.post(endpoint,{headers:{origin},data:input})).status()).toBe(401);expect((await page.request.post(endpoint,{headers:{origin:"https://foreign.example"},data:input})).status()).toBe(403);expect((await page.request.post(endpoint,{headers:{origin},data:{...input,organizationId:randomUUID()}})).status()).toBe(400);
  await page.goto(`/${locale}/app/properties/${source.propertyId}`);await page.getByTestId("property-finance-link").click();await expect(page.getByTestId("property-finance-content")).toBeVisible();await expect(page.getByTestId("property-finance-history")).toContainText(messages.noHistory);await page.getByTestId("property-finance-new-expense").click();
  const form=page.getByTestId("expense-draft-form");await expect(form).toBeVisible();await form.getByTestId("expense-amount").fill(locale==="ar"?"٠٫٠٧":"0,07");await form.getByTestId("expense-currency").selectOption("MAD");await form.getByTestId("expense-category").fill("mortgage");await form.getByTestId("expense-purpose").fill("Actual original property mortgage "+marker);await form.getByTestId("expense-occurred-on").fill(source.on);await selectPaymentAccount(form,"expense-funding-account",source.bankId);await form.getByTestId("expense-reason").fill("Actual configured native mortgage without invented principal or interest "+marker);await form.getByTestId("expense-create").click();await expect(page.getByTestId("expense-detail-page")).toBeVisible();const expenseId=new URL(page.url()).pathname.split("/").at(-1)!;await expect(page.getByTestId("expense-total")).toHaveText(formatCurrencyAmount(locale,"0.07","MAD"));
  await page.getByTestId("expense-submit-reason").fill("Submit the actual property mortgage with original treatment "+marker);await page.getByTestId("expense-submit").click();await expect(page.getByTestId("expense-post")).toBeVisible();await page.getByTestId("expense-post-reason").fill("Post the actual approved property mortgage "+marker);await page.getByTestId("expense-post").click();await expect(page.getByTestId("expense-void-form")).toBeVisible();
  const financial=()=>withTenant(f.db,f.organizationId,tx=>tx.$queryRaw<Array<{kind:string;id:string;xmin:string;body:unknown}>>`SELECT 'journal' AS kind,id::text,xmin::text,to_jsonb(t) AS body FROM financial_transaction t WHERE organization_id=${f.organizationId}::uuid UNION ALL SELECT 'posting',id::text,xmin::text,to_jsonb(p) FROM posting p WHERE organization_id=${f.organizationId}::uuid ORDER BY kind,id`),original=await financial();
  const response=await page.request.post(endpoint,{headers:{origin},data:input});expect(response.status()).toBe(200);expect(response.headers()["cache-control"]).toBe("private, no-store");const actual=propertyFinanceViewSchema.parse(await response.json());expect(actual.items).toHaveLength(2);expect(actual.items.every(item=>item.expenseId===expenseId&&item.amount==="0.07")).toBe(true);expect(actual.accounts.find(account=>account.id===source.bankId)?.closing).toBe("-0.07");
  await page.goto(path);await expect(page.getByTestId("property-finance-history").getByTestId("property-finance-movement")).toHaveCount(2);const bank=page.getByTestId("property-finance-account").filter({hasText:source.bankName});await expect(bank.getByTestId("property-finance-closing")).toHaveText(formatCurrencyAmount(locale,"-0.07","MAD"));expect(await financial()).toEqual(original);
  const filters=page.getByTestId("property-finance-filters");await filters.locator('[name="fromOn"]').fill(source.on);await filters.locator('[name="toOn"]').fill(source.on);await filters.getByRole("button").click();await expect(page.getByTestId("property-finance-history").getByTestId("property-finance-movement")).toHaveCount(2);expect(await financial()).toEqual(original);
  const reportLink=page.getByRole("link",{name:catalog.PerformanceReports.propertyTitle,exact:true});
  await reportLink.click();
  const report=page.getByTestId("property-performance-report");
  await expect(report.getByRole("heading",{name:catalog.PerformanceReports.profitAndLoss,exact:true})).toBeVisible();
  const reportFilters=report.locator("form");
  await reportFilters.locator('[name="fromOn"]').fill(source.on);
  await reportFilters.locator('[name="toOn"]').fill(source.on);
  await reportFilters.getByRole("button",{name:catalog.PerformanceReports.apply,exact:true}).click();
  const cost=report.locator("dt").filter({hasText:catalog.PerformanceReports.metric.ownerExpenses}).locator("xpath=following-sibling::dd[1]");
  await expect(cost).toHaveText(formatCurrencyAmount(locale,"0.07","MAD"));
  await expect(report.getByRole("heading",{name:catalog.PerformanceReports.stayPerformance,exact:true})).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("dir",locale==="ar"?"rtl":"ltr");
  const privateReport=await anonymous.newPage();
  await privateReport.goto(page.url());
  await expect(privateReport).toHaveURL(new RegExp("/"+locale+"/login(?:\\?|$)","u"));
  await expect(privateReport.getByTestId("property-performance-report")).toHaveCount(0);
  await privateReport.close();
  const witnessed=await withTenant(f.db,f.organizationId,tx=>tx.auditLog.findFirst({where:{organizationId:f.organizationId,
    actorId:source.accountId,resourceId:source.propertyId,propertyScopeId:source.propertyId,action:"finance.property_report.viewed",
    after:{path:["fromOn"],equals:source.on}},select:{id:true}}));
  expect(witnessed).toBeTruthy();

  const reportPath = `/${locale}/app/reports`;
  await page.goto(reportPath);
  const inventoryLink = page.getByRole("link", { name: catalog.ReportsWorkspace.inventoryReports, exact: true });
  await expect(inventoryLink).toHaveAttribute("href", reportPath + "/inventory");
  await inventoryLink.click();
  await expect(page.getByTestId("inventory-performance-report").getByRole("heading", { name: catalog.PerformanceReports.inventoryTitle, exact: true })).toBeVisible();
  await page.goto(reportPath);
  await page.getByRole("link", { name: catalog.ReportsWorkspace.kpiReports, exact: true }).click();
  const kpiPath = reportPath + "/kpis";
  const kpi = page.getByTestId("kpi-performance-report");
  const kpiFilters = kpi.locator("form");
  const period = source.on.slice(0, 7);
  await kpiFilters.locator('[name="propertyId"]').selectOption(source.propertyId);
  await kpiFilters.locator('[name="ownerId"]').selectOption(source.ownerId);
  await kpiFilters.locator('[name="period"]').fill(period);
  await kpiFilters.getByRole("button", { name: catalog.PerformanceReports.apply, exact: true }).click();
  await expect(kpiFilters.locator('[name="fromOn"]')).toHaveValue(period + "-01");
  const ownerResult = kpi.locator("dt").filter({ hasText: catalog.PerformanceReports.metric.ownerResult }).locator("xpath=following-sibling::dd[1]");
  await expect(ownerResult).toHaveText(formatCurrencyAmount(locale, "-0.07", "MAD"));
  const exportLink = kpi.locator(`a[href^="${kpiPath}/download/CSV?"]`);
  const href = await exportLink.getAttribute("href");
  if (!href) throw new Error("The native KPI report did not expose its authorized CSV download");
  const denied = await anonymous.request.get(href, { maxRedirects: 0 });
  expect(denied.status()).toBe(404);
  const download = page.waitForEvent("download");
  await exportLink.click();
  expect((await download).suggestedFilename()).toBe("alvillas-kpi-performance.csv");
  const exported = await withTenant(f.db, f.organizationId, tx => tx.auditLog.findFirst({ where: { organizationId: f.organizationId,
    actorId: source.accountId, resourceId: source.propertyId, propertyScopeId: source.propertyId, action: "finance.kpi_report.exported",
    after: { path: ["dimensions", "ownerId"], equals: source.ownerId } }, select: { id: true } }));
  expect(exported).toBeTruthy();
  expect(await financial()).toEqual(original);
  await page.goto(path);
  for(const link of await page.getByTestId("property-finance-source").all())await expect(link).toHaveAttribute("href",`/${locale}/app/expenses/${expenseId}`);await page.getByTestId("property-finance-source").first().click();await expect(page.getByTestId("expense-detail-page")).toBeVisible();await page.getByTestId("expense-void-reason").fill("Append the actual property mortgage opposite and retain originals "+marker);await page.getByTestId("expense-void").click();await expect(page.getByTestId("expense-void-form")).toHaveCount(0);
  const after=await financial();expect(after.filter(row=>original.some(sourceRow=>sourceRow.kind===row.kind&&sourceRow.id===row.id))).toEqual(original);await page.goto(path);await expect(page.getByTestId("property-finance-history").getByTestId("property-finance-movement")).toHaveCount(4);await expect(bank.getByTestId("property-finance-closing")).toHaveText(formatCurrencyAmount(locale,"0.00","MAD"));expect(await financial()).toEqual(after);
  await page.goto(`/${locale}/app/field/${f.taskId}`);const cashForm=page.getByTestId("field-cash");await expect(cashForm.getByTestId("field-cash-amount")).toBeEnabled();await cashForm.getByTestId("field-cash-amount").fill(locale==="ar"?"٠٫٠٩":"0,09");await cashForm.getByTestId("field-cash-payer").fill("Actual property guest "+marker);await cashForm.getByTestId("field-cash-purpose").fill("Actual native property service collection "+marker);await cashForm.getByTestId("field-cash-save").click();await expect.poll(()=>withTenant(f.db,f.organizationId,tx=>tx.cashCollection.count({where:{taskId:f.taskId}}))).toBe(1);await expect(cashForm.getByTestId("field-cash-receipt")).toHaveCount(1);
  const cash=await withTenant(f.db,f.organizationId,tx=>tx.cashCollection.findFirstOrThrow({where:{taskId:f.taskId},select:{id:true}})),withCash=await financial();expect(withCash.filter(row=>after.some(sourceRow=>sourceRow.kind===row.kind&&sourceRow.id===row.id))).toEqual(after);await page.goto(path);await expect(page.getByTestId("property-finance-movement")).toHaveCount(6);expect(propertyFinanceViewSchema.parse(await(await page.request.post(endpoint,{headers:{origin},data:input})).json()).items.filter(p=>p.reference==="CASH:"+cash.id)).toHaveLength(2);expect(await financial()).toEqual(withCash);
  const shell=await page.request.get(path);expect(await shell.text()).not.toContain(source.bankName);expect(await shell.text()).not.toContain("Actual original property mortgage "+marker);
  await page.addStyleTag({content:'[data-testid="property-finance-page"] { font-size:200%; } [data-testid="property-finance-page"] input,[data-testid="property-finance-page"] button,[data-testid="property-finance-page"] select { font-size:200%; }'});await page.screenshot({path:info.outputPath("actual-property-finance-200-percent.png"),fullPage:true});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth)).toBe(true);expect((await new AxeBuilder({page}).include('[data-testid="property-finance-page"]').analyze()).violations).toEqual([]);await expect(page.locator("html")).toHaveAttribute("dir",locale==="ar"?"rtl":"ltr");
  await context.setOffline(true);await page.evaluate(()=>window.dispatchEvent(new Event("offline")));await expect(page.getByTestId("property-finance-content")).toHaveCount(0);await expect(page.getByTestId("property-finance-page").getByRole("alert")).toHaveText(messages.offline);await context.setOffline(false);await page.evaluate(()=>window.dispatchEvent(new Event("online")));await expect(page.getByTestId("property-finance-content")).toBeVisible();
  await withTenant(f.db,f.organizationId,tx=>tx.property.update({where:{id:source.propertyId},data:{archivedAt:new Date()}}));await page.getByTestId("property-finance-refresh").click();await expect(page.getByTestId("property-finance-content")).toContainText(messages.archived);await expect(page.getByTestId("property-finance-new-expense")).toHaveCount(0);await expect(page.getByTestId("property-finance-movement")).toHaveCount(6);
  await withTenant(f.db,f.organizationId,tx=>tx.roleAssignment.updateMany({where:{organizationId:f.organizationId,userAccountId:source.accountId,archivedAt:null},data:{validTo:new Date(Date.now()-1000)}}));await page.evaluate(()=>window.dispatchEvent(new Event("focus")));await expect(page.getByTestId("property-finance-content")).toHaveCount(0);expect((await page.request.post(endpoint,{headers:{origin},data:input})).status()).toBe(403);expect(await financial()).toEqual(withCash);
 }finally{await anonymous.close();await f.db.$disconnect();}
});
