import { AsyncLocalStorage } from "node:async_hooks";

type Origin = Readonly<{ organizationId: string; outboxEventId: string }>;
const origins = new AsyncLocalStorage<Origin>();

// Per execution, including child promises. The worker must still authorize and
// verify the native payload. PostgreSQL enforces the same-tenant parent FK.
export function withAuditOrigin<T>(origin: Origin, work: () => T): T {
  return origins.run({ organizationId: origin.organizationId, outboxEventId: origin.outboxEventId }, work);
}

export function currentAuditOrigin(organizationId: string) {
  const origin = origins.getStore();
  if (origin && origin.organizationId !== organizationId) throw new Error("Audit origin tenant mismatch");
  return origin?.outboxEventId;
}
