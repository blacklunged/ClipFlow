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

  async findByCacheKey(
    cacheKey: string,
  ): Promise<PreviewCacheRecord | undefined> {
    return this.byKey.get(cacheKey);
  }

  async findById(id: string): Promise<PreviewCacheRecord | undefined> {
    return this.byId.get(id);
  }

  async insertReady(
    record: PreviewCacheRecord,
  ): Promise<PreviewCacheInsertResult> {
    const existing = this.byKey.get(record.cacheKey);
    if (existing) return { record: existing, inserted: false };
    this.byKey.set(record.cacheKey, record);
    this.byId.set(record.id, record);
    return { record, inserted: true };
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

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-preview-service-'));
  const storage = new MemoryStorage();
  const cache = new MemoryCache();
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
