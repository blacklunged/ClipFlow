import { createHash } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import { validateAudioMixSpec } from '../catalog/audio-mix.js';
import { CatalogValidationError } from '../catalog/errors.js';
import {
  CaptionFontError,
  parseResolvedCaptionStyle,
} from '../clips/captions/caption-fonts.js';
import {
  type BannerSettings,
  BannerSettingsError,
  parseBannerSettings,
} from '../clips/composition/banner-settings.js';
import { EditSpecValidationError } from '../clips/composition/edit-spec-error.js';
import {
  FramingMapError,
  parseFramingMap,
} from '../clips/composition/framing.js';
import {
  type InsertSettings,
  InsertSettingsError,
  parseInsertSettings,
} from '../clips/composition/insert-settings.js';
import { layoutBackgroundArtifactId } from '../clips/composition/layout.js';
import {
  parseRenderPlayback,
  parseRenderVideoVariation,
} from '../clips/composition/playback.js';
import type { ClipLibrary } from '../clips/library/library.js';
import {
  RENDER_PROFILES,
  type RenderProfileName,
} from '../clips/render/clip-renderer.js';
import {
  BannerCaptionOverlapError,
  InsertCaptionBoundaryError,
  parseRenderLayout,
  type RenderParameters,
  WorkRenderError,
  type WorkRenderService,
} from '../clips/render/work-render.js';
import { ObjectError } from '../sources/accepted-object.js';
import { MediaIntakeError } from '../sources/media-intake.js';
import { MediaValidationError } from '../sources/media-validator.js';
import { StageError } from '../sources/stage-object.js';
import { TranscriptionError } from '../transcription/errors.js';
import type { PipelineRunService } from './run.js';
import type { PipelineFailureReport } from './step-retry.js';
import type { PipelineInputRef } from './step-state.js';
import {
  PipelineExecutionError,
  type PipelineStepExecutionContext,
  type PipelineStepOutput,
} from './worker-runner.js';

export interface BackgroundRenderAccepted {
  runId: string;
  stepId: string;
  status: string;
  statusUrl: string;
}

interface BackgroundRenderPayload {
  kind: 'render';
  sourceArtifactId: string;
  startMs: number;
  endMs: number;
  profile: RenderProfileName;
  captions?: RenderParameters['captions'];
  captionStyle?: RenderParameters['captionStyle'];
  layout?: RenderParameters['layout'];
  framing?: RenderParameters['framing'];
  banner?: BannerSettings;
  insertion?: InsertSettings;
  audioMix?: RenderParameters['audioMix'];
  playback?: RenderParameters['playback'];
  videoVariation?: RenderParameters['videoVariation'];
  idempotencyKey: string | null;
  workspaceRunId?: string;
  workspaceRunSceneId?: string;
  workspacePreview?: boolean;
}

export interface WorkspaceRenderAssociation {
  workspaceRunId?: string;
  workspaceRunSceneId?: string;
  workspacePreview?: boolean;
}

export interface WorkspaceRenderCompletion {
  renderAcceptedInTransaction(
    tx: TransactionSql,
    runId: string,
    sceneId: string,
    artifactId: string,
    versionId: string | null,
  ): Promise<void>;
}

interface RenderRunRow {
  work_id: string;
  initiator_id: string;
  request_payload: unknown;
}

function parseRenderPayload(value: unknown): BackgroundRenderPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new PipelineExecutionError({
      category: 'permanent',
      code: 'INVALID_RENDER_REQUEST',
    });
  const payload = value as Record<string, unknown>;
  const workspaceRunId = payload.workspaceRunId;
  const workspaceRunSceneId = payload.workspaceRunSceneId;
  const workspacePreview = payload.workspacePreview;
  if (
    (workspaceRunId !== undefined &&
      (typeof workspaceRunId !== 'string' || !workspaceRunId.trim())) ||
    (workspaceRunSceneId !== undefined &&
      (typeof workspaceRunSceneId !== 'string' ||
        !workspaceRunSceneId.trim())) ||
    (workspacePreview !== undefined && typeof workspacePreview !== 'boolean') ||
    Boolean(workspaceRunId) !== Boolean(workspaceRunSceneId) ||
    (workspacePreview === true && (workspaceRunId || workspaceRunSceneId))
  )
    throw new PipelineExecutionError({
      category: 'permanent',
      code: 'INVALID_RENDER_REQUEST',
    });
  let captions: { transcriptId: string; revision: number } | undefined;
  if (payload.captions !== undefined && payload.captions !== null) {
    if (typeof payload.captions !== 'object' || Array.isArray(payload.captions))
      throw new PipelineExecutionError({
        category: 'permanent',
        code: 'INVALID_RENDER_REQUEST',
      });
    const reference = payload.captions as Record<string, unknown>;
    if (
      Object.keys(reference).some(
        (key) => !['transcriptId', 'revision'].includes(key),
      ) ||
      typeof reference.transcriptId !== 'string' ||
      !reference.transcriptId.trim() ||
      typeof reference.revision !== 'number' ||
      !Number.isSafeInteger(reference.revision) ||
      reference.revision < 1
    )
      throw new PipelineExecutionError({
        category: 'permanent',
        code: 'INVALID_RENDER_REQUEST',
      });
    captions = {
      transcriptId: reference.transcriptId.trim(),
      revision: reference.revision,
    };
  }
  if (
    payload.kind !== 'render' ||
    typeof payload.sourceArtifactId !== 'string' ||
    !payload.sourceArtifactId.trim() ||
    typeof payload.startMs !== 'number' ||
    !Number.isSafeInteger(payload.startMs) ||
    payload.startMs < 0 ||
    typeof payload.endMs !== 'number' ||
    !Number.isSafeInteger(payload.endMs) ||
    payload.endMs <= payload.startMs ||
    typeof payload.profile !== 'string' ||
    !Object.hasOwn(RENDER_PROFILES, payload.profile) ||
    (payload.idempotencyKey !== null &&
      (typeof payload.idempotencyKey !== 'string' ||
        !payload.idempotencyKey.trim() ||
        payload.idempotencyKey.length > 128))
  )
    throw new PipelineExecutionError({
      category: 'permanent',
      code: 'INVALID_RENDER_REQUEST',
    });
  let banner: BannerSettings | undefined;
  let insertion: InsertSettings | undefined;
  let captionStyle: RenderParameters['captionStyle'];
  let audioMix: RenderParameters['audioMix'];
  let playback: RenderParameters['playback'];
  let videoVariation: RenderParameters['videoVariation'];
  let framing: RenderParameters['framing'];
  const profile = payload.profile as RenderProfileName;
  let layout: RenderParameters['layout'];
  try {
    playback = parseRenderPlayback(payload.playback);
    videoVariation = parseRenderVideoVariation(payload.videoVariation);
    layout = parseRenderLayout(payload.layout, profile);
    if (payload.framing != null) framing = parseFramingMap(payload.framing);
    if (payload.captionStyle != null)
      captionStyle = parseResolvedCaptionStyle(payload.captionStyle);
    if (captionStyle && !captions) throw new WorkRenderError('INVALID_REQUEST');
    if (payload.banner != null) banner = parseBannerSettings(payload.banner);
    if (payload.insertion != null)
      insertion = parseInsertSettings(payload.insertion);
    if (payload.audioMix != null)
      audioMix = validateAudioMixSpec(payload.audioMix);
  } catch (error) {
    if (
      !(
        error instanceof CatalogValidationError ||
        error instanceof BannerSettingsError ||
        error instanceof InsertSettingsError ||
        error instanceof EditSpecValidationError ||
        error instanceof CaptionFontError ||
        error instanceof FramingMapError ||
        (error instanceof WorkRenderError && error.code === 'INVALID_LAYOUT') ||
        (error instanceof WorkRenderError && error.code === 'INVALID_REQUEST')
      )
    )
      throw error;
    throw new PipelineExecutionError({
      category: 'permanent',
      code: 'INVALID_RENDER_REQUEST',
    });
  }
  return {
    kind: 'render',
    sourceArtifactId: payload.sourceArtifactId.trim(),
    startMs: payload.startMs,
    endMs: payload.endMs,
    profile,
    ...(captions ? { captions } : {}),
    ...(captionStyle ? { captionStyle } : {}),
    ...(layout ? { layout } : {}),
    ...(framing ? { framing } : {}),
    ...(banner ? { banner } : {}),
    ...(insertion ? { insertion } : {}),
    ...(audioMix ? { audioMix } : {}),
    ...(playback ? { playback } : {}),
    ...(videoVariation ? { videoVariation } : {}),
    idempotencyKey: payload.idempotencyKey as string | null,
    ...(typeof workspaceRunId === 'string' ? { workspaceRunId } : {}),
    ...(typeof workspaceRunSceneId === 'string' ? { workspaceRunSceneId } : {}),
    ...(workspacePreview === true ? { workspacePreview: true } : {}),
  };
}

function errorCauseChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    chain.push(current);
    seen.add(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  return chain;
}

function readErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.trim() ? code.trim() : null;
}

function classifyRenderFailure(error: unknown): PipelineFailureReport {
  for (const current of errorCauseChain(error)) {
    if (
      current instanceof BannerSettingsError ||
      current instanceof InsertSettingsError ||
      current instanceof CaptionFontError ||
      current instanceof InsertCaptionBoundaryError ||
      current instanceof BannerCaptionOverlapError
    )
      return { category: 'validation', code: `RENDER_${current.code}` };
    if (current instanceof WorkRenderError) {
      if (current.code === 'PLAYBACK_FILTER_UNAVAILABLE')
        return {
          category: 'permanent',
          code: 'RENDER_PLAYBACK_FILTER_UNAVAILABLE',
        };
      if (current.code === 'NOT_FOUND')
        return { category: 'permanent', code: 'RENDER_NOT_FOUND' };
      if (current.code === 'IDEMPOTENCY_CONFLICT')
        return { category: 'permanent', code: 'RENDER_IDEMPOTENCY_CONFLICT' };
      if (
        current.code === 'QUALITY_CHECK_FAILED' ||
        current.code.startsWith('INVALID_')
      )
        return { category: 'validation', code: `RENDER_${current.code}` };
      if (current.code !== 'RENDER_FAILED')
        return { category: 'transient', code: `RENDER_${current.code}` };
      continue;
    }
    if (current instanceof MediaValidationError) {
      if (current.code === 'ABORTED')
        return { category: 'transient', code: 'RENDER_ABORTED' };
      return { category: 'validation', code: `MEDIA_${current.code}` };
    }
    if (current instanceof MediaIntakeError) {
      if (current.code === 'IDEMPOTENCY_CONFLICT')
        return { category: 'permanent', code: 'RENDER_IDEMPOTENCY_CONFLICT' };
      return { category: 'validation', code: `MEDIA_${current.code}` };
    }
    if (current instanceof StageError) {
      if (current.code === 'ABORTED')
        return { category: 'transient', code: 'RENDER_ABORTED' };
      return { category: 'validation', code: `STAGE_${current.code}` };
    }
    if (current instanceof ObjectError)
      return { category: 'permanent', code: `OBJECT_${current.code}` };
    if (current instanceof TranscriptionError) {
      if (
        current.code === 'TRANSCRIPT_NOT_FOUND' ||
        current.code === 'WORK_NOT_FOUND'
      )
        return { category: 'permanent', code: 'RENDER_CAPTION_NOT_FOUND' };
      return {
        category: 'validation',
        code: `RENDER_${current.code}`,
      };
    }

    const code = readErrorCode(current);
    if (!code) continue;
    if (code === 'TIMEOUT')
      return { category: 'transient', code: 'RENDER_TIMEOUT' };
    if (code === 'ABORTED' || code === 'CANCELLED')
      return { category: 'transient', code: 'RENDER_ABORTED' };
    if (code === 'DISK_SPACE_INSUFFICIENT' || code === 'ENOSPC')
      return { category: 'transient', code: 'RENDER_DISK_SPACE_INSUFFICIENT' };
    if (code === 'FAILED')
      return { category: 'transient', code: 'RENDER_FAILED' };
    if (code === 'FFPROBE_UNAVAILABLE')
      return { category: 'transient', code: 'RENDER_FFPROBE_UNAVAILABLE' };
    if (code === 'OUTPUT_LIMIT')
      return { category: 'validation', code: 'RENDER_OUTPUT_LIMIT' };
    if (
      code === 'CORRUPT_MEDIA' ||
      code === 'INVALID_OUTPUT' ||
      code === 'DECODE_FAILED'
    )
      return { category: 'validation', code: `RENDER_${code}` };
    if (
      code === 'SPAWN_FAILED' ||
      code === 'EIO' ||
      code === 'EBUSY' ||
      code === 'EMFILE' ||
      code === 'ENFILE'
    )
      return { category: 'transient', code: `RENDER_${code}` };
  }
  return { category: 'transient', code: 'BACKGROUND_RENDER_FAILED' };
}

function asExecutionError(
  error: unknown,
  signal: AbortSignal,
): PipelineExecutionError {
  if (signal.aborted) throw error;
  if (error instanceof PipelineExecutionError) return error;
  return new PipelineExecutionError(classifyRenderFailure(error));
}

export class BackgroundRenderService {
  constructor(
    private readonly renders: Pick<WorkRenderService, 'prepare'>,
    private readonly runs: PipelineRunService,
  ) {}

  async enqueue(
    workId: string,
    actorId: string,
    body: unknown,
    association: WorkspaceRenderAssociation = {},
  ): Promise<BackgroundRenderAccepted> {
    const { parameters, idempotencyKey } = await this.renders.prepare(
      workId,
      actorId,
      body,
      Boolean(association.workspacePreview || association.workspaceRunSceneId),
    );
    const requestPayload = {
      kind: 'render',
      ...parameters,
      idempotencyKey,
      ...association,
    } satisfies BackgroundRenderPayload;
    const requestFingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          version: 1,
          operation: 'render',
          parameters,
          association,
        }),
      )
      .digest('hex');
    const created = await this.runs.create({
      workId,
      initiatorId: actorId,
      operation: 'render',
      stage: 'render',
      requestKey: idempotencyKey ? `render:${idempotencyKey}` : null,
      requestFingerprint,
      requestPayload,
      inputRefs: [
        ...new Set([
          parameters.sourceArtifactId,
          ...(layoutBackgroundArtifactId(parameters.layout)
            ? [layoutBackgroundArtifactId(parameters.layout) as string]
            : []),
          ...(parameters.banner ? [parameters.banner.material.artifactId] : []),
          ...(parameters.insertion ? [parameters.insertion.artifactId] : []),
          ...(parameters.audioMix?.music
            ? [parameters.audioMix.music.artifactId]
            : []),
        ]),
      ].map((id) => ({ id, revision: 1 })),
    });
    return {
      runId: created.run.id,
      stepId: created.stepId,
      status: created.run.status,
      statusUrl: created.run.statusUrl,
    };
  }
}

export class BackgroundRenderHandler {
  constructor(
    private readonly db: Sql,
    private readonly renders: Pick<WorkRenderService, 'renderPending'>,
    private readonly registrar?: Pick<
      ClipLibrary,
      'registerAcceptedInTransaction'
    >,
    private readonly workspaceRuns?: WorkspaceRenderCompletion,
  ) {}

  async execute(
    context: PipelineStepExecutionContext,
  ): Promise<PipelineInputRef & PipelineStepOutput> {
    const rows = await this.db<RenderRunRow[]>`
      SELECT r.work_id, r.initiator_id, r.request_payload
      FROM pipeline_steps s
      JOIN pipeline_runs r ON r.id = s.run_id
      WHERE s.id = ${context.stepId}`;
    const run = rows[0];
    if (!run)
      throw new PipelineExecutionError({
        category: 'permanent',
        code: 'PIPELINE_RUN_NOT_FOUND',
      });
    const request = parseRenderPayload(run.request_payload);
    const idempotencyKey =
      request.idempotencyKey ?? `pipeline:${context.stepId}`;

    try {
      const pending = await this.renders.renderPending(
        run.work_id,
        run.initiator_id,
        {
          sourceArtifactId: request.sourceArtifactId,
          startMs: request.startMs,
          endMs: request.endMs,
          profile: request.profile,
          ...(request.captions ? { captions: request.captions } : {}),
          ...(request.captionStyle
            ? {
                captionStyle: {
                  fontId: request.captionStyle.fontId,
                  fontSize: request.captionStyle.fontSize,
                  wordHighlight: request.captionStyle.wordHighlight,
                  ...(request.captionStyle.anchorX === undefined
                    ? {}
                    : { anchorX: request.captionStyle.anchorX }),
                  ...(request.captionStyle.anchorY === undefined
                    ? {}
                    : { anchorY: request.captionStyle.anchorY }),
                  ...(request.captionStyle.singleWord
                    ? { singleWord: true }
                    : {}),
                  ...(request.captionStyle.singleLine
                    ? { singleLine: true }
                    : {}),
                  ...(request.captionStyle.splitLongCues
                    ? { splitLongCues: true }
                    : {}),
                },
              }
            : {}),
          ...(request.layout ? { layout: request.layout } : {}),
          ...(request.framing ? { framing: request.framing } : {}),
          ...(request.banner ? { banner: request.banner } : {}),
          ...(request.insertion ? { insertion: request.insertion } : {}),
          ...(request.audioMix ? { audioMix: request.audioMix } : {}),
          ...(request.playback ? { playback: request.playback } : {}),
          ...(request.videoVariation
            ? { videoVariation: request.videoVariation }
            : {}),
          idempotencyKey,
        },
        context.signal,
        { producerStepId: context.stepId },
      );
      const resultRef = { id: pending.result.artifact.id, revision: 1 };
      return {
        ...resultRef,
        resultRef,
        persist: async (tx) => {
          let versionId: string | null = null;
          if (!request.workspacePreview && this.registrar) {
            const workspaceClipId =
              request.workspaceRunId && request.workspaceRunSceneId
                ? `workspace-${request.workspaceRunId}-${request.workspaceRunSceneId}`
                : null;
            const { version } =
              await this.registrar.registerAcceptedInTransaction(
                tx,
                workspaceClipId
                  ? { ...pending.registration, clipId: workspaceClipId }
                  : pending.registration,
              );
            versionId = version.id;
          }
          if (request.workspaceRunId && request.workspaceRunSceneId)
            await this.workspaceRuns?.renderAcceptedInTransaction(
              tx,
              request.workspaceRunId,
              request.workspaceRunSceneId,
              pending.result.artifact.id,
              versionId,
            );
        },
      };
    } catch (error) {
      throw asExecutionError(error, context.signal);
    }
  }
}
