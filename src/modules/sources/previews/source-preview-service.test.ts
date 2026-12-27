import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import type { FrameIndex } from './frame-index.js';
import { PreviewError } from './preview-error.js';
import {
  buildPreviewCacheKey,
  type PreviewBlobStorage,
  type PreviewCacheInsertResult,
  type PreviewCacheRecord,
  type PreviewCacheRepository,
  type PreviewSource,
  type SourceFrameMedia,
  type StoredPreviewBlob,
  type TemporaryPreviewFile,
} from './preview-media.js';
import { SourcePreviewService } from './source-preview-service.js';

class MemoryStorage implements PreviewBlobStorage {
  readonly blobs = new Map<string, Buffer>();

  async write(key: string, bytes: Uint8Array): Promise<StoredPreviewBlob> {
    const value = Buffer.from(bytes);
    this.blobs.set(key, value);
    return { sizeBytes: value.byteLength, sha256: 'a'.repeat(64) };
  }

  async writeFile(key: string, filePath: string): Promise<StoredPreviewBlob> {
    return this.write(key, await readFile(filePath));
  }

  async read(key: string): Promise<Buffer> {
    const value = this.blobs.get(key);
    if (!value) throw new Error('ENOENT');
    return value;
  }

  async openRange(key: string, start: number, end: number) {
    const value = await this.read(key);
    return Readable.from([value.subarray(start, end + 1)]);
  }

  async remove(key: string): Promise<void> {
    this.blobs.delete(key);
  }
}

class MemoryCache implements PreviewCacheRepository {
  private readonly byKey = new Map<string, PreviewCacheRecord>();
  private readonly byId = new Map<string, PreviewCacheRecord>();

  constructor(private readonly nowMs: () => number = Date.now) {}

  private active(record: PreviewCacheRecord): boolean {
    return (
      record.expiresAt === null || Date.parse(record.expiresAt) > this.nowMs()
    );
  }

  async findByCacheKey(
    cacheKey: string,
  ): Promise<PreviewCacheRecord | undefined> {
    const record = this.byKey.get(cacheKey);
    return record && this.active(record) ? record : undefined;
  }

  async findById(id: string): Promise<PreviewCacheRecord | undefined> {
    const record = this.byId.get(id);
    return record && this.active(record) ? record : undefined;
  }

  async insertReady(
    record: PreviewCacheRecord,
  ): Promise<PreviewCacheInsertResult> {
    const existing = this.byKey.get(record.cacheKey);
    if (existing && this.active(existing))
      return {
        record: existing,
        inserted: false,
        replacedStorageKey: null,
      };
    if (existing) this.byId.delete(existing.id);
    this.byKey.set(record.cacheKey, record);
    this.byId.set(record.id, record);
    return {
      record,
      inserted: true,
      replacedStorageKey: existing?.storageKey ?? null,
    };
  }

  get size(): number {
    return this.byKey.size;
  }
}

class FakeFrameMedia implements SourceFrameMedia {
  readonly extractorVersion: string;
  frameIndexRuns = 0;
  extractionRuns = 0;

  constructor(
    private readonly rootDirectory: string,
    private readonly timestampsMs: readonly number[] = [0, 900, 1300],
    extractorVersion = 'test-frames-v1',
  ) {
    this.extractorVersion = extractorVersion;
  }

  async readFrameIndex(): Promise<FrameIndex> {
    this.frameIndexRuns += 1;
    return { firstRawTimestampUs: 0, timestampsMs: this.timestampsMs };
  }

  async extractFrame(
    request: Parameters<SourceFrameMedia['extractFrame']>[0],
  ): Promise<TemporaryPreviewFile> {
    this.extractionRuns += 1;
    const directory = await mkdtemp(join(this.rootDirectory, 'generated-'));
    const filePath = join(directory, 'frame.jpg');
    await writeFile(filePath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    return {
      filePath,
      width: request.maxWidth,
      height: request.maxHeight ?? Math.round((request.maxWidth * 9) / 16),
      mediaType: 'image/jpeg',
      cleanup: () => rm(directory, { recursive: true, force: true }),
    };
  }
}

function source(sha256 = 'a'.repeat(64)): PreviewSource {
  return {
    id: 'artifact-video',
    sha256,
    storageKey: '/accepted/video.mp4',
    mediaType: 'video/mp4',
    durationMs: 1300,
    startTimeMs: 0,
    width: 640,
    height: 360,
    hasAudio: true,
  };
}

async function setup(nowMs: () => number = Date.now) {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-preview-service-'));
  const storage = new MemoryStorage();
  const cache = new MemoryCache(nowMs);
  let id = 0;
  const newId = () => `preview-${++id}`;
  return { root, storage, cache, newId };
}

test('cache keys include source, extractor, kind, profile and integer params', () => {
  const base = buildPreviewCacheKey({
    sourceSha256: 'a'.repeat(64),
    extractorVersion: 'v1',
    kind: 'thumbnail',
    profile: 'thumbnail-320x180',
    params: { frameIndex: 2, timestampMs: 1300 },
  });
  assert.equal(
    base,
    buildPreviewCacheKey({
      sourceSha256: 'a'.repeat(64),
      extractorVersion: 'v1',
      kind: 'thumbnail',
      profile: 'thumbnail-320x180',
      params: { timestampMs: 1300, frameIndex: 2 },
    }),
  );
  assert.notEqual(
    base,
    buildPreviewCacheKey({
      sourceSha256: 'b'.repeat(64),
      extractorVersion: 'v1',
      kind: 'thumbnail',
      profile: 'thumbnail-320x180',
      params: { frameIndex: 2, timestampMs: 1300 },
    }),
  );
  assert.notEqual(
    base,
    buildPreviewCacheKey({
      sourceSha256: 'a'.repeat(64),
      extractorVersion: 'v2',
      kind: 'thumbnail',
      profile: 'thumbnail-320x180',
      params: { frameIndex: 2, timestampMs: 1300 },
    }),
  );
  assert.notEqual(
    base,
    buildPreviewCacheKey({
      sourceSha256: 'a'.repeat(64),
      extractorVersion: 'v1',
      kind: 'thumbnail',
      profile: 'thumbnail-640x360',
      params: { frameIndex: 2, timestampMs: 1300 },
    }),
  );
});

test('returns exact VFR neighbors and reuses persistent cache across service instances', async () => {
  const state = await setup();
  try {
    const media = new FakeFrameMedia(state.root);
    const dependencies = {
      workAccess: { hasWork: async () => true },
      sources: { findVideo: async () => source() },
      cache: state.cache,
      storage: state.storage,
      media,
      newId: state.newId,
    };
    const service = new SourcePreviewService(dependencies);
    const previous = await service.frame({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      positionMs: 900,
      direction: 'previous',
    });
    assert.equal(previous.timestampMs, 0);
    assert.equal(previous.frameIndex, 0);
    assert.equal(previous.totalFrames, 3);
    assert.equal(previous.sourceArtifactId, 'artifact-video');
    assert.equal(previous.cached, false);
    const next = await service.frame({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      positionMs: 900,
      direction: 'next',
    });
    assert.equal(next.timestampMs, 1300);
    assert.equal(next.frameIndex, 2);
    assert.equal(next.cached, false);
    assert.equal(media.frameIndexRuns, 1);
    assert.equal(media.extractionRuns, 2);

    const restartedMedia = new FakeFrameMedia(state.root);
    const restarted = new SourcePreviewService({
      ...dependencies,
      media: restartedMedia,
    });
    const repeated = await restarted.frame({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      positionMs: 900,
      direction: 'previous',
    });
    assert.equal(repeated.cached, true);
    assert.equal(repeated.previewId, previous.previewId);
    assert.deepEqual(repeated.bytes, previous.bytes);
    assert.equal(restartedMedia.frameIndexRuns, 0);
    assert.equal(restartedMedia.extractionRuns, 0);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test('reuses shared artifact frames across works with per-work source access', async () => {
  const state = await setup();
  try {
    const media = new FakeFrameMedia(state.root);
    const service = new SourcePreviewService({
      workAccess: {
        hasWork: async (workId, actorId) =>
          ['work-1', 'work-2'].includes(workId) && actorId === 'operator-1',
      },
      sources: {
        findVideo: async (workId, artifactId, actorId) =>
          ['work-1', 'work-2'].includes(workId) &&
          artifactId === 'artifact-video' &&
          actorId === 'operator-1'
            ? source()
            : undefined,
      },
      cache: state.cache,
      storage: state.storage,
      media,
      newId: state.newId,
    });
    const input = {
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      positionMs: 900,
      direction: 'previous' as const,
    };
    const first = await service.frame({ ...input, workId: 'work-1' });
    const second = await service.frame({ ...input, workId: 'work-2' });
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.equal(second.previewId, first.previewId);
    assert.equal(second.sourceArtifactId, 'artifact-video');
    assert.equal(
      second.contentUrl,
      `/api/v1/works/work-2/previews/assets/${second.previewId}/content`,
    );
    assert.equal(media.frameIndexRuns, 1);
    assert.equal(media.extractionRuns, 1);
    const content = await service.openAssetContent(
      'work-2',
      'operator-1',
      second.previewId,
    );
    assert.equal(content.sizeBytes, second.sizeBytes);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test('expires frame indexes and frames according to the configured TTL', async () => {
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
  const state = await setup(() => nowMs);
  try {
    const media = new FakeFrameMedia(state.root);
    const service = new SourcePreviewService({
      workAccess: { hasWork: async () => true },
      sources: { findVideo: async () => source() },
      cache: state.cache,
      storage: state.storage,
      media,
      newId: state.newId,
      now: () => new Date(nowMs),
      cacheTtlMs: 1000,
    });
    const input = {
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      positionMs: 900,
      direction: 'previous' as const,
    };
    const first = await service.frame(input);
    const record = await state.cache.findById(first.previewId);
    assert.ok(record?.expiresAt);
    assert.equal(
      Date.parse(record.expiresAt) - Date.parse(record.createdAt),
      1000,
    );
    const expiredStorageKeys = [...state.storage.blobs.keys()];

    nowMs += 1000;
    await assert.rejects(
      () => service.openAssetContent('work-1', 'operator-1', first.previewId),
      (error: unknown) =>
        error instanceof PreviewError && error.code === 'PREVIEW_NOT_FOUND',
    );
    const refreshed = await service.frame(input);
    assert.equal(refreshed.cached, false);
    assert.notEqual(refreshed.previewId, first.previewId);
    assert.equal(media.frameIndexRuns, 2);
    assert.equal(media.extractionRuns, 2);
    assert.equal(state.storage.blobs.size, 2);
    for (const storageKey of expiredStorageKeys)
      assert.equal(state.storage.blobs.has(storageKey), false);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test('a source checksum change creates a new persistent key', async () => {
  const state = await setup();
  try {
    let current = source('a'.repeat(64));
    const media = new FakeFrameMedia(state.root);
    const service = new SourcePreviewService({
      workAccess: { hasWork: async () => true },
      sources: { findVideo: async () => current },
      cache: state.cache,
      storage: state.storage,
      media,
      newId: state.newId,
    });
    const first = await service.frame({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      positionMs: 900,
      direction: 'previous',
    });
    current = source('b'.repeat(64));
    const second = await service.frame({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      positionMs: 900,
      direction: 'previous',
    });
    assert.notEqual(first.previewId, second.previewId);
    assert.equal(second.cached, false);
    assert.equal(media.extractionRuns, 2);
    assert.equal(state.cache.size, 4);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test('thumbnail requests enforce position and dimension limits', async () => {
  const state = await setup();
  try {
    const media = new FakeFrameMedia(state.root);
    const service = new SourcePreviewService({
      workAccess: { hasWork: async () => true },
      sources: { findVideo: async () => source() },
      cache: state.cache,
      storage: state.storage,
      media,
      newId: state.newId,
    });
    await assert.rejects(
      () =>
        service.thumbnails({
          workId: 'work-1',
          actorId: 'operator-1',
          sourceArtifactId: 'artifact-video',
          positionsMs: Array.from({ length: 13 }, (_, index) => index),
          width: 320,
          height: 180,
        }),
      (error: unknown) =>
        error instanceof PreviewError &&
        error.code === 'INVALID_PREVIEW_REQUEST' &&
        error.field === 'positionsMs',
    );
    await assert.rejects(
      () =>
        service.thumbnails({
          workId: 'work-1',
          actorId: 'operator-1',
          sourceArtifactId: 'artifact-video',
          positionsMs: [0],
          width: 31,
          height: 180,
        }),
      (error: unknown) =>
        error instanceof PreviewError &&
        error.code === 'INVALID_PREVIEW_REQUEST' &&
        error.field === 'width',
    );
    await assert.rejects(
      () =>
        service.thumbnails({
          workId: 'work-1',
          actorId: 'operator-1',
          sourceArtifactId: 'artifact-video',
          positionsMs: [0],
          width: 1280,
          height: 1280,
        }),
      (error: unknown) =>
        error instanceof PreviewError &&
        error.code === 'INVALID_PREVIEW_REQUEST' &&
        error.field === 'size',
    );

    const thumbnails = await service.thumbnails({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      positionsMs: [0, 1000, 1000],
      width: 320,
      height: 180,
    });
    assert.deepEqual(
      thumbnails.map((item) => item.actualTimestampMs),
      [0, 1300, 1300],
    );
    assert.deepEqual(
      thumbnails.map((item) => item.cached),
      [false, false, true],
    );
    assert.deepEqual(
      thumbnails.map((item) => [item.width, item.height]),
      [
        [320, 180],
        [320, 180],
        [320, 180],
      ],
    );
    assert.equal(media.extractionRuns, 2);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});
