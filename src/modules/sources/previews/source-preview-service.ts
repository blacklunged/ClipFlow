import { randomUUID } from 'node:crypto';
import {
  EXACT_FRAME_MAX_WIDTH,
  MAX_THUMBNAIL_DIMENSION,
  MAX_THUMBNAIL_PIXELS,
  MAX_THUMBNAIL_POSITIONS,
  MIN_THUMBNAIL_DIMENSION,
  type PreviewDirection,
  type PreviewFrameMetadata,
  type PreviewThumbnailMetadata,
  previewAssetContentUrl,
} from '../../../contracts/preview.js';
import {
  decodeFrameIndex,
  encodeFrameIndex,
  type FrameIndex,
  FrameIndexError,
  type IndexedFrame,
  selectIndexedFrame,
  selectThumbnailFrame,
} from './frame-index.js';
import { PreviewError } from './preview-error.js';
import {
  buildPreviewCacheKey,
  isPreviewCacheExpired,
  type PreviewBlobStorage,
  type PreviewCacheRecord,
  type PreviewCacheRepository,
  type PreviewContentResource,
  type PreviewSource,
  type PreviewSourceCatalog,
  type PreviewWorkAccess,
  quotedEtag,
  resolvePreviewCacheTtlMs,
  type SourceFrameMedia,
} from './preview-media.js';
import { SingleFlight, type SingleFlightOutcome } from './single-flight.js';

const FRAME_INDEX_PROFILE = 'source-vfr-index';

export interface SourcePreviewServiceDependencies {
  readonly workAccess: PreviewWorkAccess;
  readonly sources: PreviewSourceCatalog;
  readonly cache: PreviewCacheRepository;
  readonly storage: PreviewBlobStorage;
  readonly media: SourceFrameMedia;
  readonly singleFlight?: SingleFlight;
  readonly newId?: () => string;
  readonly now?: () => Date;
  readonly cacheTtlMs?: number;
}

export interface SourcePreviewFrameResult extends PreviewFrameMetadata {
  readonly bytes: Buffer;
}

export interface SourcePreviewThumbnailResult extends PreviewThumbnailMetadata {
  readonly bytes: Buffer;
}

export interface PreviewFrameInput {
  readonly workId: string;
  readonly actorId: string;
  readonly sourceArtifactId: string;
  readonly positionMs: number;
  readonly direction: PreviewDirection;
  readonly signal?: AbortSignal;
}

export interface PreviewThumbnailsInput {
  readonly workId: string;
  readonly actorId: string;
  readonly sourceArtifactId: string;
  readonly positionsMs: readonly number[];
  readonly width: number;
  readonly height: number;
  readonly signal?: AbortSignal;
}

export class SourcePreviewService {
  private readonly singleFlight: SingleFlight;
  private readonly newId: () => string;
  private readonly now: () => Date;
  private readonly cacheTtlMs: number;

  constructor(private readonly dependencies: SourcePreviewServiceDependencies) {
    this.singleFlight = dependencies.singleFlight ?? new SingleFlight();
    this.newId = dependencies.newId ?? (() => `preview-${randomUUID()}`);
    this.now = dependencies.now ?? (() => new Date());
    this.cacheTtlMs = resolvePreviewCacheTtlMs(dependencies.cacheTtlMs);
  }

  async frame(input: PreviewFrameInput): Promise<SourcePreviewFrameResult> {
    this.validateFrameInput(input);
    await this.assertWork(input.workId, input.actorId);
    const source = await this.findSource(
      input.workId,
      input.actorId,
      input.sourceArtifactId,
    );
    if (source.durationMs !== null && input.positionMs > source.durationMs)
      throw new PreviewError('INVALID_PREVIEW_REQUEST', 'positionMs', {
        durationMs: source.durationMs,
      });
    const index = await this.loadFrameIndex(input.workId, source, input.signal);
    const selected = selectIndexedFrame(
      index,
      input.positionMs,
      input.direction,
    );
    if (!selected) throw new PreviewError('FRAME_NOT_FOUND', 'direction');
    const profile = `frame-jpeg-${EXACT_FRAME_MAX_WIDTH}`;
    const outcome = await this.getOrCreateFrame(
      input.workId,
      source,
      selected,
      profile,
      EXACT_FRAME_MAX_WIDTH,
      null,
      input.signal,
    );
    const bytes = await this.readStored(
      outcome.record.storageKey,
      outcome.record.sizeBytes,
    );
    if (
      outcome.record.width === null ||
      outcome.record.height === null ||
      outcome.record.offsetMs === null
    )
      throw new PreviewError('PREVIEW_STORAGE_ERROR', undefined, {
        reason: 'incomplete_frame_metadata',
      });
    return {
      previewId: outcome.record.id,
      sourceArtifactId: source.id,
      positionMs: input.positionMs,
      timestampMs: outcome.record.offsetMs,
      frameIndex: selected.frameIndex,
      totalFrames: index.timestampsMs.length,
      mediaType: outcome.record.mediaType,
      sizeBytes: outcome.record.sizeBytes,
      width: outcome.record.width,
      height: outcome.record.height,
      cached: outcome.cached,
      contentUrl: previewAssetContentUrl(input.workId, outcome.record.id),
      bytes,
    };
  }

  async thumbnails(
    input: PreviewThumbnailsInput,
  ): Promise<SourcePreviewThumbnailResult[]> {
    this.validateThumbnailsInput(input);
    await this.assertWork(input.workId, input.actorId);
    const source = await this.findSource(
      input.workId,
      input.actorId,
      input.sourceArtifactId,
    );
    for (const positionMs of input.positionsMs) {
      if (source.durationMs !== null && positionMs > source.durationMs)
        throw new PreviewError('INVALID_PREVIEW_REQUEST', 'positionsMs', {
          durationMs: source.durationMs,
        });
    }
    const index = await this.loadFrameIndex(input.workId, source, input.signal);
    const profile = `thumbnail-${input.width}x${input.height}`;
    const results: SourcePreviewThumbnailResult[] = [];
    for (const positionMs of input.positionsMs) {
      const selected = selectThumbnailFrame(index, positionMs);
      if (!selected) throw new PreviewError('FRAME_NOT_FOUND');
      const outcome = await this.getOrCreateFrame(
        input.workId,
        source,
        selected,
        profile,
        input.width,
        input.height,
        input.signal,
      );
      const bytes = await this.readStored(
        outcome.record.storageKey,
        outcome.record.sizeBytes,
      );
      if (
        outcome.record.width === null ||
        outcome.record.height === null ||
        outcome.record.offsetMs === null
      )
        throw new PreviewError('PREVIEW_STORAGE_ERROR', undefined, {
          reason: 'incomplete_thumbnail_metadata',
        });
      results.push({
        previewId: outcome.record.id,
        sourceArtifactId: source.id,
        positionMs,
        actualTimestampMs: outcome.record.offsetMs,
        frameIndex: selected.frameIndex,
        totalFrames: index.timestampsMs.length,
        mediaType: outcome.record.mediaType,
        sizeBytes: outcome.record.sizeBytes,
        width: outcome.record.width,
        height: outcome.record.height,
        cached: outcome.cached,
        contentUrl: previewAssetContentUrl(input.workId, outcome.record.id),
        bytes,
      });
    }
    return results;
  }

  async openAssetContent(
    workId: string,
    actorId: string,
    previewId: string,
  ): Promise<PreviewContentResource> {
    await this.assertWork(workId, actorId);
    const record = await this.dependencies.cache.findById(previewId);
    if (
      !record ||
      isPreviewCacheExpired(record, this.now().getTime()) ||
      (record.kind !== 'frame' && record.kind !== 'thumbnail')
    )
      throw new PreviewError('PREVIEW_NOT_FOUND');
    const source = await this.dependencies.sources.findVideo(
      workId,
      record.sourceArtifactId,
      actorId,
    );
    if (!source || source.sha256 !== record.sourceSha256)
      throw new PreviewError('PREVIEW_NOT_FOUND');
    return this.contentResource(record);
  }

  private async getOrCreateFrame(
    workId: string,
    source: PreviewSource,
    selected: IndexedFrame,
    profile: string,
    maxWidth: number,
    maxHeight: number | null,
    signal?: AbortSignal,
  ): Promise<{ record: PreviewCacheRecord; cached: boolean }> {
    const cacheKey = buildPreviewCacheKey({
      sourceSha256: source.sha256,
      extractorVersion: this.dependencies.media.extractorVersion,
      kind: maxHeight === null ? 'frame' : 'thumbnail',
      profile,
      params: {
        frameIndex: selected.frameIndex,
        timestampMs: selected.timestampMs,
      },
    });
    const existing = await this.activeCachedRecord(cacheKey);
    if (existing) return { record: existing, cached: true };

    const outcome = await this.runSingleFlight(
      `preview-asset:${cacheKey}`,
      signal,
      async (sharedSignal) => {
        const repeated = await this.activeCachedRecord(cacheKey);
        if (repeated) return { record: repeated, cached: true as const };
        const kind = maxHeight === null ? 'frame' : 'thumbnail';
        let generated: Awaited<ReturnType<SourceFrameMedia['extractFrame']>>;
        try {
          generated = await this.dependencies.media.extractFrame({
            source,
            frame: selected,
            maxWidth,
            maxHeight,
            signal: sharedSignal,
          });
        } catch (error) {
          this.rethrowMediaError(
            error,
            sharedSignal,
            'FRAME_EXTRACTION_FAILED',
          );
        }
        const id = this.newId();
        const storageKey = `${kind}/${cacheKey}/${id}.jpg`;
        let stored: { sizeBytes: number; sha256: string; storageKey?: string };
        try {
          stored = await this.dependencies.storage.writeFile(
            storageKey,
            generated.filePath,
          );
        } catch (error) {
          throw new PreviewError('PREVIEW_STORAGE_ERROR', undefined, {
            reason: error instanceof Error ? error.message : 'write_failed',
          });
        } finally {
          await generated.cleanup().catch(() => undefined);
        }
        const createdAt = this.now();
        const record: PreviewCacheRecord = {
          id,
          workId,
          sourceArtifactId: source.id,
          sourceSha256: source.sha256,
          kind,
          cacheKey,
          storageKey: stored.storageKey ?? storageKey,
          mediaType: generated.mediaType,
          sizeBytes: stored.sizeBytes,
          offsetMs: selected.timestampMs,
          durationMs: null,
          width: generated.width,
          height: generated.height,
          qualityProfile: profile,
          extractorVersion: this.dependencies.media.extractorVersion,
          videoBitrateKbps: null,
          audioBitrateKbps: null,
          hasAudio: null,
          sha256: stored.sha256,
          etag: quotedEtag(stored.sha256),
          state: 'ready',
          expiresAt: new Date(
            createdAt.getTime() + this.cacheTtlMs,
          ).toISOString(),
          createdAt: createdAt.toISOString(),
        };
        try {
          const saved = await this.dependencies.cache.insertReady(record);
          if (!saved.inserted) {
            await this.dependencies.storage
              .remove(record.storageKey)
              .catch(() => undefined);
            return { record: saved.record, cached: true as const };
          }
          if (
            saved.replacedStorageKey &&
            saved.replacedStorageKey !== record.storageKey
          )
            await this.dependencies.storage
              .remove(saved.replacedStorageKey)
              .catch(() => undefined);
          return { record: saved.record, cached: false as const };
        } catch (error) {
          await this.dependencies.storage
            .remove(record.storageKey)
            .catch(() => undefined);
          throw error;
        }
      },
    );
    return {
      record: outcome.value.record,
      cached: outcome.value.cached || outcome.shared,
    };
  }

  private async loadFrameIndex(
    workId: string,
    source: PreviewSource,
    signal?: AbortSignal,
  ): Promise<FrameIndex> {
    const cacheKey = buildPreviewCacheKey({
      sourceSha256: source.sha256,
      extractorVersion: this.dependencies.media.extractorVersion,
      kind: 'frame_index',
      profile: FRAME_INDEX_PROFILE,
      params: {},
    });
    const existing = await this.activeCachedRecord(cacheKey);
    if (existing) return this.readFrameIndexRecord(existing);

    const outcome = await this.runSingleFlight(
      `frame-index:${cacheKey}`,
      signal,
      async (sharedSignal) => {
        const repeated = await this.activeCachedRecord(cacheKey);
        if (repeated) return this.readFrameIndexRecord(repeated);
        let index: FrameIndex;
        try {
          index = await this.dependencies.media.readFrameIndex(
            source,
            sharedSignal,
          );
        } catch (error) {
          this.rethrowMediaError(
            error,
            sharedSignal,
            'FRAME_EXTRACTION_FAILED',
          );
        }
        let bytes: Buffer;
        try {
          bytes = encodeFrameIndex(index);
        } catch (error) {
          if (this.isFrameIndexLimit(error))
            throw new PreviewError('FRAME_INDEX_LIMIT_EXCEEDED');
          throw new PreviewError('FRAME_EXTRACTION_FAILED');
        }
        const id = this.newId();
        const storageKey = `frame-index/${cacheKey}/${id}.cfvfr`;
        let stored: { sizeBytes: number; sha256: string; storageKey?: string };
        try {
          stored = await this.dependencies.storage.write(storageKey, bytes);
        } catch (error) {
          throw new PreviewError('PREVIEW_STORAGE_ERROR', undefined, {
            reason: error instanceof Error ? error.message : 'write_failed',
          });
        }
        const createdAt = this.now();
        const record: PreviewCacheRecord = {
          id,
          workId,
          sourceArtifactId: source.id,
          sourceSha256: source.sha256,
          kind: 'frame_index',
          cacheKey,
          storageKey: stored.storageKey ?? storageKey,
          mediaType: 'application/vnd.clipflow.vfr-index',
          sizeBytes: stored.sizeBytes,
          offsetMs: null,
          durationMs: null,
          width: null,
          height: null,
          qualityProfile: FRAME_INDEX_PROFILE,
          extractorVersion: this.dependencies.media.extractorVersion,
          videoBitrateKbps: null,
          audioBitrateKbps: null,
          hasAudio: null,
          sha256: stored.sha256,
          etag: quotedEtag(stored.sha256),
          state: 'ready',
          expiresAt: new Date(
            createdAt.getTime() + this.cacheTtlMs,
          ).toISOString(),
          createdAt: createdAt.toISOString(),
        };
        try {
          const saved = await this.dependencies.cache.insertReady(record);
          if (!saved.inserted) {
            await this.dependencies.storage
              .remove(record.storageKey)
              .catch(() => undefined);
            return this.readFrameIndexRecord(saved.record);
          }
          if (
            saved.replacedStorageKey &&
            saved.replacedStorageKey !== record.storageKey
          )
            await this.dependencies.storage
              .remove(saved.replacedStorageKey)
              .catch(() => undefined);
          return index;
        } catch (error) {
          await this.dependencies.storage
            .remove(record.storageKey)
            .catch(() => undefined);
          throw error;
        }
      },
    );
    return outcome.value;
  }

  private async readFrameIndexRecord(
    record: PreviewCacheRecord,
  ): Promise<FrameIndex> {
    if (record.kind !== 'frame_index')
      throw new PreviewError('PREVIEW_STORAGE_ERROR', undefined, {
        reason: 'wrong_cache_kind',
      });
    const bytes = await this.readStored(record.storageKey, record.sizeBytes);
    try {
      return decodeFrameIndex(bytes);
    } catch {
      throw new PreviewError('PREVIEW_STORAGE_ERROR', undefined, {
        reason: 'corrupt_frame_index',
      });
    }
  }

  private async readStored(
    storageKey: string,
    expectedSize: number,
  ): Promise<Buffer> {
    let bytes: Buffer;
    try {
      bytes = await this.dependencies.storage.read(storageKey);
    } catch (error) {
      throw new PreviewError('PREVIEW_STORAGE_ERROR', undefined, {
        reason: error instanceof Error ? error.message : 'read_failed',
      });
    }
    if (bytes.byteLength !== expectedSize)
      throw new PreviewError('PREVIEW_STORAGE_ERROR', undefined, {
        reason: 'size_mismatch',
      });
    return bytes;
  }

  private contentResource(record: PreviewCacheRecord): PreviewContentResource {
    return {
      mediaType: record.mediaType,
      sizeBytes: record.sizeBytes,
      etag: record.etag,
      sha256: record.sha256,
      openRange: (start, end, signal) =>
        this.dependencies.storage.openRange(
          record.storageKey,
          start,
          end,
          signal,
        ),
    };
  }

  private async assertWork(workId: string, actorId: string): Promise<void> {
    if (
      typeof workId !== 'string' ||
      !workId.trim() ||
      typeof actorId !== 'string' ||
      !actorId.trim()
    )
      throw new PreviewError('WORK_NOT_FOUND');
    if (!(await this.dependencies.workAccess.hasWork(workId, actorId)))
      throw new PreviewError('WORK_NOT_FOUND');
  }

  private async findSource(
    workId: string,
    actorId: string,
    artifactId: string,
  ): Promise<PreviewSource> {
    const source = await this.dependencies.sources.findVideo(
      workId,
      artifactId,
      actorId,
    );
    if (!source) throw new PreviewError('SOURCE_NOT_FOUND');
    return source;
  }

  private async activeCachedRecord(
    cacheKey: string,
  ): Promise<PreviewCacheRecord | undefined> {
    const record = await this.dependencies.cache.findByCacheKey(cacheKey);
    if (!record) return undefined;
    return isPreviewCacheExpired(record, this.now().getTime())
      ? undefined
      : record;
  }

  private async runSingleFlight<T>(
    key: string,
    signal: AbortSignal | undefined,
    operation: (sharedSignal: AbortSignal) => Promise<T> | T,
  ): Promise<SingleFlightOutcome<T>> {
    try {
      return await this.singleFlight.run(key, operation, { signal });
    } catch (error) {
      if (signal?.aborted) throw new PreviewError('ABORTED');
      throw error;
    }
  }

  private validateFrameInput(input: PreviewFrameInput): void {
    if (
      typeof input.sourceArtifactId !== 'string' ||
      !input.sourceArtifactId.trim()
    )
      throw new PreviewError('INVALID_PREVIEW_REQUEST', 'sourceArtifactId');
    if (!Number.isSafeInteger(input.positionMs) || input.positionMs < 0)
      throw new PreviewError('INVALID_PREVIEW_REQUEST', 'positionMs');
    if (input.direction !== 'previous' && input.direction !== 'next')
      throw new PreviewError('INVALID_PREVIEW_REQUEST', 'direction');
  }

  private validateThumbnailsInput(input: PreviewThumbnailsInput): void {
    if (
      typeof input.sourceArtifactId !== 'string' ||
      !input.sourceArtifactId.trim()
    )
      throw new PreviewError('INVALID_PREVIEW_REQUEST', 'sourceArtifactId');
    if (
      !Array.isArray(input.positionsMs) ||
      input.positionsMs.length === 0 ||
      input.positionsMs.length > MAX_THUMBNAIL_POSITIONS
    )
      throw new PreviewError('INVALID_PREVIEW_REQUEST', 'positionsMs');
    if (
      input.positionsMs.some(
        (position) => !Number.isSafeInteger(position) || position < 0,
      )
    )
      throw new PreviewError('INVALID_PREVIEW_REQUEST', 'positionsMs');
    if (
      !Number.isSafeInteger(input.width) ||
      input.width < MIN_THUMBNAIL_DIMENSION ||
      input.width > MAX_THUMBNAIL_DIMENSION
    )
      throw new PreviewError('INVALID_PREVIEW_REQUEST', 'width');
    if (
      !Number.isSafeInteger(input.height) ||
      input.height < MIN_THUMBNAIL_DIMENSION ||
      input.height > MAX_THUMBNAIL_DIMENSION
    )
      throw new PreviewError('INVALID_PREVIEW_REQUEST', 'height');
    if (input.width * input.height > MAX_THUMBNAIL_PIXELS)
      throw new PreviewError('INVALID_PREVIEW_REQUEST', 'size');
  }

  private isFrameIndexLimit(error: unknown): boolean {
    return (
      error instanceof FrameIndexError &&
      error.code === 'FRAME_INDEX_LIMIT_EXCEEDED'
    );
  }

  private rethrowMediaError(
    error: unknown,
    signal: AbortSignal | undefined,
    fallback: 'FRAME_EXTRACTION_FAILED',
  ): never {
    if (error instanceof PreviewError) throw error;
    if (signal?.aborted) throw new PreviewError('ABORTED');
    if (this.isFrameIndexLimit(error))
      throw new PreviewError('FRAME_INDEX_LIMIT_EXCEEDED');
    if (error instanceof FrameIndexError) throw new PreviewError(fallback);
    throw new PreviewError(fallback);
  }
}
