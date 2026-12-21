import {randomUUID} from "node:crypto";
import {PrismaClient} from "@prisma/client";
import {test,expect,type Page,type ElementHandle} from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import {withTenant} from "@/platform/db/tenant";
import {bootstrapOrganizationId} from "@/platform/identity/bootstrap";
import {ConfigRuleRepository} from "@/platform/config/config-rule-repository";
import {guestHubIssueCommandSchema,guestHubRevokeCommandSchema,guestHubRecoveryResultSchema,guestHubPublicViewSchema} from "@/modules/guest-hub/domain/guest-hub-contract";
import {guestHubLinkPolicyKey} from "@/modules/guest-hub/domain/guest-hub-policy";
import { guestHubLinkDeliveryPolicyKey } from "@/platform/config/guest-hub-link-delivery-policy";
import { guestHubPropertyInformationKey } from "@/platform/config/guest-hub-property-information";
import { protectGuestHubPropertyInformation } from "@/platform/config/guest-hub-property-information-encryption";
import {prepareNativeGuestHubBrowserFixture,openNativeGuestHubWorkspace,nativeGuestHubResponse,retainNativeGuestHubResponses} from "./support/guest-hub-fixture";
import {e2eEmail,ensureE2EAccount,waitForE2EAdminLoginWindow,completeE2EAdminMfa} from "./support/auth";
import {nativeLeadBrowserFinancial,privateNativeLeadBrowserStorage} from "./support/crm-document-fixtures";
import {acknowledgementBarrier} from "./support/acknowledgement-barrier";
import {forwardBrowserPostOnce} from "./support/forward-browser-post";
import en from "../../messages/en.json" with {type:"json"};
import fr from "../../messages/fr.json" with {type:"json"};
import ar from "../../messages/ar.json" with {type:"json"};

const messages={en,fr,ar};
const response=nativeGuestHubResponse;
async function privateStorage(page:Page,values:string[]){const body=await privateNativeLeadBrowserStorage(page);for(const value of values)expect(body.includes(value)).toBe(false);}

for(const locale of["en","fr","ar"]as const)test("Actual scoped Guest Hub links recover original issuance and revoke guest access in "+locale,async({page,context,browser},info)=>{
 test.setTimeout(600000);const target=process.env.DATABASE_URL?new URL(process.env.DATABASE_URL):null;
 if(!target||!["127.0.0.1","localhost"].includes(target.hostname)||!(target.pathname.startsWith("/alvillas_automation_")||process.env.GITHUB_ACTIONS==="true"&&target.pathname==="/alvillas_os"))throw Error("Owned migrated244 Guest Hub browser database required");
 const db=new PrismaClient(),email=e2eEmail("native-guest-links-"+locale+"-"+randomUUID(),info.project.name),password=process.env.ADMIN_PASSWORD??"correct horse battery staple",t=messages[locale].GuestLinkManagement,g=messages[locale].GuestAccess,errors:string[]=[];
 page.on("pageerror",error=>errors.push(error.name));page.setDefaultTimeout(30000);const visitor=await browser.newContext({baseURL:info.project.use.baseURL,viewport:info.project.name==="field-mobile"?{width:360,height:800}:{width:1280,height:900}});
 await retainNativeGuestHubResponses(context);await retainNativeGuestHubResponses(visitor);
 try{
  expect((await db.$queryRaw<Array<{count:number}>>`SELECT count(*)::int AS count FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`)[0].count).toBeGreaterThanOrEqual(244);
  await ensureE2EAccount(email,password,{permissionKeys:[],page});const account=await withTenant(db,bootstrapOrganizationId,tx=>tx.userAccount.findUniqueOrThrow({where:{organizationId_email:{organizationId:bootstrapOrganizationId,email}}}));
  await page.goto("/en/login");await waitForE2EAdminLoginWindow(page,email);await page.getByTestId("login-email").fill(email);await page.getByTestId("login-password").fill(password);await page.getByTestId("login-submit").click();await Promise.all([page.waitForURL(/\/en\/app/u,{timeout:30000}),completeE2EAdminMfa(page,email)]);
  const financial=await nativeLeadBrowserFinancial(db),fixture=await prepareNativeGuestHubBrowserFixture({organizationId:bootstrapOrganizationId,accountId:account.id,personId:account.personId,guestLocale:locale,output:info.outputPath("native-guest-hub-fixture.private.json")}),origin=new URL(page.url()).origin,scope=fixture.organizationId+"."+account.id,nonceRoot="alvillas:guest-hub:"+scope+":"+fixture.reservation.id,issueKey=nonceRoot+":issue",reason="Explicit native Guest Hub access "+locale+" "+randomUUID();
  const guestInformation = {
    supportPhone: "+212612345678",
    instructions: {
      en: "Meet at reception.\nUse the garden entrance after 8 pm.",
      fr: "Rendez-vous à la réception.\nUtilisez l’entrée du jardin après 20 h.",
      ar: "توجه إلى الاستقبال.\nاستخدم مدخل الحديقة بعد الثامنة مساءً."
    },
    wifi: { network: "Owned test Wi-Fi", password: randomUUID() }
  };
  await withTenant(db, fixture.organizationId, tx => new ConfigRuleRepository(tx, fixture.organizationId).createVersion({
    key: guestHubPropertyInformationKey, scopeType: "property", scopeId: fixture.property.id, createdBy: account.id,
    effectiveFrom: new Date("2020-01-01"), value: protectGuestHubPropertyInformation(guestInformation, fixture.organizationId, fixture.property.id),
    reason: "Publish synthetic villa details for the original Guest Hub journey"
  }));
  if (locale === "ar") {
    await withTenant(db, fixture.organizationId, async tx => {
      await tx.reservation.update({ where: { id: fixture.reservation.id }, data: { guestPhone: "+212612345678" } });
      await new ConfigRuleRepository(tx, fixture.organizationId).createVersion({
        key: guestHubLinkDeliveryPolicyKey, scopeType: "property", scopeId: fixture.property.id, createdBy: account.id,
        effectiveFrom: new Date("2020-01-01"), value: {
          source: "ORIGINAL_RESERVATION_CONTACT", channels: ["WHATSAPP"], approval_reference: "Synthetic browser acceptance"
        }, reason: "Allow a manual WhatsApp draft for the synthetic original reservation"
      });
    });
  }
  if(info.project.name==="field-mobile")await page.setViewportSize({width:360,height:800});
  await openNativeGuestHubWorkspace(page,fixture.reservation.id,async()=>{await page.goto(`/${locale}/app/reservations/${fixture.reservation.id}`);await page.getByTestId("reservation-guest-access").click();});
  const panel=page.getByTestId("guest-link-manager"),form=page.getByTestId("guest-link-form"),history=page.getByTestId("guest-link-history");await expect(form).toBeVisible();await expect(history).toContainText(t.empty);expect(await page.evaluate(()=>document.documentElement.dir)).toBe(locale==="ar"?"rtl":"ltr");
  await form.getByRole("textbox").fill(reason);let reviewed=response(page,"issue/review");await page.getByTestId("guest-link-review").click();expect((await reviewed).status()).toBe(200);await expect(page.getByTestId("guest-link-review-record")).toContainText(reason);
  let nonce:string|null=null;
  if(locale==="en"){
   const unsent=acknowledgementBarrier();await page.route("**/api/guest-hub/issue/admit",async route=>{try{nonce=guestHubIssueCommandSchema.parse(route.request().postDataJSON()).idempotencyKey;await route.abort();unsent.resolve();}catch(error){unsent.reject(error);throw error;}});
   const attempted=page.waitForRequest(value=>new URL(value.url()).pathname==="/api/guest-hub/issue/admit"&&value.method()==="POST",{timeout:30000});await page.getByTestId("guest-link-confirm").click();await attempted;await unsent.promise;await page.unroute("**/api/guest-hub/issue/admit");await expect(page.getByTestId("guest-link-recover")).toBeVisible();expect(await withTenant(db,fixture.organizationId,tx=>tx.guestHubLink.count({where:{reservationId:fixture.reservation.id}}))).toBe(0);
   const unrecorded=response(page,"issue/recover");await page.reload();expect((await unrecorded).status()).toBe(200);await expect(page.getByTestId("guest-link-pending")).toContainText(t.unrecorded);expect(await page.evaluate(key=>sessionStorage.getItem(key),issueKey)).toBe(nonce);
   await form.getByRole("textbox").fill(reason);reviewed=response(page,"issue/review");await page.getByTestId("guest-link-review").click();expect((await reviewed).status()).toBe(200);
  }
  const accepted=acknowledgementBarrier();let sends=0;
  await page.route("**/api/guest-hub/issue/admit",async route=>{try{const command=guestHubIssueCommandSchema.parse(route.request().postDataJSON());if(nonce)expect(command.idempotencyKey===nonce).toBe(true);nonce=command.idempotencyKey;expect(command.reservationId).toBe(fixture.reservation.id);expect(command.reason===reason).toBe(true);sends++;expect(await forwardBrowserPostOnce(route.request())).toBe(200);await route.abort();accepted.resolve();}catch(error){accepted.reject(error);throw error;}});
  const issueAttempt=page.waitForRequest(value=>new URL(value.url()).pathname==="/api/guest-hub/issue/admit"&&value.method()==="POST",{timeout:30000});await page.getByTestId("guest-link-confirm").click();await issueAttempt;await accepted.promise;await page.unroute("**/api/guest-hub/issue/admit");await expect(page.getByTestId("guest-link-recover")).toBeVisible();expect(sends).toBe(1);expect(nonce).not.toBeNull();expect(await page.evaluate(key=>sessionStorage.getItem(key),issueKey)).toBe(nonce);await privateStorage(page,[reason,"alvillas-guest-v1"]);
  const recovered=response(page,"issue/recover");await page.reload();expect((await recovered).status()).toBe(200);await expect(page.getByTestId("guest-link-history-row")).toHaveCount(1);await expect(page.getByTestId("guest-link-status")).toContainText(t.notices.recovered);expect(await page.evaluate(key=>sessionStorage.getItem(key),issueKey)).toBeNull();
  const original=await withTenant(db,fixture.organizationId,async tx=>{const rows=await tx.guestHubLink.findMany({where:{reservationId:fixture.reservation.id}});expect(rows).toHaveLength(1);expect(rows[0].commandKey===nonce).toBe(true);expect(await tx.outboxEvent.count({where:{id:rows[0].outboxEventId,type:"guest_hub.link_issued"}})).toBe(1);expect(await tx.auditLog.count({where:{resourceId:rows[0].id,action:"guest_hub.link_issued"}})).toBe(1);return rows[0];});
  // Exercise the actual browser clipboard action. The authenticated response supplies only the original bearer.
  await context.grantPermissions(["clipboard-read","clipboard-write"],{origin});const copy=response(page,"issue/recover").then(async result=>{expect(result.status()).toBe(200);return guestHubRecoveryResultSchema.parse(await result.json());});const[,copied]=await Promise.all([page.getByTestId("guest-link-copy").click(),copy]);if(!copied.recorded||!copied.token)throw Error("Actual original guest capability required");const token=copied.token;expect(copied.id).toBe(original.id);await expect(page.getByTestId("guest-link-status")).toContainText(t.notices.copied);const shared=await page.evaluate(()=>navigator.clipboard.readText());expect(shared===origin+"/"+locale+"/guest#"+token).toBe(true);await privateStorage(page,[token,reason]);
  if (locale === "ar") {
    const delivery = messages.ar.GuestLinkDelivery;
    await expect(page.getByTestId("guest-link-last-opened")).toHaveText(t.progress.neverOpened);
    await page.getByTestId("guest-link-delivery-open").click();
    const deliveryPanel = page.getByTestId("guest-link-delivery-panel");
    const [contactReview] = await Promise.all([response(page, "delivery/review"), deliveryPanel.getByRole("button", { name: delivery.whatsapp, exact: true }).click()]);
    expect(contactReview.status()).toBe(200);
    await expect(deliveryPanel).toContainText("5678");
    await expect(deliveryPanel).not.toContainText("+212612345678");
    const [draft] = await Promise.all([response(page, "delivery/admit"), deliveryPanel.getByRole("button", { name: delivery.prepareWhatsapp, exact: true }).click()]);
    expect(draft.status()).toBe(200);
    const href = await deliveryPanel.getByRole("link", { name: delivery.openWhatsapp, exact: true }).getAttribute("href");
    const target = new URL(href ?? "https://missing.invalid");
    expect(target.origin).toBe("https://wa.me");
    expect(target.pathname).toBe("/212612345678");
    expect(target.searchParams.get("text")?.includes(`/ar/guest#${token}`)).toBe(true);
    await expect(deliveryPanel.getByRole("link", { name: delivery.openWhatsapp, exact: true })).toHaveAttribute("rel", "noopener noreferrer");
    await deliveryPanel.getByRole("button", { name: delivery.close, exact: true }).click();
    await expect(deliveryPanel).toHaveCount(0);
    await privateStorage(page, [token, "+212612345678"]);
  }
  expect((await new AxeBuilder({page}).analyze()).violations).toEqual([]);expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  let photoRequests=0;await visitor.route("https://photos.example.test/**",async route=>{photoRequests++;expect(route.request().url().includes(token)).toBe(false);const headers=await route.request().allHeaders();expect(headers.referer).toBeUndefined();expect(headers.cookie).toBeUndefined();await route.fulfill({status:200,contentType:"image/png",headers:{"Cache-Control":"private, no-store"},body:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=","base64")});});const guest=await visitor.newPage();guest.on("pageerror",error=>errors.push(error.name));await guest.bringToFront();
  // The initial private visit must complete even when the application scripts have not arrived.
  if (locale === "en") await guest.clock.install({ time: new Date(original.expiresAt.getTime() - 120_000) });
  let releaseScripts!: () => void;
  let earlyHeading: ElementHandle<HTMLElement | SVGElement>;
  const scriptsReady = new Promise<void>(resolve => { releaseScripts = resolve; });
  const applicationScript = (url: URL) => url.origin === origin && url.pathname.startsWith("/_next/static/") && url.pathname.endsWith(".js");
  await guest.route(applicationScript, async route => { await scriptsReady; await route.fallback(); });
  let visits = 0;
  guest.on("request", request => {
    if (request.method() === "POST" && request.url() === origin + "/api/guest-hub/visit") visits++;
  });
  let opened=response(guest,"visit");
  try {
    await guest.goto(shared, { waitUntil: "commit" });
    const received = await opened;
    expect(received.status()).toBe(200);
    expect(await guest.evaluate(() => location.hash === "")).toBe(true);
    expect(await guest.evaluate(value => JSON.stringify(window.history.state).includes(value), token)).toBe(false);
    expect(received.headers()["cache-control"]).toContain("no-store");
    await expect(guest.locator("#guest-hub-visit-bootstrap")).toHaveCount(1);
    expect(await guest.locator("#guest-hub-visit-bootstrap").evaluate(script =>
      Array.from(document.querySelectorAll('link[rel="stylesheet"]')).some(link =>
        Boolean(link.compareDocumentPosition(script) & Node.DOCUMENT_POSITION_FOLLOWING)))).toBe(false);
    await expect(guest.locator("#guest-stay-title")).toHaveText(fixture.property.name);
    earlyHeading = await guest.locator("#guest-stay-title").elementHandle();
    expect(await guest.getByTestId("guest-stay-home").count()).toBe(0);
  } finally {
    releaseScripts();
  }
  await guest.waitForLoadState("load");
  await guest.unroute(applicationScript);
  const record=guest.getByTestId("guest-access-record");await expect(record.locator("time")).toHaveCount(2);await expect(guest).toHaveURL(new RegExp("/"+locale+"/guest/"+original.id+"$","u"));expect(await guest.evaluate(()=>location.hash==="")).toBe(true);expect(await guest.evaluate(()=>"alvillasGuestEntry" in (window.history.state??{}))).toBe(false);await expect(guest.getByTestId("guest-stay-home")).toContainText(fixture.property.name);await expect(guest.getByTestId("guest-stay-stage")).toContainText(messages[locale].GuestStay.calendarStage.UPCOMING);const image=guest.getByTestId("guest-stay-photo").locator("img");await expect(image).toBeVisible();await expect.poll(()=>image.evaluate(node=>(node as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);expect(photoRequests).toBeGreaterThan(0);
  expect(await earlyHeading.evaluate(element => document.getElementById("guest-stay-title") === element)).toBe(true);
  await earlyHeading.dispose();
  expect(visits).toBe(1);
  const guestDetails = guest.getByTestId("guest-property-information");
  await expect(guestDetails.getByText(guestInformation.instructions[locale], { exact: true }))
    .toHaveJSProperty("innerText", guestInformation.instructions[locale]);
  await expect(guestDetails.getByRole("link")).toHaveAttribute("href", `tel:${guestInformation.supportPhone}`);
  await expect(guestDetails).not.toContainText(guestInformation.wifi.network);
  await expect(guestDetails).not.toContainText(guestInformation.wifi.password);
  if (locale === "en") {
    // Keep the page in the foreground with no refresh, offline or navigation event.
    await guest.clock.fastForward(121_000);
    await expect(guest.getByTestId("guest-access-status")).toContainText(messages.en.GuestAccess.states.link_unavailable);
    await expect(guest.locator("#guest-stay-title")).toBeEmpty();
    await expect(guestDetails).toHaveCount(0);
    await expect(record.locator("time")).toHaveCount(0);
    expect(visits).toBe(1);
    await guest.clock.setSystemTime(new Date());
  }
  const cookies=await visitor.cookies(origin+"/api/guest-hub/links/"+original.id+"/visit"),cookie=cookies.find(value=>value.name.endsWith(original.id));if(!cookie)throw Error("Actual essential scoped Guest Hub cookie required");expect(cookie.value===token).toBe(true);expect({httpOnly:cookie.httpOnly,sameSite:cookie.sameSite,path:cookie.path,expires:cookie.expires}).toEqual({httpOnly:true,sameSite:"Strict",path:"/api/guest-hub/links/"+original.id,expires:-1});expect(await guest.evaluate(()=>document.cookie.includes("alvillas_guest"))).toBe(false);
  opened=response(guest,"links/"+original.id+"/visit");await guest.reload();expect((await opened).status()).toBe(200);await expect(record.locator("time")).toHaveCount(2);await privateStorage(guest,[token,reason]);expect(await guest.evaluate(async()=>{const value:unknown=await(await fetch("/api/auth/session")).json();return Boolean(value&&typeof value==="object"&&"user"in value&&value.user);})).toBe(false);
  const otherLocale=locale==="ar"?"en":"ar";opened=response(guest,"links/"+original.id+"/visit");await guest.getByRole("link",{name:messages[locale].GuestAccess.languages[otherLocale],exact:true}).click();expect((await opened).status()).toBe(200);expect(await guest.evaluate(()=>document.documentElement.dir)).toBe(otherLocale==="ar"?"rtl":"ltr");await expect(guest.getByTestId("guest-stay-home")).toContainText(fixture.property.name);opened=response(guest,"links/"+original.id+"/visit");await guest.getByRole("link",{name:messages[otherLocale].GuestAccess.languages[locale],exact:true}).click();expect((await opened).status()).toBe(200);expect(await guest.evaluate(()=>document.documentElement.dir)).toBe(locale==="ar"?"rtl":"ltr");const foreign=await visitor.request.post("/api/guest-hub/links/"+randomUUID()+"/visit",{headers:{Origin:origin},data:{}});expect(foreign.status()).toBe(404);expect((await visitor.cookies(origin+"/api/guest-hub/links/"+original.id+"/visit")).find(value=>value.name===cookie.name)?.value===token).toBe(true);
  expect((await new AxeBuilder({page:guest}).analyze()).violations).toEqual([]);expect(await guest.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await record.getByTestId("guest-access-refresh").focus();await guest.keyboard.press("Enter");await expect(record.locator("time")).toHaveCount(2);
  await visitor.setOffline(true);await expect(guest.getByTestId("guest-access-status")).toContainText(g.states.offline);await expect(record.locator("time")).toHaveCount(0);await expect(guest.getByTestId("guest-stay-home")).toHaveCount(0);await expect(guest.getByRole("main")).not.toContainText(fixture.property.name);opened=response(guest,"links/"+original.id+"/visit");await visitor.setOffline(false);expect((await opened).status()).toBe(200);await expect(record.locator("time")).toHaveCount(2);
  if(locale==="fr"){
   await withTenant(db,fixture.organizationId,tx=>new ConfigRuleRepository(tx,fixture.organizationId).createVersion({key:"guest_hub.presentation",scopeType:"property",scopeId:fixture.property.id,createdBy:account.id,effectiveFrom:new Date("2020-01-01"),value:{source:"NATIVE_GUEST_STAY_PRESENTATION",public_image_origins:[]},reason:"Actual public photo approval withdrawal in the native guest home"}));opened=response(guest,"links/"+original.id+"/visit");await guest.getByTestId("guest-access-refresh").click();expect((await opened).status()).toBe(200);await expect(guest.getByTestId("guest-stay-photo").locator("img")).toHaveCount(0);await expect(guest.getByTestId("guest-stay-photo").getByRole("img")).toBeVisible();
   await withTenant(db,fixture.organizationId,tx=>new ConfigRuleRepository(tx,fixture.organizationId).createVersion({key:guestHubLinkPolicyKey,scopeType:"property",scopeId:fixture.property.id,createdBy:account.id,effectiveFrom:new Date("2020-01-01"),value:{...fixture.policy,checkout_grace_seconds:0},reason:"Actual later tightening retains the immutable original capability"}));opened=response(guest,"links/"+original.id+"/visit");await guest.getByTestId("guest-access-refresh").click();const tighter=guestHubPublicViewSchema.parse(await(await opened).json());expect(new Date(tighter.expiresAt).getTime()).toBe(new Date(original.expiresAt).getTime()-3600000);await expect(record.locator("time")).toHaveCount(2);
  }
  await page.bringToFront();
  if (locale === "ar") {
    const refresh = page.getByTestId("guest-link-refresh-status");
    await expect(refresh).toBeEnabled();
    await refresh.click();
    const lastOpened = page.getByTestId("guest-link-last-opened");
    await expect(lastOpened).toBeVisible();
    await expect(lastOpened).not.toHaveText(t.progress.neverOpened);
  }
  await expect(page.getByTestId("guest-link-revoke")).toBeVisible();await page.getByTestId("guest-link-revoke").click();await form.getByRole("textbox").fill(reason);reviewed=response(page,"revoke/review");await page.getByTestId("guest-link-review").click();expect((await reviewed).status()).toBe(200);await expect(page.getByTestId("guest-link-review-record")).toContainText(reason);
  const revoked=acknowledgementBarrier();let revokeSends=0,revokeNonce:string|null=null;await page.route("**/api/guest-hub/revoke/admit",async route=>{try{const command=guestHubRevokeCommandSchema.parse(route.request().postDataJSON());expect(command.linkId).toBe(original.id);revokeNonce=command.idempotencyKey;revokeSends++;expect(await forwardBrowserPostOnce(route.request())).toBe(200);await route.abort();revoked.resolve();}catch(error){revoked.reject(error);throw error;}});
  const revokeAttempt=page.waitForRequest(value=>new URL(value.url()).pathname==="/api/guest-hub/revoke/admit"&&value.method()==="POST",{timeout:30000});await page.getByTestId("guest-link-confirm").click();await revokeAttempt;await revoked.promise;await page.unroute("**/api/guest-hub/revoke/admit");await expect(page.getByTestId("guest-link-recover")).toBeVisible();const recoveredRevoke=response(page,"revoke/recover");await page.reload();expect((await recoveredRevoke).status()).toBe(200);await expect(history).toContainText(t.linkStates.REVOKED);await expect(page.getByTestId("guest-link-copy")).toHaveCount(0);expect(revokeSends).toBe(1);expect(await page.evaluate(key=>sessionStorage.getItem(key),nonceRoot+":revoke:"+original.id)).toBeNull();
  await withTenant(db,fixture.organizationId,async tx=>{const rows=await tx.guestHubLinkRevocation.findMany({where:{linkId:original.id}});expect(rows).toHaveLength(1);expect(rows[0].commandKey===revokeNonce).toBe(true);expect(await tx.auditLog.count({where:{resourceId:original.id,action:"guest_hub.link_revoked"}})).toBe(1);expect(await tx.outboxEvent.count({where:{id:rows[0].outboxEventId,type:"guest_hub.link_revoked"}})).toBe(1);expect(await tx.guestHubLink.findUniqueOrThrow({where:{id:original.id}})).toEqual(original);});
  opened=response(guest,"links/"+original.id+"/visit");await guest.bringToFront();await guest.reload();expect((await opened).status()).toBe(404);await expect(guest.getByTestId("guest-access-status")).toContainText(g.states.link_unavailable);await expect(record.locator("time")).toHaveCount(0);await expect(guest.getByTestId("guest-stay-home")).toHaveCount(0);await expect(guest.getByRole("main")).not.toContainText(fixture.property.name);await privateStorage(guest,[token,reason]);
  await page.bringToFront();await expect(history).toContainText(t.linkStates.REVOKED);await withTenant(db,fixture.organizationId,tx=>tx.roleAssignment.update({where:{id:fixture.grants["guest:view"]},data:{archivedAt:new Date()}}));const denied=response(page,"directory");await page.reload();expect((await denied).status()).toBe(403);await expect(page.getByTestId("guest-link-status")).toContainText(t.states.forbidden);await expect(history).toHaveCount(0);await privateStorage(page,[token,reason]);expect(await nativeLeadBrowserFinancial(db)).toEqual(financial);expect(errors).toEqual([]);expect(await panel.count()).toBe(1);
 }finally{await visitor.close();await db.$disconnect();}
});
