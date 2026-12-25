import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import postgres from 'postgres';
import type { FrameIndex } from '../../modules/sources/previews/frame-index.js';
import type { SourceFrameMedia } from '../../modules/sources/previews/preview-media.js';
import { SourcePreviewService } from '../../modules/sources/previews/source-preview-service.js';
import {
  FilePreviewBlobStore,
  SqlPreviewCache,
  SqlPreviewSourceCatalog,
} from './sql-preview-cache.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

async function applyMigrations(db: ReturnType<typeof postgres>): Promise<void> {
  for (const file of [
    'migrations/0001_works_artifacts.sql',
    'migrations/0003_work_artifacts.sql',
    'migrations/0011_media_previews.sql',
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

class FakeFrameMedia implements SourceFrameMedia {
  readonly extractorVersion = 'sql-test-frames-v1';
  frameIndexRuns = 0;
  extractionRuns = 0;

  constructor(private readonly rootDirectory: string) {}

  async readFrameIndex(): Promise<FrameIndex> {
    this.frameIndexRuns += 1;
    return { firstRawTimestampUs: 0, timestampsMs: [0, 900, 1300] };
  }

  async extractFrame() {
    this.extractionRuns += 1;
    const directory = await mkdtemp(join(this.rootDirectory, 'generated-'));
    const filePath = join(directory, 'frame.jpg');
    await writeFile(filePath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    return {
      filePath,
      width: 640,
      height: 360,
      mediaType: 'image/jpeg',
      cleanup: () => rm(directory, { recursive: true, force: true }),
    };
  }
}

describe('SQL preview cache', { skip: !databaseUrl }, () => {
  it('persists VFR artifacts and reads them through a freshly created service', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL required');
    const root = await mkdtemp(join(tmpdir(), 'clipflow-preview-sql-'));
    const sourcePath = join(root, 'source.mp4');
    await writeFile(sourcePath, 'fixture');
    const admin = postgres(databaseUrl);
    const name = `clipflow_preview_${randomUUID().replaceAll('-', '')}`;
    const testUrl = new URL(databaseUrl);
    testUrl.pathname = `/${name}`;
    let db: ReturnType<typeof postgres> | undefined;
    try {
      await admin`create database ${admin(name)}`;
      db = postgres(testUrl.toString());
      await applyMigrations(db);
      await db`
        insert into works (id, owner_id, title)
        values ('work-preview', 'operator-1', 'Preview work')
      `;
      await db`
        insert into artifacts
          (id, kind, schema_version, storage_key, sha256, size_bytes,
           media_type, validation_status)
        values
          ('artifact-video', 'video', 1, ${sourcePath}, ${'a'.repeat(64)},
           1024, 'video/mp4', 'accepted')
      `;
      await db`
        insert into work_artifacts
          (id, work_id, artifact_id, role, origin, filename, actor_id, metadata)
        values
          ('link-video', 'work-preview', 'artifact-video', 'video', 'upload',
           'source.mp4', 'operator-1',
           ${db.json({
             probe: {
               durationMs: 1300,
               startTimeMs: 0,
               streams: [
                 {
                   kind: 'video',
                   width: 640,
                   height: 360,
                   attachedPicture: false,
                 },
                 { kind: 'audio' },
               ],
             },
           })})
      `;
      const cache = new SqlPreviewCache(db);
      const storage = new FilePreviewBlobStore(join(root, 'previews'));
      const catalog = new SqlPreviewSourceCatalog(db);
      const resolved = await catalog.findVideo(
        'work-preview',
        'artifact-video',
        'operator-1',
      );
      assert.equal(resolved?.durationMs, 1300);
      assert.equal(resolved?.width, 640);
      assert.equal(resolved?.height, 360);
      assert.equal(resolved?.hasAudio, true);

      let id = 0;
      const makeService = (media: FakeFrameMedia) =>
        new SourcePreviewService({
          workAccess: {
            hasWork: async (workId, actorId) =>
              workId === 'work-preview' && actorId === 'operator-1',
          },
          sources: catalog,
          cache,
          storage,
          media,
          newId: () => `preview-${++id}`,
        });
      const firstMedia = new FakeFrameMedia(root);
      const first = await makeService(firstMedia).frame({
        workId: 'work-preview',
        actorId: 'operator-1',
        sourceArtifactId: 'artifact-video',
        positionMs: 900,
        direction: 'previous',
      });
      assert.equal(first.timestampMs, 0);
      assert.equal(first.cached, false);
      assert.equal(firstMedia.frameIndexRuns, 1);
      assert.equal(firstMedia.extractionRuns, 1);

      const record = await cache.findById(first.previewId);
      assert.ok(record);
      assert.equal(record.kind, 'frame');
      assert.equal(record.workId, 'work-preview');
      assert.deepEqual(await storage.read(record.storageKey), first.bytes);

      const restartedMedia = new FakeFrameMedia(root);
      const restartedStorage = new FilePreviewBlobStore(join(root, 'previews'));
      const restarted = new SourcePreviewService({
        workAccess: {
          hasWork: async (workId, actorId) =>
            workId === 'work-preview' && actorId === 'operator-1',
        },
        sources: catalog,
        cache: new SqlPreviewCache(db),
        storage: restartedStorage,
        media: restartedMedia,
        newId: () => `preview-${++id}`,
      });
      const repeated = await restarted.frame({
        workId: 'work-preview',
        actorId: 'operator-1',
        sourceArtifactId: 'artifact-video',
        positionMs: 900,
        direction: 'previous',
      });
      assert.equal(repeated.cached, true);
      assert.equal(repeated.previewId, first.previewId);
      assert.deepEqual(repeated.bytes, first.bytes);
      assert.equal(restartedMedia.frameIndexRuns, 0);
      assert.equal(restartedMedia.extractionRuns, 0);

      const rangeStream = await restartedStorage.openRange(
        record.storageKey,
        1,
        2,
      );
      const chunks: Buffer[] = [];
      for await (const chunk of rangeStream) chunks.push(Buffer.from(chunk));
      assert.deepEqual(Buffer.concat(chunks), Buffer.from([0xd8, 0xff]));

      const conflict = await cache.insertReady({
        ...record,
        id: 'preview-conflict',
        storageKey: 'frame-index/conflict.bin',
      });
      assert.equal(conflict.inserted, false);
      assert.equal(conflict.record.id, record.id);
    } finally {
      if (db) await db.end();
      await admin`drop database if exists ${admin(name)} with (force)`;
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  });
});
