import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import postgres from 'postgres';
import { PipelineAttemptLeaseService } from './attempt-lease.js';
import {
  PipelineStepDeliveryService,
  type PipelineStepQueue,
} from './step-delivery.js';
import {
  type PipelineClock,
  PipelineStepStateService,
  PipelineStepTransitionError,
} from './step-state.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

class ManualClock implements PipelineClock {
  private current: number;

  constructor(isoTime: string) {
    this.current = Date.parse(isoTime);
  }

  now(): Date {
    return new Date(this.current);
  }

  advance(milliseconds: number): void {
    this.current += milliseconds;
  }
}

class RecordingStepQueue implements PipelineStepQueue {
  readonly messages: string[] = [];
  private failNext = false;

  failNextEnqueue(): void {
    this.failNext = true;
  }

  async enqueue(stepId: string): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('queue unavailable');
    }
    this.messages.push(stepId);
  }
}

function isAttemptNotActive(error: unknown): boolean {
  return (
    error instanceof PipelineStepTransitionError &&
    error.code === 'ATTEMPT_NOT_ACTIVE'
  );
}

async function createStep(db: ReturnType<typeof postgres>) {
  const workId = `work-${randomUUID()}`;
  const runId = `run-${randomUUID()}`;
  const stepId = `step-${randomUUID()}`;
  await db`INSERT INTO works (id, title, owner_id)
    VALUES (${workId}, 'Pipeline delivery test', 'operator-1')`;
  await db`INSERT INTO pipeline_runs
    (id, work_id, operation, request_fingerprint, initiator_id)
    VALUES (${runId}, ${workId}, 'test', 'fingerprint', 'operator-1')`;
  await db`INSERT INTO pipeline_steps
    (id, run_id, stage, input_refs, mode, status)
    VALUES (${stepId}, ${runId}, 'render', ${db.json([])}, 'automatic', 'pending')`;
  return { workId, stepId };
}

async function addArtifact(
  db: ReturnType<typeof postgres>,
  workId: string,
  artifactId: string,
) {
  await db`INSERT INTO artifacts
    (id, kind, schema_version, storage_key, sha256, size_bytes, media_type, validation_status)
    VALUES (${artifactId}, 'video', 1, ${`test/${artifactId}`}, ${'a'.repeat(64)}, 1,
            'video/mp4', 'accepted')`;
  await db`INSERT INTO work_artifacts
    (id, work_id, artifact_id, role, origin, filename, actor_id)
    VALUES (${`link-${artifactId}`}, ${workId}, ${artifactId}, 'video',
            'upload', 'test.mp4', 'operator-1')`;
}

test('failed enqueue after database commit is recovered by reconciliation', {
  skip: !databaseUrl,
}, async () => {
  const db = postgres(databaseUrl as string);
  const clock = new ManualClock('2026-12-25T12:00:00.000Z');
  const state = new PipelineStepStateService(db, undefined, clock);
  const queue = new RecordingStepQueue();
  const delivery = new PipelineStepDeliveryService(db, queue, { clock });

  try {
    const { stepId } = await createStep(db);
    await state.transition(stepId, { type: 'queue' });
    queue.failNextEnqueue();

    await assert.rejects(delivery.deliver(stepId), /queue unavailable/);
    assert.equal((await state.get(stepId))?.status, 'queued');
    assert.equal(queue.messages.length, 0);

    const reconciled = await delivery.reconcile();
    assert.equal(reconciled.enqueuedStepIds.includes(stepId), true);
    assert.equal(queue.messages.includes(stepId), true);
    assert.equal(
      queue.messages.every((message) => typeof message === 'string'),
      true,
    );
    assert.equal(queue.messages.filter((id) => id === stepId).length, 1);
    assert.equal((await state.get(stepId))?.status, 'queued');

    await state.transition(stepId, { type: 'cancel' });
  } finally {
    await db.end();
  }
});

test('reconciliation waits for next_attempt_at before enqueueing a queued step', {
  skip: !databaseUrl,
}, async () => {
  const db = postgres(databaseUrl as string);
  const clock = new ManualClock('2026-12-25T13:00:00.000Z');
  const state = new PipelineStepStateService(db, undefined, clock);
  const leases = new PipelineAttemptLeaseService(db, { clock });
  const queue = new RecordingStepQueue();
  const delivery = new PipelineStepDeliveryService(db, queue, { clock });

  try {
    const { stepId } = await createStep(db);
    await state.transition(stepId, { type: 'queue' });
    const lease = await leases.claim(stepId, {
      workerId: 'worker-1',
      leaseDurationMs: 60_000,
    });
    assert.ok(lease);
    await state.transition(stepId, {
      type: 'retry',
      failureCode: 'TRANSIENT_FAILURE',
      nextAttemptAt: new Date(clock.now().getTime() + 30_000),
    });

    const beforeDue = await delivery.reconcile();
    assert.equal(beforeDue.enqueuedStepIds.includes(stepId), false);
    assert.equal(queue.messages.includes(stepId), false);

    clock.advance(30_000);
    const atDue = await delivery.reconcile();
    assert.equal(atDue.enqueuedStepIds.includes(stepId), true);
    assert.equal(queue.messages.filter((id) => id === stepId).length, 1);

    await state.transition(stepId, { type: 'cancel' });
  } finally {
    await db.end();
  }
});

test('redelivery after worker restart does not create a second accepted result', {
  skip: !databaseUrl,
}, async () => {
  const db = postgres(databaseUrl as string);
  const restartedDb = postgres(databaseUrl as string);
  const clock = new ManualClock('2026-12-25T14:00:00.000Z');
  const state = new PipelineStepStateService(db, undefined, clock);
  const leases = new PipelineAttemptLeaseService(db, { clock });
  const queue = new RecordingStepQueue();
  const delivery = new PipelineStepDeliveryService(db, queue, { clock });

  try {
    const { workId, stepId } = await createStep(db);
    await state.transition(stepId, { type: 'queue' });
    assert.equal(await delivery.deliver(stepId), true);
    assert.equal(queue.messages.filter((id) => id === stepId).length, 1);

    const resultId = `artifact-${randomUUID()}`;
    const resultRef = { id: resultId, revision: 1 };
    await addArtifact(db, workId, resultId);
    const lease = await leases.claim(stepId, {
      workerId: 'worker-1',
      leaseDurationMs: 60_000,
    });
    assert.ok(lease);
    const completed = await leases.complete(stepId, {
      attemptId: lease.attemptId,
      workerId: lease.workerId,
      resultRef,
    });
    assert.equal(completed.step.status, 'succeeded');

    const reconciled = await delivery.reconcile();
    assert.equal(reconciled.enqueuedStepIds.includes(stepId), false);
    assert.equal(queue.messages.filter((id) => id === stepId).length, 1);

    const redeliveredStepId = queue.messages.find((id) => id === stepId);
    assert.ok(redeliveredStepId);
    assert.equal(redeliveredStepId, stepId);
    const restartedLeases = new PipelineAttemptLeaseService(restartedDb, {
      clock,
    });
    const restartedClaim = await restartedLeases.claim(redeliveredStepId, {
      workerId: 'worker-2',
      leaseDurationMs: 60_000,
    });
    assert.equal(restartedClaim, null);
    await assert.rejects(
      restartedLeases.complete(stepId, {
        attemptId: lease.attemptId,
        workerId: lease.workerId,
        resultRef,
      }),
      isAttemptNotActive,
    );

    const attempts = await db<{ count: number }[]>`
      SELECT COUNT(*)::int AS count
      FROM pipeline_attempts
      WHERE step_id = ${stepId}`;
    assert.equal(attempts[0]?.count, 1);
    const finalStep = await state.get(stepId);
    assert.equal(finalStep?.status, 'succeeded');
    assert.deepEqual(finalStep?.acceptedResultRef, resultRef);
  } finally {
    await Promise.all([db.end(), restartedDb.end()]);
  }
});
