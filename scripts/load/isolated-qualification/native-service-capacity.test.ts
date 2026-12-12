import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { expect, it, vi } from 'vitest';
import { withTenant } from '@/platform/db/tenant';
import { authContextForAccount } from '@/platform/authz/account-context';
import { ensureStandardIdentitySetup } from '@/modules/identity/application/identity-service';
import { ConfigRuleRepository } from '@/platform/config/config-rule-repository';
import { completeAssignedFieldTask } from '@/modules/reservations/application/reservation-service';
import { recordFieldCashInTransaction } from '@/platform/ledger/field-cash-service';
import { cashCollectionRevision } from '@/modules/finance/domain/cash-custody';
import { CashCustodyRepository } from '@/modules/finance/infrastructure/cash-custody-repository';
import { FinanceRepository } from '@/modules/finance/infrastructure/finance-repository';
import { EmployeeCompensationRepository } from '@/modules/finance/infrastructure/employee-compensation-repository';
import { PerformanceReportRepository } from '@/modules/finance/infrastructure/performance-report-repository';
import { reviewServiceAllocation, admitServiceAllocation } from '@/modules/finance/application/service-allocation-admission';
import { recognizeServiceAllocation } from '@/modules/finance/application/service-allocation-recognition';
import { provisionIntegrationRole } from '../tests/integration/support/database-role';
import { serviceAllocationFixtures } from '../tests/integration/support/service-allocation-admission-fixture';

const organizationId = '018f0a0b-0000-7000-9000-000000000001';
const permissions = [
  'task:view', 'task:edit', 'cash_collection:view', 'cash_collection:create', 'financial_transaction:view',
  'financial_transaction:create', 'financial_transaction:pay', 'owner_statement:view', 'company_ledger:view',
  'supplier_invoice:view', 'employee_payable:view', 'staff_compensation:view', 'owner:view', 'supplier:view',
  'team_member:view', 'service_allocation:view', 'service_allocation:create', 'service_allocation:edit', 'service_allocation:pay',
];

it('qualifies native service income on the original scaled tenant and reporting period', async () => {
  const target = new URL(process.env.TEST_DATABASE_URL ?? 'invalid:');
  const smoke = target.pathname === '/alvillas_load_service_workload_smoke_dec12';
  if (target.hostname !== '127.0.0.1' || (!smoke && target.pathname !== '/alvillas_load_hosted_qa_dec11')) {
    throw new Error('Native services require the owned loopback performance fixture');
  }
  const admin = new PrismaClient({ datasourceUrl: target.href });
  const restricted = new URL(target);
  restricted.username = 'alvillas_ops_tests';
  restricted.password = 'alvillas_ops_tests';
  const db = new PrismaClient({ datasourceUrl: restricted.href });
  const originalCashClock = CashCustodyRepository.prototype.clock;
  try {
    const organization = await admin.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
    expect(organization?.name).toBe('ALVILLAS Demo');
    await provisionIntegrationRole(admin, 'alvillas_ops_tests');
    await ensureStandardIdentitySetup(organizationId, { db });
    const policy = serviceAllocationFixtures(() => db, () => admin).policy;
    const { account, person, properties } = await withTenant(db, organizationId, async tx => {
      const count = await tx.property.count({ where: { organizationId, archivedAt: null } });
      expect(count).toBe(smoke ? 2 : 500);
      const properties = await tx.property.findMany({ where: { organizationId, archivedAt: null }, select: { id: true },
        orderBy: { name: 'asc' }, take: smoke ? 2 : 3 });
      const person = await tx.person.create({ data: { organizationId, displayName: 'Fictional load service operator' } });
      const account = await tx.userAccount.create({ data: { organizationId, personId: person.id } });
      const role = await tx.role.create({ data: { organizationId, key: 'qa_capacity_service_operator', name: 'Fictional capacity service operator' } });
      const grants = await tx.permission.findMany({ where: { organizationId, key: { in: permissions } } });
      expect(grants).toHaveLength(permissions.length);
      await tx.rolePermission.createMany({ data: grants.map(permission => ({ organizationId, roleId: role.id, permissionId: permission.id })) });
      await tx.roleAssignment.create({ data: { organizationId, roleId: role.id, personId: person.id, userAccountId: account.id,
        scopeType: 'organization', validFrom: new Date('2020-01-01T00:00:00Z') } });
      const rules = new ConfigRuleRepository(tx, organizationId);
      await rules.createVersion({ key: 'finance.accounting_periods', scopeType: 'organization', effectiveFrom: new Date('2020-01-01T00:00:00Z'),
        createdBy: account.id, reason: 'Isolated fictional capacity calendar', value: { timezone: 'UTC', allow_early_close: false, max_reopen_seconds: 60 } });
      for (const property of properties) {
        const scope = { scopeType: 'property', scopeId: property.id, effectiveFrom: new Date('2020-01-01T00:00:00Z'),
          createdBy: account.id, reason: 'Isolated fictional capacity service allocation' };
        await rules.createVersion({ ...scope, key: 'finance.service_allocation', value: policy });
        await rules.createVersion({ ...scope, key: 'finance.tax', value: { taxes: [{ key: 'approved_tax', currency: 'MAD', amount: '0.00',
          service_assessment: { basis: 'ACTUAL_COLLECTED_GROSS', method: 'FIXED', rounding: 'HALF_UP_AT_LEDGER_PRECISION' } }] } });
      }
      return { account, person, properties };
    });
    const ctx = { organizationId, actorId: account.id, personId: person.id,
      authContext: { ...await authContextForAccount(organizationId, account.id, { db }), personId: person.id } };
    const history = smoke ? ['2021-12-06', '2021-12-17'] : ['2021-12-06', '2024-06-13', '2026-11-17'];
    for (const [index, property] of properties.entries()) {
      const at = new Date(`${history[index]}T12:00:00Z`);
      vi.useFakeTimers({ toFake: ['Date'], now: at });
      const financeClock = vi.spyOn(FinanceRepository.prototype, 'clock').mockResolvedValue(at);
      const cashClock = vi.spyOn(CashCustodyRepository.prototype, 'clock').mockImplementation(async function(this: CashCustodyRepository) {
        return { ...await originalCashClock.call(this), now: at };
      });
      try {
        const { task, checklist } = await withTenant(db, organizationId, async tx => {
          const task = await tx.operationTask.create({ data: { organizationId, propertyId: property.id,
            assignedToUserAccountId: account.id, assignedToPersonId: person.id, type: 'TRANSFER', state: 'ASSIGNED', dueDate: at,
            titleTranslations: { en: 'Fictional transfer', fr: 'Transfert fictif', ar: 'نقل افتراضي' }, idempotencyKey: randomUUID(), createdBy: account.id } });
          const checklist = await tx.operationTaskChecklistItem.create({ data: { organizationId, taskId: task.id, key: 'capacity_service_performed',
            labelTranslations: { en: 'Confirm fictional service', fr: 'Confirmer le service fictif', ar: 'تأكيد الخدمة الافتراضية' }, sortOrder: 0 } });
          return { task, checklist };
        });
        const receipt = await withTenant(db, organizationId, tx => recordFieldCashInTransaction(ctx, { taskId: task.id,
          amount: '0.07', currency: 'MAD', payer: 'Fictional capacity guest', purpose: 'Isolated native capacity service proceeds',
          expectedRevision: cashCollectionRevision(task.id, task.version, 0n) },
          { deviceId: randomUUID(), clientOpId: randomUUID(), clientCreatedAt: null }, tx, { requestId: randomUUID(), ipAddress: null }));
        await completeAssignedFieldTask(ctx, { taskId: task.id, checklistItemIds: [checklist.id], idempotencyKey: randomUUID(),
          note: 'Complete the fictional service in its synthetic reporting period' }, { db, requestId: randomUUID() });
        const event = await withTenant(db, organizationId, async tx =>
          (await new EmployeeCompensationRepository(tx, organizationId).completedWork(task.id))?.events[0]);
        expect(event?.id).toBeTruthy();
        const source = { collectionId: receipt.id, completionEventId: event!.id, serviceKey: 'actual_service', providers: [] };
        const review = await reviewServiceAllocation(ctx, source, { db });
        const admitted = await admitServiceAllocation(ctx, { ...source, expectedVersion: review.version,
          reviewFingerprint: review.reviewFingerprint, idempotencyKey: randomUUID(), reason: 'Admit the native fictional capacity service' }, { db });
        const recognized = await recognizeServiceAllocation(ctx, { sourceId: admitted.sourceId, admissionId: admitted.admissionId,
          expectedPostingVersion: 0, idempotencyKey: randomUUID(), reason: 'Recognize the native fictional capacity service' }, { db });
        expect(recognized.idempotent).toBe(false);
        const startsAt = new Date(`${history[index]}T00:00:00Z`);
        const endsAt = new Date(startsAt.getTime() + 86400000);
        const report = await withTenant(db, organizationId, tx =>
          new PerformanceReportRepository(tx, organizationId).companyPostings({ currency: 'MAD', startsAt, endsAt }));
        expect(report).toContainEqual({ key: 'companyServiceRevenue', propertyId: property.id, amount: '0.03' });
      } finally {
        cashClock.mockRestore();
        financeClock.mockRestore();
        vi.useRealTimers();
      }
    }
  } finally {
    await Promise.all([db.$disconnect(), admin.$disconnect()]);
  }
}, 120000);
