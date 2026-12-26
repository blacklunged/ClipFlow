import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import postgres from 'postgres';
import { CostService } from '../../modules/costs/service.js';
import {
  CostCurrencyMismatchError,
  CostIdempotencyConflictError,
  CostReserveStateConflictError,
} from '../../modules/costs/types.js';
import { SqlCostRepository } from './sql-cost-repository.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

async function applyMigration(
  db: ReturnType<typeof postgres>,
  path: string,
): Promise<void> {
  await db.unsafe(await readFile(path, 'utf8'));
}

describe('SQL cost repository', { skip: !databaseUrl }, () => {
  it('persists exact amounts, idempotency and reserve transitions', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL required');
    const admin = postgres(databaseUrl);
    const name = `clipflow_costs_${randomUUID().replaceAll('-', '')}`;
    const testUrl = new URL(databaseUrl);
    testUrl.pathname = `/${name}`;
    let db: ReturnType<typeof postgres> | undefined;
    try {
      await admin`create database ${admin(name)}`;
      db = postgres(testUrl.toString());
      await applyMigration(db, 'migrations/0001_works_artifacts.sql');
      await applyMigration(db, 'migrations/0006_pipeline_runs.sql');
      await applyMigration(db, 'migrations/0012_costs.sql');
      await applyMigration(db, 'migrations/0014_budgets.sql');

      await db`
        insert into works (id, owner_id, title)
        values ('work-costs', 'operator-1', 'Costs integration')
      `;
      await db`
        insert into pipeline_runs
          (id, work_id, operation, request_fingerprint, initiator_id)
        values
          ('run-costs', 'work-costs', 'asr', ${'a'.repeat(64)}, 'operator-1')
      `;
      await db`
        insert into pipeline_steps (id, run_id, stage, mode, status)
        values ('step-costs', 'run-costs', 'asr', 'automatic', 'queued')
      `;
      await db`
        insert into pipeline_attempts
          (id, step_id, attempt_no, status, worker_id, lease_until)
        values
          ('attempt-costs', 'step-costs', 1, 'running', 'operator-1',
           now() + interval '1 hour')
      `;

      const repository = new SqlCostRepository(db);
      let nextId = 0;
      const service = new CostService(repository, () => `cost-${++nextId}`);
      const common = {
        operationId: 'operation-sql',
        actorId: 'operator-1',
        workId: 'work-costs',
        pipelineAttemptId: 'attempt-costs',
        currency: 'USD',
        evidence: { source: 'provider-price' },
        metadata: { model: 'fixture-v1', options: { b: 2, a: 1 } },
      };

      const estimate = await service.recordEstimate({
        ...common,
        amountMicros: 1_234_567n,
      });
      assert.equal(estimate.reused, false);
      assert.equal(estimate.entry.amountMicros, 1_234_567n);
      assert.equal(estimate.entry.workId, 'work-costs');
      assert.equal(estimate.entry.pipelineAttemptId, 'attempt-costs');

      const estimateRetry = await service.recordEstimate({
        ...common,
        amountMicros: 1_234_567n,
        metadata: { options: { a: 1, b: 2 }, model: 'fixture-v1' },
      });
      assert.equal(estimateRetry.reused, true);
      assert.equal(estimateRetry.entry.id, estimate.entry.id);
      await assert.rejects(
        service.recordEstimate({
          ...common,
          amountMicros: 1_234_568n,
        }),
        (error: unknown) => error instanceof CostIdempotencyConflictError,
      );

      const settledReserve = await service.reserve({
        ...common,
        amountMicros: 9_007_199_254_740_993n,
      });
      const settlementInput = {
        ...common,
        amountMicros: 9_007_199_254_740_992n,
        evidence: { source: 'provider-invoice', invoiceId: 'invoice-1' },
      };
      const settled = await service.settle(settlementInput);
      assert.equal(settled.reused, false);
      assert.equal(settled.reserve.status, 'settled');
      assert.equal(settled.entry.reserveId, settledReserve.entry.id);
      assert.equal(settled.entry.amountMicros, 9_007_199_254_740_992n);
      assert.deepEqual(
        await service.settle(settlementInput).then((result) => ({
          id: result.entry.id,
          reused: result.reused,
        })),
        { id: settled.entry.id, reused: true },
      );
      await assert.rejects(
        service.settle({
          ...settlementInput,
          amountMicros: 9_007_199_254_740_991n,
        }),
        (error: unknown) => error instanceof CostIdempotencyConflictError,
      );
      await assert.rejects(
        service.release({
          operationId: 'operation-sql',
          actorId: 'operator-1',
          reason: 'already settled',
        }),
        (error: unknown) =>
          error instanceof CostReserveStateConflictError &&
          error.status === 'settled',
      );

      const directReserve = await service.reserve({
        operationId: 'operation-direct',
        actorId: 'operator-1',
        currency: 'USD',
        amountMicros: 2_000_000n,
      });
      const directActualInput = {
        operationId: 'operation-direct',
        actorId: 'operator-1',
        currency: 'USD',
        amountMicros: 1_500_000n,
        evidence: { source: 'provider-invoice' },
      };
      const directActual = await service.recordActual(directActualInput);
      assert.equal(directActual.entry.reserveId, null);
      const linked = await service.settle(directActualInput);
      assert.equal(linked.reused, false);
      assert.equal(linked.entry.id, directActual.entry.id);
      assert.equal(linked.entry.reserveId, directReserve.entry.id);
      assert.equal(linked.reserve.status, 'settled');
      assert.equal((await service.settle(directActualInput)).reused, true);

      await service.reserve({
        operationId: 'operation-release',
        actorId: 'operator-1',
        currency: 'USD',
        amountMicros: 3_000_000n,
      });
      const releaseInput = {
        operationId: 'operation-release',
        actorId: 'operator-1',
        reason: 'provider confirmed no charge',
        evidence: { source: 'provider-confirmation' },
      };
      const released = await service.release(releaseInput);
      assert.equal(released.reserve.status, 'released');
      assert.equal(released.reserve.release?.reason, releaseInput.reason);
      assert.equal((await service.release(releaseInput)).reused, true);
      await assert.rejects(
        service.release({ ...releaseInput, reason: 'different reason' }),
        (error: unknown) => error instanceof CostIdempotencyConflictError,
      );

      const concurrentInput = {
        operationId: 'operation-concurrent',
        actorId: 'operator-1',
        currency: 'USD',
        amountMicros: 777_777n,
        metadata: { attemptSet: 'parallel' },
      };
      const concurrent = await Promise.all(
        Array.from({ length: 8 }, () => service.reserve(concurrentInput)),
      );
      assert.equal(
        new Set(concurrent.map((result) => result.entry.id)).size,
        1,
      );
      assert.equal(concurrent.filter((result) => !result.reused).length, 1);
      assert.equal(
        (
          await service.list({
            operationId: 'operation-concurrent',
            kind: 'reserve',
          })
        ).length,
        1,
      );

      await assert.rejects(
        service.settle({
          operationId: 'operation-concurrent',
          actorId: 'operator-1',
          currency: 'EUR',
          amountMicros: 777_777n,
        }),
        (error: unknown) => error instanceof CostCurrencyMismatchError,
      );

      const lockedOrder: string[] = [];
      let signalFirstEntered: (() => void) | undefined;
      let releaseFirst: (() => void) | undefined;
      const firstEntered = new Promise<void>((resolve) => {
        signalFirstEntered = resolve;
      });
      const firstRelease = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const firstLock = service.withCurrencyLock('GBP', async () => {
        lockedOrder.push('first-start');
        signalFirstEntered?.();
        await firstRelease;
        lockedOrder.push('first-end');
      });
      await firstEntered;
      const secondLock = service.withCurrencyLock('GBP', async () => {
        lockedOrder.push('second-start');
        lockedOrder.push('second-end');
      });
      await sleep(30);
      assert.deepEqual(lockedOrder, ['first-start']);
      releaseFirst?.();
      await Promise.all([firstLock, secondLock]);
      assert.deepEqual(lockedOrder, [
        'first-start',
        'first-end',
        'second-start',
        'second-end',
      ]);

      await service.recordActual({
        operationId: 'operation-eur',
        actorId: 'operator-1',
        currency: 'EUR',
        amountMicros: 5_000_000n,
      });
      const usage = await service.usage('USD');
      assert.equal(usage.estimateMicros, 1_234_567n);
      assert.equal(usage.activeReserveMicros, 777_777n);
      assert.equal(usage.actualMicros, 9_007_199_254_740_992n + 1_500_000n);
      assert.deepEqual(await service.usage('JPY'), {
        currency: 'JPY',
        estimateMicros: 0n,
        activeReserveMicros: 0n,
        actualMicros: 0n,
      });

      const stored = await db`
        select amount_micros::text as amount
        from cost_entries
        where id = ${settled.entry.id}
      `;
      assert.equal(stored[0]?.amount, '9007199254740992');
    } finally {
      if (db) await db.end();
      await admin`drop database if exists ${admin(name)} with (force)`;
      await admin.end();
    }
  });
});
