export type AuditEvent = {
  organizationId: string;
  actorId: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  ipAddress?: string | null;
  deviceId?: string | null;
  propertyScopeId?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
  requestId: string;
  // Only supply a timestamp when a native source already owns the event time.
  // Otherwise the database observes this action at insertion.
  occurredAt?: Date;
};
