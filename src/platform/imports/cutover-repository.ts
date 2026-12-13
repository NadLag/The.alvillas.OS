import type { TenantTransaction, TenantTransactionRunner } from "@/platform/db/tenant";

export class CutoverRepository {
  constructor(private readonly tx: TenantTransaction, private readonly organizationId: string) {}

  // Nested application services must share the outer transaction, including all audit and outbox writes.
  runner(): TenantTransactionRunner { return { $transaction: work => work(this.tx) }; }

  hasMovements(accountId: string, currency: string, propertyId?: string) {
    return this.tx.posting.findFirst({
      where: {organizationId:this.organizationId, ledgerAccountId:accountId, currency,
        ...(propertyId ? {dimensions:{path:["property_id"],equals:propertyId}} : {})},
      select:{id:true}
    });
  }

  async checkDeferredGuards() { await this.tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE"); }
}
