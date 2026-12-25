import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import postgres from 'postgres';
import { SqlArtifactRegistry } from '../infrastructure/storage/sql-artifact-registry.js';
import { SqlUploadSessionRepository } from '../infrastructure/storage/sql-upload-session-repository.js';
import { SqlWorkArtifactRepository } from '../infrastructure/storage/sql-work-artifact-repository.js';
import { PipelineAttemptLeaseService } from '../modules/pipeline/attempt-lease.js';
import {
  BackgroundCopyHandler,
  BackgroundCopyService,
} from '../modules/pipeline/background-copy.js';
import { PipelineRunService } from '../modules/pipeline/run.js';
import type { PipelineClock } from '../modules/pipeline/step-state.js';
import { WorkRepository } from '../modules/pipeline/work.js';
import { PipelineWorkerRunner } from '../modules/pipeline/worker-runner.js';
import { LocalAcceptedObjects } from '../modules/sources/accepted-object.js';
import {
  ChunkedUploadService,
  UploadError,
} from '../modules/sources/chunked-upload.js';
import {
  type MediaDescriptor,
  MediaIntake,
} from '../modules/sources/media-intake.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

async function* bytes(value: Uint8Array): AsyncGenerator<Uint8Array> {
  yield value;
}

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

test('background copy recovers after worker loss and accepts one artifact on replay', {
  skip: !databaseUrl,
}, async () => {
  if (!databaseUrl) throw new Error('TEST_DATABASE_URL required');
  const db = postgres(databaseUrl);
  const root = await mkdtemp(join(tmpdir(), 'clipflow-background-copy-'));
  try {
    const works = new WorkRepository(db);
    const workId = `work-${randomUUID()}`;
    const actorId = 'operator-1';
    await works.create(workId, 'Background copy', actorId);

    const artifacts = new SqlArtifactRegistry(db, 'video', 'video/mp4');
    const links = new SqlWorkArtifactRepository(db);
    const objects = new LocalAcceptedObjects(
      join(root, 'artifacts'),
      artifacts,
    );
    const validator = {
      async validate(): Promise<MediaDescriptor> {
        return {
          kind: 'video',
          mediaType: 'video/mp4',
          metadata: { validated: true },
        };
      },
    };
    const intake = new MediaIntake(validator, objects, links);
    const uploads = new ChunkedUploadService(
      new SqlUploadSessionRepository(db),
      works,
      links,
      intake,
      join(root, 'staging'),
      join(root, 'uploads'),
      { maxUploadBytes: 1024, chunkSizeBytes: 8 },
    );
    const runs = new PipelineRunService(db);
    const copies = new BackgroundCopyService(uploads, runs);

    const body = Buffer.from('0123456789abcdef');
    const session = await uploads.create({
      workId,
      actorId,
      filename: 'source.bin',
      role: 'video',
      sizeBytes: body.length,
    });
    await uploads.putChunk(session.id, actorId, 0, bytes(body.subarray(0, 8)));
    await uploads.putChunk(session.id, actorId, 1, bytes(body.subarray(8)));

    const accepted = await copies.enqueueUpload(workId, actorId, session.id);
    assert.equal(accepted.status, 'queued');
    assert.equal(accepted.statusUrl, `/api/v1/runs/${accepted.runId}`);
    const queued = await runs.get(accepted.runId, actorId);
    assert.equal(queued?.status, 'queued');
    assert.equal(queued?.steps[0]?.id, accepted.stepId);
    assert.equal(await runs.get(accepted.runId, 'other-operator'), null);

    const clock = new ManualClock('2026-12-25T12:00:00.000Z');
    const leases = new PipelineAttemptLeaseService(db, { clock });
    const staleLease = await leases.claim(
      accepted.stepId,
      {
        workerId: 'worker-before-restart',
        leaseDurationMs: 1_000,
      },
      clock.now(),
    );
    assert.ok(staleLease);
    clock.advance(1_001);

    const handler = new BackgroundCopyHandler(db, uploads);
    const runner = new PipelineWorkerRunner(db, {
      workerId: 'worker-after-restart',
      handlers: { copy: (context) => handler.execute(context) },
      leaseDurationMs: 60_000,
      heartbeatIntervalMs: 30_000,
      pollIntervalMs: 50,
      retryPolicy: () => ({
        maxAttempts: 5,
        maxDelayMs: 30_000,
        backoff: { kind: 'fixed', delayMs: 500 },
      }),
      clock,
    });
    const resumed = await runner.runOnce(clock.now());
    assert.equal(resumed.processed, true);
    assert.equal(resumed.outcome, 'succeeded');
    assert.notEqual(resumed.attemptId, staleLease.attemptId);

    const finished = await runs.get(accepted.runId, actorId);
    assert.equal(finished?.status, 'succeeded');
    const resultRef = finished?.steps[0]?.acceptedResultRef;
    assert.ok(resultRef);
    assert.equal(finished?.steps[0]?.latestAttempt?.status, 'succeeded');
    const staleAttempt = await db<{ status: string }[]>`
      SELECT status
      FROM pipeline_attempts
      WHERE id = ${staleLease.attemptId}`;
    assert.equal(staleAttempt[0]?.status, 'expired');
    const completedSession = await uploads.get(session.id, actorId);
    assert.equal(completedSession.status, 'completed');
    assert.equal(completedSession.artifactId, resultRef.id);
    const workLinks = await links.list(workId, actorId);
    assert.equal(workLinks.length, 1);
    assert.equal(workLinks[0]?.artifact.id, resultRef.id);

    const repeated = await copies.enqueueUpload(workId, actorId, session.id);
    assert.equal(repeated.runId, accepted.runId);
    const replayed = await uploads.complete(session.id, actorId);
    assert.equal(replayed.media.reused, true);
    assert.equal(replayed.media.artifact.id, resultRef.id);
    assert.equal((await links.list(workId, actorId)).length, 1);
    const runCount = await db<{ count: number }[]>`
      SELECT count(*)::int AS count
      FROM pipeline_runs
      WHERE work_id = ${workId} AND operation = 'copy'`;
    assert.equal(runCount[0]?.count, 1);

    const incomplete = await uploads.create({
      workId,
      actorId,
      filename: 'incomplete.bin',
      role: 'video',
      sizeBytes: 16,
    });
    await assert.rejects(
      () => copies.enqueueUpload(workId, actorId, incomplete.id),
      (error: unknown) =>
        error instanceof UploadError && error.code === 'INCOMPLETE',
    );
  } finally {
    await db.end();
    await rm(root, { recursive: true, force: true });
  }
});
