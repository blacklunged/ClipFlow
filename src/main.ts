import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import {
  BadGatewayException,
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Head,
  HttpCode,
  Inject,
  InternalServerErrorException,
  Module,
  NotFoundException,
  Optional,
  Param,
  Patch,
  PayloadTooLargeException,
  Post,
  PreconditionFailedException,
  Put,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import postgres, { type Sql } from 'postgres';
import {
  apiHost,
  apiPort,
  artifactStorageConfig,
  positiveInteger,
  remoteSourceConfig,
  sourceUrlKey,
  sourceUrlKeyId,
} from './config.js';
import {
  type PreviewDirection,
  SOURCE_WINDOW_PROFILE,
} from './contracts/preview.js';
import {
  parseCreateRemoteSourceRequest,
  parseReplaceRemoteSourceRequest,
  SourceRequestError,
} from './contracts/source.js';
import { sendArtifactBytes } from './infrastructure/http/artifact-bytes.js';
import { ClipLibraryController } from './infrastructure/http/clip-library-controller.js';
import {
  MediaCatalogController,
  MediaThumbnailController,
  WorkMediaLinkController,
} from './infrastructure/http/media-catalog-controller.js';
import { sendPreviewBytes } from './infrastructure/http/range-stream.js';
import { HttpsSourceUrlNormalizer } from './infrastructure/http/source-url.js';
import { WorkspacePresetController } from './infrastructure/http/workspace-preset-controller.js';
import { WorkspacePublishingController } from './infrastructure/http/workspace-publishing-controller.js';
import { AudioMixExecutor } from './infrastructure/media/audio-mix-executor.js';
import { ClipyyyAdapter } from './infrastructure/media/clipyyy-adapter.js';
import { ClipyyyAsrAdapter } from './infrastructure/media/clipyyy-asr-adapter.js';
import { FfmpegBannerFrameExtractor } from './infrastructure/media/ffmpeg-banner-frame.js';
import { FfmpegClipRenderer } from './infrastructure/media/ffmpeg-clip-renderer.js';
import { FfmpegDecoder } from './infrastructure/media/ffmpeg-decoder.js';
import {
  FfmpegExecutionError,
  FfmpegExecutor,
} from './infrastructure/media/ffmpeg-executor.js';
import { FfmpegExactFrameExtractor } from './infrastructure/media/ffmpeg-frame-extractor.js';
import { FfmpegSilenceDetector } from './infrastructure/media/ffmpeg-silence-detector.js';
import { FfmpegSourcePreview } from './infrastructure/media/ffmpeg-source-preview.js';
import { FfmpegSourceWindow } from './infrastructure/media/ffmpeg-source-window.js';
import { FfprobeMediaProbe } from './infrastructure/media/ffprobe-media-probe.js';
import { MediaChromaKeyDetector } from './infrastructure/media/media-chroma-key.js';
import { MediaThumbnailService } from './infrastructure/media/media-thumbnail.js';
import { PinnedCaptionFontVerifier } from './infrastructure/media/pinned-caption-font.js';
import { getDefaultMediaResourceManager } from './infrastructure/process/media-resources.js';
import {
  cleanupOrphanedTemporaryDirectories,
  markTemporaryPathActive,
} from './infrastructure/process/temporary-artifacts.js';
import type { ArtifactContentReader } from './infrastructure/storage/artifact-content-reader.js';
import {
  createArtifactStorageRuntime,
  s3ObjectStoreFromConfig,
} from './infrastructure/storage/artifact-storage-runtime.js';
import { ObjectPreviewBlobStore } from './infrastructure/storage/object-preview-blob-store.js';
import { S3ObjectClient } from './infrastructure/storage/s3-object-client.js';
import { SqlArtifactRegistry } from './infrastructure/storage/sql-artifact-registry.js';
import { SqlArtifactTagRepository } from './infrastructure/storage/sql-artifact-tag-repository.js';
import { SqlCaptionWords } from './infrastructure/storage/sql-caption-words.js';
import { SqlCatalogMediaRemoval } from './infrastructure/storage/sql-catalog-media-removal.js';
import { SqlHighlightRepository } from './infrastructure/storage/sql-highlight-repository.js';
import { SqlHighlightSourceCatalog } from './infrastructure/storage/sql-highlight-source-catalog.js';
import {
  FilePreviewBlobStore,
  SqlPreviewCache,
  SqlPreviewSourceCatalog,
} from './infrastructure/storage/sql-preview-cache.js';
import { SqlRenderBatchRepository } from './infrastructure/storage/sql-render-batch-repository.js';
import { SqlRenderPresetRepository } from './infrastructure/storage/sql-render-preset-repository.js';
import {
  AesGcmSourceCredentialCodec,
  SqlSourceRepository,
} from './infrastructure/storage/sql-source-repository.js';
import { SqlTranscriptCache } from './infrastructure/storage/sql-transcript-cache.js';
import { SqlUploadSessionRepository } from './infrastructure/storage/sql-upload-session-repository.js';
import { SqlWorkArtifactRepository } from './infrastructure/storage/sql-work-artifact-repository.js';
import { SqlWorkspacePublishing } from './infrastructure/storage/sql-workspace-publishing.js';
import { WorkspaceRunsController } from './infrastructure/workspace/controller.js';
import { WorkspaceRunsService } from './infrastructure/workspace/runs.js';
import { OperatorSession } from './modules/access/session.js';
import { verifyManualResult } from './modules/access/verify-result.js';
import { CatalogError } from './modules/catalog/errors.js';
import type { RenderBatchInput } from './modules/catalog/render-batch.js';
import type { RenderPreset } from './modules/catalog/render-preset.js';
import { parseTag } from './modules/catalog/tags.js';
import {
  CAPTION_FONT_OPTIONS,
  CaptionFontError,
} from './modules/clips/captions/caption-fonts.js';
import {
  BannerFrameNotFound,
  BannerFrameService,
} from './modules/clips/composition/banner-frame.js';
import { BannerSettingsError } from './modules/clips/composition/banner-settings.js';
import { InsertSettingsError } from './modules/clips/composition/insert-settings.js';
import {
  DirectClipError,
  DirectClipService,
} from './modules/clips/direct/direct-clip.js';
import { ClipLibrary } from './modules/clips/library/library.js';
import { ReviewMedia } from './modules/clips/library/review-media.js';
import { Mp4QualityChecker } from './modules/clips/quality/mp4-quality.js';
import {
  BannerCaptionOverlapError,
  InsertCaptionBoundaryError,
  WorkRenderError,
  WorkRenderService,
} from './modules/clips/render/work-render.js';
import { WorkRenderAudioMixer } from './modules/clips/render/work-render-audio.js';
import {
  type HighlightFrameContext,
  type HighlightFrameDirection,
  HighlightFrameError,
  type HighlightFrameExtractor,
  HighlightFrameService,
} from './modules/highlights/frames.js';
import type { HighlightSourceInfo } from './modules/highlights/repository.js';
import {
  type CreateHighlightInput,
  HighlightRevisionConflict,
  HighlightService,
  HighlightServiceError,
  type UpdateHighlightInput,
} from './modules/highlights/service.js';
import { BackgroundCopyService } from './modules/pipeline/background-copy.js';
import {
  BackgroundEpisodeSelectionService,
  EpisodeSelectionError,
  EpisodeSelectionInputs,
} from './modules/pipeline/background-episode-selection.js';
import { BackgroundRenderService } from './modules/pipeline/background-render.js';
import { WorkExchange } from './modules/pipeline/exchange.js';
import {
  PipelineRunConflict,
  PipelineRunService,
} from './modules/pipeline/run.js';
import { PipelineStepStateService } from './modules/pipeline/step-state.js';
import {
  type ManualResult,
  RevisionConflict,
  WorkRepository,
} from './modules/pipeline/work.js';
import {
  type AcceptedObject,
  ObjectError,
} from './modules/sources/accepted-object.js';
import { GenericHttpsDirectAdapter } from './modules/sources/adapters/generic-https-direct.js';
import {
  UnknownServiceAdapter,
  UnsupportedPageAdapter,
} from './modules/sources/adapters/unsupported-page.js';
import {
  ChunkedUploadService,
  UploadError,
  type UploadRole,
} from './modules/sources/chunked-upload.js';
import {
  ClipEngineError,
  type ClipEngineOptions,
  ClipProductionError,
  ClipProductionService,
} from './modules/sources/clip-production.js';
import { MaterializedWorkArtifactRepository } from './modules/sources/materialized-work-artifacts.js';
import { MediaCatalogService } from './modules/sources/media-catalog.js';
import {
  type AcceptedMedia,
  MediaIntake,
  MediaIntakeError,
} from './modules/sources/media-intake.js';
import {
  MediaValidationError,
  RoleMediaValidator,
} from './modules/sources/media-validator.js';
import { PreviewError } from './modules/sources/previews/preview-error.js';
import { SourcePreviewService } from './modules/sources/previews/source-preview-service.js';
import { SourceWindowService } from './modules/sources/previews/source-window-service.js';
import {
  RemoteSourceError,
  RemoteSourceService,
  SourceAdapterRegistry,
  SourceRevisionConflict,
} from './modules/sources/remote-source.js';
import {
  S3ImportError,
  type S3ImportResult,
  S3MediaImporter,
  S3SourceError,
} from './modules/sources/s3-import.js';
import { StageError } from './modules/sources/stage-object.js';
import type {
  MediaRole,
  WorkArtifact,
} from './modules/sources/work-artifacts.js';
import { BackgroundRecognitionService } from './modules/transcription/background-recognition.js';
import { TranscriptionError } from './modules/transcription/errors.js';
import {
  parseRecognitionExecuteBody,
  parseRecognitionScopeQuery,
  RecognitionScopeError,
  RecognitionScopeService,
} from './modules/transcription/recognition-scope.js';
import { RecognitionError } from './modules/transcription/recognition-types.js';
import { TranscriptionService } from './modules/transcription/service.js';

function mapDomainError(error: unknown): never {
  if (error instanceof CaptionFontError) {
    const payload = { message: error.code, code: error.code };
    if (error.code === 'CAPTION_FONT_UNKNOWN')
      throw new BadRequestException(payload);
    throw new ServiceUnavailableException(payload);
  }
  if (error instanceof InsertSettingsError)
    throw new UnprocessableEntityException({
      message: error.code,
      code: error.code,
      field: error.field,
    });
  if (error instanceof BannerSettingsError)
    throw new BadRequestException({
      message: error.code,
      code: error.code,
      field: error.field,
    });
  if (error instanceof BannerFrameNotFound)
    throw new NotFoundException(error.message);
  if (
    error instanceof BannerCaptionOverlapError ||
    error instanceof InsertCaptionBoundaryError
  )
    throw new UnprocessableEntityException({
      message: error.code,
      code: error.code,
      conflict: error.conflict,
    });
  if (error instanceof PreviewError) {
    const payload: Record<string, unknown> = {
      message: error.code,
      code: error.code,
      ...(error.field ? { field: error.field } : {}),
    };
    for (const name of [
      'limitMs',
      'minimumMs',
      'durationMs',
      'kind',
    ] as const) {
      const value = error.details[name];
      if (value !== undefined) payload[name] = value;
    }
    if (
      error.code === 'WORK_NOT_FOUND' ||
      error.code === 'SOURCE_NOT_FOUND' ||
      error.code === 'PREVIEW_NOT_FOUND'
    )
      throw new NotFoundException(payload);
    if (error.code === 'FRAME_INDEX_LIMIT_EXCEEDED')
      throw new PayloadTooLargeException(payload);
    if (
      error.code === 'FRAME_NOT_FOUND' ||
      error.code === 'WINDOW_OUT_OF_RANGE' ||
      error.code === 'WINDOW_TOO_SHORT' ||
      error.code === 'WINDOW_LIMIT_EXCEEDED' ||
      error.code === 'SOURCE_DURATION_UNAVAILABLE'
    )
      throw new UnprocessableEntityException(payload);
    if (error.code === 'INVALID_PREVIEW_REQUEST' || error.code === 'ABORTED')
      throw new BadRequestException(payload);
    throw new InternalServerErrorException(payload);
  }
  if (error instanceof SourceRequestError)
    throw new BadRequestException({
      message: error.code,
      code: error.code,
      field: error.field,
    });
  if (error instanceof RemoteSourceError) {
    const payload = { message: error.code, code: error.code };
    if (error.code === 'SOURCE_NOT_FOUND') throw new NotFoundException(payload);
    if (error.code === 'SOURCE_IDEMPOTENCY_CONFLICT')
      throw new ConflictException(payload);
    if (error.code === 'SOURCE_NOT_CONFIGURED')
      throw new ServiceUnavailableException(payload);
    if (error.code === 'SOURCE_LIMIT_EXCEEDED')
      throw new PayloadTooLargeException(payload);
    throw new BadRequestException(payload);
  }
  if (error instanceof SourceRevisionConflict)
    throw new PreconditionFailedException({
      message: error.code,
      code: error.code,
      currentRevision: error.currentRevision,
      current: error.current,
    });
  if (error instanceof PipelineRunConflict)
    throw new ConflictException(error.message);
  if (error instanceof HighlightRevisionConflict)
    throw new ConflictException({
      message: error.code,
      code: error.code,
      currentRevision: error.currentRevision,
      current: error.current,
    });
  if (error instanceof HighlightServiceError) {
    const payload = {
      message: error.code,
      code: error.code,
      ...(error.field ? { field: error.field } : {}),
    };
    if (
      error.code === 'WORK_NOT_FOUND' ||
      error.code === 'HIGHLIGHT_NOT_FOUND' ||
      error.code === 'SOURCE_NOT_FOUND' ||
      error.code === 'NO_HIGHLIGHTS'
    )
      throw new NotFoundException(payload);
    if (error.code === 'HIGHLIGHT_EXCEEDS_SOURCE_DURATION')
      throw new UnprocessableEntityException(payload);
    throw new BadRequestException(payload);
  }
  if (error instanceof HighlightFrameError) {
    const payload = {
      message: error.code,
      code: error.code,
      ...(error.field ? { field: error.field } : {}),
    };
    if (error.code === 'WORK_NOT_FOUND' || error.code === 'SOURCE_NOT_FOUND')
      throw new NotFoundException(payload);
    if (
      error.code === 'FRAME_NOT_FOUND' ||
      error.code === 'INVALID_FRAME_REQUEST'
    )
      throw new UnprocessableEntityException(payload);
    throw new BadGatewayException(payload);
  }
  if (error instanceof TranscriptionError) {
    const payload = {
      message: error.code,
      code: error.code,
      ...(error.field ? { field: error.field } : {}),
      ...(error.details ?? {}),
    };
    if (
      error.code === 'WORK_NOT_FOUND' ||
      error.code === 'SOURCE_NOT_FOUND' ||
      error.code === 'TRANSCRIPT_NOT_FOUND'
    )
      throw new NotFoundException(payload);
    if (error.code === 'TRANSCRIPT_REVISION_CONFLICT')
      throw new ConflictException(payload);
    if (
      [
        'UNTIMED_TEXT',
        'INVALID_TIME_RANGE',
        'EMPTY_TRANSCRIPT',
        'CAPTION_TOO_WIDE',
        'CAPTIONS_EMPTY_IN_RANGE',
      ].includes(error.code)
    )
      throw new UnprocessableEntityException(payload);
    throw new BadRequestException(payload);
  }
  if (error instanceof RecognitionScopeError) {
    const payload = {
      message: error.code,
      code: error.code,
      ...(error.field ? { field: error.field } : {}),
      ...(error.detail ? { detail: error.detail } : {}),
    };
    if (error.code === 'WORK_NOT_FOUND' || error.code === 'SOURCE_NOT_FOUND')
      throw new NotFoundException(payload);
    if (
      error.code === 'INVALID_RANGE' ||
      error.code === 'SOURCE_DURATION_UNAVAILABLE' ||
      error.code === 'AUDIO_TRACK_NOT_FOUND'
    )
      throw new UnprocessableEntityException(payload);
    throw new BadRequestException(payload);
  }
  if (error instanceof RecognitionError) {
    const payload = {
      message: error.code,
      code: error.code,
      ...(error.field ? { field: error.field } : {}),
    };
    if (error.code === 'RECOGNITION_OPERATION_NOT_FOUND')
      throw new NotFoundException(payload);
    if (
      error.code === 'RECOGNITION_IDEMPOTENCY_CONFLICT' ||
      error.code === 'RECOGNITION_OPERATION_NOT_RECONCILABLE'
    )
      throw new ConflictException(payload);
    if (error.code === 'RECOGNITION_PROVIDER_NOT_CONFIGURED')
      throw new ServiceUnavailableException(payload);
    if (
      error.code === 'RECOGNITION_COST_MISMATCH' ||
      error.code === 'RECOGNITION_ADAPTER_RESPONSE_INVALID'
    )
      throw new BadGatewayException(payload);
    throw new BadRequestException(payload);
  }
  if (error instanceof WorkRenderError) {
    const payload = {
      message: error.code,
      code: error.code,
      quality: error.quality,
    };
    if (error.code === 'NOT_FOUND') throw new NotFoundException(payload);
    if (error.code === 'IDEMPOTENCY_CONFLICT')
      throw new ConflictException(payload);
    if (error.code === 'RENDER_BUSY')
      throw new ServiceUnavailableException(payload);
    if (error.code === 'QUALITY_CHECK_FAILED')
      throw new UnprocessableEntityException(payload);
    if (error.code === 'INVALID_FRAMING')
      throw new UnprocessableEntityException(payload);
    if (error.code === 'RENDER_FAILED') throw new BadGatewayException(payload);
    throw new BadRequestException(payload);
  }
  if (error instanceof FfmpegExecutionError)
    throw new BadGatewayException('FFmpeg failed');
  if (error instanceof UploadError) {
    const payload = {
      message: error.message,
      code: error.code,
      ...error.details,
    };
    if (error.code === 'NOT_FOUND') throw new NotFoundException(payload);
    if (error.code === 'LIMIT_EXCEEDED')
      throw new PayloadTooLargeException(payload);
    if (error.code === 'CONFLICT' || error.code === 'ALREADY_COMPLETED')
      throw new ConflictException(payload);
    throw new BadRequestException(payload);
  }
  if (error instanceof MediaIntakeError) {
    if (error.code === 'IDEMPOTENCY_CONFLICT')
      throw new ConflictException(error.code);
    throw new BadRequestException(error.code);
  }
  if (error instanceof MediaValidationError) {
    throw new BadRequestException({ message: error.code, code: error.code });
  }
  if (error instanceof StageError) {
    if (error.code === 'CHECKSUM_MISMATCH')
      throw new ConflictException(error.code);
    throw new BadRequestException(error.code);
  }
  if (error instanceof ObjectError) {
    if (error.code === 'CONFLICT') throw new ConflictException(error.code);
    throw new NotFoundException(error.code);
  }
  if (error instanceof S3ImportError) {
    if (error.code === 'NOT_FOUND') throw new NotFoundException(error.code);
    if (error.code === 'LIMIT_EXCEEDED')
      throw new PayloadTooLargeException(error.code);
    if (error.code === 'VERSION_MISMATCH')
      throw new ConflictException(error.code);
    throw new BadRequestException(error.code);
  }
  if (error instanceof S3SourceError) {
    if (error.code === 'NOT_FOUND') throw new NotFoundException(error.code);
    if (error.code === 'ABORTED') throw new ConflictException(error.code);
    throw new BadGatewayException('S3 source unavailable');
  }
  if (error instanceof ClipProductionError) {
    if (error.code === 'NOT_FOUND') throw new NotFoundException(error.code);
    if (error.code === 'IDEMPOTENCY_CONFLICT')
      throw new ConflictException({
        message: error.code,
        code: error.code,
      });
    if (error.code === 'QUALITY_CHECK_FAILED')
      throw new UnprocessableEntityException({
        message: error.code,
        code: error.code,
        quality: error.quality,
      });
    if (error.code === 'CLIP_ENGINE_FAILED')
      throw new BadGatewayException('clipyyy failed to produce a clip');
    throw new BadRequestException(error.code);
  }
  if (error instanceof CatalogError) {
    const payload = {
      code: error.code,
      ...(error.field ? { field: error.field } : {}),
    };
    if (error.code === 'CATALOG_IDEMPOTENCY_CONFLICT')
      throw new ConflictException(payload);
    throw new UnprocessableEntityException(payload);
  }
  if (error instanceof DirectClipError) {
    const payload =
      error.findings.length > 0
        ? {
            code: error.code,
            findings: error.findings,
            ...(error.alternatives.length > 0
              ? { alternatives: error.alternatives }
              : {}),
          }
        : { code: error.code };
    if (error.code === 'NOT_FOUND') throw new NotFoundException(payload);
    if (error.code === 'REGISTRATION_CONFLICT')
      throw new ConflictException(payload);
    throw new UnprocessableEntityException(payload);
  }
  if (error instanceof ClipEngineError) {
    if (error.code === 'FORBIDDEN_MODEL')
      throw new BadRequestException(error.code);
    if (error.code === 'NOT_INSTALLED')
      throw new ServiceUnavailableException('clipyyy is not installed');
    if (error.code === 'TIMEOUT')
      throw new BadGatewayException('clipyyy timed out');
    if (error.code === 'CANCELLED')
      throw new ConflictException('clipyyy was cancelled');
    throw new BadGatewayException(`clipyyy failed: ${error.code}`);
  }
  throw error;
}

function singleHeader(
  request: IncomingMessage,
  name: 'if-match' | 'idempotency-key',
): string | undefined {
  const value = request.headers[name];
  if (!Array.isArray(value)) return value;
  if (value.length !== 1)
    throw new SourceRequestError('INVALID_SOURCE_REQUEST', name);
  return value[0];
}

function prefersRespondAsync(request: IncomingMessage): boolean {
  const prefer = request.headers.prefer;
  const values = Array.isArray(prefer) ? prefer : [prefer ?? ''];
  return values
    .flatMap((value) => value.split(','))
    .some((value) => value.trim().toLowerCase() === 'respond-async');
}

function artifactView(artifact: AcceptedObject) {
  return {
    id: artifact.id,
    sha256: artifact.sha256,
    sizeBytes: artifact.sizeBytes,
    kind: artifact.kind ?? null,
    mediaType: artifact.mediaType ?? null,
  };
}

function linkView(link: WorkArtifact) {
  return {
    id: link.id,
    workId: link.workId,
    artifactId: link.artifactId,
    role: link.role,
    origin: link.origin,
    originRef: link.originRef,
    filename: link.filename,
    actorId: link.actorId,
    metadata: link.metadata,
    createdAt: link.createdAt,
  };
}

function mediaView(media: AcceptedMedia) {
  return {
    artifact: artifactView(media.artifact),
    link: linkView(media.link),
    reused: media.reused,
    metadata: media.metadata,
  };
}

function safeDownloadName(filename: string): string {
  const fallback = filename.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
  return fallback || 'artifact.bin';
}

function contentDisposition(
  kind: 'inline' | 'attachment',
  filename: string,
): string {
  const encoded = encodeURIComponent(filename).replace(
    /['()]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${kind}; filename="${safeDownloadName(filename)}"; filename*=UTF-8''${encoded}`;
}

function optionalQueryInteger(
  value: unknown,
  field: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d+$/.test(value))
    throw new BadRequestException(`${field} must be a non-negative integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed))
    throw new BadRequestException(`${field} must be a safe integer`);
  return parsed;
}

function parseBooleanEnv(
  value: string | undefined,
  label: string,
  fallback: boolean,
): boolean {
  if (value === undefined) return fallback;
  if (value.trim().toLowerCase() === 'true') return true;
  if (value.trim().toLowerCase() === 'false') return false;
  throw new Error(`${label} must be true or false`);
}

class PreviewBackedHighlightFrameExtractor implements HighlightFrameExtractor {
  constructor(
    private readonly previews: SourcePreviewService,
    private readonly fallback: HighlightFrameExtractor,
  ) {}

  async extract(
    source: HighlightSourceInfo,
    positionMs: number,
    direction: HighlightFrameDirection,
    signal?: AbortSignal,
    context?: HighlightFrameContext,
  ) {
    if (!context)
      return this.fallback.extract(source, positionMs, direction, signal);
    try {
      const frame = await this.previews.frame({
        workId: context.workId,
        actorId: context.actorId,
        sourceArtifactId: source.id,
        positionMs,
        direction,
        signal,
      });
      return {
        sourceArtifactId: frame.sourceArtifactId,
        timestampMs: frame.timestampMs,
        frameIndex: frame.frameIndex,
        totalFrames: frame.totalFrames,
        mediaType: 'image/jpeg' as const,
        bytes: frame.bytes,
        cached: frame.cached,
      };
    } catch (error) {
      if (error instanceof PreviewError) {
        if (error.code === 'SOURCE_NOT_FOUND')
          return this.fallback.extract(source, positionMs, direction, signal);
        if (error.code === 'WORK_NOT_FOUND')
          throw new HighlightFrameError('WORK_NOT_FOUND');
        if (error.code === 'INVALID_PREVIEW_REQUEST')
          throw new HighlightFrameError('INVALID_FRAME_REQUEST', error.field);
        if (error.code === 'FRAME_NOT_FOUND')
          throw new HighlightFrameError('FRAME_NOT_FOUND', error.field);
      }
      throw new HighlightFrameError('FRAME_EXTRACTION_FAILED');
    }
  }
}

function previewQueryString(
  query: Record<string, unknown>,
  field: string,
): string {
  const value = query[field];
  if (typeof value !== 'string' || value.length === 0)
    throw new PreviewError('INVALID_PREVIEW_REQUEST', field);
  return value;
}

function parsePreviewFrameQuery(query: Record<string, unknown>): {
  sourceArtifactId: string;
  positionMs: number;
  direction: PreviewDirection;
} {
  const sourceArtifactId = previewQueryString(query, 'sourceArtifactId');
  if (!sourceArtifactId.trim())
    throw new PreviewError('INVALID_PREVIEW_REQUEST', 'sourceArtifactId');
  const positionText = previewQueryString(query, 'positionMs');
  if (!/^\d+$/.test(positionText))
    throw new PreviewError('INVALID_PREVIEW_REQUEST', 'positionMs');
  const positionMs = Number(positionText);
  if (!Number.isSafeInteger(positionMs))
    throw new PreviewError('INVALID_PREVIEW_REQUEST', 'positionMs');
  const direction = previewQueryString(query, 'direction');
  if (direction !== 'previous' && direction !== 'next')
    throw new PreviewError('INVALID_PREVIEW_REQUEST', 'direction');
  return { sourceArtifactId, positionMs, direction };
}

function objectBody(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new PreviewError('INVALID_PREVIEW_REQUEST');
  return value as Record<string, unknown>;
}

function bodySourceArtifactId(body: Record<string, unknown>): string {
  const value = body.sourceArtifactId;
  if (typeof value !== 'string' || !value.trim())
    throw new PreviewError('INVALID_PREVIEW_REQUEST', 'sourceArtifactId');
  return value;
}

function thumbnailProfileDimensions(profile: string): {
  width: number;
  height: number;
} | null {
  if (profile === 'source-thumbnail-320') return { width: 320, height: 180 };
  const match = /^source-thumbnail-(\d+)(?:x(\d+))?$/.exec(profile);
  if (!match) return null;
  const width = Number(match[1]);
  const height = match[2] ? Number(match[2]) : Math.round((width * 9) / 16);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height))
    return null;
  return { width, height };
}

function parsePreviewThumbnailsBody(body: Record<string, unknown>): {
  sourceArtifactId: string;
  positionsMs: number[];
  width: number;
  height: number;
} {
  const sourceArtifactId = bodySourceArtifactId(body);
  if (!Array.isArray(body.positionsMs))
    throw new PreviewError('INVALID_PREVIEW_REQUEST', 'positionsMs');
  const positionsMs = body.positionsMs;
  if (
    positionsMs.some(
      (position) => !Number.isSafeInteger(position) || position < 0,
    )
  )
    throw new PreviewError('INVALID_PREVIEW_REQUEST', 'positionsMs');
  let width = body.width;
  let height = body.height;
  const profile = body.profile;
  if (profile !== undefined) {
    if (typeof profile !== 'string' || !profile.trim())
      throw new PreviewError('INVALID_PREVIEW_REQUEST', 'profile');
    if (width === undefined && height === undefined) {
      const dimensions = thumbnailProfileDimensions(profile);
      if (!dimensions)
        throw new PreviewError('INVALID_PREVIEW_REQUEST', 'profile');
      width = dimensions.width;
      height = dimensions.height;
    }
  }
  if (!Number.isSafeInteger(width))
    throw new PreviewError('INVALID_PREVIEW_REQUEST', 'width');
  if (!Number.isSafeInteger(height))
    throw new PreviewError('INVALID_PREVIEW_REQUEST', 'height');
  return {
    sourceArtifactId,
    positionsMs: positionsMs as number[],
    width: width as number,
    height: height as number,
  };
}

function parseSourceWindowBody(body: Record<string, unknown>): {
  sourceArtifactId: string;
  startMs: number;
  endMs: number;
  profile?: typeof SOURCE_WINDOW_PROFILE;
} {
  const sourceArtifactId = bodySourceArtifactId(body);
  if (!Number.isSafeInteger(body.startMs))
    throw new PreviewError('INVALID_PREVIEW_REQUEST', 'startMs');
  if (!Number.isSafeInteger(body.endMs))
    throw new PreviewError('INVALID_PREVIEW_REQUEST', 'endMs');
  if (body.profile !== undefined && body.profile !== SOURCE_WINDOW_PROFILE)
    throw new PreviewError('INVALID_PREVIEW_REQUEST', 'profile');
  return {
    sourceArtifactId,
    startMs: body.startMs as number,
    endMs: body.endMs as number,
    ...(body.profile === undefined ? {} : { profile: SOURCE_WINDOW_PROFILE }),
  };
}

function sendFrame(
  response: ServerResponse,
  frame: {
    readonly bytes: Buffer;
    readonly mediaType: string;
    readonly timestampMs: number;
    readonly frameIndex: number;
    readonly totalFrames: number;
    readonly cached: boolean;
  },
  cacheControl: string,
): void {
  response.setHeader('Content-Type', frame.mediaType);
  response.setHeader('Content-Length', frame.bytes.byteLength);
  response.setHeader('Cache-Control', cacheControl);
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader(
    'X-ClipFlow-Frame-Timestamp-Ms',
    String(frame.timestampMs),
  );
  response.setHeader('X-ClipFlow-Frame-Index', String(frame.frameIndex));
  response.setHeader('X-ClipFlow-Frame-Total', String(frame.totalFrames));
  response.setHeader(
    'X-ClipFlow-Frame-Cached',
    frame.cached ? 'true' : 'false',
  );
  response.end(frame.bytes);
}

@Controller('health')
class HealthController {
  constructor(
    @Inject('DATABASE') private readonly database: Sql,
    @Optional()
    @Inject('MATERIALIZATION_METRICS')
    private readonly materializationMetrics?: () => unknown,
  ) {}

  @Get('live') live(): { status: string; role: string } {
    return { status: 'ok', role: 'api' };
  }

  @Get() async health(): Promise<{
    status: string;
    role: string;
    materializedCopies?: unknown;
  }> {
    try {
      await this.database`SELECT 1 FROM works LIMIT 1`;
      const materializedCopies = this.materializationMetrics?.();
      return {
        status: 'ok',
        role: 'api',
        ...(materializedCopies ? { materializedCopies } : {}),
      };
    } catch {
      throw new ServiceUnavailableException({
        status: 'unavailable',
        role: 'api',
      });
    }
  }
}

@Controller('api/v1/session')
class SessionController {
  constructor(@Inject('SESSION') private readonly session: OperatorSession) {}
  @Post() login(
    @Body() body: { token?: unknown },
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    if (typeof body?.token !== 'string')
      throw new BadRequestException('token required');
    return this.session.login(body.token, response);
  }
  @Get() current(@Req() request: IncomingMessage) {
    return this.session.require(request);
  }
}

@Controller('api/v1/caption-fonts')
class CaptionFontsController {
  constructor(@Inject('SESSION') private readonly session: OperatorSession) {}

  @Get()
  list(@Req() request: IncomingMessage) {
    this.session.require(request);
    return CAPTION_FONT_OPTIONS;
  }
}

@Controller('api/v1/works')
class WorksController {
  constructor(
    @Inject('SESSION') private readonly session: OperatorSession,
    @Inject('WORKS') private readonly works: WorkRepository,
    @Inject('EXCHANGE') private readonly exchange: WorkExchange,
    @Inject('ARTIFACTS') private readonly artifacts: SqlArtifactRegistry,
    @Inject('LINKS') private readonly links: SqlWorkArtifactRepository,
    @Inject('UPLOADS') private readonly uploads: ChunkedUploadService,
    @Inject('CLIPS') private readonly clips: ClipProductionService,
    @Inject('DIRECT_CLIPS') private readonly directClips: DirectClipService,
    @Inject('RENDERS') private readonly renders: WorkRenderService,
    @Inject('BANNER_FRAMES') private readonly bannerFrames: BannerFrameService,
    @Inject('COPY') private readonly copy: BackgroundCopyService,
    @Inject('EPISODE_SELECTIONS')
    private readonly episodeSelections: BackgroundEpisodeSelectionService,
    @Inject('BACKGROUND_RENDERS')
    private readonly backgroundRenders: BackgroundRenderService,
    @Inject('REMOTE_SOURCES')
    private readonly remoteSources: RemoteSourceService,
    @Inject('HIGHLIGHTS') private readonly highlights: HighlightService,
    @Inject('HIGHLIGHT_FRAMES')
    private readonly highlightFrames: HighlightFrameService,
    @Inject('TRANSCRIPTS')
    private readonly transcripts: TranscriptionService,
    @Inject('RECOGNITION_SCOPE')
    private readonly recognitionScope: RecognitionScopeService,
    @Optional()
    @Inject('S3_IMPORTER')
    private readonly s3: S3MediaImporter | null,
  ) {}
  @Post() async create(
    @Req() request: IncomingMessage,
    @Body() body: { title?: unknown },
  ) {
    const { actorId } = this.session.require(request, true);
    if (typeof body?.title !== 'string' || !body.title.trim())
      throw new BadRequestException('title required');
    return this.works.create(
      `work-${randomUUID()}`,
      body.title.trim(),
      actorId,
    );
  }
  @Get(':id') async get(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
  ) {
    const { actorId } = this.session.require(request);
    const work = await this.works.get(id, actorId);
    if (!work) throw new NotFoundException();
    return work;
  }

  @Post(':id/sources')
  async createSource(
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    const rawIdempotencyKey = request.headers['idempotency-key'];
    const idempotencyHeader = Array.isArray(rawIdempotencyKey)
      ? rawIdempotencyKey[0]
      : rawIdempotencyKey;
    try {
      const parsed = parseCreateRemoteSourceRequest(body, idempotencyHeader);
      const result = await this.remoteSources.create(id, actorId, parsed);
      response.statusCode = result.statusCode;
      if (result.source.statusUrl)
        response.setHeader('Location', result.source.statusUrl);
      return result.source;
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Post(':id/sources/:sourceId/url')
  async replaceSourceUrl(
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
    @Param('id') id: string,
    @Param('sourceId') sourceId: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      const parsed = parseReplaceRemoteSourceRequest(
        body,
        singleHeader(request, 'idempotency-key'),
        singleHeader(request, 'if-match'),
      );
      const result = await this.remoteSources.replace(
        id,
        sourceId,
        actorId,
        parsed,
      );
      response.statusCode = result.statusCode;
      if (result.source.statusUrl)
        response.setHeader('Location', result.source.statusUrl);
      return result.source;
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Get(':id/sources')
  async listSources(@Req() request: IncomingMessage, @Param('id') id: string) {
    const { actorId } = this.session.require(request);
    try {
      return await this.remoteSources.list(id, actorId);
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Get(':id/sources/:sourceId')
  async getSource(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Param('sourceId') sourceId: string,
  ) {
    const { actorId } = this.session.require(request);
    try {
      return await this.remoteSources.get(id, sourceId, actorId);
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Get(':id/highlights')
  async listHighlights(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
  ) {
    const { actorId } = this.session.require(request);
    try {
      return await this.highlights.list(id, actorId);
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Post(':id/highlights')
  async createHighlight(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body() body: Partial<CreateHighlightInput>,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      return await this.highlights.create(
        id,
        actorId,
        body as CreateHighlightInput,
      );
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Patch(':id/highlights/:highlightId')
  async updateHighlight(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Param('highlightId') highlightId: string,
    @Body() body: Partial<UpdateHighlightInput> & {
      expectedRevision?: unknown;
    },
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      return await this.highlights.update(
        id,
        highlightId,
        actorId,
        body.expectedRevision as number,
        body as UpdateHighlightInput,
      );
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Get(':id/highlights/export')
  async exportHighlights(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
  ) {
    const { actorId } = this.session.require(request);
    try {
      return await this.highlights.exportCollection(id, actorId);
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Post(':id/highlights/import')
  async importHighlights(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    const envelope =
      body !== null && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;
    const value = envelope?.highlights ?? body;
    const sourceArtifactId =
      envelope && 'sourceArtifactId' in envelope
        ? (envelope.sourceArtifactId as string | null)
        : undefined;
    try {
      return await this.highlights.importCollection(id, actorId, value, {
        ...(sourceArtifactId === undefined ? {} : { sourceArtifactId }),
      });
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Get(':id/recognition/plan')
  async planRecognition(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
  ) {
    const { actorId } = this.session.require(request);
    try {
      const selection = parseRecognitionScopeQuery(query);
      return await this.recognitionScope.plan({
        ...selection,
        workId: id,
        actorId,
      });
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Post(':id/recognition/execute')
  @HttpCode(202)
  async executeRecognition(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      const idempotencyKey = singleHeader(request, 'idempotency-key')?.trim();
      if (!idempotencyKey)
        throw new RecognitionError(
          'INVALID_RECOGNITION_REQUEST',
          'idempotencyKey',
        );
      const parsed = parseRecognitionExecuteBody(body);
      return await this.recognitionScope.execute({
        ...parsed.selection,
        workId: id,
        actorId,
        idempotencyKey,
      });
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Get(':id/recognition/operations/:operationId')
  async getRecognitionOperation(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Param('operationId') operationId: string,
  ) {
    const { actorId } = this.session.require(request);
    try {
      return await this.recognitionScope.getOperation(id, actorId, operationId);
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Post(':id/recognition/operations/:operationId/cancel')
  @HttpCode(200)
  async cancelRecognitionOperation(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Param('operationId') operationId: string,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      return await this.recognitionScope.cancel(id, actorId, operationId);
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Get(':id/transcripts')
  async listTranscripts(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
  ) {
    const { actorId } = this.session.require(request);
    try {
      return await this.transcripts.list(id, actorId);
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Post(':id/transcripts/import')
  async importTranscript(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      return await this.transcripts.import(id, actorId, body);
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Patch(':id/transcripts/:transcriptId')
  async updateTranscript(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Param('transcriptId') transcriptId: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      return await this.transcripts.update(id, actorId, transcriptId, body);
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Get(':id/transcripts/:transcriptId/export')
  async exportTranscript(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param('id') id: string,
    @Param('transcriptId') transcriptId: string,
    @Query() query: Record<string, unknown>,
  ): Promise<void> {
    const { actorId } = this.session.require(request);
    const format = typeof query.format === 'string' ? query.format : 'srt';
    const revision = optionalQueryInteger(query.revision, 'revision');
    const startMs = optionalQueryInteger(query.startMs, 'startMs');
    const endMs = optionalQueryInteger(query.endMs, 'endMs');
    try {
      const exported = await this.transcripts.export(
        id,
        actorId,
        transcriptId,
        format,
        { revision, startMs, endMs },
      );
      response.setHeader(
        'Content-Type',
        exported.format === 'ass'
          ? 'text/x-ssa; charset=utf-8'
          : 'application/x-subrip; charset=utf-8',
      );
      response.setHeader(
        'Content-Disposition',
        contentDisposition(
          'attachment',
          `transcript-${transcriptId}-r${exported.revision}.${exported.format}`,
        ),
      );
      response.end(exported.content);
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Get(':id/transcripts/:transcriptId')
  async getTranscript(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Param('transcriptId') transcriptId: string,
    @Query('revision') revisionText?: string,
  ) {
    const { actorId } = this.session.require(request);
    let revision: number | undefined;
    if (revisionText !== undefined) {
      if (!/^\d+$/.test(revisionText))
        throw new BadRequestException('revision must be a positive integer');
      revision = Number(revisionText);
      if (!Number.isSafeInteger(revision) || revision < 1)
        throw new BadRequestException('revision must be a positive integer');
    }
    try {
      return await this.transcripts.get(id, actorId, transcriptId, revision);
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Get(':id/highlights/frames')
  async highlightFrame(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
  ): Promise<void> {
    const { actorId } = this.session.require(request);
    const positionText = query.positionMs;
    const positionMs =
      typeof positionText === 'string' && /^\d+$/.test(positionText)
        ? Number(positionText)
        : Number.NaN;
    const abort = new AbortController();
    const onClose = () => {
      if (!response.writableEnded) abort.abort();
    };
    response.once('close', onClose);
    try {
      const frame = await this.highlightFrames.frame(
        id,
        actorId,
        query.sourceArtifactId as string,
        positionMs,
        query.direction as HighlightFrameDirection,
        abort.signal,
      );
      sendFrame(response, frame, 'private, no-store');
    } catch (error) {
      mapDomainError(error);
    } finally {
      response.off('close', onClose);
    }
  }

  @Post(':id/imports') async import(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body() body: { expectedRevision?: unknown; result?: ManualResult },
  ) {
    const { actorId } = this.session.require(request, true);
    if (
      !Number.isSafeInteger(body?.expectedRevision) ||
      !body?.result ||
      typeof body.result !== 'object' ||
      body.result.actorId !== actorId ||
      (body.result.kind === 'highlight' &&
        body.result.payload?.workId !== id) ||
      (body.result.kind === 'pipelineStep' &&
        body.result.payload?.workId !== id)
    )
      throw new BadRequestException('invalid manual result');
    if (
      body.result.kind === 'pipelineStep' &&
      (body.result.validationStatus === 'accepted' ||
        body.result.payload?.status === 'accepted')
    )
      throw new BadRequestException(
        'pipeline step cannot be accepted without a verified result',
      );
    try {
      await verifyManualResult(body.result, this.artifacts);
      await this.works.addManualResult(
        id,
        actorId,
        body.expectedRevision as number,
        body.result,
      );
    } catch (error) {
      if (
        error instanceof RevisionConflict ||
        (error as { code?: string }).code === '23505'
      )
        throw new ConflictException('revision conflict');
      if (error instanceof Error && error.message === 'ARTIFACT_MISMATCH')
        throw new ConflictException('referenced artifact is unavailable');
      if (
        error instanceof Error &&
        (error.message.startsWith('INVALID_') ||
          error.message.startsWith('UNSUPPORTED_') ||
          error.message === 'ACTOR_MISMATCH')
      )
        throw new BadRequestException(error.message);
      throw error;
    }
    return this.works.get(id, actorId);
  }
  @Post(':id/exports') async export(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      return await this.exchange.export(id, actorId);
    } catch (error) {
      if (error instanceof Error && error.message === 'ARTIFACT_MISMATCH')
        throw new ConflictException('referenced artifact is unavailable');
      if (error instanceof Error && error.message === 'INVALID_MANIFEST')
        throw new NotFoundException();
      throw error;
    }
  }

  @Get(':id/artifacts')
  async listArtifacts(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
  ) {
    const { actorId } = this.session.require(request);
    if (!(await this.works.hasWork(id, actorId))) throw new NotFoundException();
    const links = await this.links.list(id, actorId);
    return links.map(({ artifact, link }) => ({
      artifact: artifactView(artifact),
      link: linkView(link),
    }));
  }

  @Post(':id/uploads')
  async createUpload(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body() body: { filename?: unknown; role?: unknown; sizeBytes?: unknown },
  ) {
    const { actorId } = this.session.require(request, true);
    if (
      !body ||
      typeof body.filename !== 'string' ||
      typeof body.role !== 'string' ||
      !Number.isSafeInteger(body.sizeBytes)
    )
      throw new BadRequestException(
        'filename, role and sizeBytes are required',
      );
    try {
      return await this.uploads.create({
        workId: id,
        actorId,
        filename: body.filename,
        role: body.role as UploadRole,
        sizeBytes: body.sizeBytes as number,
      });
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Get(':id/uploads/:sessionId')
  async getUpload(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Param('sessionId') sessionId: string,
  ) {
    const { actorId } = this.session.require(request);
    try {
      const view = await this.uploads.get(sessionId, actorId);
      if (view.workId !== id) throw new NotFoundException();
      return view;
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Put(':id/uploads/:sessionId/chunks/:index')
  async putUploadChunk(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Param('sessionId') sessionId: string,
    @Param('index') indexText: string,
  ) {
    const { actorId } = this.session.require(request, true);
    if (!/^\d+$/.test(indexText))
      throw new BadRequestException('invalid chunk index');
    const index = Number(indexText);
    if (!Number.isSafeInteger(index))
      throw new BadRequestException('invalid chunk index');
    const contentType = (
      Array.isArray(request.headers['content-type'])
        ? request.headers['content-type'][0]
        : request.headers['content-type']
    )
      ?.split(';')[0]
      ?.trim()
      .toLowerCase();
    if (contentType !== 'application/octet-stream')
      throw new BadRequestException(
        'chunk body must be application/octet-stream',
      );

    const rawLength = Array.isArray(request.headers['content-length'])
      ? request.headers['content-length'][0]
      : request.headers['content-length'];
    let declaredSizeBytes: number | undefined;
    if (rawLength !== undefined) {
      if (!/^\d+$/.test(rawLength))
        throw new BadRequestException('invalid content-length');
      declaredSizeBytes = Number(rawLength);
      if (!Number.isSafeInteger(declaredSizeBytes))
        throw new BadRequestException('invalid content-length');
    }
    const rawSha = Array.isArray(request.headers['x-chunk-sha256'])
      ? request.headers['x-chunk-sha256'][0]
      : request.headers['x-chunk-sha256'];
    const expectedSha256 = rawSha?.trim().toLowerCase();
    if (expectedSha256 !== undefined && !/^[a-f0-9]{64}$/.test(expectedSha256))
      throw new BadRequestException('invalid x-chunk-sha256');

    const abort = new AbortController();
    const onAborted = () => abort.abort();
    const onClose = () => {
      if (!request.complete) abort.abort();
    };
    request.once('aborted', onAborted);
    request.once('close', onClose);
    try {
      const current = await this.uploads.get(sessionId, actorId);
      if (current.workId !== id) throw new NotFoundException();
      return await this.uploads.putChunk(sessionId, actorId, index, request, {
        declaredSizeBytes,
        expectedSha256,
        signal: abort.signal,
      });
    } catch (error) {
      mapDomainError(error);
    } finally {
      request.off('aborted', onAborted);
      request.off('close', onClose);
    }
  }

  @Post(':id/uploads/:sessionId/complete')
  async completeUpload(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Param('sessionId') sessionId: string,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      const current = await this.uploads.get(sessionId, actorId);
      if (current.workId !== id) throw new NotFoundException();
      if (prefersRespondAsync(request)) {
        const accepted = await this.copy.enqueueUpload(id, actorId, sessionId);
        return new Response(JSON.stringify(accepted), {
          status: 202,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            location: accepted.statusUrl,
          },
        });
      }
      const result = await this.uploads.complete(sessionId, actorId);
      return {
        session: result.session,
        media: mediaView(result.media),
      };
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Post(':id/imports/s3')
  async importS3(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body()
    body: {
      bucket?: unknown;
      key?: unknown;
      versionId?: unknown;
      expectedEtag?: unknown;
      expectedSha256?: unknown;
      role?: unknown;
      filename?: unknown;
    },
  ) {
    const { actorId } = this.session.require(request, true);
    if (!this.s3)
      throw new ServiceUnavailableException('S3 import is not configured');
    if (
      !body ||
      typeof body.bucket !== 'string' ||
      typeof body.key !== 'string' ||
      typeof body.role !== 'string'
    )
      throw new BadRequestException('bucket, key and role are required');
    for (const [label, value] of [
      ['versionId', body.versionId],
      ['expectedEtag', body.expectedEtag],
      ['expectedSha256', body.expectedSha256],
      ['filename', body.filename],
    ] as const) {
      if (value !== undefined && typeof value !== 'string')
        throw new BadRequestException(`${label} must be a string`);
    }
    try {
      const result: S3ImportResult = await this.s3.import({
        workId: id,
        actorId,
        bucket: body.bucket,
        key: body.key,
        versionId: body.versionId as string | undefined,
        expectedEtag: body.expectedEtag as string | undefined,
        expectedSha256: body.expectedSha256 as string | undefined,
        role: body.role as MediaRole,
        filename: body.filename as string | undefined,
      });
      return {
        ...mediaView(result),
        source: result.source,
      };
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Post(':id/banner-frames')
  async createBannerFrame(
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    const abort = new AbortController();
    const onClose = () => {
      if (!response.writableEnded) abort.abort();
    };
    response.once('close', onClose);
    try {
      return mediaView(
        await this.bannerFrames.create(id, actorId, body, abort.signal),
      );
    } catch (error) {
      mapDomainError(error);
    } finally {
      response.off('close', onClose);
    }
  }

  @Post(':id/renders')
  async createRender(
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    if (prefersRespondAsync(request)) {
      try {
        const accepted = await this.backgroundRenders.enqueue(
          id,
          actorId,
          body,
        );
        return new Response(JSON.stringify(accepted), {
          status: 202,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            location: accepted.statusUrl,
          },
        });
      } catch (error) {
        mapDomainError(error);
      }
    }
    const abort = new AbortController();
    const onClose = () => {
      if (!response.writableEnded) abort.abort();
    };
    response.once('close', onClose);
    try {
      const result = await this.renders.render(id, actorId, body, abort.signal);
      return {
        ...mediaView(result),
        profile: result.profile,
        quality: result.quality,
        version: result.version,
      };
    } catch (error) {
      mapDomainError(error);
    } finally {
      response.off('close', onClose);
    }
  }

  @Post(':id/clips')
  async createClip(
    @Req() request: IncomingMessage,
    @Res({ passthrough: true }) response: ServerResponse,
    @Param('id') id: string,
    @Body()
    body: {
      sourceArtifactId?: unknown;
      model?: unknown;
      fallbackModel?: unknown;
      idempotencyKey?: unknown;
      options?: unknown;
    },
  ) {
    const { actorId } = this.session.require(request, true);
    if (
      !body ||
      typeof body.sourceArtifactId !== 'string' ||
      !body.sourceArtifactId.trim()
    )
      throw new BadRequestException('sourceArtifactId required');
    for (const [label, value] of [
      ['model', body.model],
      ['fallbackModel', body.fallbackModel],
      ['idempotencyKey', body.idempotencyKey],
    ] as const) {
      if (value !== undefined && typeof value !== 'string')
        throw new BadRequestException(`${label} must be a string`);
    }
    if (
      body.options !== undefined &&
      (body.options === null ||
        typeof body.options !== 'object' ||
        Array.isArray(body.options))
    )
      throw new BadRequestException('options must be an object');
    const abort = new AbortController();
    const onClose = () => {
      if (!response.writableEnded) abort.abort();
    };
    response.once('close', onClose);
    try {
      const result = await this.clips.produce({
        workId: id,
        actorId,
        sourceArtifactId: body.sourceArtifactId,
        model: body.model as string | undefined,
        fallbackModel: body.fallbackModel as string | undefined,
        idempotencyKey: body.idempotencyKey as string | undefined,
        options: body.options as Partial<ClipEngineOptions> | undefined,
        signal: abort.signal,
      });
      return {
        ...mediaView(result),
        ...(result.quality ? { quality: result.quality } : {}),
        version: result.version,
        engine: result.engine,
        runId: result.runId,
        requestedModel: result.requestedModel,
        model: result.model,
        provider: result.provider,
        cost: result.cost,
      };
    } catch (error) {
      mapDomainError(error);
    } finally {
      response.off('close', onClose);
    }
  }

  @Post(':id/episode-selections')
  @HttpCode(202)
  async createEpisodeSelection(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      const key = request.headers['idempotency-key'];
      return await this.episodeSelections.enqueue(
        id,
        actorId,
        body,
        typeof key === 'string' ? key : undefined,
      );
    } catch (error) {
      if (error instanceof EpisodeSelectionError)
        throw new BadRequestException({ code: error.code });
      mapDomainError(error);
    }
  }

  @Post(':id/clip-selections')
  async createClipSelection(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body()
    body: {
      sourceArtifactId?: unknown;
      model?: unknown;
      fallbackModel?: unknown;
      options?: unknown;
    },
  ) {
    const { actorId } = this.session.require(request, true);
    if (
      !body ||
      typeof body.sourceArtifactId !== 'string' ||
      !body.sourceArtifactId.trim()
    )
      throw new BadRequestException('sourceArtifactId required');
    for (const [label, value] of [
      ['model', body.model],
      ['fallbackModel', body.fallbackModel],
    ] as const) {
      if (value !== undefined && typeof value !== 'string')
        throw new BadRequestException(`${label} must be a string`);
    }
    if (
      body.options !== undefined &&
      (body.options === null ||
        typeof body.options !== 'object' ||
        Array.isArray(body.options))
    )
      throw new BadRequestException('options must be an object');
    try {
      const selected = await this.clips.selectCandidates({
        workId: id,
        actorId,
        sourceArtifactId: body.sourceArtifactId.trim(),
        model: body.model as string | undefined,
        fallbackModel: body.fallbackModel as string | undefined,
        options: body.options as Partial<ClipEngineOptions> | undefined,
      });
      const stored = await this.highlights.acceptCandidates(
        id,
        actorId,
        body.sourceArtifactId.trim(),
        selected.candidates,
        selected.runId,
      );
      return {
        engine: selected.engine,
        runId: selected.runId,
        requestedModel: selected.requestedModel,
        model: selected.model,
        provider: selected.provider,
        cost: selected.cost,
        metadataSource: selected.metadataSource,
        requestedCount: Number(
          (body.options as { count?: unknown } | undefined)?.count ?? 1,
        ),
        acceptedCount: stored.accepted.length,
        accepted: stored.accepted,
        rejected: stored.rejected,
        duplicates: stored.duplicates,
        boundaryMatches: stored.boundaryMatches,
      };
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Post(':id/direct-clips')
  async createDirectClip(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body() body: { artifactId?: unknown; clipId?: unknown },
  ) {
    const { actorId } = this.session.require(request, true);
    if (!body || typeof body.artifactId !== 'string' || !body.artifactId.trim())
      throw new BadRequestException('artifactId required');
    if (
      body.clipId !== undefined &&
      (typeof body.clipId !== 'string' || !body.clipId.trim())
    )
      throw new BadRequestException('clipId must be a non-empty string');
    try {
      return await this.directClips.register({
        workId: id,
        actorId,
        artifactId: body.artifactId.trim(),
        ...(typeof body.clipId === 'string'
          ? { clipId: body.clipId.trim() }
          : {}),
      });
    } catch (error) {
      mapDomainError(error);
    }
  }
}

@Controller('api/v1/works')
class CatalogController {
  constructor(
    @Inject('SESSION') private readonly session: OperatorSession,
    @Inject('ARTIFACT_TAGS')
    private readonly artifactTags: SqlArtifactTagRepository,
    @Inject('RENDER_PRESETS')
    private readonly renderPresets: SqlRenderPresetRepository,
    @Inject('RENDER_BATCHES')
    private readonly renderBatches: SqlRenderBatchRepository,
  ) {}

  @Post(':id/tags')
  async addTag(
    @Req() request: IncomingMessage,
    @Param('id') workId: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException('tag body required');
    const raw = body as Record<string, unknown>;
    if (typeof raw.artifactId !== 'string' || !raw.artifactId.trim())
      throw new BadRequestException('artifactId required');
    try {
      const tag = parseTag({
        namespace: raw.namespace,
        value: raw.value,
        source: 'operator',
        createdBy: actorId,
        createdAt: new Date().toISOString(),
        confidence: null,
      });
      return await this.artifactTags.save({
        workId,
        actorId,
        artifactId: raw.artifactId.trim(),
        tag,
      });
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Get(':id/tags')
  async listTags(
    @Req() request: IncomingMessage,
    @Param('id') workId: string,
    @Query('artifactId') artifactId?: string,
  ) {
    const { actorId } = this.session.require(request);
    return this.artifactTags.list({
      workId,
      actorId,
      artifactId: artifactId?.trim() || null,
    });
  }

  @Post(':id/render-presets')
  async createRenderPreset(
    @Req() request: IncomingMessage,
    @Param('id') workId: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException('render preset body required');
    try {
      return await this.renderPresets.createVersion({
        workId,
        actorId,
        preset: body as Omit<RenderPreset, 'version'>,
      });
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Get(':id/render-presets')
  async listRenderPresets(
    @Req() request: IncomingMessage,
    @Param('id') workId: string,
  ) {
    const { actorId } = this.session.require(request);
    return this.renderPresets.list(workId, actorId);
  }

  @Post(':id/render-batches')
  async createRenderBatch(
    @Req() request: IncomingMessage,
    @Param('id') workId: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException('render batch body required');
    const raw = body as Record<string, unknown>;
    if (
      typeof raw.presetId !== 'string' ||
      !Number.isSafeInteger(raw.presetVersion) ||
      (raw.presetVersion as number) < 1 ||
      !Array.isArray(raw.inputs)
    )
      throw new BadRequestException(
        'presetId, presetVersion and inputs are required',
      );
    try {
      return await this.renderBatches.create({
        workId,
        actorId,
        presetId: raw.presetId,
        presetVersion: raw.presetVersion as number,
        inputs: raw.inputs as RenderBatchInput[],
      });
    } catch (error) {
      mapDomainError(error);
    }
  }
}

@Controller('api/v1/works')
class PreviewController {
  constructor(
    @Inject('SESSION') private readonly session: OperatorSession,
    @Inject('PREVIEWS') private readonly previews: SourcePreviewService,
    @Inject('SOURCE_WINDOWS')
    private readonly sourceWindows: SourceWindowService,
  ) {}

  @Get(':id/previews/frames')
  async frame(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
  ): Promise<void> {
    const { actorId } = this.session.require(request);
    const abort = new AbortController();
    const onClose = () => {
      if (!response.writableEnded) abort.abort();
    };
    response.once('close', onClose);
    try {
      const parsed = parsePreviewFrameQuery(query);
      const frame = await this.previews.frame({
        workId: id,
        actorId,
        sourceArtifactId: parsed.sourceArtifactId,
        positionMs: parsed.positionMs,
        direction: parsed.direction,
        signal: abort.signal,
      });
      sendFrame(response, frame, 'private, immutable');
    } catch (error) {
      if (!response.destroyed && !response.writableEnded) mapDomainError(error);
    } finally {
      response.off('close', onClose);
    }
  }

  @Post(':id/previews/thumbnails')
  async thumbnails(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      const parsed = parsePreviewThumbnailsBody(objectBody(body));
      const thumbnails = await this.previews.thumbnails({
        workId: id,
        actorId,
        sourceArtifactId: parsed.sourceArtifactId,
        positionsMs: parsed.positionsMs,
        width: parsed.width,
        height: parsed.height,
      });
      return thumbnails.map(({ bytes: _bytes, ...metadata }) => metadata);
    } catch (error) {
      mapDomainError(error);
    }
  }

  @Post(':id/previews/source-windows')
  @HttpCode(200)
  async sourceWindow(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      const parsed = parseSourceWindowBody(objectBody(body));
      return await this.sourceWindows.createWindow({
        workId: id,
        actorId,
        ...parsed,
      });
    } catch (error) {
      mapDomainError(error);
    }
  }

  private async sendWindowContent(
    request: IncomingMessage,
    response: ServerResponse,
    workId: string,
    actorId: string,
    previewId: string,
  ): Promise<void> {
    try {
      const resource = await this.sourceWindows.openWindowContent(
        workId,
        actorId,
        previewId,
      );
      await sendPreviewBytes(request, response, resource);
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      mapDomainError(error);
    }
  }

  @Get(':id/previews/source-windows/:previewId/content')
  async sourceWindowContent(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param('id') id: string,
    @Param('previewId') previewId: string,
  ): Promise<void> {
    const { actorId } = this.session.require(request);
    await this.sendWindowContent(request, response, id, actorId, previewId);
  }

  @Head(':id/previews/source-windows/:previewId/content')
  async sourceWindowContentHead(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param('id') id: string,
    @Param('previewId') previewId: string,
  ): Promise<void> {
    const { actorId } = this.session.require(request);
    await this.sendWindowContent(request, response, id, actorId, previewId);
  }

  private async sendAssetContent(
    request: IncomingMessage,
    response: ServerResponse,
    workId: string,
    actorId: string,
    previewId: string,
  ): Promise<void> {
    try {
      const resource = await this.previews.openAssetContent(
        workId,
        actorId,
        previewId,
      );
      await sendPreviewBytes(request, response, resource);
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      mapDomainError(error);
    }
  }

  @Get(':id/previews/assets/:previewId/content')
  async assetContent(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param('id') id: string,
    @Param('previewId') previewId: string,
  ): Promise<void> {
    const { actorId } = this.session.require(request);
    await this.sendAssetContent(request, response, id, actorId, previewId);
  }

  @Head(':id/previews/assets/:previewId/content')
  async assetContentHead(
    @Req() request: IncomingMessage,
    @Res() response: ServerResponse,
    @Param('id') id: string,
    @Param('previewId') previewId: string,
  ): Promise<void> {
    const { actorId } = this.session.require(request);
    await this.sendAssetContent(request, response, id, actorId, previewId);
  }
}

@Controller('api/v1/runs')
class RunsController {
  constructor(
    @Inject('SESSION') private readonly session: OperatorSession,
    @Inject('RUNS') private readonly runs: PipelineRunService,
  ) {}

  @Get(':id')
  async get(@Req() request: IncomingMessage, @Param('id') id: string) {
    const { actorId } = this.session.require(request);
    const run = await this.runs.get(id, actorId);
    if (!run) throw new NotFoundException();
    return run;
  }
}

@Controller('api/v1/artifacts')
class ArtifactsController {
  constructor(
    @Inject('SESSION') private readonly session: OperatorSession,
    @Inject('WORKS') private readonly works: WorkRepository,
    @Inject('ARTIFACTS') private readonly artifacts: SqlArtifactRegistry,
    @Inject('ARTIFACT_CONTENT')
    private readonly contentReader: ArtifactContentReader,
    @Inject('LINKS') private readonly links: SqlWorkArtifactRepository,
  ) {}
  private async permitted(request: IncomingMessage, id: string) {
    const { actorId } = this.session.require(request);
    if (!(await this.works.hasArtifactReference(actorId, id)))
      throw new NotFoundException();
    const access = await this.links.findByArtifact(id, actorId);
    const artifact = await this.artifacts.get(id);
    if (!artifact) throw new NotFoundException();
    return { artifact, link: access?.link };
  }
  @Get(':id') async get(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
  ) {
    const { artifact, link } = await this.permitted(request, id);
    return {
      ...artifactView(artifact),
      link: link ? linkView(link) : null,
    };
  }
  @Get(':id/content') async content(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Res() response: ServerResponse,
  ): Promise<void> {
    const { artifact, link } = await this.permitted(request, id);
    const mediaType = artifact.mediaType ?? 'application/octet-stream';
    const extension = (mediaType.split('/')[1] ?? 'bin').replace(
      /[^a-z0-9]+/gi,
      '',
    );
    const filename = link?.filename ?? `artifact.${extension || 'bin'}`;
    const download =
      new URL(request.url ?? '/', 'http://clipflow.local').searchParams.get(
        'download',
      ) === '1';
    const inline =
      !download &&
      ['video', 'audio', 'image'].some((kind) =>
        mediaType.startsWith(`${kind}/`),
      );
    response.setHeader('Content-Type', mediaType);
    response.setHeader(
      'Content-Disposition',
      contentDisposition(inline ? 'inline' : 'attachment', filename),
    );
    await sendArtifactBytes(request, response, artifact, this.contentReader);
  }
}

async function bootstrap(): Promise<void> {
  const env = process.env;
  const databaseUrl = env.DATABASE_URL;
  const actorId = env.CLIPFLOW_OPERATOR_ID;
  const token = env.CLIPFLOW_OPERATOR_TOKEN;
  if (!databaseUrl || !actorId || !token)
    throw new Error(
      'DATABASE_URL, CLIPFLOW_OPERATOR_ID and CLIPFLOW_OPERATOR_TOKEN are required',
    );
  const artifactDir = env.CLIPFLOW_ARTIFACT_DIR ?? '.clipflow/artifacts';
  const materializedDir =
    env.CLIPFLOW_MATERIALIZED_DIR ?? '.clipflow/materialized';
  const stagingDir = env.CLIPFLOW_STAGING_DIR ?? '.clipflow/staging';
  const uploadsDir = env.CLIPFLOW_UPLOAD_DIR ?? '.clipflow/uploads';
  const jobsDir = env.CLIPFLOW_JOB_DIR ?? '.clipflow/jobs';
  const modelCacheDir = env.CLIPFLOW_MODEL_CACHE_DIR ?? '.clipflow/models';
  const previewDir = env.CLIPFLOW_PREVIEW_DIR ?? '.clipflow/previews';
  const maxUploadBytes = positiveInteger(
    env.CLIPFLOW_MAX_UPLOAD_BYTES,
    512 * 1024 * 1024,
    'CLIPFLOW_MAX_UPLOAD_BYTES',
  );
  const chunkSizeBytes = positiveInteger(
    env.CLIPFLOW_CHUNK_SIZE_BYTES,
    Math.min(8 * 1024 * 1024, maxUploadBytes),
    'CLIPFLOW_CHUNK_SIZE_BYTES',
    maxUploadBytes,
  );
  const maxS3Bytes = positiveInteger(
    env.CLIPFLOW_MAX_S3_BYTES,
    2 * 1024 * 1024 * 1024,
    'CLIPFLOW_MAX_S3_BYTES',
  );
  const ffprobeTimeoutMs = positiveInteger(
    env.CLIPFLOW_FFPROBE_TIMEOUT_MS,
    30_000,
    'CLIPFLOW_FFPROBE_TIMEOUT_MS',
  );
  const ffmpegTimeoutMs = positiveInteger(
    env.CLIPFLOW_FFMPEG_TIMEOUT_MS,
    60_000,
    'CLIPFLOW_FFMPEG_TIMEOUT_MS',
  );
  const clipyyyTimeoutMs = positiveInteger(
    env.CLIPFLOW_CLIPYYY_TIMEOUT_MS,
    30 * 60_000,
    'CLIPFLOW_CLIPYYY_TIMEOUT_MS',
    24 * 60 * 60_000,
  );
  const s3Endpoint = env.CLIPFLOW_S3_ENDPOINT?.trim();
  const s3Region = env.CLIPFLOW_S3_REGION?.trim();
  const s3AccessKeyId = env.CLIPFLOW_S3_ACCESS_KEY_ID?.trim();
  const s3SecretAccessKey = env.CLIPFLOW_S3_SECRET_ACCESS_KEY?.trim();
  if (
    (s3Endpoint || s3Region || s3AccessKeyId || s3SecretAccessKey) &&
    !(s3Endpoint && s3Region && s3AccessKeyId && s3SecretAccessKey)
  )
    throw new Error(
      'CLIPFLOW_S3_ENDPOINT, CLIPFLOW_S3_REGION, CLIPFLOW_S3_ACCESS_KEY_ID and CLIPFLOW_S3_SECRET_ACCESS_KEY must be set together',
    );
  const s3TimeoutMs = positiveInteger(
    env.CLIPFLOW_S3_TIMEOUT_MS,
    60_000,
    'CLIPFLOW_S3_TIMEOUT_MS',
  );
  const remoteConfig = remoteSourceConfig(env);
  const storageConfig = artifactStorageConfig(env);

  const db = postgres(databaseUrl);
  const session = new OperatorSession(actorId, token);
  const works = new WorkRepository(db);
  const artifacts = new SqlArtifactRegistry(db, 'video', 'video/mp4');
  const artifactStorage = createArtifactStorageRuntime({
    config: storageConfig,
    registry: artifacts,
    artifactDirectory: artifactDir,
    materializedDirectory: materializedDir,
    minFreeDiskBytes: remoteConfig.minFreeDiskBytes,
  });
  const staleCopyCleanup = await artifactStorage.cleanupStale();
  if (staleCopyCleanup.failures.length > 0)
    process.stderr.write(
      `ClipFlow materialized cleanup had ${staleCopyCleanup.failures.length} failure(s)\n`,
    );
  const objects = artifactStorage.committer;
  const rawLinks = new SqlWorkArtifactRepository(db);
  const artifactTags = new SqlArtifactTagRepository(db);
  const renderPresets = new SqlRenderPresetRepository(db);
  const renderBatches = new SqlRenderBatchRepository(db);
  const links = new MaterializedWorkArtifactRepository(
    rawLinks,
    artifactStorage.materializer,
  );
  const probe = new FfprobeMediaProbe(
    env.CLIPFLOW_FFPROBE_BIN ?? 'ffprobe',
    ffprobeTimeoutMs,
  );
  const ffmpegBin = env.CLIPFLOW_FFMPEG_BIN ?? 'ffmpeg';
  const decoder = new FfmpegDecoder(ffmpegBin, ffmpegTimeoutMs);
  const validator = new RoleMediaValidator(probe, decoder);
  const intake = new MediaIntake(validator, objects, links);
  const executor = new FfmpegExecutor(ffmpegBin);
  const mediaResources = getDefaultMediaResourceManager();
  const highlightRepository = new SqlHighlightRepository(db);
  const highlightSources = new SqlHighlightSourceCatalog(
    db,
    artifactStorage.materializer,
  );
  const highlights = new HighlightService(
    highlightRepository,
    works,
    highlightSources,
  );
  const previewCache = new SqlPreviewCache(db);
  const previewSources = new SqlPreviewSourceCatalog(
    db,
    artifactStorage.materializer,
  );
  const localPreviews = new FilePreviewBlobStore(previewDir);
  const previewStorage =
    storageConfig.backend === 's3'
      ? new ObjectPreviewBlobStore(
          s3ObjectStoreFromConfig(storageConfig),
          storageConfig.prefix,
          localPreviews,
        )
      : localPreviews;
  const frameMedia = new FfmpegSourcePreview({
    ffmpegBinary: ffmpegBin,
    ffprobeBinary: env.CLIPFLOW_FFPROBE_BIN ?? 'ffprobe',
    ffmpegTimeoutMs,
    ffprobeTimeoutMs,
    resources: mediaResources,
  });
  const windowMedia = new FfmpegSourceWindow({
    ffmpegBinary: ffmpegBin,
    ffprobeBinary: env.CLIPFLOW_FFPROBE_BIN ?? 'ffprobe',
    ffmpegTimeoutMs,
    ffprobeTimeoutMs,
    resources: mediaResources,
  });
  const previews = new SourcePreviewService({
    workAccess: works,
    sources: previewSources,
    cache: previewCache,
    storage: previewStorage,
    media: frameMedia,
  });
  const sourceWindows = new SourceWindowService({
    workAccess: works,
    sources: previewSources,
    cache: previewCache,
    storage: previewStorage,
    media: windowMedia,
  });
  const highlightFrames = new HighlightFrameService(
    new PreviewBackedHighlightFrameExtractor(
      previews,
      new FfmpegExactFrameExtractor({
        ffmpegBinary: ffmpegBin,
        ffprobeBinary: env.CLIPFLOW_FFPROBE_BIN ?? 'ffprobe',
        ffmpegTimeoutMs,
        ffprobeTimeoutMs,
        resources: mediaResources,
      }),
    ),
    works,
    highlightSources,
  );
  const transcripts = new TranscriptionService(
    works,
    links,
    undefined,
    new SqlCaptionWords(db),
  );
  const runs = new PipelineRunService(db);
  const recognition = new BackgroundRecognitionService(
    runs,
    new PipelineStepStateService(db),
    new SqlTranscriptCache(db),
    new ClipyyyAsrAdapter(env, jobsDir),
  );
  const recognitionScope = new RecognitionScopeService({
    works,
    links,
    recognition,
  });
  const renderResources = {
    run: mediaResources.run.bind(mediaResources),
    cleanup: (rootDirectory: string) =>
      cleanupOrphanedTemporaryDirectories({ rootDirectory, kind: 'render' }),
    markActive: markTemporaryPathActive,
  };
  const bannerFrames = new BannerFrameService(
    links,
    intake,
    new FfmpegBannerFrameExtractor({ resources: mediaResources }),
    stagingDir,
    renderResources,
  );
  const checker = new Mp4QualityChecker(
    probe,
    decoder,
    new FfmpegSilenceDetector(executor, { timeoutMs: ffmpegTimeoutMs }),
  );
  const library = new ClipLibrary(db, links, checker, renderResources.run);
  const directClips = new DirectClipService(links, library, probe);
  const renders = new WorkRenderService(
    new FfmpegClipRenderer(executor, probe),
    checker,
    works,
    links,
    intake,
    stagingDir,
    renderResources,
    transcripts,
    library,
    new PinnedCaptionFontVerifier(),
    new WorkRenderAudioMixer(
      new AudioMixExecutor(executor, probe, mediaResources),
      executor,
    ),
  );
  const uploads = new ChunkedUploadService(
    new SqlUploadSessionRepository(db),
    works,
    links,
    intake,
    stagingDir,
    uploadsDir,
    { maxUploadBytes, chunkSizeBytes },
  );
  const s3Client =
    s3Endpoint && s3Region && s3AccessKeyId && s3SecretAccessKey
      ? new S3ObjectClient({
          endpoint: s3Endpoint,
          region: s3Region,
          accessKeyId: s3AccessKeyId,
          secretAccessKey: s3SecretAccessKey,
          forcePathStyle: parseBooleanEnv(
            env.CLIPFLOW_S3_FORCE_PATH_STYLE,
            'CLIPFLOW_S3_FORCE_PATH_STYLE',
            true,
          ),
          timeoutMs: s3TimeoutMs,
        })
      : null;
  const s3Importer = s3Client
    ? new S3MediaImporter(
        s3Client,
        works,
        links,
        intake,
        stagingDir,
        maxS3Bytes,
      )
    : null;
  const clipyyy = new ClipyyyAdapter({
    binaryPath: env.CLIPFLOW_CLIPYYY_BIN ?? 'clipyyy',
    openRouterApiKey: env.OPENROUTER_API_KEY,
    timeoutMs: clipyyyTimeoutMs,
  });
  const clips = new ClipProductionService(
    clipyyy,
    works,
    links,
    intake,
    stagingDir,
    jobsDir,
    modelCacheDir,
    checker,
    library,
    transcripts,
  );
  const copy = new BackgroundCopyService(uploads, runs);
  const backgroundRenders = new BackgroundRenderService(renders, runs);
  const episodeSelections = new BackgroundEpisodeSelectionService(
    runs,
    new EpisodeSelectionInputs(links, transcripts),
  );
  const sourceCredentials = new AesGcmSourceCredentialCodec({
    key: sourceUrlKey(env),
    keyId: sourceUrlKeyId(env),
  });
  const sourceRepository = new SqlSourceRepository(db, sourceCredentials);
  const remoteSources = new RemoteSourceService(
    works,
    sourceRepository,
    new SourceAdapterRegistry([
      new GenericHttpsDirectAdapter(),
      new UnsupportedPageAdapter(),
      new UnknownServiceAdapter(),
    ]),
    new HttpsSourceUrlNormalizer(),
    sourceRepository,
    () => new Date(),
    remoteConfig.credentialTtlMs,
  );
  const exchange = new WorkExchange(works, artifacts);
  const mediaCatalog = new MediaCatalogService(
    db,
    new MediaChromaKeyDetector(artifactStorage.materializer, executor),
  );
  const workspaceRuns = new WorkspaceRunsService(
    db,
    works,
    links,
    renderPresets,
    mediaCatalog,
    episodeSelections,
    backgroundRenders,
    directClips,
    transcripts,
  );
  async function removeAcceptedArtifact(id: string) {
    const artifact = await artifacts.getPendingRemoval(id);
    if (artifact) await artifactStorage.remove(artifact);
  }
  @Module({
    controllers: [
      HealthController,
      SessionController,
      CaptionFontsController,
      WorksController,
      CatalogController,
      WorkspacePresetController,
      WorkspaceRunsController,
      WorkspacePublishingController,
      MediaCatalogController,
      MediaThumbnailController,
      WorkMediaLinkController,
      ClipLibraryController,
      PreviewController,
      ArtifactsController,
      RunsController,
    ],
    providers: [
      { provide: 'DATABASE', useValue: db },
      { provide: 'SESSION', useValue: session },
      { provide: 'MEDIA_CATALOG', useValue: mediaCatalog },
      { provide: 'WORKSPACE_RUNS', useValue: workspaceRuns },
      {
        provide: 'MEDIA_THUMBNAILS',
        useValue: new MediaThumbnailService(
          mediaCatalog,
          artifactStorage.materializer,
          previews,
          executor,
        ),
      },
      {
        provide: 'WORKSPACE_PUBLISHING',
        useValue: new SqlWorkspacePublishing(db),
      },
      {
        provide: 'ARTIFACT_BYTES_REMOVER',
        useValue: { removeAcceptedArtifact },
      },
      {
        provide: 'CATALOG_MEDIA_REMOVAL',
        useValue: new SqlCatalogMediaRemoval(db, removeAcceptedArtifact),
      },
      { provide: 'WORKS', useValue: works },
      { provide: 'ARTIFACTS', useValue: artifacts },
      { provide: 'ARTIFACT_TAGS', useValue: artifactTags },
      { provide: 'RENDER_PRESETS', useValue: renderPresets },
      { provide: 'RENDER_BATCHES', useValue: renderBatches },
      { provide: 'ARTIFACT_CONTENT', useValue: artifactStorage.contentReader },
      {
        provide: 'MATERIALIZATION_METRICS',
        useValue: () => artifactStorage.materializationMetrics(),
      },
      { provide: 'EXCHANGE', useValue: exchange },
      { provide: 'LINKS', useValue: rawLinks },
      { provide: 'UPLOADS', useValue: uploads },
      {
        provide: 'REVIEW_MEDIA',
        useValue: new ReviewMedia(db, library, frameMedia, windowMedia),
      },
      { provide: 'LIBRARY', useValue: library },
      { provide: 'CLIPS', useValue: clips },
      { provide: 'DIRECT_CLIPS', useValue: directClips },
      { provide: 'RENDERS', useValue: renders },
      { provide: 'BANNER_FRAMES', useValue: bannerFrames },
      { provide: 'RUNS', useValue: runs },
      { provide: 'COPY', useValue: copy },
      { provide: 'EPISODE_SELECTIONS', useValue: episodeSelections },
      { provide: 'BACKGROUND_RENDERS', useValue: backgroundRenders },
      { provide: 'REMOTE_SOURCES', useValue: remoteSources },
      { provide: 'HIGHLIGHTS', useValue: highlights },
      { provide: 'HIGHLIGHT_FRAMES', useValue: highlightFrames },
      { provide: 'PREVIEWS', useValue: previews },
      { provide: 'SOURCE_WINDOWS', useValue: sourceWindows },
      { provide: 'TRANSCRIPTS', useValue: transcripts },
      { provide: 'RECOGNITION_SCOPE', useValue: recognitionScope },
      ...(s3Importer ? [{ provide: 'S3_IMPORTER', useValue: s3Importer }] : []),
    ],
  })
  class AppModule {}
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const webDir = resolve(__dirname, '../dist-web');
  const webIndex = resolve(webDir, 'index.html');
  if (existsSync(webIndex)) {
    // biome-ignore lint/correctness/useHookAtTopLevel: Nest registers static assets outside React.
    app.useStaticAssets(webDir, { index: false, redirect: false });
    const html = readFileSync(webIndex, 'utf8');
    // Keep API misses as API errors even when the browser bundle is installed.
    app
      .getHttpAdapter()
      .use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const path = new URL(req.url ?? '/', 'http://clipflow.local').pathname;
        if (
          req.method !== 'GET' ||
          (!/^\/(?:media|queue|review|publications|presets|channels|workbench)(?:\/|$)/.test(
            path,
          ) &&
            path !== '/')
        ) {
          next();
          return;
        }
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(html);
      });
  }
  app.enableShutdownHooks();
  const closeStorage = () => void artifactStorage.close();
  process.once('SIGINT', closeStorage);
  process.once('SIGTERM', closeStorage);
  await app.listen(apiPort(env.PORT), apiHost(env.CLIPFLOW_API_HOST));
}

void bootstrap();
