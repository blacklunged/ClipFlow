import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import postgres from 'postgres';
import { PipelineAttemptLeaseService } from './attempt-lease.js';
import {
  type PipelineClock,
  PipelineStepStateService,
  PipelineStepTransitionError,
  type PipelineStepTransitionResult,
} from './step-state.js';
import { type ManualResult, WorkRepository } from './work.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

class ManualClock implements PipelineClock {
  private readonly current = Date.parse('2026-12-25T16:00:00.000Z');

  now(): Date {
    return new Date(this.current);
  }
}

function hasErrorCode(code: string): (error: unknown) => boolean {
  return (error: unknown) =>
    error instanceof PipelineStepTransitionError && error.code === code;
}

function manualArtifactResult(id: string): ManualResult {
  return {
    id,
    revision: 1,
    kind: 'artifact',
    schemaVersion: 1,
    actorId: 'operator-1',
    inputRefs: [],
    validationStatus: 'accepted',
    payload: {
      schemaVersion: 1,
      kind: 'artifact',
      id,
      mediaType: 'video/mp4',
      sizeBytes: 0,
      sha256: '0'.repeat(64),
    },
  };
}

async function createStep(db: ReturnType<typeof postgres>) {
  const workId = `work-${randomUUID()}`;
  const runId = `run-${randomUUID()}`;
  const stepId = `step-${randomUUID()}`;
  await new WorkRepository(db).create(
    workId,
    'Pipeline control test',
    'operator-1',
  );
  await db`INSERT INTO pipeline_runs
    (id, work_id, operation, request_fingerprint, initiator_id)
    VALUES (${runId}, ${workId}, 'test', 'fingerprint', 'operator-1')`;
  await db`INSERT INTO pipeline_steps
    (id, run_id, stage, input_refs, mode, status)
    VALUES (${stepId}, ${runId}, 'render', ${db.json([])}, 'automatic', 'pending')`;
  return { workId, stepId };
}

async function queueAndClaim(
  state: PipelineStepStateService,
  leases: PipelineAttemptLeaseService,
  stepId: string,
) {
  await state.transition(stepId, { type: 'queue' });
  const lease = await leases.claim(stepId, {
    workerId: 'worker-1',
    leaseDurationMs: 60_000,
  });
  assert.ok(lease);
  return lease;
}

async function settleWhileStepLocked<T>(
  gateDb: ReturnType<typeof postgres>,
  stepId: string,
  launch: () => Promise<T>[],
): Promise<PromiseSettledResult<T>[]> {
  const gate = await gateDb.reserve();
  let gateOpen = true;
  try {
    await gate`BEGIN`;
    await gate`SELECT id FROM pipeline_steps WHERE id = ${stepId} FOR UPDATE`;
    const pending = Promise.allSettled(launch());
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    await gate`COMMIT`;
    gateOpen = false;
    return await pending;
  } finally {
    if (gateOpen) await gate`ROLLBACK`.catch(() => undefined);
    gate.release();
  }
}

test('manual result replaces a running attempt and rejects late completion', {
  skip: !databaseUrl,
}, async () => {
  const dbA = postgres(databaseUrl as string, { max: 1 });
  const dbB = postgres(databaseUrl as string, { max: 1 });
  const gateDb = postgres(databaseUrl as string, { max: 1 });
  const clock = new ManualClock();
  const stateA = new PipelineStepStateService(dbA, undefined, clock);
  const stateB = new PipelineStepStateService(dbB, undefined, clock);
  const leases = new PipelineAttemptLeaseService(dbA, { clock });
  const works = new WorkRepository(dbA);

  try {
    const { workId, stepId } = await createStep(dbA);
    const lease = await queueAndClaim(stateA, leases, stepId);
    const resultAId = `artifact-${randomUUID()}`;
    const resultBId = `artifact-${randomUUID()}`;
    assert.equal(
      await works.addManualResult(
        workId,
        'operator-1',
        1,
        manualArtifactResult(resultAId),
      ),
      2,
    );
    assert.equal(
      await works.addManualResult(
        workId,
        'operator-1',
        2,
        manualArtifactResult(resultBId),
      ),
      3,
    );
    const resultA = { id: resultAId, revision: 1 };
    const resultB = { id: resultBId, revision: 1 };

    const settled = await settleWhileStepLocked(gateDb, stepId, () => [
      stateA.provideManualResult(stepId, resultA),
      stateB.provideManualResult(stepId, resultB),
    ]);
    assert.equal(
      settled.filter((result) => result.status === 'fulfilled').length,
      1,
    );
    const fulfilled = settled.find(
      (
        result,
      ): result is PromiseFulfilledResult<PipelineStepTransitionResult> =>
        result.status === 'fulfilled',
    );
    const rejected = settled.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    assert.ok(fulfilled);
    assert.ok(rejected);
    assert.equal(
      hasErrorCode('RESULT_ALREADY_ACCEPTED')(rejected.reason),
      true,
    );

    const winnerWasA = fulfilled.value.step.acceptedResultRef?.id === resultAId;
    const acceptedRef = winnerWasA ? resultA : resultB;
    const losingRef = winnerWasA ? resultB : resultA;
    assert.equal(fulfilled.value.step.status, 'succeeded');
    assert.equal(fulfilled.value.step.activeAttemptId, null);
    assert.deepEqual(fulfilled.value.step.acceptedResultRef, acceptedRef);

    const attempt = await dbA<{ status: string }[]>`
      SELECT status FROM pipeline_attempts WHERE id = ${lease.attemptId}`;
    assert.equal(attempt[0]?.status, 'cancelled');
    const workRevision = await works.get(workId, 'operator-1');
    assert.equal(workRevision?.revision, 3);

    await assert.rejects(
      leases.complete(stepId, {
        attemptId: lease.attemptId,
        workerId: lease.workerId,
        resultRef: losingRef,
      }),
      hasErrorCode('ATTEMPT_NOT_ACTIVE'),
    );
    const repeated = await stateA.provideManualResult(stepId, acceptedRef);
    assert.deepEqual(repeated.step.acceptedResultRef, acceptedRef);
    await assert.rejects(
      stateA.provideManualResult(stepId, losingRef),
      hasErrorCode('RESULT_ALREADY_ACCEPTED'),
    );
    await assert.rejects(
      stateA.cancel(stepId),
      hasErrorCode('INVALID_TRANSITION'),
    );

    const finalStep = await stateA.get(stepId);
    assert.equal(finalStep?.status, 'succeeded');
    assert.deepEqual(finalStep?.acceptedResultRef, acceptedRef);
    assert.equal((await works.get(workId, 'operator-1'))?.revision, 3);
  } finally {
    await Promise.all([dbA.end(), dbB.end(), gateDb.end()]);
  }
});

test('concurrent cancellation revokes ownership and prevents restart', {
  skip: !databaseUrl,
}, async () => {
  const dbA = postgres(databaseUrl as string, { max: 1 });
  const dbB = postgres(databaseUrl as string, { max: 1 });
  const gateDb = postgres(databaseUrl as string, { max: 1 });
  const clock = new ManualClock();
  const stateA = new PipelineStepStateService(dbA, undefined, clock);
  const stateB = new PipelineStepStateService(dbB, undefined, clock);
  const leases = new PipelineAttemptLeaseService(dbA, { clock });
  const works = new WorkRepository(dbA);

  try {
    const { workId, stepId } = await createStep(dbA);
    const lease = await queueAndClaim(stateA, leases, stepId);
    const resultId = `artifact-${randomUUID()}`;
    await works.addManualResult(
      workId,
      'operator-1',
      1,
      manualArtifactResult(resultId),
    );

    const settled = await settleWhileStepLocked(gateDb, stepId, () => [
      stateA.cancel(stepId),
      stateB.cancel(stepId),
    ]);
    assert.equal(
      settled.every((result) => result.status === 'fulfilled'),
      true,
    );
    for (const result of settled)
      if (result.status === 'fulfilled') {
        assert.equal(result.value.step.status, 'cancelled');
        assert.equal(result.value.step.activeAttemptId, null);
        assert.equal(result.value.step.acceptedResultRef, null);
      }

    const attempt = await dbA<{ status: string }[]>`
      SELECT status FROM pipeline_attempts WHERE id = ${lease.attemptId}`;
    assert.equal(attempt[0]?.status, 'cancelled');

    await assert.rejects(
      leases.complete(stepId, {
        attemptId: lease.attemptId,
        workerId: lease.workerId,
        resultRef: { id: resultId, revision: 1 },
      }),
      hasErrorCode('ATTEMPT_NOT_ACTIVE'),
    );
    assert.equal(
      await leases.claim(stepId, {
        workerId: 'worker-2',
        leaseDurationMs: 60_000,
      }),
      null,
    );
    await assert.rejects(
      stateA.provideManualResult(stepId, { id: resultId, revision: 1 }),
      hasErrorCode('INVALID_TRANSITION'),
    );
    const repeated = await stateA.cancel(stepId);
    assert.equal(repeated.step.status, 'cancelled');

    const attempts = await dbA<{ count: number }[]>`
      SELECT COUNT(*)::int AS count
      FROM pipeline_attempts
      WHERE step_id = ${stepId}`;
    assert.equal(attempts[0]?.count, 1);
    const finalStep = await stateA.get(stepId);
    assert.equal(finalStep?.status, 'cancelled');
    assert.equal(finalStep?.activeAttemptId, null);
    assert.equal(finalStep?.acceptedResultRef, null);
  } finally {
    await Promise.all([dbA.end(), dbB.end(), gateDb.end()]);
  }
});
