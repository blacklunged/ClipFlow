import { randomUUID } from 'node:crypto';
import {
  SOURCE_WINDOW_MAX_DURATION_MS,
  SOURCE_WINDOW_MIN_DURATION_MS,
  SOURCE_WINDOW_PROFILE,
  type SourceWindowMetadata,
  type SourceWindowProfile,
  type SourceWindowRequest,
  sourceWindowContentUrl,
} from '../../../contracts/preview.js';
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
  type SourceWindowMedia,
} from './preview-media.js';
import { SingleFlight, type SingleFlightOutcome } from './single-flight.js';

export interface SourceWindowServiceDependencies {
  readonly workAccess: PreviewWorkAccess;
  readonly sources: PreviewSourceCatalog;
  readonly cache: PreviewCacheRepository;
  readonly storage: PreviewBlobStorage;
  readonly media: SourceWindowMedia;
  readonly singleFlight?: SingleFlight;
  readonly newId?: () => string;
  readonly now?: () => Date;
  readonly cacheTtlMs?: number;
}

export interface CreateSourceWindowInput extends SourceWindowRequest {
  readonly workId: string;
  readonly actorId: string;
  readonly signal?: AbortSignal;
}

export class SourceWindowService {
  private readonly singleFlight: SingleFlight;
  private readonly newId: () => string;
  private readonly now: () => Date;
  private readonly cacheTtlMs: number;

  constructor(private readonly dependencies: SourceWindowServiceDependencies) {
    this.singleFlight = dependencies.singleFlight ?? new SingleFlight();
    this.newId = dependencies.newId ?? (() => `preview-${randomUUID()}`);
    this.now = dependencies.now ?? (() => new Date());
    this.cacheTtlMs = resolvePreviewCacheTtlMs(dependencies.cacheTtlMs);
  }

  async createWindow(
    input: CreateSourceWindowInput,
  ): Promise<SourceWindowMetadata> {
    const profile = this.validateRequest(input);
    await this.assertWork(input.workId, input.actorId);
    const source = await this.findSource(
      input.workId,
      input.actorId,
      input.sourceArtifactId,
    );
    const durationMs = source.durationMs;
    if (
      durationMs === null ||
      !Number.isSafeInteger(durationMs) ||
      durationMs <= 0
    )
      throw new PreviewError('SOURCE_DURATION_UNAVAILABLE');

    const actualStartMs = Math.max(0, input.startMs);
    const actualEndMs = Math.min(durationMs, input.endMs);
    if (actualEndMs <= actualStartMs)
      throw new PreviewError('WINDOW_OUT_OF_RANGE', 'endMs', { durationMs });
    const actualDurationMs = actualEndMs - actualStartMs;
    if (actualStartMs === 0 && actualEndMs === durationMs)
      throw new PreviewError('WINDOW_LIMIT_EXCEEDED', 'endMs', {
        limitMs: SOURCE_WINDOW_MAX_DURATION_MS,
        durationMs,
        reason: 'full_source',
      });
    if (actualDurationMs < SOURCE_WINDOW_MIN_DURATION_MS)
      throw new PreviewError('WINDOW_TOO_SHORT', 'endMs', {
        minimumMs: SOURCE_WINDOW_MIN_DURATION_MS,
        durationMs: actualDurationMs,
      });
    if (actualDurationMs > SOURCE_WINDOW_MAX_DURATION_MS)
      throw new PreviewError('WINDOW_LIMIT_EXCEEDED', 'endMs', {
        limitMs: SOURCE_WINDOW_MAX_DURATION_MS,
        durationMs: actualDurationMs,
      });

    const requested = { startMs: input.startMs, endMs: input.endMs };
    const actual = { startMs: actualStartMs, endMs: actualEndMs };
    const cacheKey = buildPreviewCacheKey({
      sourceSha256: source.sha256,
      extractorVersion: this.dependencies.media.generatorVersion,
      kind: 'source_window',
      profile,
      params: actual,
    });
    const existing = await this.activeCachedRecord(cacheKey);
    if (existing)
      return this.toMetadata(
        input.workId,
        source.id,
        existing,
        requested,
        true,
      );

    const outcome = await this.runSingleFlight(
      `source-window:${cacheKey}`,
      input.signal,
      async (sharedSignal) => {
        const repeated = await this.activeCachedRecord(cacheKey);
        if (repeated) return { record: repeated, cached: true as const };
        let generated: Awaited<ReturnType<SourceWindowMedia['generate']>>;
        try {
          generated = await this.dependencies.media.generate({
            source,
            startMs: actualStartMs,
            endMs: actualEndMs,
            profile,
            signal: sharedSignal,
          });
        } catch (error) {
          this.rethrowGenerationError(error, sharedSignal);
        }
        if (
          generated.mediaType !== 'video/mp4' ||
          generated.width <= 0 ||
          generated.height <= 0
        ) {
          await generated.cleanup().catch(() => undefined);
          throw new PreviewError('PREVIEW_GENERATION_FAILED');
        }
        const id = this.newId();
        const storageKey = `source-window/${cacheKey}/${id}.mp4`;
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
          workId: input.workId,
          sourceArtifactId: source.id,
          sourceSha256: source.sha256,
          kind: 'source_window',
          cacheKey,
          storageKey: stored.storageKey ?? storageKey,
          mediaType: generated.mediaType,
          sizeBytes: stored.sizeBytes,
          offsetMs: actualStartMs,
          durationMs: actualDurationMs,
          width: generated.width,
          height: generated.height,
          qualityProfile: profile,
          extractorVersion: this.dependencies.media.generatorVersion,
          videoBitrateKbps: generated.videoBitrateKbps,
          audioBitrateKbps: generated.audioBitrateKbps,
          hasAudio: generated.hasAudio,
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
    return this.toMetadata(
      input.workId,
      source.id,
      outcome.value.record,
      requested,
      outcome.value.cached || outcome.shared,
    );
  }

  async openWindowContent(
    workId: string,
    actorId: string,
    previewId: string,
  ): Promise<PreviewContentResource> {
    await this.assertWork(workId, actorId);
    const record = await this.dependencies.cache.findById(previewId);
    if (
      !record ||
      isPreviewCacheExpired(record, this.now().getTime()) ||
      record.kind !== 'source_window'
    )
      throw new PreviewError('PREVIEW_NOT_FOUND');
    const source = await this.dependencies.sources.findVideo(
      workId,
      record.sourceArtifactId,
      actorId,
    );
    if (!source || source.sha256 !== record.sourceSha256)
      throw new PreviewError('PREVIEW_NOT_FOUND');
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

  private validateRequest(input: CreateSourceWindowInput): SourceWindowProfile {
    if (
      typeof input.sourceArtifactId !== 'string' ||
      !input.sourceArtifactId.trim()
    )
      throw new PreviewError('INVALID_PREVIEW_REQUEST', 'sourceArtifactId');
    if (!Number.isSafeInteger(input.startMs))
      throw new PreviewError('INVALID_PREVIEW_REQUEST', 'startMs');
    if (!Number.isSafeInteger(input.endMs))
      throw new PreviewError('INVALID_PREVIEW_REQUEST', 'endMs');
    if (input.endMs <= input.startMs)
      throw new PreviewError('WINDOW_OUT_OF_RANGE', 'endMs');
    if (input.profile !== undefined && input.profile !== SOURCE_WINDOW_PROFILE)
      throw new PreviewError('INVALID_PREVIEW_REQUEST', 'profile');
    return SOURCE_WINDOW_PROFILE;
  }

  private toMetadata(
    workId: string,
    sourceArtifactId: string,
    record: PreviewCacheRecord,
    requested: { startMs: number; endMs: number },
    cached: boolean,
  ): SourceWindowMetadata {
    if (
      record.kind !== 'source_window' ||
      record.offsetMs === null ||
      record.durationMs === null ||
      record.width === null ||
      record.height === null ||
      record.qualityProfile !== SOURCE_WINDOW_PROFILE ||
      record.hasAudio === null
    )
      throw new PreviewError('PREVIEW_STORAGE_ERROR', undefined, {
        reason: 'incomplete_window_metadata',
      });
    const actualStartMs = record.offsetMs;
    const actualEndMs = actualStartMs + record.durationMs;
    return {
      previewId: record.id,
      sourceArtifactId,
      requested,
      actual: { startMs: actualStartMs, endMs: actualEndMs },
      offsetMs: actualStartMs,
      durationMs: record.durationMs,
      sizeBytes: record.sizeBytes,
      mediaType: 'video/mp4',
      quality: {
        profile: SOURCE_WINDOW_PROFILE,
        width: record.width,
        height: record.height,
        videoBitrateKbps: record.videoBitrateKbps,
        audioBitrateKbps: record.audioBitrateKbps,
        hasAudio: record.hasAudio,
      },
      cached,
      contentUrl: sourceWindowContentUrl(workId, record.id),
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

  private rethrowGenerationError(error: unknown, signal?: AbortSignal): never {
    if (error instanceof PreviewError) throw error;
    if (signal?.aborted) throw new PreviewError('ABORTED');
    throw new PreviewError('PREVIEW_GENERATION_FAILED');
  }
}
