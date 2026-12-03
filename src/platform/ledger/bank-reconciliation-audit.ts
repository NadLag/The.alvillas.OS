import { z } from "zod";
import { bankReconciliationPostingResources } from "@/platform/authz/bank-statement-resource";
import type { TenantTransaction } from "@/platform/db/tenant";
import { BankReconciliationRepository } from "@/modules/finance/infrastructure/bank-reconciliation-repository";
import type { NativeFinancialResource } from "./financial-transaction-resource-repository";

type BankReconciliationAuditEvent = {
  id: string;
  action: string;
  resourceId: string | null;
  before: unknown;
  after: unknown;
};

const reconciliationReviewFacts = z.object({ plan: z.object({
  unit: z.string().regex(/^MONEY:[A-Z]{3}$/u),
  allocations: z.object({ expected: z.array(z.object({ sourceKey: z.uuid(), original: z.string() })).min(1).max(500) })
}) });
const reconciliationEntryActions = ["finance.bank_reconciliation.matched", "finance.bank_reconciliation.read", "finance.bank_reconciliation.released"];
const reconciliationWorkspaceMarker = z.object({ operation: z.enum(["HISTORY", "POSTINGS", "SOURCES"]) }).strict();

export async function nativeBankReconciliationAuditResources(tx: TenantTransaction, organizationId: string, rows: readonly BankReconciliationAuditEvent[]): Promise<Map<string, NativeFinancialResource>> {
  const repository = new BankReconciliationRepository(tx, organizationId);
  const idsFor = (actions: string[]) => [...new Set(rows.flatMap(row => row.resourceId && actions.includes(row.action) ? [row.resourceId] : []))];
  const workspaceIds = idsFor(["finance.bank_reconciliation.workspace_read"]);
  const [entries, accounts] = await Promise.all([
    repository.auditEntries(idsFor(reconciliationEntryActions)),
    repository.auditWorkspaceAccounts(workspaceIds)
  ]);
  const byEntry = new Map(entries.map(entry => [entry.id, entry])), accountIds = new Set(accounts.map(account => account.id));
  const resources = new Map<string, NativeFinancialResource>();
  const candidates: { eventId: string; auditResource: NativeFinancialResource; accountId: string; currency: string;
    expected: { sourceKey: string; original: string }[] }[] = [];
  for (const row of rows) {
    if (!row.resourceId) continue;
    const auditResource = { type: "bank_statement", organizationId, id: row.resourceId };
    if (row.action === "finance.bank_reconciliation.workspace_read") {
      // This event retains the workspace operation, with no per-posting data.
      if (accountIds.has(row.resourceId) && row.before === null && reconciliationWorkspaceMarker.safeParse(row.after).success) {
        resources.set(row.id, { ...auditResource, financialRecordId: row.resourceId, financialSources: [] });
      }
      continue;
    }
    if (row.action === "finance.bank_reconciliation.reviewed") {
      const review = reconciliationReviewFacts.safeParse(row.after);
      if (review.success) candidates.push({ eventId: row.id, auditResource, accountId: row.resourceId, currency: review.data.plan.unit.slice(6),
        expected: review.data.plan.allocations.expected });
      continue;
    }
    if (!reconciliationEntryActions.includes(row.action)) continue;
    const entry = byEntry.get(row.resourceId);
    if (!entry || !["MATCH", "RELEASE"].includes(entry.action) ||
      (row.action === "finance.bank_reconciliation.matched" && entry.action !== "MATCH") ||
      (row.action === "finance.bank_reconciliation.released" && entry.action !== "RELEASE")) continue;
    const match = entry.action === "RELEASE" ? entry.previous : entry;
    if (match?.action !== "MATCH" || match.ledgerAccountId !== entry.ledgerAccountId || match.currency !== entry.currency) continue;
    candidates.push({ eventId: row.id, auditResource, accountId: entry.ledgerAccountId, currency: entry.currency,
      expected: match.allocations.flatMap(allocation => allocation.postingId ? [{ sourceKey: allocation.postingId, original: allocation.originalAmount.toFixed(2) }] : []) });
  }
  const postings = await repository.auditPostingSources([...new Set(candidates.flatMap(candidate => candidate.expected.map(allocation => allocation.sourceKey)))]);
  const byPosting = new Map(postings.map(posting => [posting.id, posting]));
  for (const candidate of candidates) {
    if (!candidate.expected.length || new Set(candidate.expected.map(allocation => allocation.sourceKey)).size !== candidate.expected.length) continue;
    const native = candidate.expected.flatMap(allocation => {
      const posting = byPosting.get(allocation.sourceKey);
      if (!posting || posting.ledgerAccountId !== candidate.accountId || posting.currency !== candidate.currency || !["DEBIT", "CREDIT"].includes(posting.side)) return [];
      const original = (posting.side === "CREDIT" ? "-" : "") + posting.amount.toFixed(2);
      return original === allocation.original ? [posting] : [];
    });
    if (native.length === candidate.expected.length) resources.set(candidate.eventId, { ...candidate.auditResource, financialRecordId: candidate.accountId,
      financialSources: bankReconciliationPostingResources(organizationId, native) });
  }
  return resources;
}
