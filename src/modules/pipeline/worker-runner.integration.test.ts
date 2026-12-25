import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import postgres from 'postgres';
import {
  type PipelineRetryPolicy,
  type PipelineRetryPolicyResolver,
  pipelineRetryPolicyByOperation,
} from './step-retry.js';
import { type PipelineClock, PipelineStepStateService } from './step-state.js';
import {
  PipelineExecutionError,
  PipelineWorkerRunner,
  type PipelineWorkerWait,
} from './worker-runner.js';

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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}

async function within<T>(
  promise: Promise<T>,
  milliseconds: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out waiting for ${label}`)),
          milliseconds,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

const fallbackRetryPolicy: PipelineRetryPolicy = {
  maxAttempts: 2,
  maxDelayMs: 10_000,
  backoff: { kind: 'fixed', delayMs: 1_000 },
};

const fallbackPolicy: PipelineRetryPolicyResolver = () => fallbackRetryPolicy;

async function createStep(
  db: ReturnType<typeof postgres>,
  operation = 'render',
  stage = 'render',
) {
  const workId = `work-${randomUUID()}`;
  const runId = `run-${randomUUID()}`;
  const stepId = `step-${randomUUID()}`;
  await db`INSERT INTO works (id, title, owner_id)
    VALUES (${workId}, 'Pipeline worker runner test', 'operator-1')`;
  await db`INSERT INTO pipeline_runs
    (id, work_id, operation, request_fingerprint, initiator_id)
    VALUES (${runId}, ${workId}, ${operation}, 'fingerprint', 'operator-1')`;
  await db`INSERT INTO pipeline_steps
    (id, run_id, stage, input_refs, mode, status)
    VALUES (${stepId}, ${runId}, ${stage}, ${db.json([])}, 'automatic', 'pending')`;
  return { workId, stepId };
}

async function addArtifact(
  db: ReturnType<typeof postgres>,
  workId: string,
  artifactId: string,
): Promise<void> {
  await db`INSERT INTO artifacts
    (id, kind, schema_version, storage_key, sha256, size_bytes, media_type, validation_status)
    VALUES (${artifactId}, 'video', 1, ${`test/${artifactId}`}, ${'a'.repeat(64)}, 1,
            'video/mp4', 'accepted')`;
  await db`INSERT INTO work_artifacts
    (id, work_id, artifact_id, role, origin, filename, actor_id)
    VALUES (${`link-${artifactId}`}, ${workId}, ${artifactId}, 'video',
            'upload', 'test.mp4', 'operator-1')`;
}

test('worker runner executes a step and renews its lease with heartbeat', {
  skip: !databaseUrl,
}, async () => {
  const db = postgres(databaseUrl as string);
  try {
    const { workId, stepId } = await createStep(db, 'render-success');
    const state = new PipelineStepStateService(db);
    await state.transition(stepId, { type: 'queue' });
    const resultId = `artifact-${randomUUID()}`;
    let heartbeatObserved = false;
    let handlerSignalAborted = true;

    const runner = new PipelineWorkerRunner(db, {
      workerId: 'worker-1',
      handlers: {
        'render-success': async (context) => {
          assert.equal(context.stepId, stepId);
          assert.equal(context.workerId, 'worker-1');
          for (let attempt = 0; attempt < 100; attempt += 1) {
            const rows = await db<{ heartbeat_at: Date | null }[]>`
              SELECT heartbeat_at
              FROM pipeline_attempts
              WHERE id = ${context.attemptId}`;
            if (rows[0]?.heartbeat_at) {
              heartbeatObserved = true;
              break;
            }
            await sleep(10);
          }
          handlerSignalAborted = context.signal.aborted;
          await addArtifact(db, workId, resultId);
          return { id: resultId, revision: 1 };
        },
      },
      leaseDurationMs: 60_000,
      heartbeatIntervalMs: 20,
      pollIntervalMs: 50,
      retryPolicy: fallbackPolicy,
    });

    const result = await runner.runOnce();
    assert.equal(result.processed, true);
    assert.equal(result.stepId, stepId);
    assert.equal(result.outcome, 'succeeded');
    assert.equal(heartbeatObserved, true);
    assert.equal(handlerSignalAborted, false);

    const attempts = await db<
      { status: string; heartbeat_at: Date | null; lease_until: Date }[]
    >`
      SELECT status, heartbeat_at, lease_until
      FROM pipeline_attempts
      WHERE id = ${result.attemptId}`;
    assert.equal(attempts[0]?.status, 'succeeded');
    assert.ok(attempts[0]?.heartbeat_at);
    assert.equal(
      attempts[0]?.lease_until.getTime(),
      attempts[0]?.heartbeat_at.getTime() + 60_000,
    );

    const step = await state.get(stepId);
    assert.equal(step?.status, 'succeeded');
    assert.deepEqual(step?.acceptedResultRef, { id: resultId, revision: 1 });
  } finally {
    await db.end();
  }
});

test('worker runner reclaims an expired attempt and rejects the stale result', {
  skip: !databaseUrl,
}, async () => {
  const db = postgres(databaseUrl as string);
  const clock = new ManualClock('2026-12-25T20:00:00.000Z');
  const state = new PipelineStepStateService(db, undefined, clock);

  try {
    const { workId, stepId } = await createStep(db, 'render-reclaim');
    await state.transition(stepId, { type: 'queue' });
    const firstStarted = deferred();
    const releaseFirst = deferred();
    let firstAttemptId = '';
    const firstResultId = `artifact-${randomUUID()}`;

    const firstRunner = new PipelineWorkerRunner(db, {
      workerId: 'worker-a',
      handlers: {
        'render-reclaim': async (context) => {
          firstAttemptId = context.attemptId;
          firstStarted.resolve();
          await releaseFirst.promise;
          await addArtifact(db, workId, firstResultId);
          return { id: firstResultId, revision: 1 };
        },
      },
      leaseDurationMs: 120_000,
      heartbeatIntervalMs: 60_000,
      pollIntervalMs: 50,
      retryPolicy: fallbackPolicy,
      clock,
    });
    const firstRun = firstRunner.runOnce(clock.now());
    await within(firstStarted.promise, 1_000, 'first handler start');

    clock.advance(120_001);
    const secondResultId = `artifact-${randomUUID()}`;
    const secondRunner = new PipelineWorkerRunner(db, {
      workerId: 'worker-b',
      handlers: {
        'render-reclaim': async () => {
          await addArtifact(db, workId, secondResultId);
          return { id: secondResultId, revision: 1 };
        },
      },
      leaseDurationMs: 60_000,
      heartbeatIntervalMs: 30_000,
      pollIntervalMs: 50,
      retryPolicy: fallbackPolicy,
      clock,
    });

    const second = await secondRunner.runOnce(clock.now());
    assert.equal(second.processed, true);
    assert.equal(second.outcome, 'succeeded');
    assert.notEqual(second.attemptId, firstAttemptId);

    releaseFirst.resolve();
    const stale = await within(firstRun, 1_000, 'stale handler completion');
    assert.equal(stale.processed, true);
    assert.equal(stale.attemptId, firstAttemptId);
    assert.equal(stale.outcome, 'lost');

    const attempts = await db<
      {
        id: string;
        status: string;
        worker_id: string;
      }[]
    >`
      SELECT id, status, worker_id
      FROM pipeline_attempts
      WHERE step_id = ${stepId}
      ORDER BY attempt_no`;
    assert.deepEqual(
      attempts.map((attempt) => ({
        id: attempt.id,
        status: attempt.status,
        workerId: attempt.worker_id,
      })),
      [
        {
          id: firstAttemptId,
          status: 'expired',
          workerId: 'worker-a',
        },
        {
          id: second.attemptId,
          status: 'succeeded',
          workerId: 'worker-b',
        },
      ],
    );

    const step = await state.get(stepId);
    assert.equal(step?.status, 'succeeded');
    assert.deepEqual(step?.acceptedResultRef, {
      id: secondResultId,
      revision: 1,
    });
  } finally {
    await db.end();
  }
});

test('execution errors use the configured retry decision and backoff', {
  skip: !databaseUrl,
}, async () => {
  const db = postgres(databaseUrl as string);
  const clock = new ManualClock('2026-12-25T21:00:00.000Z');
  const state = new PipelineStepStateService(db, undefined, clock);

  try {
    const { workId, stepId } = await createStep(db, 'render-retry');
    await state.transition(stepId, { type: 'queue' });
    const resultId = `artifact-${randomUUID()}`;
    let calls = 0;

    const runner = new PipelineWorkerRunner(db, {
      workerId: 'worker-1',
      handlers: {
        'render-retry': async () => {
          calls += 1;
          if (calls === 1)
            throw new PipelineExecutionError({
              category: 'transient',
              code: 'RATE_LIMITED',
            });
          await addArtifact(db, workId, resultId);
          return { id: resultId, revision: 1 };
        },
      },
      leaseDurationMs: 60_000,
      heartbeatIntervalMs: 30_000,
      pollIntervalMs: 50,
      retryPolicy: pipelineRetryPolicyByOperation(
        {
          'render-retry': {
            maxAttempts: 2,
            maxDelayMs: 5_000,
            backoff: { kind: 'fixed', delayMs: 1_500 },
          },
        },
        fallbackRetryPolicy,
      ),
      clock,
    });

    const first = await runner.runOnce(clock.now());
    assert.equal(first.outcome, 'retried');
    assert.equal(calls, 1);
    const queued = await state.get(stepId);
    assert.equal(queued?.status, 'queued');
    assert.equal(
      queued?.nextAttemptAt?.getTime(),
      clock.now().getTime() + 1_500,
    );
    const failedAttempt = await db<{ status: string; failure_code: string }[]>`
      SELECT status, failure_code
      FROM pipeline_attempts
      WHERE id = ${first.attemptId}`;
    assert.equal(failedAttempt[0]?.status, 'failed');
    assert.equal(failedAttempt[0]?.failure_code, 'RATE_LIMITED');

    assert.equal((await runner.runOnce(clock.now())).outcome, 'idle');
    clock.advance(1_499);
    assert.equal((await runner.runOnce(clock.now())).outcome, 'idle');
    assert.equal(calls, 1);

    clock.advance(1);
    const second = await runner.runOnce(clock.now());
    assert.equal(second.outcome, 'succeeded');
    assert.equal(calls, 2);
    assert.deepEqual((await state.get(stepId))?.acceptedResultRef, {
      id: resultId,
      revision: 1,
    });
  } finally {
    await db.end();
  }
});

test('renew failure aborts the handler and does not record a result', {
  skip: !databaseUrl,
}, async () => {
  const db = postgres(databaseUrl as string);
  const clock = new ManualClock('2026-12-25T22:00:00.000Z');
  const state = new PipelineStepStateService(db, undefined, clock);

  try {
    const { workId, stepId } = await createStep(db, 'render-renew-failure');
    await state.transition(stepId, { type: 'queue' });
    const started = deferred();
    const aborted = deferred();
    const release = deferred();
    let capturedAttemptId = '';
    const resultId = `artifact-${randomUUID()}`;

    const runner = new PipelineWorkerRunner(db, {
      workerId: 'worker-1',
      handlers: {
        'render-renew-failure': async (context) => {
          capturedAttemptId = context.attemptId;
          context.signal.addEventListener('abort', () => aborted.resolve(), {
            once: true,
          });
          started.resolve();
          await release.promise;
          await addArtifact(db, workId, resultId);
          return { id: resultId, revision: 1 };
        },
      },
      leaseDurationMs: 500,
      heartbeatIntervalMs: 100,
      pollIntervalMs: 50,
      retryPolicy: fallbackPolicy,
      clock,
    });

    const pending = runner.runOnce(clock.now());
    await within(started.promise, 1_000, 'handler start');
    clock.advance(501);
    await within(aborted.promise, 2_000, 'handler abort after renew failure');
    release.resolve();
    const result = await within(pending, 1_000, 'runner completion');
    assert.equal(result.outcome, 'lost');
    assert.equal(result.attemptId, capturedAttemptId);

    const step = await state.get(stepId);
    assert.equal(step?.status, 'running');
    assert.equal(step?.activeAttemptId, capturedAttemptId);
    assert.equal(step?.acceptedResultRef, null);
    const attempt = await db<{ status: string; failure_code: string | null }[]>`
      SELECT status, failure_code
      FROM pipeline_attempts
      WHERE id = ${capturedAttemptId}`;
    assert.equal(attempt[0]?.status, 'running');
    assert.equal(attempt[0]?.failure_code, null);
  } finally {
    await db.end();
  }
});

test('expired owner failure cannot replace another accepted result', {
  skip: !databaseUrl,
}, async () => {
  const db = postgres(databaseUrl as string);
  const clock = new ManualClock('2026-12-25T23:00:00.000Z');
  const state = new PipelineStepStateService(db, undefined, clock);

  try {
    const { workId, stepId } = await createStep(db, 'render-expired-failure');
    await state.transition(stepId, { type: 'queue' });
    const started = deferred();
    const release = deferred();
    let oldAttemptId = '';

    const oldRunner = new PipelineWorkerRunner(db, {
      workerId: 'worker-old',
      handlers: {
        'render-expired-failure': async (context) => {
          oldAttemptId = context.attemptId;
          started.resolve();
          await release.promise;
          throw new PipelineExecutionError({
            category: 'transient',
            code: 'STALE_FAILURE',
          });
        },
      },
      leaseDurationMs: 120_000,
      heartbeatIntervalMs: 60_000,
      pollIntervalMs: 50,
      retryPolicy: fallbackPolicy,
      clock,
    });
    const oldRun = oldRunner.runOnce(clock.now());
    await within(started.promise, 1_000, 'old handler start');

    clock.advance(120_001);
    const acceptedId = `artifact-${randomUUID()}`;
    const newRunner = new PipelineWorkerRunner(db, {
      workerId: 'worker-new',
      handlers: {
        'render-expired-failure': async () => {
          await addArtifact(db, workId, acceptedId);
          return { id: acceptedId, revision: 1 };
        },
      },
      leaseDurationMs: 60_000,
      heartbeatIntervalMs: 30_000,
      pollIntervalMs: 50,
      retryPolicy: fallbackPolicy,
      clock,
    });
    assert.equal((await newRunner.runOnce(clock.now())).outcome, 'succeeded');

    release.resolve();
    const stale = await within(oldRun, 1_000, 'old failure completion');
    assert.equal(stale.outcome, 'lost');

    const step = await state.get(stepId);
    assert.equal(step?.status, 'succeeded');
    assert.deepEqual(step?.acceptedResultRef, {
      id: acceptedId,
      revision: 1,
    });
    const oldAttempt = await db<
      { status: string; failure_code: string | null }[]
    >`
      SELECT status, failure_code
      FROM pipeline_attempts
      WHERE id = ${oldAttemptId}`;
    assert.equal(oldAttempt[0]?.status, 'expired');
    assert.equal(oldAttempt[0]?.failure_code, null);
  } finally {
    await db.end();
  }
});

test('unexpected errors use a safe transient code and external abort interrupts work', {
  skip: !databaseUrl,
}, async () => {
  const db = postgres(databaseUrl as string);
  const clock = new ManualClock('2026-12-26T00:00:00.000Z');
  const state = new PipelineStepStateService(db, undefined, clock);

  try {
    const firstStep = await createStep(db, 'unexpected', 'render');
    await state.transition(firstStep.stepId, { type: 'queue' });
    const interruptStarted = deferred();
    let interruptAttemptId = '';

    const runner = new PipelineWorkerRunner(db, {
      workerId: 'worker-1',
      handlers: {
        unexpected: async () => {
          throw new Error('provider response must not be persisted');
        },
        interrupt: async (context) => {
          interruptAttemptId = context.attemptId;
          interruptStarted.resolve();
          return await new Promise<never>((_, reject) => {
            context.signal.addEventListener(
              'abort',
              () => reject(new Error('cancelled')),
              { once: true },
            );
          });
        },
      },
      leaseDurationMs: 60_000,
      heartbeatIntervalMs: 30_000,
      pollIntervalMs: 50,
      retryPolicy: fallbackPolicy,
      clock,
    });

    const unexpected = await runner.runOnce(clock.now());
    assert.equal(unexpected.outcome, 'retried');
    const unexpectedAttempt = await db<{ failure_code: string }[]>`
      SELECT failure_code
      FROM pipeline_attempts
      WHERE id = ${unexpected.attemptId}`;
    assert.equal(unexpectedAttempt[0]?.failure_code, 'WORKER_FAILURE');

    const secondStep = await createStep(db, 'interrupt', 'render');
    await state.transition(secondStep.stepId, { type: 'queue' });
    const controller = new AbortController();
    const pending = runner.runOnce(clock.now(), controller.signal);
    await within(interruptStarted.promise, 1_000, 'interrupt handler start');
    controller.abort('shutdown');
    const interrupted = await within(pending, 1_000, 'interrupted run');

    assert.equal(interrupted.outcome, 'interrupted');
    assert.equal(interrupted.attemptId, interruptAttemptId);
    const retriedStep = await state.get(secondStep.stepId);
    assert.equal(retriedStep?.status, 'queued');
    assert.equal(
      retriedStep?.nextAttemptAt?.getTime(),
      clock.now().getTime() + 1_000,
    );
    const interruptedAttempt = await db<{ failure_code: string }[]>`
      SELECT failure_code
      FROM pipeline_attempts
      WHERE id = ${interruptAttemptId}`;
    assert.equal(interruptedAttempt[0]?.failure_code, 'WORKER_INTERRUPTED');
  } finally {
    await db.end();
  }
});

test('run polls the database and exits cleanly when its signal is aborted', {
  skip: !databaseUrl,
}, async () => {
  const db = postgres(databaseUrl as string);
  const state = new PipelineStepStateService(db);

  try {
    const { workId, stepId } = await createStep(db, 'render-poll');
    const resultId = `artifact-${randomUUID()}`;
    const controller = new AbortController();
    let waitCalls = 0;
    let handlerCalls = 0;
    const wait: PipelineWorkerWait = async () => {
      waitCalls += 1;
      if (waitCalls === 1) {
        await state.transition(stepId, { type: 'queue' });
        return;
      }
      controller.abort();
    };
    const runner = new PipelineWorkerRunner(db, {
      workerId: 'worker-1',
      handlers: {
        'render-poll': async () => {
          handlerCalls += 1;
          await addArtifact(db, workId, resultId);
          return { id: resultId, revision: 1 };
        },
      },
      leaseDurationMs: 60_000,
      heartbeatIntervalMs: 30_000,
      pollIntervalMs: 5,
      retryPolicy: fallbackPolicy,
      wait,
    });

    await runner.run(controller.signal);
    assert.equal(waitCalls, 2);
    assert.equal(handlerCalls, 1);
    assert.equal((await state.get(stepId))?.status, 'succeeded');
  } finally {
    await db.end();
  }
});
