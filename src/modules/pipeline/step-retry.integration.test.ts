import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import postgres from 'postgres';
import { PipelineAttemptLeaseService } from './attempt-lease.js';
import {
  type PipelineRetryPolicy,
  PipelineRetryService,
  parseRetryAfterMs,
  pipelineRetryPolicyByOperation,
} from './step-retry.js';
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

const fallbackPolicy: PipelineRetryPolicy = {
  maxAttempts: 1,
  maxDelayMs: 0,
  backoff: { kind: 'fixed', delayMs: 0 },
};

const retryPolicies: Readonly<Record<string, PipelineRetryPolicy>> = {
  render: {
    maxAttempts: 4,
    maxDelayMs: 8_000,
    backoff: { kind: 'exponential', initialDelayMs: 1_000, multiplier: 2 },
  },
  recognition: {
    maxAttempts: 3,
    maxDelayMs: 6_000,
    backoff: { kind: 'fixed', delayMs: 2_500 },
  },
};

function isAttemptNotActive(error: unknown): boolean {
  return (
    error instanceof PipelineStepTransitionError &&
    error.code === 'ATTEMPT_NOT_ACTIVE'
  );
}

async function createStep(
  db: ReturnType<typeof postgres>,
  operation: string,
  stage: string,
) {
  const workId = `work-${randomUUID()}`;
  const runId = `run-${randomUUID()}`;
  const stepId = `step-${randomUUID()}`;
  await db`INSERT INTO works (id, title, owner_id)
    VALUES (${workId}, 'Pipeline retry test', 'operator-1')`;
  await db`INSERT INTO pipeline_runs
    (id, work_id, operation, request_fingerprint, initiator_id)
    VALUES (${runId}, ${workId}, ${operation}, 'fingerprint', 'operator-1')`;
  await db`INSERT INTO pipeline_steps
    (id, run_id, stage, input_refs, mode, status)
    VALUES (${stepId}, ${runId}, ${stage}, ${db.json([])}, 'automatic', 'pending')`;
  return { stepId };
}

async function queueAndClaim(
  state: PipelineStepStateService,
  leases: PipelineAttemptLeaseService,
  stepId: string,
  workerId = 'worker-1',
) {
  await state.transition(stepId, { type: 'queue' });
  const lease = await leases.claim(stepId, {
    workerId,
    leaseDurationMs: 60_000,
  });
  assert.ok(lease);
  return lease;
}

test('retry policy respects operation backoff, Retry-After, and attempt limit', {
  skip: !databaseUrl,
}, async () => {
  const db = postgres(databaseUrl as string);
  const clock = new ManualClock('2026-12-25T16:00:00.000Z');
  const state = new PipelineStepStateService(db, undefined, clock);
  const leases = new PipelineAttemptLeaseService(db, { clock });
  const retries = new PipelineRetryService(db, {
    clock,
    resolvePolicy: pipelineRetryPolicyByOperation(
      retryPolicies,
      fallbackPolicy,
    ),
  });

  try {
    assert.equal(parseRetryAfterMs('2', clock.now()), 2_000);
    assert.equal(
      parseRetryAfterMs('Fri, 25 Dec 2026 16:00:07 GMT', clock.now()),
      7_000,
    );
    assert.equal(parseRetryAfterMs('invalid', clock.now()), null);

    const { stepId } = await createStep(db, 'render', 'render');
    const attempt1 = await queueAndClaim(state, leases, stepId);
    const first = await retries.reportFailure(stepId, {
      attemptId: attempt1.attemptId,
      workerId: attempt1.workerId,
      failure: { category: 'transient', code: 'RATE_LIMIT' },
    });
    assert.equal(first.decision, 'retry');
    assert.equal(first.delayMs, 1_000);
    assert.equal(first.nextAttemptAt?.getTime(), clock.now().getTime() + 1_000);
    assert.equal(first.step.status, 'queued');
    assert.equal(first.step.activeAttemptId, null);
    assert.equal(
      await leases.claim(stepId, {
        workerId: 'too-early',
        leaseDurationMs: 60_000,
      }),
      null,
    );

    clock.advance(1_000);
    const attempt2 = await leases.claim(stepId, {
      workerId: 'worker-1',
      leaseDurationMs: 60_000,
    });
    assert.ok(attempt2);
    const second = await retries.reportFailure(stepId, {
      attemptId: attempt2.attemptId,
      workerId: attempt2.workerId,
      failure: { category: 'transient', code: 'RATE_LIMIT' },
    });
    assert.equal(second.delayMs, 2_000);
    assert.equal(
      second.nextAttemptAt?.getTime(),
      clock.now().getTime() + 2_000,
    );

    clock.advance(2_000);
    const attempt3 = await leases.claim(stepId, {
      workerId: 'worker-1',
      leaseDurationMs: 60_000,
    });
    assert.ok(attempt3);
    const third = await retries.reportFailure(stepId, {
      attemptId: attempt3.attemptId,
      workerId: attempt3.workerId,
      failure: {
        category: 'transient',
        code: 'RATE_LIMIT',
        retryAfterMs: 5_000,
      },
    });
    assert.equal(third.delayMs, 5_000);
    assert.equal(third.nextAttemptAt?.getTime(), clock.now().getTime() + 5_000);

    clock.advance(5_000);
    const attempt4 = await leases.claim(stepId, {
      workerId: 'worker-1',
      leaseDurationMs: 60_000,
    });
    assert.ok(attempt4);
    const exhausted = await retries.reportFailure(stepId, {
      attemptId: attempt4.attemptId,
      workerId: attempt4.workerId,
      failure: { category: 'transient', code: 'RATE_LIMIT' },
    });
    assert.equal(exhausted.decision, 'fail');
    assert.equal(exhausted.attemptNo, 4);
    assert.equal(exhausted.nextAttemptAt, null);
    assert.equal(exhausted.step.status, 'failed');
    assert.equal(exhausted.step.activeAttemptId, null);
    assert.equal(
      await leases.claim(stepId, {
        workerId: 'worker-1',
        leaseDurationMs: 60_000,
      }),
      null,
    );
    const attempts = await db<
      { attempt_no: number; status: string; failure_code: string }[]
    >`
      SELECT attempt_no, status, failure_code
      FROM pipeline_attempts
      WHERE step_id = ${stepId}
      ORDER BY attempt_no`;
    assert.deepEqual(
      attempts.map((attempt) => ({
        attemptNo: attempt.attempt_no,
        status: attempt.status,
        failureCode: attempt.failure_code,
      })),
      [1, 2, 3, 4].map((attemptNo) => ({
        attemptNo,
        status: 'failed',
        failureCode: 'RATE_LIMIT',
      })),
    );

    const recognition = await createStep(db, 'recognition', 'transcribe');
    const recognizedAttempt1 = await queueAndClaim(
      state,
      leases,
      recognition.stepId,
    );
    const fixed = await retries.reportFailure(recognition.stepId, {
      attemptId: recognizedAttempt1.attemptId,
      workerId: recognizedAttempt1.workerId,
      failure: { category: 'transient', code: 'PROVIDER_TEMPORARY' },
    });
    assert.equal(fixed.delayMs, 2_500);

    clock.advance(2_500);
    const recognizedAttempt2 = await leases.claim(recognition.stepId, {
      workerId: 'worker-1',
      leaseDurationMs: 60_000,
    });
    assert.ok(recognizedAttempt2);
    const retryAfter = await retries.reportFailure(recognition.stepId, {
      attemptId: recognizedAttempt2.attemptId,
      workerId: recognizedAttempt2.workerId,
      failure: {
        category: 'transient',
        code: 'PROVIDER_TEMPORARY',
        retryAfterMs: 9_000,
      },
    });
    assert.equal(retryAfter.delayMs, 6_000);
    assert.equal(
      retryAfter.nextAttemptAt?.getTime(),
      clock.now().getTime() + 6_000,
    );
  } finally {
    await db.end();
  }
});

test('validation and permanent failures stop without retry', {
  skip: !databaseUrl,
}, async () => {
  const db = postgres(databaseUrl as string);
  const clock = new ManualClock('2026-12-25T17:00:00.000Z');
  const state = new PipelineStepStateService(db, undefined, clock);
  const leases = new PipelineAttemptLeaseService(db, { clock });
  const retries = new PipelineRetryService(db, {
    clock,
    resolvePolicy: pipelineRetryPolicyByOperation(
      retryPolicies,
      fallbackPolicy,
    ),
  });

  try {
    const validationStep = await createStep(db, 'render', 'render');
    const validationLease = await queueAndClaim(
      state,
      leases,
      validationStep.stepId,
    );
    const invalid = await retries.reportFailure(validationStep.stepId, {
      attemptId: validationLease.attemptId,
      workerId: validationLease.workerId,
      failure: { category: 'validation', code: 'INVALID_OUTPUT' },
    });
    assert.equal(invalid.decision, 'fail');
    assert.equal(invalid.category, 'validation');
    assert.equal(invalid.delayMs, null);
    assert.equal(invalid.step.status, 'failed');
    assert.equal(
      await leases.claim(validationStep.stepId, {
        workerId: 'worker-2',
        leaseDurationMs: 60_000,
      }),
      null,
    );

    const permanentStep = await createStep(db, 'render', 'render');
    const permanentLease = await queueAndClaim(
      state,
      leases,
      permanentStep.stepId,
    );
    const permanent = await retries.reportFailure(permanentStep.stepId, {
      attemptId: permanentLease.attemptId,
      workerId: permanentLease.workerId,
      failure: { category: 'permanent', code: 'UNSUPPORTED_OPERATION' },
    });
    assert.equal(permanent.decision, 'fail');
    assert.equal(permanent.category, 'permanent');
    assert.equal(permanent.step.status, 'failed');

    const attempts = await db<{ status: string; failure_code: string }[]>`
      SELECT status, failure_code
      FROM pipeline_attempts
      WHERE step_id IN (${validationStep.stepId}, ${permanentStep.stepId})
      ORDER BY step_id`;
    assert.equal(attempts.length, 2);
    assert.equal(
      attempts.every((attempt) => attempt.status === 'failed'),
      true,
    );
    assert.deepEqual(attempts.map((attempt) => attempt.failure_code).sort(), [
      'INVALID_OUTPUT',
      'UNSUPPORTED_OPERATION',
    ]);
  } finally {
    await db.end();
  }
});

test('expired lease failure is rejected and unknown charge waits for manual decision', {
  skip: !databaseUrl,
}, async () => {
  const db = postgres(databaseUrl as string);
  const clock = new ManualClock('2026-12-25T18:00:00.000Z');
  const state = new PipelineStepStateService(db, undefined, clock);
  const leases = new PipelineAttemptLeaseService(db, { clock });
  const retries = new PipelineRetryService(db, {
    clock,
    resolvePolicy: pipelineRetryPolicyByOperation(
      retryPolicies,
      fallbackPolicy,
    ),
  });

  try {
    const { stepId } = await createStep(db, 'render', 'render');
    const expiredLease = await queueAndClaim(state, leases, stepId);
    clock.advance(60_001);

    await assert.rejects(
      retries.reportFailure(stepId, {
        attemptId: expiredLease.attemptId,
        workerId: expiredLease.workerId,
        failure: { category: 'transient', code: 'RATE_LIMIT' },
      }),
      isAttemptNotActive,
    );
    const stillRunning = await state.get(stepId);
    assert.equal(stillRunning?.status, 'running');
    assert.equal(stillRunning?.nextAttemptAt, null);

    const replacement = await leases.claim(stepId, {
      workerId: 'worker-2',
      leaseDurationMs: 60_000,
    });
    assert.ok(replacement);
    assert.equal(replacement.attemptNo, 2);
    const expiredAttempt = await db<{ status: string }[]>`
      SELECT status FROM pipeline_attempts
      WHERE id = ${expiredLease.attemptId}`;
    assert.equal(expiredAttempt[0]?.status, 'expired');

    const unknownCharge = await retries.reportFailure(stepId, {
      attemptId: replacement.attemptId,
      workerId: replacement.workerId,
      failure: { category: 'unknown_charge', code: 'CHARGE_OUTCOME_UNKNOWN' },
    });
    assert.equal(unknownCharge.decision, 'manual_reconciliation');
    assert.equal(unknownCharge.category, 'unknown_charge');
    assert.equal(unknownCharge.delayMs, null);
    assert.equal(unknownCharge.nextAttemptAt, null);
    assert.equal(unknownCharge.step.status, 'waiting_manual');
    assert.equal(unknownCharge.step.activeAttemptId, null);
    assert.equal(
      await leases.claim(stepId, {
        workerId: 'worker-3',
        leaseDurationMs: 60_000,
      }),
      null,
    );

    const failedAttempt = await db<{ status: string; failure_code: string }[]>`
      SELECT status, failure_code FROM pipeline_attempts
      WHERE id = ${replacement.attemptId}`;
    assert.equal(failedAttempt[0]?.status, 'failed');
    assert.equal(failedAttempt[0]?.failure_code, 'CHARGE_OUTCOME_UNKNOWN');
  } finally {
    await db.end();
  }
});
