import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import postgres from 'postgres';
import { FfmpegDecoder } from '../infrastructure/media/ffmpeg-decoder.js';
import { FfprobeMediaProbe } from '../infrastructure/media/ffprobe-media-probe.js';
import { SqlArtifactRegistry } from '../infrastructure/storage/sql-artifact-registry.js';
import { SqlUploadSessionRepository } from '../infrastructure/storage/sql-upload-session-repository.js';
import { SqlWorkArtifactRepository } from '../infrastructure/storage/sql-work-artifact-repository.js';
import { WorkRepository } from '../modules/pipeline/work.js';
import { LocalAcceptedObjects } from '../modules/sources/accepted-object.js';
import {
  ChunkedUploadService,
  UploadError,
} from '../modules/sources/chunked-upload.js';
import {
  MediaIntake,
  type MediaDescriptor,
} from '../modules/sources/media-intake.js';
import { RoleMediaValidator } from '../modules/sources/media-validator.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

async function* slice(
  bytes: Uint8Array,
  start: number,
  end: number,
): AsyncGenerator<Uint8Array> {
  yield bytes.subarray(start, end);
}

async function applyMigrations(db: ReturnType<typeof postgres>): Promise<void> {
  for (const file of [
    'migrations/0001_works_artifacts.sql',
    'migrations/0002_manual_results.sql',
    'migrations/0003_work_artifacts.sql',
    'migrations/0004_upload_sessions.sql',
    'migrations/0005_render_origin.sql',
    'migrations/0022_object_ref_columns.sql',
  ]) {
    const migration = await readFile(file, 'utf8');
    for (const statement of migration
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)) {
      await db.unsafe(statement);
    }
  }
}

describe('SQL media intake', { skip: !databaseUrl }, () => {
  it('persists links and resumes chunked uploads after service recreation', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL required');
    const root = await mkdtemp(join(tmpdir(), 'clipflow-sql-media-'));
    const admin = postgres(databaseUrl);
    const name = `clipflow_media_${randomUUID().replaceAll('-', '')}`;
    const testUrl = new URL(databaseUrl);
    testUrl.pathname = `/${name}`;
    let db: ReturnType<typeof postgres> | undefined;
    try {
      await admin`create database ${admin(name)}`;
      db = postgres(testUrl.toString());
      await applyMigrations(db);

      const works = new WorkRepository(db);
      const workId = 'work-1';
      const actorId = 'operator-1';
      await works.create(workId, 'SQL media', actorId);

      const artifacts = new SqlArtifactRegistry(db, 'video', 'video/mp4');
      const links = new SqlWorkArtifactRepository(db);
      const sessions = new SqlUploadSessionRepository(db);
      const objects = new LocalAcceptedObjects(
        join(root, 'objects'),
        artifacts,
      );
      const fixturePath = process.env.TEST_MEDIA_FIXTURE;
      const validator = fixturePath
        ? new RoleMediaValidator(new FfprobeMediaProbe(), new FfmpegDecoder())
        : {
            async validate(): Promise<MediaDescriptor> {
              return {
                kind: 'video',
                mediaType: 'video/mp4',
                metadata: { ok: true },
              };
            },
          };
      const intake = new MediaIntake(validator, objects, links);
      const chunkSizeBytes = 64 * 1024;
      const makeService = () =>
        new ChunkedUploadService(
          sessions,
          works,
          links,
          intake,
          join(root, 'staging'),
          join(root, 'uploads'),
          { maxUploadBytes: 5 * 1024 * 1024, chunkSizeBytes },
        );
      const bytes = fixturePath
        ? await readFile(fixturePath)
        : Buffer.alloc(200, 7);
      assert.ok(bytes.length > chunkSizeBytes);

      const first = makeService();
      const created = await first.create({
        workId,
        actorId,
        filename: 'source.mp4',
        role: 'video',
        sizeBytes: bytes.length,
      });
      assert.ok(created.missingChunks.length >= 2);
      await first.putChunk(
        created.id,
        actorId,
        0,
        slice(bytes, 0, chunkSizeBytes),
      );

      const reopened = makeService();
      const partial = await reopened.get(created.id, actorId);
      assert.ok(partial.missingChunks.includes(1));
      for (const index of partial.missingChunks) {
        const start = index * chunkSizeBytes;
        const end = Math.min(bytes.length, start + chunkSizeBytes);
        await reopened.putChunk(
          created.id,
          actorId,
          index,
          slice(bytes, start, end),
        );
      }
      const completed = await reopened.complete(created.id, actorId);
      assert.equal(completed.media.reused, false);
      assert.equal(completed.media.link.workId, workId);
      assert.equal(completed.media.link.origin, 'upload');
      assert.equal(completed.media.artifact.kind, 'video');
      assert.equal(completed.media.artifact.mediaType, 'video/mp4');

      const repeated = await reopened.complete(created.id, actorId);
      assert.equal(repeated.media.reused, true);
      assert.equal(repeated.media.artifact.id, completed.media.artifact.id);

      const byArtifact = await links.findByArtifact(
        completed.media.artifact.id,
        actorId,
      );
      assert.equal(byArtifact?.link.id, completed.media.link.id);
      assert.equal((await links.list(workId, actorId)).length, 1);
      const byContent = await artifacts.findByContent(
        completed.media.artifact.sha256,
        completed.media.artifact.sizeBytes,
      );
      assert.equal(byContent?.id, completed.media.artifact.id);

      const conflict = await reopened.create({
        workId,
        actorId,
        filename: 'conflict.mp4',
        role: 'video',
        sizeBytes: 16,
      });
      await reopened.putChunk(
        conflict.id,
        actorId,
        0,
        slice(Buffer.from('0123456789abcdef'), 0, 16),
      );
      await assert.rejects(
        () =>
          reopened.putChunk(
            conflict.id,
            actorId,
            0,
            slice(Buffer.from('fedcba9876543210'), 0, 16),
          ),
        (error: unknown) =>
          error instanceof UploadError && error.code === 'CONFLICT',
      );
    } finally {
      if (db) await db.end();
      await admin`drop database if exists ${admin(name)} with (force)`;
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  });
});
