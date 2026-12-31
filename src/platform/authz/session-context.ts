import type { Session } from "next-auth";
import type { AuthContext } from "./authorize";
import { authContextForAccount } from "./account-context";
import type { TenantTransaction } from "@/platform/db/tenant";
import { IdentityRepository } from "@/modules/identity/infrastructure/identity-repository";
import { securityEnrollment } from "@/platform/auth/security-enrollment";

export type SessionIdentity = { organizationId: string; userAccountId: string; sessionId: string; personId: string };

/** Check current MFA enrollment and the original device without refreshing or extending the session. */
export async function activeMfaSessionDevice(tx: TenantTransaction, operator: SessionIdentity, now: Date) {
  const identity = new IdentityRepository(tx, operator.organizationId);
  const account = await identity.findSessionSecurityAccount(operator.userAccountId, now);
  if (!account) return null;
  const enrollment = securityEnrollment(account, now);
  if (!enrollment.secondFactorRequired || enrollment.setupRequired) return null;
  const session = await identity.activeSessionDevice({ ...operator, sessionVersion: account.sessionVersion }, now);
  return session?.deviceId || null;
}

export type AccountActorContext = { organizationId: string; actorId: string; authContext: AuthContext };

/** Session identity selects the account; persisted grants supply its authority. */
export async function accountActorContextFromSession(session: Session | null, deps: Parameters<typeof authContextForAccount>[2] = {}): Promise<AccountActorContext | null> {
  const user = session?.user;
  if (!user?.id || !user.personId || !user.organizationId || user.securitySetupRequired || user.sessionRevoked) return null;
  return { organizationId: user.organizationId, actorId: user.id,
    authContext: { ...(await authContextForAccount(user.organizationId, user.id, deps)), personId: user.personId } };
}
