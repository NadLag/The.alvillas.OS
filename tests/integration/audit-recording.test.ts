import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withAuditOrigin } from "@/platform/audit/audit-origin";
import { writeAuditEvent, writeAuditEvents } from "@/platform/audit/audit-writer";
import { withTenant, type TenantTransactionRunner } from "@/platform/db/tenant";
import { OutboxRepository } from "@/platform/events/outbox-repository";
import { AuditRepository } from "@/modules/audit/infrastructure/audit-repository";
import { provisionIntegrationRole } from "./support/database-role";

let admin: PrismaClient, db: PrismaClient;
const org = randomUUID(), other = randomUUID();
const action = (name: string, requestId: string, organizationId: string = org) => ({
  organizationId, actorId: null, resourceType: "document", resourceId: randomUUID(),
  action: name, requestId, after: { version: 1 }
});
const history = (requestId: string, tenant: string = org) => withTenant(db, tenant, tx =>
  tx.auditLog.findMany({ where: { organizationId: tenant, requestId }, orderBy: { recordingOrder: "asc" } }));

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "about:blank");
  if (!["localhost","127.0.0.1"].includes(url.hostname) ||
    !(url.pathname.startsWith("/alvillas_automation_") || process.env.GITHUB_ACTIONS === "true" && url.pathname === "/alvillas_os")) {
    throw Error("Isolated local audit database required");
  }
  admin = new PrismaClient({ datasourceUrl: url.href });
  await provisionIntegrationRole(admin, "alvillas_ops_tests");
  await admin.organization.createMany({ data: [org, other].map(id => ({ id, name: "Audit chronology " + id, baseCurrency: "MAD" })) });
  url.username = url.password = "alvillas_ops_tests";
  db = new PrismaClient({ datasourceUrl: url.href });
});
afterAll(async () => { await db?.$disconnect(); await admin?.$disconnect(); });

describe("database recording order", () => {
  it("removes named provider grants only from the audit sequence and preserves trigger ownership", async () => {
    const migration = readFileSync("prisma/migrations/20270102100000_audit_sequence_privileges/migration.sql", "utf8");
    const rollback = new Error("Rollback the isolated permission fixture");
    await expect(admin.$transaction(async tx => {
      // Model the resulting ACL without changing cluster-wide role defaults.
      await tx.$executeRaw`CREATE TEMP SEQUENCE other_allocator`;
      await tx.$executeRaw`GRANT SELECT, USAGE, UPDATE ON SEQUENCE
        public.audit_recording_order_seq, pg_temp.other_allocator TO alvillas_ops_tests`;
      const grants = () => tx.$queryRaw<Array<{ direct: boolean; unrelated: boolean; trigger_owner: boolean }>>`
        SELECT has_sequence_privilege('alvillas_ops_tests', s.oid, 'SELECT,USAGE,UPDATE') AS direct,
          has_sequence_privilege('alvillas_ops_tests', 'pg_temp.other_allocator', 'UPDATE') AS unrelated,
          p.prosecdef AND p.proowner = s.relowner AND
            has_sequence_privilege(p.proowner, s.oid, 'USAGE') AS trigger_owner
        FROM pg_class s, pg_proc p
        WHERE s.oid = 'public.audit_recording_order_seq'::regclass
          AND p.oid = 'public.stamp_audit_recording()'::regprocedure`;
      expect(await grants()).toEqual([{ direct: true, unrelated: true, trigger_owner: true }]);
      for (let pass = 0; pass < 2; pass++) {
        await tx.$executeRawUnsafe(migration);
        expect(await grants()).toEqual([{ direct: false, unrelated: true, trigger_owner: true }]);
      }
      throw rollback;
    }, { timeout: 30000 })).rejects.toBe(rollback);
    const [app] = await db.$queryRaw<Array<{ direct: boolean }>>`
      SELECT has_sequence_privilege(current_user, 'public.audit_recording_order_seq', 'SELECT,USAGE,UPDATE') AS direct`;
    expect(app.direct).toBe(false);
  });

  it("separates source, statement and insertion time across nested reads, bulk writes and direct SQL", async () => {
    const request = randomUUID(), delayed = new Date("2020-01-01T00:00:00Z");
    await withTenant(db, org, async tx => {
      const nested: TenantTransactionRunner = { $transaction: work => work(tx) };
      await withTenant(nested, org, child => writeAuditEvent(child, action("documents.history_read", request)));
      await writeAuditEvents(tx, [action("task.create", request), action("task.assigned", request)]);
      await tx.$executeRaw`INSERT INTO audit_log
        (organization_id,action,resource_type,request_id,occurred_at,created_at,recording_order,recording_transaction,statement_at)
        VALUES (${org}::uuid,'documents.signature.webhook_received','signature',${request},${delayed},${delayed},-1,'forged',${delayed})`;
      const [facts] = await tx.$queryRaw<Array<{ valid: boolean }>>`
        SELECT bool_and(transaction_timestamp() <= statement_at AND statement_at <= created_at
          AND recording_transaction = pg_current_xact_id()::text AND recording_order > 0
          AND (action = 'documents.signature.webhook_received' OR occurred_at BETWEEN statement_at AND created_at)) AS valid
        FROM audit_log WHERE organization_id=${org}::uuid AND request_id=${request}`;
      expect(facts.valid).toBe(true);
    });
    const rows = await history(request);
    expect(rows.map(row => row.action)).toEqual(["documents.history_read", "task.create", "task.assigned", "documents.signature.webhook_received"]);
    expect(rows[3].occurredAt).toEqual(delayed);
    for (const [i, row] of rows.entries()) {
      if (i) expect(row.recordingOrder!.gt(rows[i-1].recordingOrder!)).toBe(true);
    }
    const listed = await withTenant(db, org, tx => new AuditRepository(tx, org).list({}, 4));
    expect(listed.map(row => row.id)).toEqual(rows.map(row => row.id).reverse());
    expect(listed[0]).not.toHaveProperty("recordingOrder");
    expect(listed[0]).not.toHaveProperty("recordingTransaction");
  });

  it("does not confuse commit order or a reused request with causality", async () => {
    const request = randomUUID();
    await withTenant(db, org, async tx => {
      await writeAuditEvent(tx, action("first.open", request));
      await withTenant(db, org, otherTx => writeAuditEvent(otherTx, action("independent.commit", request)));
      expect((await history(request)).map(row => row.action)).toEqual(["independent.commit"]);
      await writeAuditEvent(tx, action("first.finish", request));
    });
    const rows = await history(request);
    expect(rows.map(row => row.action)).toEqual(["first.open", "independent.commit", "first.finish"]);
    expect(rows[0].recordingTransaction).toEqual(rows[2].recordingTransaction);
    expect(rows[0].recordingTransaction).not.toEqual(rows[1].recordingTransaction);
    await expect(withTenant(db, org, async tx => {
      await writeAuditEvent(tx, action("rolled.back", request));
      throw Error("rollback");
    })).rejects.toThrow("rollback");
    expect(await history(request)).toEqual(rows);
  });

  it("binds concurrent worker records to real tenant outbox parents without leaking context", async () => {
    const request = randomUUID();
    const parents = await Promise.all([org,other].map(id => withTenant(db, id, tx =>
      new OutboxRepository(tx,id).append("DocumentGenerated", {}, randomUUID(), new Date()))));
    await Promise.all(parents.map(({id,organizationId}) => withAuditOrigin({organizationId,outboxEventId:id}, async () => {
      await withTenant(db, organizationId, tx => writeAuditEvent(tx, action("worker.received", request, organizationId)));
      await withTenant(db, organizationId, tx => writeAuditEvents(tx, [action("worker.completed", request, organizationId)]));
    })));
    await withTenant(db, org, tx => writeAuditEvent(tx, action("interactive", request)));
    expect((await history(request)).map(row => row.originOutboxId)).toEqual([parents[0].id,parents[0].id,null]);
    expect((await history(request,other)).map(row => row.originOutboxId)).toEqual([parents[1].id,parents[1].id]);
    await expect(withAuditOrigin({ organizationId: other, outboxEventId: parents[1].id },
      () => withTenant(db, org, tx => writeAuditEvent(tx, action("wrong.tenant",request))))).rejects.toThrow("tenant mismatch");
    await expect(withAuditOrigin({ organizationId: org, outboxEventId: parents[1].id },
      () => withTenant(db, org, tx => writeAuditEvent(tx, action("wrong.parent",request))))).rejects.toMatchObject({ code: "P2003" });
    expect(await history(request)).toHaveLength(3);
  });
});
