import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import postgres from 'postgres';
import { CostService } from '../../modules/costs/service.js';
import {
  BudgetLimitExceededError,
  type CostRecordResult,
  CostIdempotencyConflictError,
} from '../../modules/costs/types.js';
import { SqlCostRepository } from './sql-cost-repository.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

async function applyMigration(
  db: ReturnType<typeof postgres>,
  path: string,
): Promise<void> {
  await db.unsafe(await readFile(path, 'utf8'));
}

describe('SQL budget repository', { skip: !databaseUrl }, () => {
  it('serializes concurrent reservations and accounts for settled and released reserves', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL required');
    const admin = postgres(databaseUrl);
    const name = `clipflow_budgets_${randomUUID().replaceAll('-', '')}`;
    const testUrl = new URL(databaseUrl);
    testUrl.pathname = `/${name}`;
    let db: ReturnType<typeof postgres> | undefined;

    try {
      await admin`create database ${admin(name)}`;
      db = postgres(testUrl.toString());
      await applyMigration(db, 'migrations/0001_works_artifacts.sql');
      await applyMigration(db, 'migrations/0006_pipeline_runs.sql');
      await applyMigration(db, 'migrations/0012_costs.sql');
      await db`
        insert into cost_entries
          (id, operation_id, kind, status, actor_id, currency,
           amount_micros, request_fingerprint)
        values
          ('legacy-cost-budget-test', 'legacy-operation-budget-test', 'actual',
           'recorded', 'operator-1', 'USD', 1, ${'0'.repeat(64)})
      `;
      await applyMigration(db, 'migrations/0014_budgets.sql');

      const legacy = await db<{ id: string }[]>`
        select id from cost_entries where id = 'legacy-cost-budget-test'
      `;
      assert.equal(legacy.length, 1);

      const createService = () =>
        new CostService(
          new SqlCostRepository(db as ReturnType<typeof postgres>),
          () => `cost-${randomUUID()}`,
          () => `budget-${randomUUID()}`,
        );
      const firstService = createService();
      const secondService = createService();
      const budget = (
        await firstService.createBudget({
          scope: 'provider:openrouter',
          periodStart: '2026-12-01T00:00:00Z',
          periodEnd: '2027-01-01T00:00:00Z',
          currency: 'USD',
          limitMicros: 100n,
        })
      ).budget;

      const requests = [
        {
          operationId: 'budget-concurrent-a',
          actorId: 'operator-1',
          currency: 'USD',
          amountMicros: 100n,
          budgetId: budget.id,
        },
        {
          operationId: 'budget-concurrent-b',
          actorId: 'operator-1',
          currency: 'USD',
          amountMicros: 100n,
          budgetId: budget.id,
        },
      ] as const;
      const results = await Promise.allSettled([
        firstService.reserve(requests[0]),
        secondService.reserve(requests[1]),
      ]);
      const fulfilled: Array<{
        input: (typeof requests)[number];
        result: CostRecordResult;
      }> = [];
      const rejected: Array<{
        input: (typeof requests)[number];
        reason: unknown;
      }> = [];
      results.forEach((result, index) => {
        const input = requests[index];
        if (!input) throw new Error('concurrent request input missing');
        if (result.status === 'fulfilled')
          fulfilled.push({ input, result: result.value });
        else rejected.push({ input, reason: result.reason });
      });

      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      const success = fulfilled[0];
      const failure = rejected[0];
      if (!success || !failure)
        throw new Error('concurrent budget outcome missing');
      assert.equal(failure.reason instanceof BudgetLimitExceededError, true);
      assert.equal(
        await firstService.findByOperation(
          failure.input.operationId,
          'reserve',
        ),
        undefined,
      );
      assert.equal(
        (await firstService.budgetUsage(budget.id))?.availableMicros,
        0n,
      );

      const retried = await firstService.reserve(success.input);
      assert.equal(retried.reused, true);
      assert.equal(retried.entry.id, success.result.entry.id);

      await firstService.release({
        operationId: success.result.entry.operationId,
        actorId: 'operator-1',
        reason: 'provider confirmed no charge',
      });
      assert.deepEqual(
        {
          actual: (await firstService.budgetUsage(budget.id))?.actualMicros,
          active: (await firstService.budgetUsage(budget.id))
            ?.activeReserveMicros,
          available: (await firstService.budgetUsage(budget.id))
            ?.availableMicros,
        },
        { actual: 0n, active: 0n, available: 100n },
      );

      const otherBudget = (
        await firstService.createBudget({
          scope: 'provider:other',
          periodStart: '2026-12-01T00:00:00Z',
          periodEnd: '2027-01-01T00:00:00Z',
          currency: 'USD',
          limitMicros: 100n,
        })
      ).budget;
      await assert.rejects(
        firstService.reserve({ ...success.input, budgetId: otherBudget.id }),
        (error: unknown) => error instanceof CostIdempotencyConflictError,
      );

      await firstService.reserve({
        operationId: 'budget-settle',
        actorId: 'operator-1',
        currency: 'USD',
        amountMicros: 60n,
        budgetId: budget.id,
      });
      const settled = await firstService.settle({
        operationId: 'budget-settle',
        actorId: 'operator-1',
        currency: 'USD',
        amountMicros: 150n,
      });
      assert.equal(settled.reserve.status, 'settled');
      assert.equal(settled.entry.budgetId, budget.id);
      assert.deepEqual(await firstService.budgetUsage(budget.id), {
        budgetId: budget.id,
        scope: budget.scope,
        periodStart: budget.periodStart,
        periodEnd: budget.periodEnd,
        currency: budget.currency,
        limitMicros: 100n,
        actualMicros: 150n,
        activeReserveMicros: 0n,
        availableMicros: -50n,
      });
      await assert.rejects(
        firstService.reserve({
          operationId: 'budget-after-overspend',
          actorId: 'operator-1',
          currency: 'USD',
          amountMicros: 1n,
          budgetId: budget.id,
        }),
        (error: unknown) =>
          error instanceof BudgetLimitExceededError &&
          error.availableMicros === -50n,
      );

      const lockedBudget = (
        await firstService.createBudget({
          scope: 'provider:locked',
          periodStart: '2026-12-01T00:00:00Z',
          periodEnd: '2027-01-01T00:00:00Z',
          currency: 'USD',
          limitMicros: 10n,
        })
      ).budget;
      const lockedReserve = await firstService.withCurrencyLock(
        'USD',
        (lockedService) =>
          lockedService.reserve({
            operationId: 'budget-with-currency-lock',
            actorId: 'operator-1',
            currency: 'USD',
            amountMicros: 10n,
            budgetId: lockedBudget.id,
          }),
      );
      assert.equal(lockedReserve.entry.status, 'active');

      const failedRows = await db<{ count: string }[]>`
        select count(*)::text as count
        from cost_entries
        where operation_id in (
          'budget-after-overspend',
          ${failure.input.operationId}
        )
      `;
      assert.equal(failedRows[0]?.count, '0');
      const otherBudgetRows = await db<{ count: string }[]>`
        select count(*)::text as count
        from cost_entries
        where budget_id = ${otherBudget.id}
      `;
      assert.equal(otherBudgetRows[0]?.count, '0');
    } finally {
      if (db) await db.end();
      await admin`drop database if exists ${admin(name)} with (force)`;
      await admin.end();
    }
  });
});
