import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import postgres from 'postgres';
import {
  PipelineStepStateService,
  PipelineStepTransitionError,
} from './step-state.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

async function createStep(
  db: ReturnType<typeof postgres>,
  inputRefs: unknown[] = [],
  stage = 'render',
) {
  const workId = `work-${randomUUID()}`;
  const runId = `run-${randomUUID()}`;
  const stepId = `step-${randomUUID()}`;
  await db`INSERT INTO works (id, title, owner_id)
    VALUES (${workId}, 'Pipeline test', 'operator-1')`;
  await db`INSERT INTO pipeline_runs
    (id, work_id, operation, request_fingerprint, initiator_id)
    VALUES (${runId}, ${workId}, 'test', 'fingerprint', 'operator-1')`;
  await db`INSERT INTO pipeline_steps
    (id, run_id, stage, input_refs, mode, status)
    VALUES (${stepId}, ${runId}, ${stage}, ${db.json(inputRefs)}, 'automatic', 'pending')`;
  return { workId, runId, stepId };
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

test('pipeline step transitions are atomic and independent of Redis', {
  skip: !databaseUrl,
}, async () => {
  const db = postgres(databaseUrl as string);
  const state = new PipelineStepStateService(db, {
    isOptional: (stage) => stage === 'optional-check',
  });

  try {
    const requiredId = `artifact-${randomUUID()}`;
    const waiting = await createStep(db, [{ id: requiredId, revision: 1 }]);

    const missing = await state.transition(waiting.stepId, { type: 'queue' });
    assert.equal(missing.step.status, 'waiting_manual');
    assert.deepEqual(missing.missingInputRefs, [
      { id: requiredId, revision: 1 },
    ]);

    await addArtifact(db, waiting.workId, requiredId);
    const queued = await state.transition(waiting.stepId, { type: 'queue' });
    assert.equal(queued.step.status, 'queued');
    assert.deepEqual(queued.missingInputRefs, []);

    const review = await createStep(db);
    const reviewWait = await state.transition(review.stepId, {
      type: 'waiting_review',
    });
    assert.equal(reviewWait.step.status, 'waiting_review');
    const acceptedId = `artifact-${randomUUID()}`;
    await addArtifact(db, review.workId, acceptedId);
    const succeeded = await state.transition(review.stepId, {
      type: 'succeed',
      resultRef: { id: acceptedId, revision: 1 },
    });
    assert.equal(succeeded.step.status, 'succeeded');
    assert.deepEqual(succeeded.step.acceptedResultRef, {
      id: acceptedId,
      revision: 1,
    });
    await assert.rejects(
      state.transition(review.stepId, { type: 'cancel' }),
      (error: unknown) =>
        error instanceof PipelineStepTransitionError &&
        error.code === 'INVALID_TRANSITION',
    );
    assert.deepEqual((await state.get(review.stepId))?.acceptedResultRef, {
      id: acceptedId,
      revision: 1,
    });

    const requiredCheck = await createStep(db, [], 'required-check');
    await assert.rejects(
      state.transition(requiredCheck.stepId, { type: 'skip' }),
      (error: unknown) =>
        error instanceof PipelineStepTransitionError &&
        error.code === 'REQUIRED_STEP_CANNOT_BE_SKIPPED',
    );
    assert.equal((await state.get(requiredCheck.stepId))?.status, 'pending');

    const optionalCheck = await createStep(db, [], 'optional-check');
    const skipped = await state.transition(optionalCheck.stepId, {
      type: 'skip',
    });
    assert.equal(skipped.step.status, 'skipped');

    const active = await createStep(db);
    const attemptId = `attempt-${randomUUID()}`;
    await db`UPDATE pipeline_steps SET status = 'queued' WHERE id = ${active.stepId}`;
    await db`INSERT INTO pipeline_attempts
      (id, step_id, attempt_no, status, worker_id, lease_until)
      VALUES (${attemptId}, ${active.stepId}, 1, 'running', 'worker-1',
              clock_timestamp() + interval '1 minute')`;
    const started = await state.transition(active.stepId, {
      type: 'start',
      attemptId,
    });
    assert.equal(started.step.status, 'running');
    assert.equal(started.step.activeAttemptId, attemptId);

    const manual = await state.transition(active.stepId, {
      type: 'waiting_manual',
    });
    assert.equal(manual.step.status, 'waiting_manual');
    assert.equal(manual.step.activeAttemptId, null);
    const attempt = await db`
      SELECT status FROM pipeline_attempts WHERE id = ${attemptId}`;
    assert.equal(attempt[0].status, 'cancelled');

    const retrying = await createStep(db);
    const retryAttemptId = `attempt-${randomUUID()}`;
    await db`UPDATE pipeline_steps SET status = 'queued' WHERE id = ${retrying.stepId}`;
    await db`INSERT INTO pipeline_attempts
      (id, step_id, attempt_no, status, worker_id, lease_until)
      VALUES (${retryAttemptId}, ${retrying.stepId}, 1, 'running', 'worker-1',
              clock_timestamp() + interval '1 minute')`;
    await state.transition(retrying.stepId, {
      type: 'start',
      attemptId: retryAttemptId,
    });
    const retry = await state.transition(retrying.stepId, {
      type: 'retry',
      failureCode: 'TRANSIENT_FAILURE',
      nextAttemptAt: new Date(Date.now() + 30_000),
    });
    assert.equal(retry.step.status, 'queued');
    assert.equal(retry.step.activeAttemptId, null);
    assert.ok(retry.step.nextAttemptAt);
    const failedAttempt = await db`
      SELECT status, failure_code FROM pipeline_attempts
      WHERE id = ${retryAttemptId}`;
    assert.equal(failedAttempt[0].status, 'failed');
    assert.equal(failedAttempt[0].failure_code, 'TRANSIENT_FAILURE');
  } finally {
    await db.end();
  }
});
