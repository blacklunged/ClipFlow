import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import postgres from 'postgres';
import { CostService } from '../../modules/costs/service.js';
import type { TranscriptCacheIdentity } from '../../modules/transcription/cache-coverage.js';
import {
  RecognitionAdapterError,
  RecognitionError,
  type RecognitionCachePort,
  type RecognitionDispatchCommand,
  type RecognitionDispatchPort,
  type RecognitionReconciliationCommand,
  type RecognitionReconciliationPort,
} from '../../modules/transcription/recognition-types.js';
import { RecognitionService } from '../../modules/transcription/recognition-service.js';
import type { TranscriptionService } from '../../modules/transcription/service.js';
import { SqlCostRepository } from './sql-cost-repository.js';
import { SqlRecognitionOperationRepository } from './sql-recognition-operation-repository.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

async function applyMigration(
  db: ReturnType<typeof postgres>,
  path: string,
): Promise<void> {
  await db.unsafe(await readFile(path, 'utf8'));
}

async function applyRecognitionSchema(
  db: ReturnType<typeof postgres>,
): Promise<void> {
  await applyMigration(db, 'migrations/0001_works_artifacts.sql');
  await applyMigration(db, 'migrations/0006_pipeline_runs.sql');
  await applyMigration(db, 'migrations/0012_costs.sql');
  await applyMigration(db, 'migrations/0014_budgets.sql');
  await applyMigration(db, 'migrations/0015_recognition_operations.sql');
}

async function seedRecognitionContext(
  db: ReturnType<typeof postgres>,
): Promise<void> {
  await db`
    insert into works (id, owner_id, title)
    values ('work-recognition', 'operator-1', 'Recognition integration')
  `;
  await db`
    insert into pipeline_runs
      (id, work_id, operation, request_fingerprint, initiator_id)
    values
      ('run-recognition', 'work-recognition', 'transcribe',
       ${'a'.repeat(64)}, 'operator-1')
  `;
  await db`
    insert into pipeline_steps (id, run_id, stage, mode, status)
    values ('step-recognition', 'run-recognition', 'transcribe',
            'automatic', 'queued')
  `;
  await db`
    insert into pipeline_attempts
      (id, step_id, attempt_no, status, worker_id, lease_until)
    values ('attempt-recognition', 'step-recognition', 1, 'running',
            'worker-1', now() + interval '1 hour')
  `;
}

const identity: TranscriptCacheIdentity = {
  sourceArtifactId: 'artifact-audio-1',
  sourceSha256: 'a'.repeat(64),
  audioRef: 'artifact-audio-1:track-0',
  trackIndex: 0,
  streamIndex: 1,
  language: 'ru',
  contractVersion: 'deepgram-v1',
  normalizationVersion: 'normalized-words-v1',
  asr: {
    provider: 'deepgram',
    endpoint: 'https://api.deepgram.com/v1/listen',
    model: 'nova-3',
    options: { smart_format: true, utterances: true },
  },
};

const cache: RecognitionCachePort = {
  listRecords: async () => [],
};

const transcription = {
  import: async () => ({
    id: 'manual-transcript',
    revision: 1,
    audioArtifactId: identity.sourceArtifactId,
    timeBase: 'source' as const,
    segments: [],
  }),
} satisfies Pick<TranscriptionService, 'import'>;

describe('SQL recognition operation repository', { skip: !databaseUrl }, () => {
  it('deduplicates concurrent dispatch and preserves uncertainty across services', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL required');
    const admin = postgres(databaseUrl);
    const name = `clipflow_recognition_${randomUUID().replaceAll('-', '')}`;
    const testUrl = new URL(databaseUrl);
    testUrl.pathname = `/${name}`;
    let dbA: ReturnType<typeof postgres> | undefined;
    let dbB: ReturnType<typeof postgres> | undefined;
    try {
      await admin`create database ${admin(name)}`;
      dbA = postgres(testUrl.toString(), { max: 2 });
      dbB = postgres(testUrl.toString(), { max: 2 });
      await applyRecognitionSchema(dbA);
      await seedRecognitionContext(dbA);

      const costA = new CostService(
        new SqlCostRepository(dbA),
        () => `cost-a-${randomUUID()}`,
      );
      const costB = new CostService(
        new SqlCostRepository(dbB),
        () => `cost-b-${randomUUID()}`,
      );
      const budget = (
        await costA.createBudget({
          scope: 'provider:deepgram',
          periodStart: '2026-12-01T00:00:00Z',
          periodEnd: '2027-01-01T00:00:00Z',
          currency: 'USD',
          limitMicros: 2_000_000n,
        })
      ).budget;

      let dispatchCalls = 0;
      let reconcileCalls = 0;
      let markDispatchStarted!: () => void;
      const dispatchStarted = new Promise<void>((resolve) => {
        markDispatchStarted = resolve;
      });
      let releaseDispatch!: () => void;
      const dispatchGate = new Promise<void>((resolve) => {
        releaseDispatch = resolve;
      });
      const adapter: RecognitionDispatchPort & RecognitionReconciliationPort = {
        dispatch: async (_command: RecognitionDispatchCommand) => {
          dispatchCalls += 1;
          markDispatchStarted();
          await dispatchGate;
          throw new RecognitionAdapterError(
            'ADAPTER_TIMEOUT',
            'provider-request-1',
          );
        },
        reconcile: async (_command: RecognitionReconciliationCommand) => {
          reconcileCalls += 1;
          return {
            outcome: 'charged' as const,
            providerRequestId: 'provider-request-1',
            cost: { currency: 'USD', amountMicros: 1_100_000n },
          };
        },
      };
      const serviceA = new RecognitionService({
        operations: new SqlRecognitionOperationRepository(dbA),
        cache,
        costs: costA,
        transcription,
        dispatch: adapter,
        reconciliation: adapter,
      });
      const serviceB = new RecognitionService({
        operations: new SqlRecognitionOperationRepository(dbB),
        cache,
        costs: costB,
        transcription,
        dispatch: adapter,
        reconciliation: adapter,
      });
      const request = {
        idempotencyKey: 'step-recognition/attempt-1',
        actorId: 'operator-1',
        workId: 'work-recognition',
        pipelineStepId: 'step-recognition',
        pipelineAttemptId: 'attempt-recognition',
        budgetId: budget.id,
        identity,
        intervals: [{ startMs: 1_000, endMs: 3_000 }],
        estimate: { currency: 'USD', amountMicros: 1_234_567n },
      };

      const winner = serviceA.execute(request);
      await Promise.race([dispatchStarted, winner]);
      const repositoryB = new SqlRecognitionOperationRepository(dbB);
      const active = await repositoryB.findByRequest(
        'operator-1',
        request.idempotencyKey,
      );
      assert.equal(active?.state, 'dispatched');
      if (!active) throw new Error('active operation expected');
      try {
        const loser = await serviceB.execute(request);
        assert.equal(loser.kind, 'operation');
        if (loser.kind !== 'operation') throw new Error('operation expected');
        assert.equal(loser.operation.id, active.id);
        assert.equal(loser.operation.state, 'dispatched');
        assert.equal(loser.dispatch, 'reused');
        assert.equal(dispatchCalls, 1);

        await assert.rejects(
          serviceB.reconcile(active.id),
          (error: unknown) =>
            error instanceof RecognitionError &&
            error.code === 'RECOGNITION_OPERATION_NOT_RECONCILABLE',
        );
        assert.equal(reconcileCalls, 0);
        assert.equal(
          await repositoryB.completeReconciliation({
            operationId: active.id,
            state: 'succeeded',
            reconciliationStatus: 'completed',
            providerRequestId: 'provider-request-1',
            actualMicros: 1_100_000n,
            errorCode: null,
          }),
          undefined,
        );
      } finally {
        releaseDispatch();
      }

      const completed = await winner;
      assert.equal(dispatchCalls, 1);
      assert.equal(completed.kind, 'operation');
      if (completed.kind !== 'operation') throw new Error('operation expected');
      assert.equal(completed.operation.id, active.id);
      assert.equal(completed.operation.state, 'uncertain');
      assert.equal(completed.operation.reconciliationStatus, 'pending');
      assert.equal(completed.dispatch, 'attempted');
      const operationId = completed.operation.id;
      const durable = await serviceA.get(operationId);
      assert.equal(durable.state, 'uncertain');
      assert.equal(durable.reconciliationStatus, 'pending');

      const redelivered = await serviceB.execute(request);
      assert.equal(redelivered.kind, 'operation');
      assert.equal(dispatchCalls, 1);
      assert.deepEqual(await costB.budgetUsage(budget.id), {
        budgetId: budget.id,
        scope: budget.scope,
        periodStart: budget.periodStart,
        periodEnd: budget.periodEnd,
        currency: 'USD',
        limitMicros: 2_000_000n,
        actualMicros: 0n,
        activeReserveMicros: 1_234_567n,
        availableMicros: 765_433n,
      });

      const reconciled = await serviceB.reconcile(operationId);
      assert.equal(reconciled.state, 'succeeded');
      assert.equal(reconciled.reconciliationStatus, 'completed');
      assert.equal(reconciled.expense.actualMicros, 1_100_000n);
      assert.equal(reconcileCalls, 1);

      await serviceB.reconcile(operationId);
      assert.equal(reconcileCalls, 1);
      const usage = await costB.budgetUsage(budget.id);
      assert.equal(usage?.actualMicros, 1_100_000n);
      assert.equal(usage?.activeReserveMicros, 0n);
    } finally {
      if (dbA) await dbA.end();
      if (dbB) await dbB.end();
      await admin`drop database if exists ${admin(name)} with (force)`;
      await admin.end();
    }
  });

  it('creates the prepared operation before reserve and resumes without a duplicate reserve', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL required');
    const admin = postgres(databaseUrl);
    const name = `clipflow_recognition_${randomUUID().replaceAll('-', '')}`;
    const testUrl = new URL(databaseUrl);
    testUrl.pathname = `/${name}`;
    let db: ReturnType<typeof postgres> | undefined;
    try {
      await admin`create database ${admin(name)}`;
      db = postgres(testUrl.toString(), { max: 2 });
      await applyRecognitionSchema(db);
      await seedRecognitionContext(db);

      const costs = new CostService(
        new SqlCostRepository(db),
        () => `cost-${randomUUID()}`,
      );
      const budget = (
        await costs.createBudget({
          scope: 'provider:deepgram',
          periodStart: '2026-12-01T00:00:00Z',
          periodEnd: '2027-01-01T00:00:00Z',
          currency: 'USD',
          limitMicros: 1_000_000n,
        })
      ).budget;
      let dispatchCalls = 0;
      const adapter: RecognitionDispatchPort & RecognitionReconciliationPort = {
        dispatch: async () => {
          dispatchCalls += 1;
          return {
            outcome: 'completed' as const,
            providerRequestId: 'provider-prepared',
          };
        },
        reconcile: async () => ({
          outcome: 'uncertain' as const,
          errorCode: 'NOT_RECONCILED',
        }),
      };
      const service = new RecognitionService({
        operations: new SqlRecognitionOperationRepository(db),
        cache,
        costs,
        transcription,
        dispatch: adapter,
        reconciliation: adapter,
      });
      const request = {
        idempotencyKey: 'step-recognition/attempt-prepare',
        actorId: 'operator-1',
        workId: 'work-recognition',
        pipelineStepId: 'step-recognition',
        pipelineAttemptId: 'attempt-recognition',
        budgetId: budget.id,
        identity,
        intervals: [{ startMs: 1_000, endMs: 3_000 }],
        estimate: { currency: 'USD', amountMicros: 1_234_567n },
      };

      await assert.rejects(
        service.execute(request),
        (error: unknown) =>
          error instanceof Error &&
          'code' in error &&
          error.code === 'BUDGET_LIMIT_EXCEEDED',
      );
      const preparedRows = await db<{ state: string }[]>`
        select state from recognition_operations
      `;
      assert.equal(preparedRows.length, 1);
      assert.equal(preparedRows[0]?.state, 'prepared');
      const reserveRows = await db<{ count: number }[]>`
        select count(*)::int as count
        from cost_entries
        where kind = 'reserve'
      `;
      assert.equal(reserveRows[0]?.count, 0);
      assert.equal(dispatchCalls, 0);

      await db`
        update budgets
        set limit_micros = 2_000_000, updated_at = now()
        where id = ${budget.id}
      `;
      const resumed = await service.execute(request);
      assert.equal(resumed.kind, 'operation');
      assert.equal(resumed.operation.state, 'succeeded');
      assert.equal(dispatchCalls, 1);
      const operationRows = await db<{ count: number }[]>`
        select count(*)::int as count
        from recognition_operations
      `;
      assert.equal(operationRows[0]?.count, 1);
      const reservedRows = await db<{ count: number }[]>`
        select count(*)::int as count
        from cost_entries
        where kind = 'reserve' and status = 'active'
      `;
      assert.equal(reservedRows[0]?.count, 1);

      const redelivered = await service.execute(request);
      assert.equal(redelivered.kind, 'operation');
      assert.equal(redelivered.dispatch, 'reused');
      assert.equal(dispatchCalls, 1);
      const finalReserveRows = await db<{ count: number }[]>`
        select count(*)::int as count
        from cost_entries
        where kind = 'reserve'
      `;
      assert.equal(finalReserveRows[0]?.count, 1);
    } finally {
      if (db) await db.end();
      await admin`drop database if exists ${admin(name)} with (force)`;
      await admin.end();
    }
  });

  it('recovers a stale dispatch without redispatch and then reconciles it', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL required');
    const admin = postgres(databaseUrl);
    const name = `clipflow_recognition_${randomUUID().replaceAll('-', '')}`;
    const testUrl = new URL(databaseUrl);
    testUrl.pathname = `/${name}`;
    let db: ReturnType<typeof postgres> | undefined;
    try {
      await admin`create database ${admin(name)}`;
      db = postgres(testUrl.toString(), { max: 2 });
      await applyRecognitionSchema(db);
      await seedRecognitionContext(db);

      const costs = new CostService(
        new SqlCostRepository(db),
        () => `cost-${randomUUID()}`,
      );
      const budget = (
        await costs.createBudget({
          scope: 'provider:deepgram',
          periodStart: '2026-12-01T00:00:00Z',
          periodEnd: '2027-01-01T00:00:00Z',
          currency: 'USD',
          limitMicros: 2_000_000n,
        })
      ).budget;
      let dispatchCalls = 0;
      let reconcileCalls = 0;
      const adapter: RecognitionDispatchPort & RecognitionReconciliationPort = {
        dispatch: async () => {
          dispatchCalls += 1;
          return {
            outcome: 'completed' as const,
            providerRequestId: 'provider-stale-1',
          };
        },
        reconcile: async () => {
          reconcileCalls += 1;
          return {
            outcome: 'charged' as const,
            providerRequestId: 'provider-stale-1',
            cost: { currency: 'USD', amountMicros: 1_100_000n },
          };
        },
      };
      const service = new RecognitionService({
        operations: new SqlRecognitionOperationRepository(db),
        cache,
        costs,
        transcription,
        dispatch: adapter,
        reconciliation: adapter,
      });
      const request = {
        idempotencyKey: 'step-recognition/attempt-stale',
        actorId: 'operator-1',
        workId: 'work-recognition',
        pipelineStepId: 'step-recognition',
        pipelineAttemptId: 'attempt-recognition',
        budgetId: budget.id,
        identity,
        intervals: [{ startMs: 1_000, endMs: 3_000 }],
        estimate: { currency: 'USD', amountMicros: 1_234_567n },
      };

      const initial = await service.execute(request);
      if (initial.kind !== 'operation') throw new Error('operation expected');
      const operationId = initial.operation.id;
      assert.equal(dispatchCalls, 1);
      await db`
        update recognition_operations
        set state = 'dispatched',
            reconciliation_status = 'pending',
            result_ref = null,
            actual_micros = null,
            error_code = null,
            dispatched_at = now(),
            reconciled_at = null,
            updated_at = now()
        where id = ${operationId}
      `;

      const fresh = await service.execute(request);
      assert.equal(fresh.kind, 'operation');
      assert.equal(fresh.operation.state, 'dispatched');
      assert.equal(fresh.dispatch, 'reused');
      assert.equal(dispatchCalls, 1);
      await assert.rejects(
        service.reconcile(operationId),
        (error: unknown) =>
          error instanceof RecognitionError &&
          error.code === 'RECOGNITION_OPERATION_NOT_RECONCILABLE',
      );
      assert.equal(reconcileCalls, 0);

      await db`
        update recognition_operations
        set dispatched_at = now() - interval '6 minutes'
        where id = ${operationId}
      `;
      const recovered = await service.execute(request);
      assert.equal(recovered.kind, 'operation');
      assert.equal(recovered.operation.state, 'uncertain');
      assert.equal(recovered.operation.reconciliationStatus, 'pending');
      assert.equal(recovered.operation.error?.code, 'DISPATCH_LEASE_EXPIRED');
      assert.equal(recovered.dispatch, 'reused');
      assert.equal(dispatchCalls, 1);
      assert.equal(
        (await costs.findByOperation(operationId, 'reserve'))?.status,
        'active',
      );

      const reconciled = await service.reconcile(operationId);
      assert.equal(reconciled.state, 'succeeded');
      assert.equal(reconciled.reconciliationStatus, 'completed');
      assert.equal(reconciled.expense.state, 'charged');
      assert.equal(reconciled.expense.actualMicros, 1_100_000n);
      assert.equal(reconcileCalls, 1);
      assert.equal(dispatchCalls, 1);
    } finally {
      if (db) await db.end();
      await admin`drop database if exists ${admin(name)} with (force)`;
      await admin.end();
    }
  });
});
