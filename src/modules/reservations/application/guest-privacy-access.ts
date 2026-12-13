import { mfaAccountAuthority } from "@/platform/authz/account-context";
import type { Action, AuthContext } from "@/platform/authz/authorize";
import { assertAccountAuthorization, type CurrentAuthorityCheck } from "@/platform/authz/current-authority";
import { authorizeOrganizationSource } from "@/platform/authz/organization-authority";
import type { AccountActorContext } from "@/platform/authz/session-context";
import type { TenantTransaction } from "@/platform/db/tenant";
import { GuestPrivacyRepository } from "../infrastructure/guest-privacy-repository";

export class GuestPrivacyDenied extends Error {}
export class GuestPrivacyConflict extends Error {}

export function privacyChecks(organizationId: string, operation?: "EXPORT" | "ERASE", decision?: "APPROVE" | "DECLINE") {
  const actions: Action[] = ["view", "validate"];
  if (operation === "EXPORT") actions.push("export");
  if (operation === "ERASE") actions.push("edit", "void");
  if (decision) actions.push(decision === "APPROVE" ? "approve" : "reject");
  const checks: CurrentAuthorityCheck[] = actions.map(action => ({
    action, resource: { type: "guest", organizationId, dataClass: "guest" }, organizationOnly: true
  }));
  checks.push({ action: "view", resource: { type: "reservation", organizationId }, organizationOnly: true });
  return checks;
}

export function canReviewGuestContacts(auth: AuthContext, now: Date) {
  return privacyChecks(auth.organizationId).every(({ action, resource }) => authorizeOrganizationSource(auth, action, resource, now));
}

export async function checkPrivacyActor(tx: TenantTransaction, org: string, id: string, personId: string | undefined,
  checks: CurrentAuthorityCheck[], held?: AccountActorContext) {
  const repository = new GuestPrivacyRepository(tx, org);
  if (!personId || await repository.actorPerson(id) !== personId) throw new GuestPrivacyDenied();
  const current = await mfaAccountAuthority(tx, org, id);
  if (!current) throw new GuestPrivacyDenied();
  const auth = { ...current, personId };
  const ctx = held ?? { organizationId: org, actorId: id, authContext: auth };
  const checkedAt = await repository.clock();
  assertAccountAuthorization(ctx, auth, checkedAt, checks, new GuestPrivacyDenied());
  return {
    personId, auth,
    allows: (required: CurrentAuthorityCheck[]) => required.every(({ action, resource }) =>
      [ctx.authContext, auth].every(grant => authorizeOrganizationSource(grant, action, resource, checkedAt)))
  };
}
