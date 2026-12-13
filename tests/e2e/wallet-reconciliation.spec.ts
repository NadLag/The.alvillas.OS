import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect,test,type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { formatCurrencyAmount } from "@/i18n/format";
import { withTenant } from "@/platform/db/tenant";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";
import { completeE2EAdminMfa,e2eEmail,ensureE2EAdmin,waitForE2EAdminLoginWindow } from "./support/auth";
import en from "../../messages/en.json" with {type:"json"};
import fr from "../../messages/fr.json" with {type:"json"};
import ar from "../../messages/ar.json" with {type:"json"};

async function signIn(page:Page,project:string) {
  const password=randomUUID()+"-Qa!",email=e2eEmail("count-"+randomUUID().slice(0,8),project);
  await ensureE2EAdmin(email,password);
  await page.goto("/en/login");
  await waitForE2EAdminLoginWindow(page,email);
  await page.getByTestId("login-email").fill(email);
  await page.getByTestId("login-password").fill(password);
  await page.getByTestId("login-submit").click();
  await completeE2EAdminMfa(page,email);
  await expect(page).toHaveURL(/\/en\/app$/u);
  return z.object({user:z.object({id:z.uuid(),organizationId:z.literal(bootstrapOrganizationId)})})
    .parse(await (await page.request.get("/api/auth/session")).json()).user.id;
}

for(const locale of ["en","fr","ar"] as const)test("Independent wallet count and missing transfer in "+locale,async({page,browser},info)=>{
  test.setTimeout(300_000);
  const target=new URL(process.env.DATABASE_URL??"about:blank");
  if(!["127.0.0.1","localhost"].includes(target.hostname) ||
    !(target.pathname.startsWith("/alvillas_automation_") || (process.env.GITHUB_ACTIONS==="true"&&target.pathname==="/alvillas_os")))
    throw Error("Isolated database required");
  const db=new PrismaClient(),organizationId=bootstrapOrganizationId,tag=randomUUID().slice(0,8);
  const labels={en,fr,ar}[locale].WalletCount,account="Wallet "+tag,bankName="Desk "+tag;
  const other=await browser.newContext({baseURL:info.project.use.baseURL,viewport:{width:360,height:850}});
  try{
    const actor=await signIn(page,info.project.name);
    const {wallet,bank}=await withTenant(db,organizationId,async tx=>{
      const holder=await tx.person.create({data:{organizationId,displayName:"Holder "+tag}});
      const create=(name:string,code:string,accountType:string)=>tx.ledgerAccount.create({data:{organizationId,name,code,accountType,normalSide:"DEBIT"}});
      const wallet=await create(account,"STAFF_WALLET_"+holder.id.replaceAll("-","").toUpperCase(),"STAFF_WALLET");
      await tx.teamWallet.create({data:{organizationId,personId:holder.id,ledgerAccountId:wallet.id,createdBy:actor}});
      const bank=await create(bankName,"BANK_"+tag.toUpperCase(),"ASSET_LOCATION");
      return {wallet,bank};
    });
    await page.goto("/"+locale+"/app/finance/accounts?q="+encodeURIComponent(account));
    await page.getByTestId("wallet-count-link").click();
    const path="/"+locale+"/app/finance/accounts/"+wallet.id+"/reconciliation";
    await expect(page.getByTestId("wallet-expected")).toHaveText(formatCurrencyAmount(locale,"0.00","MAD"));
    const form=page.getByTestId("wallet-count");
    await form.locator('[name="actual"]').fill(locale==="ar"?"٠٫٠٧":"0,07");
    await form.locator('[name="reason"]').fill("Checked count "+tag);
    await form.getByTestId("wallet-review-button").click();
    await expect(form.getByRole("alert")).toHaveText(labels.validation);
    await form.locator('[name="varianceAction"]').fill("Trace to the receipt "+tag);
    await form.getByTestId("wallet-review-button").click();
    await expect(form.getByTestId("wallet-review")).toContainText(formatCurrencyAmount(locale,"0.07","MAD"));
    await form.getByTestId("wallet-confirm").click();
    await expect(page.getByTestId("wallet-count-state")).toHaveText(labels.open);
    await expect(page.getByTestId("wallet-expected")).toHaveText(formatCurrencyAmount(locale,"0.00","MAD"));
    await expect(page.getByTestId("wallet-correction")).toHaveCount(0);
    const reviewer=await other.newPage();
    expect(await signIn(reviewer,info.project.name)).not.toBe(actor);
    await reviewer.goto(path+"?q="+encodeURIComponent(bankName));
    const correction=reviewer.getByTestId("wallet-correction");
    await correction.locator('[name="counterpartId"]').selectOption(bank.id);
    await correction.locator('[name="purpose"]').fill("Missing advance "+tag);
    await correction.locator('[name="reason"]').fill("Receipt verified "+tag);
    await correction.getByTestId("wallet-review-button").click();
    await expect(correction.getByTestId("wallet-review")).toContainText(bankName);
    await expect(correction.getByTestId("wallet-review")).toContainText(account);
    expect(await reviewer.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    expect((await new AxeBuilder({page:reviewer}).analyze()).violations).toEqual([]);
    await correction.getByTestId("wallet-confirm").click();
    await expect(reviewer.getByTestId("wallet-count-state")).toHaveText(labels.corrected);
    await page.reload();
    await expect(page.getByTestId("wallet-count-state")).toHaveText(labels.corrected);
    await expect(page.getByTestId("wallet-expected")).toHaveText(formatCurrencyAmount(locale,"0.07","MAD"));
    const postings=await withTenant(db,organizationId,tx=>tx.posting.findMany({
      where:{organizationId,ledgerAccountId:{in:[wallet.id,bank.id]}},orderBy:{side:"asc"}
    }));
    expect(postings.map(p=>[p.side,p.ledgerAccountId,p.amount.toFixed(2),p.currency])).toEqual([
      ["CREDIT",bank.id,"0.07","MAD"],["DEBIT",wallet.id,"0.07","MAD"]
    ]);
  }finally{await other.close();await db.$disconnect()}
});
