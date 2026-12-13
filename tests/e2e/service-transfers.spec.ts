import {createCollectorWallet,grantCollectorWallet} from "../integration/support/collector-wallet";
import {formatNumber} from "@/i18n/format";
import {randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {resolve} from "node:path";
import {readFile} from "node:fs/promises";
import {PrismaClient} from "@prisma/client";
import {propertyInstant} from "@/modules/reservations/domain/operation-task";
import {z} from "zod";
import {test,expect} from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import {withTenant} from "@/platform/db/tenant";
import {bootstrapOrganizationId} from "@/platform/identity/bootstrap";
import {transferRequestSchema} from "@/platform/config/transfer-order-policy";
import {serviceOrderPreviewResponseSchema} from "@/modules/services/domain/service-order-view";
import {fieldWorkSnapshotSchema} from "@/modules/reservations/domain/field-pull";
import {e2eEmail,ensureE2EAccount,waitForE2EAdminLoginWindow,completeE2EAdminMfa} from "./support/auth";
import {fieldBrowser} from "./support/field-browser";
import {storedFieldData} from "./support/field-storage";
import {nativeServiceReplies} from "./support/native-service-replies";
import {privateNativeLeadBrowserStorage} from "./support/crm-document-fixtures";
import en from "../../messages/en.json" with {type:"json"};
import fr from "../../messages/fr.json" with {type:"json"};
import ar from "../../messages/ar.json" with {type:"json"};
const messages={en,fr,ar},fixtureSchema=z.object({organizationId:z.uuid(),propertyId:z.uuid(),orderId:z.uuid(),taskId:z.uuid(),reservationId:z.uuid(),serviceKey:z.string(),date:z.iso.date(),timezone:z.string(),personId:z.uuid(),bankId:z.uuid(),transfer:transferRequestSchema,rescheduleMinute:z.number().int().min(0).max(1439)}).strict();
for(const locale of["en","fr","ar"]as const)test("Original transfer, assigned driver cash and recoverable partial handover in "+locale,async({page},info)=>{
 test.setTimeout(600000);const target=new URL(process.env.DATABASE_URL??"invalid:");if(process.env.VERCEL||process.env.VERCEL_ENV||!["127.0.0.1","localhost"].includes(target.hostname)||!(target.pathname.startsWith("/alvillas_automation_")||process.env.GITHUB_ACTIONS==="true"&&target.pathname==="/alvillas_os"))throw Error("Owned migrated transfer browser database required");
 const db=new PrismaClient(),email=e2eEmail("native-transfer-"+locale+"-"+randomUUID(),info.project.name),password=process.env.ADMIN_PASSWORD??"correct horse battery staple",copy=messages[locale],errors:string[]=[];page.on("pageerror",error=>errors.push(error.name));page.setDefaultTimeout(30000);if(info.project.name==="field-mobile")await page.setViewportSize({width:360,height:800});
 try{
  await ensureE2EAccount(email,password,{permissionKeys:[],page});const account=await withTenant(db,bootstrapOrganizationId,tx=>tx.userAccount.findUniqueOrThrow({where:{organizationId_email:{organizationId:bootstrapOrganizationId,email}}}));await page.goto("/en/login");await waitForE2EAdminLoginWindow(page,email);await page.getByTestId("login-email").fill(email);await page.getByTestId("login-password").fill(password);await page.getByTestId("login-submit").click();await Promise.all([page.waitForURL(/\/en\/app/u),completeE2EAdminMfa(page,email)]);
  const output=info.outputPath("native-transfer-fixture.private.json");await promisify(execFile)(process.execPath,[resolve("node_modules/tsx/dist/cli.mjs"),resolve("tests/e2e/support/service-transfer-fixture-worker.ts"),JSON.stringify({organizationId:bootstrapOrganizationId,accountId:account.id,personId:account.personId,guestLocale:locale,output})],{env:process.env,windowsHide:true,timeout:120000,maxBuffer:2*1024*1024});const f=fixtureSchema.parse(JSON.parse(await readFile(output,"utf8")));
  await page.goto(`/${locale}/app/operations/${f.taskId}`);
  const dispatch = page.getByTestId("operation-assign-form");
  await expect(dispatch.getByLabel(copy.Operations.manage.startMinute, { exact: true })).toHaveValue(f.transfer.pickupTime);
  const reschedule = page.getByTestId("operation-reschedule-form");
  const rescheduleTime = [Math.floor(f.rescheduleMinute / 60), f.rescheduleMinute % 60]
    .map(part => String(part).padStart(2, "0")).join(":");
  await expect(reschedule.getByLabel(copy.Operations.manage.startMinute, { exact: true })).toHaveValue(rescheduleTime);
  await dispatch.getByRole("combobox", { name: copy.Operations.manage.worker, exact: true }).selectOption(f.personId);
  await dispatch.getByLabel(copy.Operations.manage.reason, { exact: true }).fill("Assign this driver to the original pickup time");
  const dispatched = page.waitForResponse(response => response.request().method() === "POST"
    && new URL(response.url()).pathname === `/${locale}/app/operations/${f.taskId}`);
  await dispatch.getByRole("button", { name: copy.Operations.manage.assign, exact: true }).click();
  expect((await dispatched).ok()).toBe(true);
  const [hours, minutes] = f.transfer.pickupTime.split(":").map(Number);
  await expect.poll(() => withTenant(db, f.organizationId, tx => tx.operationTask.findUniqueOrThrow({
    where: { id: f.taskId }, select: { assignedToPersonId: true, scheduledStart: true }
  }))).toEqual({ assignedToPersonId: f.personId, scheduledStart: propertyInstant(f.date, hours * 60 + minutes, f.timezone) });
  const replies=await nativeServiceReplies(page,"orders");let reply=replies("page");await page.goto("/"+locale+"/app/properties/"+f.propertyId+"/services/orders");expect((await reply).status()).toBe(200);await page.getByRole("button",{name:copy.ServiceOrders.add,exact:true}).click();const editor=page.getByTestId("service-order-editor");reply=replies("catalog");await editor.getByLabel(copy.ServiceOrders.fields.reservation,{exact:true}).selectOption(f.reservationId);expect((await reply).status()).toBe(200);await editor.getByLabel(copy.ServiceOrders.fields.service,{exact:true}).selectOption(f.serviceKey);await editor.getByLabel(copy.ServiceOrders.fields.serviceDate,{exact:true}).fill(f.date);await editor.getByLabel(copy.ServiceOrders.fields.lastServiceDate,{exact:true}).fill(f.date);await editor.getByLabel(copy.ServiceOrders.fields.quantity,{exact:true}).fill("2");await editor.getByLabel(copy.ServiceOrders.fields.guests,{exact:true}).fill("1");await editor.getByLabel(copy.ServiceOrders.fields.reason,{exact:true}).fill("Actual reviewed original pickup without another task or financial engine");const pickup=editor.getByTestId("transfer-request-fields");for(const key of["pickup","destination","pickupTime","flightReference","instructions"]as const)await pickup.getByLabel(copy.Transfers[key],{exact:true}).fill(f.transfer[key]??"");reply=replies("review");await editor.getByRole("button",{name:copy.ServiceOrders.review,exact:true}).click();expect(serviceOrderPreviewResponseSchema.parse(await(await reply).json()).request.transfer).toEqual(f.transfer);const before=await withTenant(db,f.organizationId,tx=>tx.financialTransaction.count());await editor.getByRole("button",{name:copy.ServiceOrders.confirmRequest,exact:true}).click();await expect(page.getByTestId("service-order-editor")).toHaveCount(0);expect(await withTenant(db,f.organizationId,tx=>tx.financialTransaction.count())).toBe(before);
  const native=await fieldBrowser(info);try{
   await native.context.addCookies(await page.context().cookies());await native.page.goto(new URL("/"+locale+"/app/field/"+f.taskId,page.url()).href);await expect(native.page.getByTestId("transfer-details")).toContainText(f.transfer.pickup);await expect.poll(async()=>z.array(z.object({task:fieldWorkSnapshotSchema})).parse(await storedFieldData(native.page,"jobs")).find(row=>row.task.id===f.taskId)?.task.transferRequest?.transfer).toEqual(f.transfer);await expect.poll(()=>native.page.evaluate(()=>Boolean(navigator.serviceWorker.controller))).toBe(true);await expect.poll(()=>native.page.evaluate(async()=>Boolean(await caches.match("/"+document.documentElement.lang+"/offline/field")))).toBe(true);
   const cash=native.page.getByTestId("field-cash");await expect(cash.getByTestId("field-cash-amount")).toBeEnabled();await cash.getByTestId("field-cash-amount").fill("240.00");await cash.getByTestId("field-cash-payer").fill("Actual original transfer cash payer");await cash.getByTestId("field-cash-purpose").fill("Actual original transfer cash proceeds");await native.context.setOffline(true);await cash.getByTestId("field-cash-save").click();await expect(cash.getByTestId("field-cash-queued")).toBeVisible();await native.page.reload();await expect(native.page).toHaveURL(new RegExp("/"+locale+"/offline/field\\?task="+f.taskId+"$","u"));await expect(native.page.getByTestId("transfer-details")).toContainText(copy.Transfers.title);await expect(native.page.getByTestId("transfer-details")).toContainText(f.transfer.pickup);await expect(native.page.getByTestId("transfer-details")).not.toContainText(formatNumber(locale,"240.00",{minimumFractionDigits:2,maximumFractionDigits:2}));expect((await new AxeBuilder({page:native.page}).analyze()).violations).toEqual([]);await native.context.setOffline(false);await native.page.evaluate(()=>window.dispatchEvent(new Event("focus")));await expect.poll(()=>withTenant(db,f.organizationId,tx=>tx.cashCollection.count({where:{organizationId:f.organizationId,taskId:f.taskId}}))).toBe(1);
  }finally{await native.context.setOffline(false);await native.close();}
  await page.bringToFront();const receipt=await withTenant(db,f.organizationId,tx=>tx.cashCollection.findFirstOrThrow({where:{organizationId:f.organizationId,taskId:f.taskId},include:{transaction:{include:{postings:true}}}}));expect(receipt.collectorPersonId).toBe(f.personId);expect(receipt.amount.toFixed(2)).toBe("240.00");expect(receipt.transaction.postings).toHaveLength(2);const original=await withTenant(db,f.organizationId,tx=>tx.$queryRaw`SELECT id,xmin::text,md5(to_jsonb(j)::text) AS body FROM financial_transaction j WHERE id=${receipt.transactionId}::uuid`);
  await page.goto("/"+locale+"/app/finance/transfers?cashCollectionId="+receipt.id+"&to="+f.bankId+"&historyAfter="+receipt.transactionId);const form=page.getByTestId("financial-transfer-form");await expect(form.getByTestId("transfer-kind")).toHaveValue("CUSTODY_HANDOVER");await expect(form.getByTestId("transfer-amount")).toBeEnabled();await form.getByTestId("transfer-amount").fill("100.13");const purpose="Actual partial custody handover "+randomUUID();await form.getByTestId("transfer-purpose").fill(purpose);await form.getByTestId("transfer-reason").fill("Actual 100.13 cash physically handed over from the original driver");
  let lost=false;await page.route(url=>url.pathname.endsWith("/app/finance/transfers"),async route=>{if(!lost&&route.request().method()==="POST"&&route.request().headers()["next-action"]){const response=await route.fetch();if(response.status()!==200){await route.fulfill({response});return;}lost=true;await route.abort("connectionfailed");}else await route.continue();});await form.getByTestId("transfer-submit").click();await expect(page.getByRole("button",{name:copy.FinancialTransfers.recover,exact:true})).toBeVisible();expect(lost).toBe(true);await page.getByRole("button",{name:copy.FinancialTransfers.recover,exact:true}).click();await expect(page.getByTestId("transfer-saved")).toBeVisible();await expect(page.getByTestId("custody-available")).toContainText(formatNumber(locale,"139.87",{minimumFractionDigits:2,maximumFractionDigits:2}));await expect(page.getByTestId("transfer-row").filter({hasText:purpose})).toHaveCount(1);
  await form.getByTestId("transfer-amount").fill("139.87");const remainder="Actual remaining custody handover "+randomUUID();await form.getByTestId("transfer-purpose").fill(remainder);await form.getByTestId("transfer-reason").fill("Hand over only the remaining original custody once");await form.getByTestId("transfer-submit").click();await expect(page.getByTestId("custody-available")).toContainText(formatNumber(locale,"0.00",{minimumFractionDigits:2,maximumFractionDigits:2}));await expect(form.getByTestId("transfer-submit")).toBeDisabled();expect((await new AxeBuilder({page}).analyze()).violations).toEqual([]);expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  for(const label of[remainder,purpose]){const row=page.getByTestId("transfer-row").filter({hasText:label});await row.getByRole("textbox").fill("Reverse the actual handover through its immutable native opposite");await row.getByRole("button",{name:copy.FinancialTransfers.void,exact:true}).click();await expect(row.getByTestId("transfer-status")).toHaveText(copy.FinancialTransfers.reversed);}await expect(page.getByTestId("custody-available")).toContainText(formatNumber(locale,"240.00",{minimumFractionDigits:2,maximumFractionDigits:2}));expect(await withTenant(db,f.organizationId,tx=>tx.$queryRaw`SELECT id,xmin::text,md5(to_jsonb(j)::text) AS body FROM financial_transaction j WHERE id=${receipt.transactionId}::uuid`)).toEqual(original);const storage=await privateNativeLeadBrowserStorage(page);for(const value of[f.transfer.pickup,purpose,remainder])expect(storage).not.toContain(value);expect(errors).toEqual([]);

  const wallet = await withTenant(db, f.organizationId, async tx => {
    await grantCollectorWallet(tx, f.organizationId, account.id, f.personId);
    return createCollectorWallet(tx, f.organizationId, receipt.collectorPersonId, account.id);
  });
  await page.setViewportSize({width:360,height:800});
  await page.goto("/"+locale+"/app/finance/transfers?cashCollectionId="+receipt.id+"&to="+f.bankId);
  await expect(form.getByTestId("transfer-amount")).toBeEnabled();
  await form.getByTestId("transfer-amount").fill("100.13");
  const deposit = "Actual bank deposit before retention "+randomUUID();
  await form.getByTestId("transfer-purpose").fill(deposit);
  await form.getByTestId("transfer-reason").fill("Deposit this portion of the original cash receipt");
  await form.getByTestId("transfer-submit").click();
  await expect(page.getByTestId("custody-available")).toContainText(formatNumber(locale,"139.87",{minimumFractionDigits:2,maximumFractionDigits:2}));
  const search = page.getByTestId("transfer-account-search");
  await search.locator("input").fill(wallet.account.name);
  await search.getByRole("button").click();
  await expect.poll(()=>new URL(page.url()).searchParams.get("q")).toBe(wallet.account.name);
  await form.getByTestId("transfer-to").selectOption(wallet.account.id);
  await expect(form.getByTestId("transfer-kind")).toHaveValue("CUSTODY_RETENTION");
  const consent = form.getByTestId("confirm-retention");
  await expect(consent).not.toBeChecked();
  await form.getByTestId("transfer-amount").fill("139.87");
  const held = "Original driver expense funds "+randomUUID();
  await form.getByTestId("transfer-purpose").fill(held);
  await form.getByTestId("transfer-reason").fill("Authorize the original driver to retain the remaining funds for approved expenses");
  await form.getByTestId("transfer-submit").click();
  await expect(consent).toBeFocused();
  await consent.check();
  expect((await new AxeBuilder({page}).analyze()).violations).toEqual([]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await form.getByTestId("transfer-submit").click();
  await expect(page.getByTestId("custody-available")).toContainText(formatNumber(locale,"0.00",{minimumFractionDigits:2,maximumFractionDigits:2}));
  await expect(form.getByTestId("transfer-submit")).toBeDisabled();
  const retained = page.getByTestId("transfer-row").filter({hasText:held});
  await expect(retained).toHaveCount(1);
  await expect(retained).toContainText(copy.FinancialTransfers.kinds.CUSTODY_RETENTION);
  const credit = await withTenant(db,f.organizationId,tx=>tx.posting.findMany({where:{organizationId:f.organizationId,ledgerAccountId:wallet.account.id,bucket:"CUSTODY_RETENTION"}}));
  expect(credit).toHaveLength(1);
  expect(credit[0].side).toBe("DEBIT");
  expect(credit[0].amount.toFixed(2)).toBe("139.87");
  expect(credit[0].dimensions).toMatchObject({custody_collection_id:receipt.id});
  for(const label of [held,deposit]){
   const row=page.getByTestId("transfer-row").filter({hasText:label});
   await row.getByRole("textbox").fill("Record the exact opposite for the original movement");
   await row.getByRole("button",{name:copy.FinancialTransfers.void,exact:true}).click();
   await expect(row.getByTestId("transfer-status")).toHaveText(copy.FinancialTransfers.reversed);
  }
  await expect(page.getByTestId("custody-available")).toContainText(formatNumber(locale,"240.00",{minimumFractionDigits:2,maximumFractionDigits:2}));
  const privateState=await privateNativeLeadBrowserStorage(page);
  for(const value of [held,deposit,wallet.account.name])expect(privateState).not.toContain(value);
  expect(errors).toEqual([]);
 }finally{await db.$disconnect();}
});
