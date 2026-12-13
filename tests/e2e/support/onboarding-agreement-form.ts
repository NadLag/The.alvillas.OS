import {expect,type Locator,type Page} from "@playwright/test";
import type {z} from "zod";
import type {onboardingManagementAgreementInputSchema} from "@/platform/onboarding/contracts";
import {utcDateTimeLocalValue} from "./date-time-local";

type AgreementTerms = z.output<typeof onboardingManagementAgreementInputSchema>;

export async function saveCoreAgreement(page:Page,terms:AgreementTerms,status:"DRAFT"|"ACTIVE",reason:string) {
 const form=page.getByTestId("management-agreement-form");
 await expect(form).toBeVisible();
 const fields={
  reference:terms.reference,
  reason,
  "effective-from":utcDateTimeLocalValue(new Date(terms.effectiveFrom)),
  "effective-to":terms.effectiveTo?utcDateTimeLocalValue(new Date(terms.effectiveTo)):"",
  "commission-rate":String(terms.commissionRateBps),
  "approval-amount":terms.approvalThresholdAmount??"",
  "approval-currency":terms.approvalThresholdCurrency,
  "approval-key":terms.approvalThresholdKey??"",
  "notice-days":String(terms.noticePeriodDays),
  "payout-hold-days":String(terms.payoutHoldDays),
  "payout-holdback-bps":String(terms.payoutHoldbackBps),
  "owner-responsibilities":terms.ownerResponsibilities.join("\n"),
  "alvillas-responsibilities":terms.alvillasResponsibilities.join("\n"),
  "special-conditions":terms.specialConditions.join("\n"),
 };
 for(const [key,value] of Object.entries(fields))await form.getByTestId(`management-agreement-${key}`).fill(value);
 const selects={status,"commission-basis":terms.commissionBasis,"accrual-event":terms.commissionAccrualEvent,"expense-treatment":terms.expenseDefaultTreatment,"approval-requires":terms.approvalRequires[0],"payout-cadence":terms.payoutCadence};
 for(const [key,value] of Object.entries(selects))await form.getByTestId(`management-agreement-${key}`).selectOption(value);
 await form.getByTestId("management-agreement-submit").click();
 await expect(form.getByTestId("management-agreement-form-success")).toBeVisible();
}

export async function openOnboardingAgreement(page:Page,sessionId:string) {
 const prepare=page.getByTestId("onboarding-setup-agreement");
 await expect(prepare).toBeEnabled();
 const acknowledge=(operation:"options"|"read")=>page.waitForResponse(response=>{
  const request=response.request();
  return new URL(response.url()).pathname===`/api/onboarding/${operation}`&&request.method()==="POST"&&
   (request.postDataJSON() as {sessionId?:string}|null)?.sessionId===sessionId;
 });
 const [options,record]=await Promise.all([acknowledge("options"),acknowledge("read"),prepare.click()]);
 expect(options.status()).toBe(200);
 expect(record.status()).toBe(200);
 const form=page.getByTestId("onboarding-management-agreement-form");
 await expect(form).toBeVisible();
 return form;
}

export async function fillOnboardingAgreementTerms(form:Locator,terms:AgreementTerms) {
 const field=(name:keyof AgreementTerms|"thresholdMode")=>form.locator(`[name="${name}"]`);
 for(const name of ["reference","commissionRateBps","payoutHoldDays","payoutHoldbackBps","noticePeriodDays","approvalThresholdCurrency"] as const){
  await field(name).fill(String(terms[name]));
 }
 for(const name of ["commissionBasis","commissionAccrualEvent","expenseDefaultTreatment","payoutCadence"] as const){
  await field(name).selectOption(terms[name]);
 }
 for(const name of ["ownerResponsibilities","alvillasResponsibilities","specialConditions"] as const){
  await field(name).fill(terms[name].join("\n"));
 }
 await field("effectiveFrom").fill(utcDateTimeLocalValue(new Date(terms.effectiveFrom)));
 await field("effectiveTo").fill(terms.effectiveTo?utcDateTimeLocalValue(new Date(terms.effectiveTo)):"");
 await field("approvalRequires").selectOption(terms.approvalRequires);
 await field("thresholdMode").selectOption(terms.approvalThresholdAmount?"THRESHOLD":"NONE");
 if(terms.approvalThresholdAmount&&terms.approvalThresholdKey){
  await field("approvalThresholdKey").fill(terms.approvalThresholdKey);
  await field("approvalThresholdAmount").fill(terms.approvalThresholdAmount);
 }
}
