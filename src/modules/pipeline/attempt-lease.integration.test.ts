import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import postgres from 'postgres';
import {
  type PipelineAttemptLease,
  PipelineAttemptLeaseService,
} from './attempt-lease.js';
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
    VALUES (${workId}, 'Pipeline lease test', 'operator-1')`;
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

test('pipeline attempt lease admits one concurrent worker and rejects stale completion', {
  skip: !databaseUrl,
}, async () => {
  const dbA = postgres(databaseUrl as string, { max: 1 });
  const dbB = postgres(databaseUrl as string, { max: 1 });
  const gateDb = postgres(databaseUrl as string, { max: 1 });
  const clock = new ManualClock('2026-12-25T10:00:00.000Z');
  const state = new PipelineStepStateService(dbA, undefined, clock);
  const leasesA = new PipelineAttemptLeaseService(dbA, { clock });
  const leasesB = new PipelineAttemptLeaseService(dbB, { clock });

  try {
    const { workId, stepId } = await createStep(dbA);
    await state.transition(stepId, { type: 'queue' });

    const gate = await gateDb.reserve();
    let gateOpen = true;
    let first: PipelineAttemptLease | null = null;
    let second: PipelineAttemptLease | null = null;
    try {
      await gate`BEGIN`;
      await gate`SELECT id FROM pipeline_steps WHERE id = ${stepId} FOR UPDATE`;
      const claims = Promise.all([
        leasesA.claim(stepId, {
          workerId: 'worker-a',
          leaseDurationMs: 60_000,
        }),
        leasesB.claim(stepId, {
          workerId: 'worker-b',
          leaseDurationMs: 60_000,
        }),
      ]);
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      await gate`COMMIT`;
      gateOpen = false;
      [first, second] = await claims;
    } finally {
      if (gateOpen) await gate`ROLLBACK`.catch(() => undefined);
      gate.release();
    }

    const captured = [first, second].filter(
      (lease): lease is PipelineAttemptLease => lease !== null,
    );
    assert.equal(captured.length, 1);
    const winner = captured[0];
    if (!winner) throw new Error('expected one captured lease');

    const winnerIsA = first !== null;
    const winnerService = winnerIsA ? leasesA : leasesB;
    const otherService = winnerIsA ? leasesB : leasesA;
    const otherWorkerId = winnerIsA ? 'worker-b' : 'worker-a';
    assert.equal(winner.attemptNo, 1);
    assert.equal(winner.leaseUntil.getTime(), clock.now().getTime() + 60_000);

    const resultId = `artifact-${randomUUID()}`;
    const resultRef = { id: resultId, revision: 1 };
    await addArtifact(dbA, workId, resultId);

    await assert.rejects(
      otherService.complete(stepId, {
        attemptId: winner.attemptId,
        workerId: otherWorkerId,
        resultRef,
      }),
      isAttemptNotActive,
    );
    const afterForeignCompletion = await state.get(stepId);
    assert.equal(afterForeignCompletion?.status, 'running');
    assert.equal(afterForeignCompletion?.activeAttemptId, winner.attemptId);

    clock.advance(60_001);
    await assert.rejects(
      winnerService.complete(stepId, {
        attemptId: winner.attemptId,
        workerId: winner.workerId,
        resultRef,
      }),
      isAttemptNotActive,
    );
    const afterLateCompletion = await state.get(stepId);
    assert.equal(afterLateCompletion?.status, 'running');
    assert.equal(afterLateCompletion?.activeAttemptId, winner.attemptId);
    assert.equal(afterLateCompletion?.acceptedResultRef, null);

    const reclaimed = await otherService.claim(stepId, {
      workerId: otherWorkerId,
      leaseDurationMs: 30_000,
    });
    assert.ok(reclaimed);
    assert.notEqual(reclaimed.attemptId, winner.attemptId);
    assert.equal(reclaimed.attemptNo, 2);
    assert.equal(reclaimed.workerId, otherWorkerId);
    assert.equal(
      reclaimed.leaseUntil.getTime(),
      clock.now().getTime() + 30_000,
    );

    const reclaimedStep = await state.get(stepId);
    assert.equal(reclaimedStep?.status, 'running');
    assert.equal(reclaimedStep?.activeAttemptId, reclaimed.attemptId);

    await assert.rejects(
      winnerService.complete(stepId, {
        attemptId: winner.attemptId,
        workerId: winner.workerId,
        resultRef,
      }),
      isAttemptNotActive,
    );

    const completed = await otherService.complete(stepId, {
      attemptId: reclaimed.attemptId,
      workerId: reclaimed.workerId,
      resultRef,
    });
    assert.equal(completed.step.status, 'succeeded');
    assert.equal(completed.step.activeAttemptId, null);
    assert.deepEqual(completed.step.acceptedResultRef, resultRef);

    const replacementId = `artifact-${randomUUID()}`;
    await addArtifact(dbA, workId, replacementId);
    await assert.rejects(
      otherService.complete(stepId, {
        attemptId: reclaimed.attemptId,
        workerId: reclaimed.workerId,
        resultRef: { id: replacementId, revision: 1 },
      }),
      isAttemptNotActive,
    );
    const finalStep = await state.get(stepId);
    assert.equal(finalStep?.status, 'succeeded');
    assert.deepEqual(finalStep?.acceptedResultRef, resultRef);

    const attempts = await dbA<
      { id: string; attempt_no: number; status: string; worker_id: string }[]
    >`
      SELECT id, attempt_no, status, worker_id
      FROM pipeline_attempts
      WHERE step_id = ${stepId}
      ORDER BY attempt_no`;
    assert.deepEqual(
      attempts.map((attempt) => ({
        id: attempt.id,
        attemptNo: attempt.attempt_no,
        status: attempt.status,
        workerId: attempt.worker_id,
      })),
      [
        {
          id: winner.attemptId,
          attemptNo: 1,
          status: 'expired',
          workerId: winner.workerId,
        },
        {
          id: reclaimed.attemptId,
          attemptNo: 2,
          status: 'succeeded',
          workerId: reclaimed.workerId,
        },
      ],
    );
  } finally {
    await Promise.all([dbA.end(), dbB.end(), gateDb.end()]);
  }
});

test('renew extends the active lease and rejects foreign or expired owners', {
  skip: !databaseUrl,
}, async () => {
  const db = postgres(databaseUrl as string);
  const clock = new ManualClock('2026-12-25T11:00:00.000Z');
  const state = new PipelineStepStateService(db, undefined, clock);
  const leases = new PipelineAttemptLeaseService(db, { clock });

  try {
    const { stepId } = await createStep(db);
    await state.transition(stepId, { type: 'queue' });
    const claimed = await leases.claim(stepId, {
      workerId: 'worker-a',
      leaseDurationMs: 60_000,
    });
    assert.ok(claimed);

    clock.advance(20_000);
    const renewedAt = clock.now();
    const renewed = await leases.renew(stepId, {
      attemptId: claimed.attemptId,
      workerId: claimed.workerId,
      leaseDurationMs: 30_000,
    });
    assert.equal(renewed.attemptId, claimed.attemptId);
    assert.equal(renewed.attemptNo, 1);
    assert.equal(renewed.workerId, claimed.workerId);
    assert.equal(renewed.leaseUntil.getTime(), renewedAt.getTime() + 30_000);

    await assert.rejects(
      leases.renew(stepId, {
        attemptId: claimed.attemptId,
        workerId: 'worker-b',
        leaseDurationMs: 30_000,
      }),
      isAttemptNotActive,
    );
    await assert.rejects(
      leases.renew(stepId, {
        attemptId: `attempt-${randomUUID()}`,
        workerId: claimed.workerId,
        leaseDurationMs: 30_000,
      }),
      isAttemptNotActive,
    );

    const afterForeignRenewal = await db<
      { lease_until: Date; heartbeat_at: Date | null }[]
    >`
      SELECT lease_until, heartbeat_at
      FROM pipeline_attempts
      WHERE id = ${claimed.attemptId}`;
    assert.equal(
      afterForeignRenewal[0]?.lease_until.getTime(),
      renewed.leaseUntil.getTime(),
    );
    assert.equal(
      afterForeignRenewal[0]?.heartbeat_at?.getTime(),
      renewedAt.getTime(),
    );

    clock.advance(30_000);
    await assert.rejects(
      leases.renew(stepId, {
        attemptId: claimed.attemptId,
        workerId: claimed.workerId,
        leaseDurationMs: 30_000,
      }),
      isAttemptNotActive,
    );

    const afterExpiredRenewal = await db<
      { lease_until: Date; heartbeat_at: Date | null; status: string }[]
    >`
      SELECT lease_until, heartbeat_at, status
      FROM pipeline_attempts
      WHERE id = ${claimed.attemptId}`;
    assert.equal(
      afterExpiredRenewal[0]?.lease_until.getTime(),
      renewed.leaseUntil.getTime(),
    );
    assert.equal(
      afterExpiredRenewal[0]?.heartbeat_at?.getTime(),
      renewedAt.getTime(),
    );
    assert.equal(afterExpiredRenewal[0]?.status, 'running');

    const reclaimed = await leases.claim(stepId, {
      workerId: 'worker-b',
      leaseDurationMs: 60_000,
    });
    assert.ok(reclaimed);
    assert.equal(reclaimed.attemptNo, 2);
    await assert.rejects(
      leases.renew(stepId, {
        attemptId: claimed.attemptId,
        workerId: claimed.workerId,
        leaseDurationMs: 30_000,
      }),
      isAttemptNotActive,
    );
  } finally {
    await db.end();
  }
});
