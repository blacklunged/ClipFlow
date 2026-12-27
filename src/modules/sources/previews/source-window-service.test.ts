import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import {
  PREVIEW_CACHE_MAX_TTL_MS,
  SOURCE_WINDOW_MAX_DURATION_MS,
  SOURCE_WINDOW_MIN_DURATION_MS,
} from '../../../contracts/preview.js';
import { PreviewError } from './preview-error.js';
import type {
  GeneratedWindowFile,
  PreviewBlobStorage,
  PreviewCacheInsertResult,
  PreviewCacheRecord,
  PreviewCacheRepository,
  PreviewSource,
  SourceWindowGenerationRequest,
  SourceWindowMedia,
  StoredPreviewBlob,
} from './preview-media.js';
import { SourceWindowService } from './source-window-service.js';

class MemoryStorage implements PreviewBlobStorage {
  readonly blobs = new Map<string, Buffer>();

  async write(key: string, bytes: Uint8Array): Promise<StoredPreviewBlob> {
    const value = Buffer.from(bytes);
    this.blobs.set(key, value);
    return { sizeBytes: value.byteLength, sha256: 'c'.repeat(64) };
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
  rejectNextInsert = false;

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
    if (this.rejectNextInsert) {
      this.rejectNextInsert = false;
      throw new Error('cache insert failed');
    }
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

class FakeWindowMedia implements SourceWindowMedia {
  readonly generatorVersion: string;
  runs = 0;

  constructor(
    private readonly rootDirectory: string,
    private readonly delayMs = 0,
    generatorVersion = 'test-window-v1',
  ) {
    this.generatorVersion = generatorVersion;
  }

  async generate(
    request: SourceWindowGenerationRequest,
  ): Promise<GeneratedWindowFile> {
    this.runs += 1;
    if (this.delayMs > 0)
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    const directory = await mkdtemp(join(this.rootDirectory, 'generated-'));
    const filePath = join(directory, 'window.mp4');
    await writeFile(
      filePath,
      Buffer.from(`window:${request.startMs}-${request.endMs}`),
    );
    const hasAudio = request.source.hasAudio === true;
    return {
      filePath,
      width: Math.min(request.source.width ?? 640, 640),
      height: Math.min(request.source.height ?? 360, 360),
      mediaType: 'video/mp4',
      hasAudio,
      videoBitrateKbps: 400,
      audioBitrateKbps: hasAudio ? 96 : null,
      cleanup: () => rm(directory, { recursive: true, force: true }),
    };
  }
}

class ControlledWindowMedia implements SourceWindowMedia {
  readonly generatorVersion = 'controlled-window-v1';
  readonly signals: AbortSignal[] = [];
  readonly started: Promise<void>;
  runs = 0;
  private resolveStarted!: () => void;
  private resolveGate!: () => void;
  private readonly gate: Promise<void>;

  constructor(private readonly rootDirectory: string) {
    this.gate = new Promise((resolve) => {
      this.resolveGate = resolve;
    });
    this.started = new Promise((resolve) => {
      this.resolveStarted = resolve;
    });
  }

  release(): void {
    this.resolveGate();
  }

  async generate(
    request: SourceWindowGenerationRequest,
  ): Promise<GeneratedWindowFile> {
    this.runs += 1;
    if (request.signal) this.signals.push(request.signal);
    this.resolveStarted();
    await Promise.race([
      this.gate,
      new Promise<never>((_resolve, reject) => {
        if (request.signal?.aborted) reject(new Error('aborted'));
        request.signal?.addEventListener(
          'abort',
          () => reject(new Error('aborted')),
          { once: true },
        );
      }),
    ]);
    const directory = await mkdtemp(join(this.rootDirectory, 'generated-'));
    const filePath = join(directory, 'window.mp4');
    await writeFile(filePath, Buffer.from('controlled-window'));
    return {
      filePath,
      width: 640,
      height: 360,
      mediaType: 'video/mp4',
      hasAudio: true,
      videoBitrateKbps: 400,
      audioBitrateKbps: 96,
      cleanup: () => rm(directory, { recursive: true, force: true }),
    };
  }
}

function source(
  sha256 = 'a'.repeat(64),
  durationMs: number | null = 60_000,
): PreviewSource {
  return {
    id: 'artifact-video',
    sha256,
    storageKey: '/accepted/video.mp4',
    mediaType: 'video/mp4',
    durationMs,
    startTimeMs: 0,
    width: 1920,
    height: 1080,
    hasAudio: true,
  };
}

async function setup(nowMs: () => number = Date.now) {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-window-service-'));
  const storage = new MemoryStorage();
  const cache = new MemoryCache(nowMs);
  let id = 0;
  return { root, storage, cache, newId: () => `window-${++id}` };
}

test('clamps windows to source bounds and reuses the normalized cache key', async () => {
  const state = await setup();
  try {
    const media = new FakeWindowMedia(state.root);
    const dependencies = {
      workAccess: { hasWork: async () => true },
      sources: { findVideo: async () => source() },
      cache: state.cache,
      storage: state.storage,
      media,
      newId: state.newId,
    };
    const service = new SourceWindowService(dependencies);
    const start = await service.createWindow({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: -1000,
      endMs: 1000,
    });
    assert.deepEqual(start.requested, { startMs: -1000, endMs: 1000 });
    assert.deepEqual(start.actual, { startMs: 0, endMs: 1000 });
    assert.equal(start.offsetMs, 0);
    assert.equal(start.durationMs, 1000);
    assert.equal(start.cached, false);
    assert.equal(start.quality.hasAudio, true);
    assert.equal(start.quality.videoBitrateKbps, 400);
    assert.equal(start.quality.audioBitrateKbps, 96);
    assert.match(
      start.contentUrl,
      /previews\/source-windows\/window-1\/content$/,
    );

    const normalizedRepeat = await service.createWindow({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: -500,
      endMs: 1000,
    });
    assert.deepEqual(normalizedRepeat.requested, {
      startMs: -500,
      endMs: 1000,
    });
    assert.equal(normalizedRepeat.cached, true);
    assert.equal(normalizedRepeat.previewId, start.previewId);
    assert.equal(media.runs, 1);

    const middle = await service.createWindow({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: 10_000,
      endMs: 12_500,
    });
    assert.deepEqual(middle.actual, { startMs: 10_000, endMs: 12_500 });
    assert.equal(middle.offsetMs, 10_000);
    assert.equal(middle.durationMs, 2500);

    const end = await service.createWindow({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: 59_000,
      endMs: 61_000,
    });
    assert.deepEqual(end.actual, { startMs: 59_000, endMs: 60_000 });
    assert.equal(end.offsetMs, 59_000);
    assert.equal(end.durationMs, 1000);
    assert.equal(media.runs, 3);

    const restartedMedia = new FakeWindowMedia(state.root);
    const restarted = new SourceWindowService({
      ...dependencies,
      media: restartedMedia,
    });
    const cached = await restarted.createWindow({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: 10_000,
      endMs: 12_500,
    });
    assert.equal(cached.cached, true);
    assert.equal(cached.previewId, middle.previewId);
    assert.equal(restartedMedia.runs, 0);

    const content = await service.openWindowContent(
      'work-1',
      'operator-1',
      middle.previewId,
    );
    const stream = await content.openRange(0, content.sizeBytes - 1);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    assert.equal(Buffer.concat(chunks).toString(), 'window:10000-12500');
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test('rejects full source windows and enforces minimum and maximum lengths', async () => {
  const state = await setup();
  try {
    const service = new SourceWindowService({
      workAccess: { hasWork: async () => true },
      sources: { findVideo: async () => source() },
      cache: state.cache,
      storage: state.storage,
      media: new FakeWindowMedia(state.root),
      newId: state.newId,
    });
    await assert.rejects(
      () =>
        service.createWindow({
          workId: 'work-1',
          actorId: 'operator-1',
          sourceArtifactId: 'artifact-video',
          startMs: 0,
          endMs: 60_000,
        }),
      (error: unknown) =>
        error instanceof PreviewError &&
        error.code === 'WINDOW_LIMIT_EXCEEDED' &&
        error.details.reason === 'full_source',
    );
    await assert.rejects(
      () =>
        service.createWindow({
          workId: 'work-1',
          actorId: 'operator-1',
          sourceArtifactId: 'artifact-video',
          startMs: 0,
          endMs: 60_001,
        }),
      (error: unknown) =>
        error instanceof PreviewError &&
        error.code === 'WINDOW_LIMIT_EXCEEDED' &&
        error.details.reason === 'full_source',
    );
    await assert.rejects(
      () =>
        service.createWindow({
          workId: 'work-1',
          actorId: 'operator-1',
          sourceArtifactId: 'artifact-video',
          startMs: 10_000,
          endMs: 10_000 + SOURCE_WINDOW_MAX_DURATION_MS + 1,
        }),
      (error: unknown) =>
        error instanceof PreviewError &&
        error.code === 'WINDOW_LIMIT_EXCEEDED' &&
        error.details.limitMs === SOURCE_WINDOW_MAX_DURATION_MS,
    );
    await assert.rejects(
      () =>
        service.createWindow({
          workId: 'work-1',
          actorId: 'operator-1',
          sourceArtifactId: 'artifact-video',
          startMs: 10_000,
          endMs: 10_000 + SOURCE_WINDOW_MIN_DURATION_MS - 1,
        }),
      (error: unknown) =>
        error instanceof PreviewError &&
        error.code === 'WINDOW_TOO_SHORT' &&
        error.details.minimumMs === SOURCE_WINDOW_MIN_DURATION_MS,
    );
    await assert.rejects(
      () =>
        service.createWindow({
          workId: 'work-1',
          actorId: 'operator-1',
          sourceArtifactId: 'artifact-video',
          startMs: -1000,
          endMs: -500,
        }),
      (error: unknown) =>
        error instanceof PreviewError && error.code === 'WINDOW_OUT_OF_RANGE',
    );
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test('single-flight collapses concurrent identical windows', async () => {
  const state = await setup();
  try {
    const media = new FakeWindowMedia(state.root, 30);
    const service = new SourceWindowService({
      workAccess: { hasWork: async () => true },
      sources: { findVideo: async () => source() },
      cache: state.cache,
      storage: state.storage,
      media,
      newId: state.newId,
    });
    const input = {
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: 1000,
      endMs: 2000,
    };
    const [left, right] = await Promise.all([
      service.createWindow(input),
      service.createWindow(input),
    ]);
    assert.equal(media.runs, 1);
    assert.equal(left.previewId, right.previewId);
    assert.deepEqual([left.cached, right.cached].sort(), [false, true]);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test('keeps source checksum isolation and reports absent audio', async () => {
  const state = await setup();
  try {
    let current = source('a'.repeat(64));
    current = { ...current, hasAudio: false };
    const media = new FakeWindowMedia(state.root);
    const service = new SourceWindowService({
      workAccess: { hasWork: async () => true },
      sources: { findVideo: async () => current },
      cache: state.cache,
      storage: state.storage,
      media,
      newId: state.newId,
    });
    const first = await service.createWindow({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: 1000,
      endMs: 2000,
    });
    assert.equal(first.quality.hasAudio, false);
    assert.equal(first.quality.audioBitrateKbps, null);
    current = { ...current, sha256: 'b'.repeat(64) };
    const second = await service.createWindow({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: 1000,
      endMs: 2000,
    });
    assert.notEqual(first.previewId, second.previewId);
    assert.equal(media.runs, 2);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test('reuses shared artifact windows across works with per-work source access', async () => {
  const state = await setup();
  try {
    const media = new FakeWindowMedia(state.root);
    const service = new SourceWindowService({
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
      startMs: 1000,
      endMs: 2000,
    };
    const first = await service.createWindow({ ...input, workId: 'work-1' });
    const second = await service.createWindow({ ...input, workId: 'work-2' });
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.equal(second.previewId, first.previewId);
    assert.equal(second.sourceArtifactId, 'artifact-video');
    assert.match(
      second.contentUrl,
      /^\/api\/v1\/works\/work-2\/previews\/source-windows\/window-1\/content$/,
    );
    assert.equal(media.runs, 1);
    const content = await service.openWindowContent(
      'work-2',
      'operator-1',
      second.previewId,
    );
    assert.equal(content.sizeBytes, second.sizeBytes);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test('expires window cache entries according to the configured TTL', async () => {
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
  const state = await setup(() => nowMs);
  try {
    const media = new FakeWindowMedia(state.root);
    const dependencies = {
      workAccess: { hasWork: async () => true },
      sources: { findVideo: async () => source() },
      cache: state.cache,
      storage: state.storage,
      media,
      newId: state.newId,
      now: () => new Date(nowMs),
      cacheTtlMs: 1000,
    };
    const service = new SourceWindowService(dependencies);
    const input = {
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: 1000,
      endMs: 2000,
    };
    const first = await service.createWindow(input);
    const record = await state.cache.findById(first.previewId);
    assert.ok(record?.expiresAt);
    assert.equal(
      Date.parse(record.expiresAt) - Date.parse(record.createdAt),
      1000,
    );

    nowMs += 1000;
    await assert.rejects(
      () => service.openWindowContent('work-1', 'operator-1', first.previewId),
      (error: unknown) =>
        error instanceof PreviewError && error.code === 'PREVIEW_NOT_FOUND',
    );
    const refreshed = await service.createWindow(input);
    assert.equal(refreshed.cached, false);
    assert.notEqual(refreshed.previewId, first.previewId);
    assert.equal(media.runs, 2);
    assert.equal(state.storage.blobs.has(record.storageKey), false);
    const refreshedRecord = await state.cache.findById(refreshed.previewId);
    assert.ok(refreshedRecord);
    assert.equal(state.storage.blobs.has(refreshedRecord.storageKey), true);

    assert.throws(
      () =>
        new SourceWindowService({
          ...dependencies,
          cacheTtlMs: PREVIEW_CACHE_MAX_TTL_MS + 1,
        }),
      RangeError,
    );
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test('keeps shared window generation alive when the first waiter cancels', async () => {
  const state = await setup();
  try {
    const media = new ControlledWindowMedia(state.root);
    const service = new SourceWindowService({
      workAccess: { hasWork: async () => true },
      sources: { findVideo: async () => source() },
      cache: state.cache,
      storage: state.storage,
      media,
      newId: state.newId,
    });
    const input = {
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: 1000,
      endMs: 2000,
    };
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();
    const first = service.createWindow({ ...input, signal: firstAbort.signal });
    await media.started;
    const second = service.createWindow({
      ...input,
      signal: secondAbort.signal,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    firstAbort.abort();
    await assert.rejects(
      () => first,
      (error: unknown) =>
        error instanceof PreviewError && error.code === 'ABORTED',
    );
    assert.equal(media.signals[0]?.aborted, false);
    media.release();
    const result = await second;
    assert.equal(result.cached, true);
    assert.equal(media.runs, 1);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test('stops a later canceled waiter without canceling the shared window', async () => {
  const state = await setup();
  try {
    const media = new ControlledWindowMedia(state.root);
    const service = new SourceWindowService({
      workAccess: { hasWork: async () => true },
      sources: { findVideo: async () => source() },
      cache: state.cache,
      storage: state.storage,
      media,
      newId: state.newId,
    });
    const input = {
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: 1000,
      endMs: 2000,
    };
    const first = service.createWindow(input);
    await media.started;
    const secondAbort = new AbortController();
    const second = service.createWindow({
      ...input,
      signal: secondAbort.signal,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    secondAbort.abort();
    await assert.rejects(
      () => second,
      (error: unknown) =>
        error instanceof PreviewError && error.code === 'ABORTED',
    );
    assert.equal(media.signals[0]?.aborted, false);
    media.release();
    const result = await first;
    assert.equal(result.cached, false);
    assert.equal(media.runs, 1);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test('cancels shared window work only after every waiter aborts', async () => {
  const state = await setup();
  try {
    const media = new ControlledWindowMedia(state.root);
    const service = new SourceWindowService({
      workAccess: { hasWork: async () => true },
      sources: { findVideo: async () => source() },
      cache: state.cache,
      storage: state.storage,
      media,
      newId: state.newId,
    });
    const input = {
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: 1000,
      endMs: 2000,
    };
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();
    const first = service.createWindow({ ...input, signal: firstAbort.signal });
    await media.started;
    const second = service.createWindow({
      ...input,
      signal: secondAbort.signal,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    firstAbort.abort();
    await assert.rejects(() => first);
    assert.equal(media.signals[0]?.aborted, false);
    secondAbort.abort();
    await assert.rejects(() => second);
    assert.equal(media.signals[0]?.aborted, true);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});

test('removes a generated window blob when cache insertion fails', async () => {
  const state = await setup();
  try {
    state.cache.rejectNextInsert = true;
    const service = new SourceWindowService({
      workAccess: { hasWork: async () => true },
      sources: { findVideo: async () => source() },
      cache: state.cache,
      storage: state.storage,
      media: new FakeWindowMedia(state.root),
      newId: state.newId,
    });
    await assert.rejects(
      () =>
        service.createWindow({
          workId: 'work-1',
          actorId: 'operator-1',
          sourceArtifactId: 'artifact-video',
          startMs: 1000,
          endMs: 2000,
        }),
      /cache insert failed/,
    );
    assert.equal(state.cache.size, 0);
    assert.equal(state.storage.blobs.size, 0);
  } finally {
    await rm(state.root, { recursive: true, force: true });
  }
});
