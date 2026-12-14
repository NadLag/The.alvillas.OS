import assert from "node:assert/strict";
import { randomBytes, randomInt } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";

import { PrismaClient } from "@prisma/client";
import { chromium, expect, type BrowserContext } from "@playwright/test";
import { IdentityRepository } from "@/modules/identity/infrastructure/identity-repository";
import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import { withTenant } from "@/platform/db/tenant";
import { hashCredentialSecret } from "@/platform/auth/password";
import { bootstrapOrganizationId } from "@/platform/identity/bootstrap";
import { ensureE2EAdmin, completeE2EAdminMfa, e2eEmail, waitForE2EAdminLoginWindow } from "../tests/e2e/support/auth";

type Attestation = { revision: string; organizationId: string; profile: string; properties: number; reservations: number; postings: number;
  reportFrom: string; throughOn: string };
const [manifestPath, reportPath] = process.argv.slice(2);
const origin = "http://localhost:55515";
const base = "http://127.0.0.1:55515";
const revision = process.env.ALVILLAS_LOAD_EXPECTED_SHA ?? "";
assert(/^[a-f0-9]{40}$/u.test(revision));
const target = new URL(process.env.DATABASE_URL ?? "invalid:");
assert(target.hostname === "127.0.0.1" && target.port === "55550" && target.pathname === "/alvillas_load_hosted_qa_dec11");
assert.equal(process.env.PLAYWRIGHT_TEST_BASE_URL, origin);
const volume = JSON.parse(await readFile(manifestPath, "utf8")) as Attestation;
assert.equal(volume.revision, revision);
assert.equal(volume.organizationId, bootstrapOrganizationId);
assert.equal(volume.profile, "500");
const version = await fetch(`${base}/api/version`, { redirect: "error" }).then(response => response.json());
assert.deepEqual([version.service, version.version], ["alvillas-os", revision]);

const adminEmail = e2eEmail("load-admin", "chromium");
const password = randomBytes(24).toString("hex");
const phone = "+120255501" + String(randomInt(0, 100)).padStart(2, "0");
const pin = String(randomInt(100000, 1000000));
await ensureE2EAdmin(adminEmail, password);
const db = new PrismaClient();
let field: { id: string; taskId: string };
try {
  field = await withTenant(db, bootstrapOrganizationId, async tx => {
    const org = bootstrapOrganizationId;
    const admin = await tx.userAccount.findUniqueOrThrow({ where: { organizationId_email: { organizationId: org, email: adminEmail } } });
    const repository = new IdentityRepository(tx, org);
    const role = await repository.findRoleByKey("field_staff");
    assert(role);
    await tx.organizationProfile.upsert({ where: { organizationId: org }, update: {}, create: {
      organizationId: org, brandName: "Fictional performance fixture", timezone: "Africa/Casablanca"
    } });
    const config = new ConfigRuleRepository(tx, org);
    if (!await config.resolve({ key: "finance.accountant_exports", scopes: [{ scopeType: "organization", scopeId: null }], asOf: new Date() })) {
      await config.createVersion({ key: "finance.accountant_exports", scopeType: "organization", effectiveFrom: new Date("2021-01-01"),
        createdBy: admin.id, reason: "Approved fictional workload report configuration", value: {
          source: "ORIGINAL_POSTED_FINANCIAL_SOURCES", reports: ["TRANSACTIONS"], formats: ["CSV"], classifications: {},
          capacity: { CSV: 100, EXCEL: 100, PDF: 20 }, rate_limit: { requests: 20, window_seconds: 3600 }
        } });
    }
    const person = await tx.person.create({ data: { organizationId: org, displayName: "Fictional load Field operator", phone, preferredLocale: "en" } });
    const account = await tx.userAccount.create({ data: { organizationId: org, personId: person.id, phone, status: "ACTIVE" } });
    await tx.authCredential.create({ data: { organizationId: org, userAccountId: account.id, type: "PIN", label: "Synthetic load PIN",
      secretHash: await hashCredentialSecret(pin) } });
    const property = await tx.property.findFirstOrThrow({ where: { organizationId: org, status: "ACTIVE" }, select: { id: true } });
    const task = await tx.operationTask.create({ data: { organizationId: org, propertyId: property.id,
      assignedToUserAccountId: account.id, assignedToPersonId: person.id, type: "INSPECTION", state: "ASSIGNED",
      dueDate: new Date("2026-12-11T00:00:00Z"), idempotencyKey: `fictional-load-field-assignment-${account.id}`,
      titleTranslations: { en: "Fictional load inspection", fr: "Inspection fictive", ar: "معاينة اختبارية" } } });
    await repository.assignRole({ personId: person.id, userAccountId: account.id, roleId: role.id, scopeType: "job",
      scopeId: task.id, actorId: admin.id });
    return { id: account.id, taskId: task.id };
  });
} finally { await db.$disconnect(); }

async function browserCookie(context: BrowserContext) {
  const cookies = (await context.cookies(origin)).filter(cookie => /(?:__Secure-)?authjs\.session-token(?:\.\d+)?$/u.test(cookie.name));
  assert(cookies.length, "Native authentication must issue a session cookie");
  return cookies.map(cookie => `${cookie.name}=${cookie.value}`).join("; ");
}

const browser = await chromium.launch();
try {
  const office = await browser.newContext({ baseURL: origin });
  const page = await office.newPage();
  await page.goto("/en/login?surface=office");
  await waitForE2EAdminLoginWindow(page, adminEmail);
  await page.getByTestId("login-email").fill(adminEmail);
  await page.getByTestId("login-password").fill(password);
  await page.getByTestId("login-submit").click();
  await completeE2EAdminMfa(page, adminEmail);
  await expect(page.getByTestId("app-shell")).toBeVisible({ timeout: 45_000 });
  const report = await office.request.get(`/en/app/reports/company?fromOn=${volume.reportFrom}&toOn=${volume.throughOn}`);
  assert.equal(report.status(), 200);
  assert((await report.text()).includes("/en/app/reports/company/download/CSV"), "Authorized report content must load before the workload");

  const fieldContext = await browser.newContext({ baseURL: origin });
  const phonePage = await fieldContext.newPage();
  await phonePage.goto("/en/login?surface=field");
  await phonePage.getByTestId("login-phone").fill(phone);
  await phonePage.getByTestId("login-pin").fill(pin);
  await phonePage.getByTestId("login-submit").click();
  await expect.poll(async () => {
    const response = await fieldContext.request.get("/api/auth/session");
    return (await response.json())?.user?.id;
  }, { timeout: 30_000 }).toBe(field.id);
  const assigned = await fieldContext.request.get(`/api/sync/pull?organization_id=${volume.organizationId}&actor_user_id=${field.id}&mode=assigned`);
  assert.equal(assigned.status(), 200);
  assert((await assigned.json()).tasks.some((task: { id: string; canEdit: boolean }) => task.id === field.taskId && task.canEdit));

  // Verify deployment readiness using these sessions, once per surface per
  // process. Only after this succeeds may the unchanged timed profile start.
  const qualifyAll = (await import("./replicas.cjs")).default;
  await qualifyAll(volume, await browserCookie(office), await browserCookie(fieldContext), field);
  const k6 = process.env.ALVILLAS_LOAD_K6;
  assert(k6, "The pinned k6 runner is required");
  const result = spawnSync(k6, ["run", "--quiet", "--out", `csv=${process.env.RUNNER_TEMP}/workload-timings.csv`, "--summary-export", reportPath, "scripts/load/approved-profiles.js"], {
    env: { ...process.env, K6_CSV_TIME_FORMAT: "unix_milli", ALVILLAS_LOAD_TARGET: base, ALVILLAS_LOAD_PROFILE: "500", ALVILLAS_LOAD_DATASET_FILE: manifestPath,
      ALVILLAS_LOAD_EXPECTED_SHA: revision, ALVILLAS_LOAD_FIELD_ACCOUNT_ID: field.id, ALVILLAS_LOAD_FIELD_TASK_ID: field.taskId,
      ALVILLAS_LOAD_ADMIN_COOKIE: await browserCookie(office), ALVILLAS_LOAD_FIELD_COOKIE: await browserCookie(fieldContext) },
    stdio: "inherit", windowsHide: true
  });
  process.exitCode = result.status ?? 1;
} finally { await browser.close(); }
