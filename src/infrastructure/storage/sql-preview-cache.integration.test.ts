import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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

async function listFiles(directory: string): Promise<string[]> {
  try {
    const entries = await readdir(directory, {
      recursive: true,
      withFileTypes: true,
    });
    return entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function applyMigrations(db: ReturnType<typeof postgres>): Promise<void> {
  for (const file of [
    'migrations/0001_works_artifacts.sql',
    'migrations/0003_work_artifacts.sql',
    'migrations/0011_media_previews.sql',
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

class FakeFrameMedia implements SourceFrameMedia {
  readonly extractorVersion: string;
  frameIndexRuns = 0;
  extractionRuns = 0;

  constructor(
    private readonly rootDirectory: string,
    private readonly timestampsMs: readonly number[] = [0, 900, 1300],
    extractorVersion = 'sql-test-frames-v1',
  ) {
    this.extractorVersion = extractorVersion;
  }

  async readFrameIndex(): Promise<FrameIndex> {
    this.frameIndexRuns += 1;
    return { firstRawTimestampUs: 0, timestampsMs: this.timestampsMs };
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

describe('FilePreviewBlobStore', () => {
  it('syncs the target directory after linking and before removing the part file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-preview-store-'));
    try {
      const syncedDirectories: string[] = [];
      const storage = new FilePreviewBlobStore(root, {
        syncDirectory: async (directory) => {
          const entries = await readdir(directory);
          assert.ok(entries.includes('frame.jpg'));
          syncedDirectories.push(directory);
        },
      });
      const bytes = Buffer.from('durable-preview');
      const stored = await storage.write('nested/frame.jpg', bytes);
      assert.equal(stored.sizeBytes, bytes.byteLength);
      assert.deepEqual(syncedDirectories, [join(root, 'nested')]);
      assert.deepEqual(await readdir(join(root, 'nested')), ['frame.jpg']);
      assert.deepEqual(await storage.read('nested/frame.jpg'), bytes);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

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
        values
          ('work-preview', 'operator-1', 'Preview work'),
          ('work-preview-2', 'operator-1', 'Shared preview work')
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
           })}),
          ('link-video-2', 'work-preview-2', 'artifact-video', 'video', 'upload',
           'source-copy.mp4', 'operator-1',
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
              ['work-preview', 'work-preview-2'].includes(workId) &&
              actorId === 'operator-1',
          },
          sources: catalog,
          cache,
          storage,
          media,
          newId: () => `preview-${++id}`,
          cacheTtlMs: 60_000,
        });
      const firstMedia = new FakeFrameMedia(root);
      const firstService = makeService(firstMedia);
      const first = await firstService.frame({
        workId: 'work-preview',
        actorId: 'operator-1',
        sourceArtifactId: 'artifact-video',
        positionMs: 900,
        direction: 'previous',
      });
      assert.equal(first.timestampMs, 0);
      assert.equal(first.sourceArtifactId, 'artifact-video');
      assert.equal(first.cached, false);
      assert.equal(firstMedia.frameIndexRuns, 1);
      assert.equal(firstMedia.extractionRuns, 1);

      const record = await cache.findById(first.previewId);
      assert.ok(record);
      assert.equal(record.kind, 'frame');
      assert.equal(record.workId, 'work-preview');
      assert.ok(record.expiresAt);
      assert.equal(
        Date.parse(record.expiresAt) - Date.parse(record.createdAt),
        60_000,
      );
      assert.deepEqual(await storage.read(record.storageKey), first.bytes);

      const shared = await firstService.frame({
        workId: 'work-preview-2',
        actorId: 'operator-1',
        sourceArtifactId: 'artifact-video',
        positionMs: 900,
        direction: 'previous',
      });
      assert.equal(shared.cached, true);
      assert.equal(shared.previewId, first.previewId);
      assert.equal(shared.sourceArtifactId, 'artifact-video');
      assert.match(
        shared.contentUrl,
        /^\/api\/v1\/works\/work-preview-2\/previews\/assets\//,
      );
      assert.equal(firstMedia.frameIndexRuns, 1);
      assert.equal(firstMedia.extractionRuns, 1);
      const sharedContent = await firstService.openAssetContent(
        'work-preview-2',
        'operator-1',
        shared.previewId,
      );
      assert.equal(sharedContent.sizeBytes, first.sizeBytes);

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

      await db`
        update media_previews
        set expires_at = now() - interval '1 second'
        where id = ${record.id}
      `;
      assert.equal(await cache.findById(first.previewId), undefined);
      const refreshed = await restarted.frame({
        workId: 'work-preview',
        actorId: 'operator-1',
        sourceArtifactId: 'artifact-video',
        positionMs: 900,
        direction: 'previous',
      });
      assert.equal(refreshed.cached, false);
      assert.notEqual(refreshed.previewId, first.previewId);
      assert.equal(restartedMedia.frameIndexRuns, 0);
      assert.equal(restartedMedia.extractionRuns, 1);
      const refreshedRecord = await cache.findById(refreshed.previewId);
      assert.ok(refreshedRecord);
      assert.deepEqual(
        await restartedStorage.read(refreshedRecord.storageKey),
        refreshed.bytes,
      );
      await assert.rejects(() => restartedStorage.read(record.storageKey), {
        code: 'ENOENT',
      });

      const conflict = await cache.insertReady({
        ...refreshedRecord,
        id: 'preview-conflict',
        storageKey: 'frame/conflict.jpg',
      });
      assert.equal(conflict.inserted, false);
      assert.equal(conflict.record.id, refreshedRecord.id);

      let statementCalls = 0;
      const countingSql = new Proxy(db, {
        apply(target, _thisArg, args) {
          statementCalls += 1;
          return Reflect.apply(target, target, args);
        },
      }) as typeof db;
      const counted = await new SqlPreviewCache(countingSql).insertReady({
        ...refreshedRecord,
        id: 'preview-counted',
        cacheKey: 'd'.repeat(64),
        storageKey: 'frame/counted.jpg',
      });
      assert.equal(statementCalls, 1);
      assert.equal(counted.inserted, true);

      await db.unsafe(`
        create or replace function slow_preview_insert()
        returns trigger
        language plpgsql
        as $$
        begin
          perform pg_sleep(0.15);
          return new;
        end;
        $$
      `);
      await db.unsafe(`
        create trigger slow_preview_insert_trigger
        before insert on media_previews
        for each row execute function slow_preview_insert()
      `);
      const concurrentLeft = postgres(testUrl.toString(), { max: 1 });
      const concurrentRight = postgres(testUrl.toString(), { max: 1 });
      try {
        const concurrentKey = 'e'.repeat(64);
        const [left, right] = await Promise.all([
          new SqlPreviewCache(concurrentLeft).insertReady({
            ...refreshedRecord,
            id: 'preview-concurrent-left',
            cacheKey: concurrentKey,
            storageKey: 'frame/concurrent-left.jpg',
          }),
          new SqlPreviewCache(concurrentRight).insertReady({
            ...refreshedRecord,
            id: 'preview-concurrent-right',
            cacheKey: concurrentKey,
            storageKey: 'frame/concurrent-right.jpg',
          }),
        ]);
        assert.equal(Number(left.inserted) + Number(right.inserted), 1);
        assert.equal(left.record.id, right.record.id);
        assert.equal(left.record.cacheKey, concurrentKey);
        assert.equal(left.replacedStorageKey, null);
        assert.equal(right.replacedStorageKey, null);
      } finally {
        await concurrentLeft.end();
        await concurrentRight.end();
        await db.unsafe(
          'drop trigger if exists slow_preview_insert_trigger on media_previews',
        );
        await db.unsafe('drop function if exists slow_preview_insert()');
      }

      await db.unsafe(`
        create or replace function reject_preview_ready()
        returns trigger
        language plpgsql
        as $$
        begin
          raise exception 'injected preview insert failure';
        end;
        $$
      `);
      await db.unsafe(`
        create constraint trigger reject_preview_ready_insert
        after insert on media_previews
        deferrable initially immediate
        for each row execute function reject_preview_ready()
      `);
      const failureStorage = new FilePreviewBlobStore(
        join(root, 'failure-previews'),
      );
      const failureMedia = new FakeFrameMedia(
        root,
        [0, 900, 1300],
        'sql-test-failure-v1',
      );
      try {
        const failureService = new SourcePreviewService({
          workAccess: {
            hasWork: async (workId, actorId) =>
              ['work-preview', 'work-preview-2'].includes(workId) &&
              actorId === 'operator-1',
          },
          sources: catalog,
          cache,
          storage: failureStorage,
          media: failureMedia,
          newId: () => `preview-${++id}`,
        });
        await assert.rejects(
          () =>
            failureService.frame({
              workId: 'work-preview',
              actorId: 'operator-1',
              sourceArtifactId: 'artifact-video',
              positionMs: 900,
              direction: 'previous',
            }),
          /injected preview insert failure/,
        );
        assert.deepEqual(await listFiles(join(root, 'failure-previews')), []);
        const failedRows = await db<{ count: string }[]>`
          select count(*)::text as count
          from media_previews
          where extractor_version = 'sql-test-failure-v1'
        `;
        assert.equal(failedRows[0]?.count, '0');
      } finally {
        await db.unsafe(
          'drop trigger if exists reject_preview_ready_insert on media_previews',
        );
        await db.unsafe('drop function if exists reject_preview_ready()');
      }

      const retryMedia = new FakeFrameMedia(
        root,
        [0, 900, 1300],
        'sql-test-failure-v1',
      );
      const retryService = new SourcePreviewService({
        workAccess: {
          hasWork: async (workId, actorId) =>
            ['work-preview', 'work-preview-2'].includes(workId) &&
            actorId === 'operator-1',
        },
        sources: catalog,
        cache,
        storage: failureStorage,
        media: retryMedia,
        newId: () => `preview-${++id}`,
      });
      const retried = await retryService.frame({
        workId: 'work-preview',
        actorId: 'operator-1',
        sourceArtifactId: 'artifact-video',
        positionMs: 900,
        direction: 'previous',
      });
      assert.equal(retried.cached, false);
      assert.equal((await listFiles(join(root, 'failure-previews'))).length, 2);
    } finally {
      if (db) await db.end();
      await admin`drop database if exists ${admin(name)} with (force)`;
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  });
});
