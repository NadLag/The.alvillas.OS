import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { expect, type Page } from "@playwright/test";
import { z } from "zod";
import { withTenant } from "@/platform/db/tenant";
import { websiteLeadSubmissionSchema } from "@/modules/crm/domain/lead-capture";
import type { AppLocale } from "@/i18n/routing";
import { nativeLeadInput } from "../../integration/support/lead-fixture";
import { configuredCapturePolicy } from "./crm-fixtures";
import { foreignLeadFixtureOrganizationId, publicLeadFixtureOrganizationId } from "./crm-fixture-config";
import en from "../../../messages/en.json" with { type: "json" };
import fr from "../../../messages/fr.json" with { type: "json" };
import ar from "../../../messages/ar.json" with { type: "json" };

const messages = { en, fr, ar };
const post = (page: Page, path: string, input: unknown) => page.evaluate(async ({ path, input }) => {
  const response = await fetch(path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  });
  return { status: response.status, cache: response.headers.get("cache-control"), body: await response.json() as unknown };
}, { path, input });

export async function submitPublicAssessment(page: Page, db: PrismaClient, locale: AppLocale,
  fields: { ownerContact?: string; email?: string } = {}) {
  await configuredCapturePolicy(db, publicLeadFixtureOrganizationId);
  await page.goto(`/${locale}/assessment`);
  const openedAt = Date.now();
  const labels = messages[locale].Website.assessmentForm;
  const form = page.locator('form[action="/api/public/assessment-requests"]');
  const prospect = { ...nativeLeadInput().fields, ...fields };
  const email = fields.email ?? `assessment-${randomUUID()}@example.test`;
  await form.getByLabel(labels.ownerContact).fill(prospect.ownerContact!);
  await form.getByLabel(labels.location).fill(prospect.location!);
  await form.getByLabel(labels.propertyTypeKey).selectOption(prospect.propertyTypeKey!);
  await form.getByLabel(labels.bedrooms).fill(String(prospect.bedrooms));
  await form.getByLabel(labels.currentRentalStatusKey).selectOption(prospect.currentRentalStatusKey!);
  await form.getByLabel(labels.objectives).fill(prospect.objectives!);
  await form.getByLabel(labels.notes).fill(prospect.notes!);
  await form.getByLabel(labels.acknowledgement).check();
  const submit = form.getByRole("button", { name: labels.submit, exact: true });
  const contact = form.getByLabel(labels.email, { exact: true });
  await submit.press("Enter");
  await expect(contact).toBeFocused();
  await expect(form.getByRole("alert")).toHaveText(labels.validation);
  await contact.fill(email);
  await expect.poll(() => Date.now() - openedAt).toBeGreaterThanOrEqual(1000);

  async function submitAssessment() {
    const response = page.waitForResponse(candidate =>
      new URL(candidate.url()).pathname === "/api/public/assessment-requests" && candidate.request().method() === "POST");
    await submit.press("Enter");
    return response;
  }

  const website = form.locator('input[name="website"]');
  await website.evaluate((field: HTMLInputElement) => { field.value = "synthetic honeypot probe"; });
  const blocked = await submitAssessment();
  expect(blocked.status()).toBe(400);
  const { idempotencyKey } = z.object({ idempotencyKey: z.uuid() }).parse(blocked.request().postDataJSON());
  await expect(form.getByRole("alert")).toHaveText(labels.validation);
  expect(await withTenant(db, publicLeadFixtureOrganizationId, tx => tx.lead.count({ where: { commandKey: idempotencyKey } }))).toBe(0);

  await website.evaluate((field: HTMLInputElement) => { field.value = ""; });
  const accepted = await submitAssessment();
  const input = websiteLeadSubmissionSchema.parse(accepted.request().postDataJSON());
  expect(input).toMatchObject({
    idempotencyKey, channel: "WEBSITE", locale,
    fields: {
      ownerContact: prospect.ownerContact, email, location: prospect.location,
      propertyTypeKey: prospect.propertyTypeKey, bedrooms: prospect.bedrooms,
      currentRentalStatusKey: prospect.currentRentalStatusKey, objectives: prospect.objectives, notes: prospect.notes,
    },
  });
  const confirmation = page.getByRole("main").getByRole("status");
  await expect(confirmation).toHaveText(labels.accepted);
  await expect(confirmation).toBeFocused();
  const first = { status: accepted.status(), cache: accepted.headers()["cache-control"], body: await accepted.json() as unknown };
  expect(first).toEqual({status:202,cache:"private, no-store",body:{accepted:true}});expect(await post(page,"/api/public/assessment-requests",input)).toEqual(first);
  const rows = await withTenant(db, publicLeadFixtureOrganizationId, tx => tx.lead.findMany({ where: { commandKey: input.idempotencyKey } }));
  expect(rows).toHaveLength(1);
  const [row] = rows;
  expect(row).toMatchObject({ organizationId: publicLeadFixtureOrganizationId, channel: "WEBSITE", locale });
  expect(Buffer.from(row.encryptedPayload).includes(Buffer.from(email))).toBe(false);
  const events = await withTenant(db, publicLeadFixtureOrganizationId, tx => tx.outboxEvent.findMany({
    where: { type: "crm.lead_captured", payload: { path: ["leadId"], equals: row.id } },
  }));
  expect(events).toHaveLength(1);
  expect(events[0].payload).toMatchObject({ sourceKey: input.sourceKey });
  expect((await post(page,"/api/crm/leads/read",{leadId:row.id})).status).toBe(401);
  expect(await post(page,"/api/public/assessment-requests",{...input,organizationId:foreignLeadFixtureOrganizationId})).toMatchObject({status:400,body:{error:"validation"}});
  const audits=await withTenant(db,publicLeadFixtureOrganizationId,tx=>tx.auditLog.findMany({where:{resourceId:row.id,action:"crm.lead_captured"}}));expect(audits).toHaveLength(1);expect(audits[0].actorId).toBeNull();expect(JSON.stringify({first,audits})).not.toContain(input.fields.email);
  const proof = input.websiteForm;
  if (!proof || !input.websiteAcknowledgement) throw new Error("Original website proof and notice required");
  expect(audits[0]).toMatchObject({
    requestId: row.requestId, occurredAt: row.createdAt, before: null, deviceId: null,
    reason: "Property assessment requested through the verified website form",
    after: { leadId: row.id, principalId: row.createdBy, channel: "WEBSITE", sourceKey: input.sourceKey,
      policyId: row.policyId, payloadSha256: row.payloadSha256, commandHash: row.commandHash,
      assessment: { formIssuedAt: new Date(proof.issuedAt * 1000).toISOString(), locale, initialStage: "NEW",
        authorization: "ORGANIZATION_LEAD_CREATE_AND_CONFIGURE", access: "PUBLIC",
        noticeSha256: input.websiteAcknowledgement.noticeSha256, policyVersion: row.policyVersion } }
  });
  expect(row.createdAt.getTime()).toBeGreaterThan(proof.issuedAt * 1000);
  expect(JSON.stringify(audits)).not.toContain(proof.signature);
  const foreignLeadCount = await withTenant(db, foreignLeadFixtureOrganizationId, tx => tx.lead.count({
    where: { organizationId: foreignLeadFixtureOrganizationId, commandKey: input.idempotencyKey },
  }));
  expect(foreignLeadCount).toBe(0);
  return { lead: { id: row.id }, input };
}
