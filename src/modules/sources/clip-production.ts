import { createReadStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { stageObject } from './stage-object.js';
import type { AcceptedMedia, MediaIntake } from './media-intake.js';
import type { WorkArtifactRepository } from './work-artifacts.js';

export const PRIMARY_CLIP_MODEL = 'moonshotai/kimi-k3.1-pro';
export const FALLBACK_CLIP_MODEL = 'minimax/minimax-m4';
export const ECONOMY_CLIP_MODEL = 'deepseek/deepseek-v4.1-flash-1214';
export const CLIPYYY_REVISION = 'fb45e2b0efc300e8f5a090618dc4f4a3c61016e2';

export const ALLOWED_CLIP_MODELS = [
  PRIMARY_CLIP_MODEL,
  FALLBACK_CLIP_MODEL,
  ECONOMY_CLIP_MODEL,
] as const;

export type ClipModel = (typeof ALLOWED_CLIP_MODELS)[number];

export function isAllowedClipModel(value: string): value is ClipModel {
  return (ALLOWED_CLIP_MODELS as readonly string[]).includes(value);
}

export type ClipCost =
  { status: 'reported'; usd: number } | { status: 'unknown' };

export interface ClipEngineOptions {
  count: number;
  minSeconds: number;
  maxSeconds: number;
  aspect: '9:16' | '4:5' | '1:1';
  language: string;
  whisperModel: string;
}

export interface ClipEngineRequest extends ClipEngineOptions {
  sourcePath: string;
  jobDirectory: string;
  modelCacheDirectory: string;
  model: ClipModel;
  signal?: AbortSignal;
}

export interface ProducedClip {
  filePath: string;
  title: string;
  postTitle: string;
  caption: string;
  hashtags: string[];
  startMs: number;
  endMs: number;
  durationMs: number;
}

export interface ClipEngineResult {
  engine: { name: 'clipyyy'; version: string; revision: string };
  runId: string;
  requestedModel: ClipModel;
  model: ClipModel;
  provider: string;
  cost: ClipCost;
  clips: ProducedClip[];
}

export interface ClipEngine {
  produce(request: ClipEngineRequest): Promise<ClipEngineResult>;
}

export type ClipEngineErrorCode =
  | 'NOT_INSTALLED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'OUTPUT_LIMIT'
  | 'FAILED'
  | 'INVALID_OUTPUT'
  | 'UNSAFE_OUTPUT_PATH'
  | 'FORBIDDEN_MODEL';

export class ClipEngineError extends Error {
  constructor(
    readonly code: ClipEngineErrorCode,
    readonly detail?: string,
    readonly stderr?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

export type ClipProductionErrorCode =
  | 'NOT_FOUND'
  | 'INVALID_SOURCE'
  | 'FORBIDDEN_MODEL'
  | 'INVALID_OPTIONS'
  | 'INVALID_IDEMPOTENCY_KEY'
  | 'IDEMPOTENCY_CONFLICT'
  | 'CLIP_ENGINE_FAILED';

export class ClipProductionError extends Error {
  constructor(
    readonly code: ClipProductionErrorCode,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

export interface ClipProductionInput {
  workId: string;
  actorId: string;
  sourceArtifactId: string;
  model?: string;
  fallbackModel?: string;
  idempotencyKey?: string;
  options?: Partial<ClipEngineOptions>;
  signal?: AbortSignal;
}

export interface ClipProductionResult extends AcceptedMedia {
  reused: boolean;
  engine: ClipEngineResult['engine'];
  runId: string | null;
  requestedModel: string;
  model: string;
  provider: string;
  cost: ClipCost;
}

export interface ClipWorkAccess {
  hasWork(workId: string, actorId: string): Promise<boolean>;
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateOptions(
  input: Partial<ClipEngineOptions> | undefined,
): ClipEngineOptions {
  const count = input?.count ?? 1;
  const minSeconds = input?.minSeconds ?? 5;
  const maxSeconds = input?.maxSeconds ?? 30;
  const aspect = input?.aspect ?? '9:16';
  const language = input?.language ?? 'auto';
  const whisperModel = input?.whisperModel ?? 'small';
  if (!Number.isSafeInteger(count) || count < 1 || count > 10)
    throw new ClipProductionError('INVALID_OPTIONS', 'count must be 1–10');
  if (!Number.isFinite(minSeconds) || minSeconds < 5 || minSeconds > 170)
    throw new ClipProductionError(
      'INVALID_OPTIONS',
      'minSeconds must be 5–170',
    );
  if (!Number.isFinite(maxSeconds) || maxSeconds < 10 || maxSeconds > 180)
    throw new ClipProductionError(
      'INVALID_OPTIONS',
      'maxSeconds must be 10–180',
    );
  if (maxSeconds < minSeconds + 5)
    throw new ClipProductionError(
      'INVALID_OPTIONS',
      'maxSeconds must exceed minSeconds by at least 5',
    );
  if (!['9:16', '4:5', '1:1'].includes(aspect))
    throw new ClipProductionError('INVALID_OPTIONS', 'unsupported aspect');
  if (!/^(auto|[a-z]{2,3})$/.test(language))
    throw new ClipProductionError('INVALID_OPTIONS', 'invalid language');
  if (!/^[a-z0-9._-]{1,40}$/i.test(whisperModel))
    throw new ClipProductionError('INVALID_OPTIONS', 'invalid whisper model');
  return { count, minSeconds, maxSeconds, aspect, language, whisperModel };
}

/** Runs a media engine, then preserves its output as a validated Work artifact. */
export class ClipProductionService {
  constructor(
    private readonly engine: ClipEngine,
    private readonly workAccess: ClipWorkAccess,
    private readonly links: WorkArtifactRepository,
    private readonly intake: MediaIntake,
    private readonly stagingDirectory: string,
    private readonly jobsDirectory: string,
    private readonly modelCacheDirectory: string,
  ) {}

  async produce(input: ClipProductionInput): Promise<ClipProductionResult> {
    if (!(await this.workAccess.hasWork(input.workId, input.actorId)))
      throw new ClipProductionError('NOT_FOUND', 'work not found');
    const artifacts = await this.links.list(input.workId, input.actorId);
    const source = artifacts.find(
      (item) => item.artifact.id === input.sourceArtifactId,
    );
    if (!source)
      throw new ClipProductionError('NOT_FOUND', 'source artifact not found');
    if (source.link.role !== 'video')
      throw new ClipProductionError(
        'INVALID_SOURCE',
        'clip source must be a video artifact',
      );

    const requestedModel = input.model ?? PRIMARY_CLIP_MODEL;
    if (!isAllowedClipModel(requestedModel))
      throw new ClipProductionError('FORBIDDEN_MODEL', requestedModel);
    const fallbackModel = input.fallbackModel;
    if (fallbackModel !== undefined && !isAllowedClipModel(fallbackModel))
      throw new ClipProductionError('FORBIDDEN_MODEL', fallbackModel);
    const options = validateOptions(input.options);
    if (
      input.idempotencyKey !== undefined &&
      (!input.idempotencyKey.trim() ||
        input.idempotencyKey.length > 128 ||
        hasControlCharacters(input.idempotencyKey))
    )
      throw new ClipProductionError('INVALID_IDEMPOTENCY_KEY');

    const originRef = input.idempotencyKey
      ? `clipyyy:key:${input.idempotencyKey.trim()}`
      : null;
    if (originRef) {
      const prior = await this.links.findByOrigin(
        input.workId,
        'clipyyy',
        originRef,
      );
      if (prior) {
        const priorSource = prior.link.metadata.sourceArtifactId;
        if (priorSource !== undefined && priorSource !== input.sourceArtifactId)
          throw new ClipProductionError(
            'IDEMPOTENCY_CONFLICT',
            'idempotency key belongs to another source',
          );
        return {
          ...prior,
          reused: true,
          metadata: prior.link.metadata,
          engine: {
            name: 'clipyyy',
            version: String(
              (
                prior.link.metadata.engine as
                  | Record<string, unknown>
                  | undefined
              )?.version ?? 'unknown',
            ),
            revision: CLIPYYY_REVISION,
          },
          runId: null,
          requestedModel: String(
            (prior.link.metadata.requestedModel as string | undefined) ??
              requestedModel,
          ),
          model: String(
            (prior.link.metadata.model as string | undefined) ?? requestedModel,
          ),
          provider: String(
            (prior.link.metadata.provider as string | undefined) ?? 'unknown',
          ),
          cost: (prior.link.metadata.cost as ClipCost | undefined) ?? {
            status: 'unknown',
          },
        };
      }
    }

    const jobDirectory = join(this.jobsDirectory, randomUUID());
    await mkdir(jobDirectory, { recursive: true, mode: 0o700 });
    let result: ClipEngineResult;
    try {
      result = await this.runWithOptionalFallback(
        {
          ...options,
          sourcePath: source.artifact.storageKey,
          jobDirectory,
          modelCacheDirectory: this.modelCacheDirectory,
          model: requestedModel,
          signal: input.signal,
        },
        fallbackModel,
      );
    } catch (error) {
      await rm(jobDirectory, { recursive: true, force: true }).catch(
        () => undefined,
      );
      throw error;
    }

    try {
      const clip = result.clips[0];
      if (!clip)
        throw new ClipProductionError(
          'CLIP_ENGINE_FAILED',
          'engine returned no clips',
        );
      const staged = await stageObject(
        createReadStream(clip.filePath),
        this.stagingDirectory,
        { signal: input.signal },
      );
      const filename = basename(clip.filePath);
      const metadata = {
        engine: result.engine,
        runId: result.runId,
        sourceArtifactId: input.sourceArtifactId,
        sourceSha256: source.artifact.sha256,
        requestedModel,
        model: result.model,
        provider: result.provider,
        cost: result.cost,
        boundaries: {
          startMs: clip.startMs,
          endMs: clip.endMs,
          durationMs: clip.durationMs,
        },
        title: clip.title,
        postTitle: clip.postTitle,
        caption: clip.caption,
        hashtags: clip.hashtags,
      };
      const media = await this.intake.accept({
        workId: input.workId,
        actorId: input.actorId,
        role: 'clip',
        origin: 'clipyyy',
        originRef: originRef ?? `clipyyy:run:${result.runId}`,
        filename,
        staged,
        metadata,
        signal: input.signal,
      });
      return {
        ...media,
        engine: result.engine,
        runId: result.runId,
        requestedModel,
        model: result.model,
        provider: result.provider,
        cost: result.cost,
      };
    } finally {
      await rm(jobDirectory, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }

  private async runWithOptionalFallback(
    request: ClipEngineRequest,
    fallbackModel: string | undefined,
  ): Promise<ClipEngineResult> {
    try {
      return await this.engine.produce(request);
    } catch (error) {
      if (!fallbackModel || !isAllowedClipModel(fallbackModel)) throw error;
      if (fallbackModel === request.model) throw error;
      if (
        !(error instanceof ClipEngineError) ||
        !['FAILED', 'TIMEOUT', 'NOT_INSTALLED'].includes(error.code)
      )
        throw error;
      if (request.signal?.aborted) throw error;
      try {
        return await this.engine.produce({
          ...request,
          model: fallbackModel,
        });
      } catch (fallbackError) {
        if (fallbackError instanceof ClipEngineError)
          throw new ClipProductionError(
            'CLIP_ENGINE_FAILED',
            `primary: ${error.message}; fallback: ${fallbackError.message}`,
          );
        throw fallbackError;
      }
    }
  }
}
