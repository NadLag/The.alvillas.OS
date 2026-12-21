import { Prisma } from "@prisma/client";
import type { TenantTransaction, TenantTransactionRunner } from "@/platform/db/tenant";
import { outboxDispatchEvent } from "./outbox";

export type OutboxDatabase = TenantTransactionRunner & {
  organization: { findMany(args: { select: { id: true }; orderBy: { createdAt: "asc" } }): Promise<Array<{ id: string }>> };
};

export type OutboxSelection = { outboxEventId: string; eventType: string; releaseAt: Date };

export class OutboxRepository {
  constructor(private readonly tx: TenantTransaction, private readonly organizationId: string) {}

  append(type: string, payload: Prisma.InputJsonObject, idempotencyKey: string, occurredAt: Date, options?: {nextAttemptAt?:Date|null}) {
    return this.tx.outboxEvent.upsert({ where: { organizationId_idempotencyKey: { organizationId: this.organizationId, idempotencyKey } },
      update: {}, create: { organizationId: this.organizationId, type, payload, idempotencyKey, occurredAt,...options?.nextAttemptAt!==undefined?{nextAttemptAt:options.nextAttemptAt}:{} } });
  }

  // The HTTP drain and Inngest runs share this lock, including across processes.
  async lockDispatcher() {
    await this.tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`outbox:${this.organizationId}`}, 0))`);
  }

  private dueWhere(now: Date): Prisma.OutboxEventWhereInput {
    return { organizationId: this.organizationId, status: "PENDING", OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] };
  }

  due(now: Date, limit: number, selection?: OutboxSelection) {
    const where = this.dueWhere(now);
    if (selection) {
      // Check the original insertion and business time under the dispatcher lock.
      // A due retry or a newly copied historical source is never a fresh admission.
      const window = { gte: selection.releaseAt, lte: now };
      return this.tx.outboxEvent.findMany({ where: {
        ...where, id: selection.outboxEventId, type: selection.eventType,
        createdAt: window, occurredAt: window, processedAt: null, attemptCount: 0, lastError: null
      }, take: 1 });
    }
    return this.tx.outboxEvent.findMany({ where, orderBy: [{ occurredAt: "asc" }, { id: "asc" }], take: limit });
  }

  async hasDue(now: Date) {
    return Boolean(await this.tx.outboxEvent.findFirst({ where: this.dueWhere(now), select: { id: true } }));
  }

  event(id: string) {
    return this.tx.outboxEvent.findFirst({ where: { organizationId: this.organizationId, id } });
  }
  byIdempotencyKey(idempotencyKey: string) {
    return this.tx.outboxEvent.findFirst({ where: { organizationId: this.organizationId, idempotencyKey } });
  }

  requestDispatch(idempotencyKey: string) {
    return this.tx.outboxEvent.upsert({ where: { organizationId_idempotencyKey: { organizationId: this.organizationId, idempotencyKey } },
      update: {}, create: { organizationId: this.organizationId, type: outboxDispatchEvent, payload: {}, idempotencyKey } });
  }

  update(id: string, data: Prisma.OutboxEventUpdateInput) {
    return this.tx.outboxEvent.update({ where: { id, organizationId: this.organizationId }, data });
  }

  static organizations(db: OutboxDatabase) {
    return db.organization.findMany({ select: { id: true }, orderBy: { createdAt: "asc" } });
  }
}
