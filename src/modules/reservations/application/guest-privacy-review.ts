import { ConfigRuleRepository } from "@/platform/config/config-rule-repository";
import type { AccountActorContext } from "@/platform/authz/session-context";
import type { TenantTransaction, TenantTransactionRunner } from "@/platform/db/tenant";
import { withTenant } from "@/platform/db/tenant";
import { prisma } from "@/platform/db/client";
import { jsonbFingerprint } from "@/platform/http/command-fingerprint";
import { contactPrivacyPlan, guestPrivacyPolicyKey, guestPrivacyPolicySchema, guestPrivacyQuery,
  guestPrivacyReceipt, guestPrivacyResolution } from "../domain/guest-privacy";
import { GuestPrivacyRepository, privacyDecided, privacyExported } from "../infrastructure/guest-privacy-repository";
import { canReviewGuestContacts, checkPrivacyActor, GuestPrivacyConflict, GuestPrivacyDenied, privacyChecks } from "./guest-privacy-access";

async function activeRule(rules: ConfigRuleRepository, asOf: Date) {
  const head = await rules.resolve({ key: guestPrivacyPolicyKey, asOf, scopes: [{ scopeType: "organization", scopeId: null }] });
  const policy = guestPrivacyPolicySchema.safeParse(head?.value);
  return head?.lifecycle === "ACTIVE" && head.createdBy && policy.success
    ? { policy: policy.data, policyId: head.id, policyVersion: head.version } : null;
}

export async function privacyBasis(tx: TenantTransaction, actor: AccountActorContext, reservationId: string, caseId?: string) {
  const { organizationId: org, actorId } = actor;
  const repo = new GuestPrivacyRepository(tx, org);
  const rules = new ConfigRuleRepository(tx, org);
  if (!canReviewGuestContacts(actor.authContext, await repo.clock())) throw new GuestPrivacyDenied();
  const check = (operation?: "EXPORT" | "ERASE", decision?: "APPROVE" | "DECLINE") =>
    checkPrivacyActor(tx, org, actorId, actor.authContext.personId, privacyChecks(org, operation, decision), actor);
  await check();
  if (caseId) {
    await rules.lockVersion(guestPrivacyPolicyKey, "organization", null);
    await repo.lockCase(caseId);
  }
  const guest = await repo.source(reservationId);
  if (!guest) throw new GuestPrivacyDenied();
  const history = await repo.history(guest.id, reservationId);
  const current = await check();
  const now = await repo.clock();
  const rule = await activeRule(rules, now);
  if (!rule) return null;
  const plan = contactPrivacyPlan(rule.policy, guest, now);
  const review = jsonbFingerprint({ org, reservationId, guestId: guest.id, revision: guest.revision,
    policyId: rule.policyId, policyVersion: rule.policyVersion, plan });
  const cases = history.rows.map(row => {
    const receipt = guestPrivacyReceipt.parse(row.after);
    if (!row.actorId || receipt.guestId !== guest.id || receipt.reservationId !== reservationId) throw new GuestPrivacyConflict();
    const events = history.decisions.filter(event => (event.after as { requestEventId: string }).requestEventId === row.id);
    const resolution = events.find(event => event.action === privacyDecided);
    const status = events.some(event => event.action === privacyExported) ? "DOWNLOADED" as const
      : resolution && guestPrivacyResolution.parse(resolution.after).decision === "DECLINE" ? "DECLINED" as const
      : resolution && receipt.operation === "ERASE" ? "ERASED" as const
      : Date.parse(receipt.expiresAt) <= now.getTime() ? "EXPIRED" as const
      : receipt.review !== review ? "STALE" as const
      : resolution ? "APPROVED" as const : "PENDING" as const;
    const independent = current.personId !== receipt.personId && actorId !== row.actorId;
    const allows = (decision?: "APPROVE" | "DECLINE") => current.allows(privacyChecks(org, receipt.operation, decision));
    return { caseId: receipt.caseId, operation: receipt.operation, fields: receipt.fields, expiresAt: receipt.expiresAt,
      requestedAt: row.occurredAt.toISOString(), status,
      canApprove: independent && status === "PENDING" && allows("APPROVE"),
      canDecline: independent && status === "PENDING" && allows("DECLINE"),
      canDownload: actorId === row.actorId && current.personId === receipt.personId && status === "APPROVED" && allows() };
  });
  const waiting = cases.some(entry => entry.status === "PENDING" || entry.status === "APPROVED");
  const summary = { review, cases, retained: plan.retained, policyVersion: rule.policyVersion,
    exportFields: !waiting && current.allows(privacyChecks(org, "EXPORT")) ? plan.EXPORT : [],
    eraseFields: !waiting && current.allows(privacyChecks(org, "ERASE")) ? plan.ERASE : [] };
  async function recheck(expiresAt: string, operation: "EXPORT" | "ERASE", decision?: "APPROVE" | "DECLINE") {
    await check(operation, decision);
    const at = await repo.clock();
    const latest = await activeRule(rules, at);
    if (Date.parse(expiresAt) <= at.getTime() || !latest || latest.policyId !== rule?.policyId) throw new GuestPrivacyConflict();
    return at;
  }
  return { repo, guest, summary, plan, rule, now, recheck, personId: current.personId };
}

export type PrivacyReview = NonNullable<Awaited<ReturnType<typeof privacyBasis>>>["summary"];

export async function reviewGuestPrivacy(actor: AccountActorContext, input: unknown, db: TenantTransactionRunner = prisma) {
  const { reservationId } = guestPrivacyQuery.parse(input);
  return withTenant(db, actor.organizationId, async tx => (await privacyBasis(tx, actor, reservationId))?.summary ?? null);
}
