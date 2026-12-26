import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import postgres from 'postgres';
import { CostService } from '../../modules/costs/service.js';
import type { TranscriptCacheIdentity } from '../../modules/transcription/cache-coverage.js';
import {
  RecognitionAdapterError,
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
      await applyMigration(dbA, 'migrations/0001_works_artifacts.sql');
      await applyMigration(dbA, 'migrations/0006_pipeline_runs.sql');
      await applyMigration(dbA, 'migrations/0012_costs.sql');
      await applyMigration(dbA, 'migrations/0014_budgets.sql');
      await applyMigration(dbA, 'migrations/0015_recognition_operations.sql');

      await dbA`
        insert into works (id, owner_id, title)
        values ('work-recognition', 'operator-1', 'Recognition integration')
      `;
      await dbA`
        insert into pipeline_runs
          (id, work_id, operation, request_fingerprint, initiator_id)
        values
          ('run-recognition', 'work-recognition', 'transcribe',
           ${'a'.repeat(64)}, 'operator-1')
      `;
      await dbA`
        insert into pipeline_steps (id, run_id, stage, mode, status)
        values ('step-recognition', 'run-recognition', 'transcribe',
                'automatic', 'queued')
      `;
      await dbA`
        insert into pipeline_attempts
          (id, step_id, attempt_no, status, worker_id, lease_until)
        values ('attempt-recognition', 'step-recognition', 1, 'running',
                'worker-1', now() + interval '1 hour')
      `;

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
      const adapter: RecognitionDispatchPort & RecognitionReconciliationPort = {
        dispatch: async (_command: RecognitionDispatchCommand) => {
          dispatchCalls += 1;
          await new Promise<void>((resolve) => setTimeout(resolve, 25));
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

      const concurrent = await Promise.all([
        serviceA.execute(request),
        serviceB.execute(request),
      ]);
      assert.equal(dispatchCalls, 1);
      const operationIds = concurrent.map((result) => {
        assert.equal(result.kind, 'operation');
        if (result.kind !== 'operation') throw new Error('operation expected');
        assert.equal(result.operation.state, 'uncertain');
        assert.equal(result.operation.reconciliationStatus, 'pending');
        return result.operation.id;
      });
      assert.equal(new Set(operationIds).size, 1);
      const operationId = operationIds[0] as string;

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
});
