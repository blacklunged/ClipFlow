import { createReadStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { validateEditSpecSnapshot } from '../clips/composition/edit-spec.js';
import {
  LibraryError,
  type ClipLibrary,
  type ClipVersion,
  type RegisterAcceptedClipVersionInput,
} from '../clips/library/library.js';
import type {
  Mp4QualityChecker,
  Mp4QualityReport,
} from '../clips/quality/mp4-quality.js';
import { stageObject } from './stage-object.js';
import {
  type AcceptedMedia,
  type MediaIntake,
  MediaIntakeError,
} from './media-intake.js';
import {
  displayVideoGeometry,
  type NormalizedMediaProbe,
  primaryVideo,
} from './media-probe.js';
import type {
  ArtifactWithLink,
  WorkArtifactRepository,
} from './work-artifacts.js';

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
  id?: string;
  rank?: number;
  filePath: string;
  title: string;
  postTitle: string;
  caption: string;
  hashtags: string[];
  startMs: number;
  endMs: number;
  durationMs: number;
}

export interface ClipCandidateSegment {
  startMs: number;
  endMs: number;
  text: string;
}

export interface ClipFramingBox {
  startMs: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ClipFramingMap {
  mode: 'face' | 'center' | 'manual';
  sourceWidth: number;
  sourceHeight: number;
  boxes: ClipFramingBox[];
}

export interface ClipCandidate {
  id: string;
  rank: number;
  startMs: number;
  hookStartMs: number;
  punchlineStartMs: number;
  lastSentenceEndMs: number;
  endMs: number;
  title: string;
  sentences: ClipCandidateSegment[];
  framing: ClipFramingMap;
}

export interface ClipEngineResult {
  engine: { name: 'clipyyy'; version: string; revision: string };
  runId: string;
  requestedModel: ClipModel;
  model: ClipModel;
  provider: string;
  cost: ClipCost;
  clips: ProducedClip[];
  candidates: ClipCandidate[];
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
  | 'QUALITY_CHECK_FAILED'
  | 'CLIP_ENGINE_FAILED';

export class ClipProductionError extends Error {
  constructor(
    readonly code: ClipProductionErrorCode,
    readonly detail?: string,
    readonly quality?: Mp4QualityReport,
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
  quality?: Mp4QualityReport;
  version?: ClipVersion;
  engine: ClipEngineResult['engine'];
  runId: string | null;
  requestedModel: string;
  model: string;
  provider: string;
  cost: ClipCost;
}

export interface ClipSelectionInput {
  workId: string;
  actorId: string;
  sourceArtifactId: string;
  model?: string;
  fallbackModel?: string;
  options?: Partial<ClipEngineOptions>;
  signal?: AbortSignal;
}

export interface ClipSelectionResult {
  engine: ClipEngineResult['engine'];
  runId: string;
  requestedModel: string;
  model: string;
  provider: string;
  cost: ClipCost;
  candidates: ClipCandidate[];
  metadataSource: 'clipyyy-public' | 'clipflow-fallback';
}

export interface ClipTranscriptView {
  id: string;
  revision: number;
  audioArtifactId: string;
  segments: readonly {
    startMs: number;
    endMs: number;
    text: string;
  }[];
}

export interface ClipTranscriptCatalog {
  list(workId: string, actorId: string): Promise<readonly ClipTranscriptView[]>;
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

function requestFingerprint(input: {
  sourceArtifactId: string;
  sourceSha256: string;
  requestedModel: ClipModel;
  fallbackModel: ClipModel | undefined;
  options: ClipEngineOptions;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        operation: 'clipyyy',
        engineRevision: CLIPYYY_REVISION,
        sourceArtifactId: input.sourceArtifactId,
        sourceSha256: input.sourceSha256,
        requestedModel: input.requestedModel,
        fallbackModel: input.fallbackModel ?? null,
        options: input.options,
      }),
      'utf8',
    )
    .digest('hex');
}

function centeredFraming(
  sourceWidth: number,
  sourceHeight: number,
  aspect: ClipEngineOptions['aspect'],
  startMs: number,
): ClipFramingMap {
  const ratio = aspect === '4:5' ? 4 / 5 : aspect === '1:1' ? 1 : 9 / 16;
  let cropWidth: number;
  let cropHeight: number;
  if (sourceWidth / sourceHeight > ratio) {
    cropHeight = sourceHeight;
    cropWidth = Math.max(2, Math.floor((cropHeight * ratio) / 2) * 2);
  } else {
    cropWidth = sourceWidth;
    cropHeight = Math.max(2, Math.floor(cropWidth / ratio / 2) * 2);
  }
  return {
    mode: 'center',
    sourceWidth,
    sourceHeight,
    boxes: [
      {
        startMs,
        x: Math.floor((sourceWidth - cropWidth) / 2),
        y: Math.floor((sourceHeight - cropHeight) / 2),
        width: Math.min(sourceWidth, cropWidth),
        height: Math.min(sourceHeight, cropHeight),
      },
    ],
  };
}

function clipEditSpec(source: ArtifactWithLink, clip: ProducedClip) {
  return validateEditSpecSnapshot({
    schemaVersion: 1,
    kind: 'editSpec',
    sourceArtifactId: source.artifact.id,
    outputDurationMs: clip.durationMs,
    profileRef: null,
    inputFiles: [
      {
        id: source.artifact.id,
        sha256: source.artifact.sha256,
        sizeBytes: source.artifact.sizeBytes,
      },
    ],
    timeMap: [
      {
        inputFileId: source.artifact.id,
        sourceStartMs: clip.startMs,
        sourceEndMs: clip.endMs,
        outputStartMs: 0,
        outputEndMs: clip.durationMs,
      },
    ],
    effects: [],
  });
}

function metadataEditSpec(
  source: ArtifactWithLink,
  metadata: Record<string, unknown>,
) {
  const existing = metadata.editSpec;
  if (existing && typeof existing === 'object' && !Array.isArray(existing))
    return existing;
  const boundaries = metadata.boundaries;
  if (
    !boundaries ||
    typeof boundaries !== 'object' ||
    Array.isArray(boundaries)
  )
    throw new ClipProductionError(
      'CLIP_ENGINE_FAILED',
      'clip boundaries missing',
    );
  const values = boundaries as Record<string, unknown>;
  if (
    typeof values.startMs !== 'number' ||
    typeof values.endMs !== 'number' ||
    typeof values.durationMs !== 'number'
  )
    throw new ClipProductionError(
      'CLIP_ENGINE_FAILED',
      'clip boundaries invalid',
    );
  return clipEditSpec(source, {
    filePath: source.artifact.storageKey,
    title: '',
    postTitle: '',
    caption: '',
    hashtags: [],
    startMs: values.startMs,
    endMs: values.endMs,
    durationMs: values.durationMs,
  });
}

function clipResult(
  media: AcceptedMedia,
  quality: Mp4QualityReport | undefined,
  version: ClipVersion | undefined,
  fallback: {
    requestedModel: string;
    model: string;
    runId: string | null;
  },
): ClipProductionResult {
  const metadata = media.link.metadata;
  const reportedEngine = metadata.engine as
    | ClipEngineResult['engine']
    | undefined;
  return {
    ...media,
    reused: media.reused,
    ...(quality ? { quality } : {}),
    ...(version ? { version } : {}),
    engine: reportedEngine ?? {
      name: 'clipyyy',
      version: 'unknown',
      revision: CLIPYYY_REVISION,
    },
    runId: fallback.runId,
    requestedModel: String(metadata.requestedModel ?? fallback.requestedModel),
    model: String(metadata.model ?? fallback.model),
    provider: String(metadata.provider ?? 'unknown'),
    cost: (metadata.cost as ClipCost | undefined) ?? { status: 'unknown' },
  };
}

function storedQuality(value: unknown): Mp4QualityReport | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const quality = value as Partial<Mp4QualityReport>;
  if (
    typeof quality.passed !== 'boolean' ||
    !quality.observed ||
    typeof quality.observed !== 'object' ||
    !Array.isArray(quality.findings)
  )
    return undefined;
  return quality as Mp4QualityReport;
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
    private readonly qualityChecker?: Pick<Mp4QualityChecker, 'inspect'>,
    private readonly registrar?: Pick<ClipLibrary, 'registerAccepted'>,
    private readonly transcriptCatalog?: ClipTranscriptCatalog,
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
    const fingerprint = requestFingerprint({
      sourceArtifactId: source.artifact.id,
      sourceSha256: source.artifact.sha256,
      requestedModel,
      fallbackModel,
      options,
    });
    if (originRef) {
      const prior = await this.links.findByOrigin(
        input.workId,
        'clipyyy',
        originRef,
      );
      if (prior)
        return this.reusePrior({
          prior,
          source,
          fingerprint,
          requestedModel,
          signal: input.signal,
        });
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
      const quality = await this.inspect(
        clip.filePath,
        clip.durationMs,
        input.signal,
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
        fallbackModel: fallbackModel ?? null,
        options,
        provider: result.provider,
        cost: result.cost,
        requestFingerprint: fingerprint,
        boundaries: {
          startMs: clip.startMs,
          endMs: clip.endMs,
          durationMs: clip.durationMs,
        },
        title: clip.title,
        postTitle: clip.postTitle,
        caption: clip.caption,
        hashtags: clip.hashtags,
        editSpec: clipEditSpec(source, clip),
        ...(quality ? { quality } : {}),
      };
      try {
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
        const actualQuality = storedQuality(media.metadata.quality) ?? quality;
        const version = await this.registerAccepted(
          source,
          media,
          actualQuality,
          options,
        );
        return clipResult(media, actualQuality, version, {
          requestedModel,
          model: result.model,
          runId: result.runId,
        });
      } catch (error) {
        if (
          originRef &&
          error instanceof MediaIntakeError &&
          error.code === 'IDEMPOTENCY_CONFLICT'
        ) {
          const prior = await this.links.findByOrigin(
            input.workId,
            'clipyyy',
            originRef,
          );
          if (prior)
            return this.reusePrior({
              prior,
              source,
              fingerprint,
              requestedModel,
              signal: input.signal,
            });
        }
        throw error;
      }
    } finally {
      await rm(jobDirectory, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }

  async selectCandidates(
    input: ClipSelectionInput,
  ): Promise<ClipSelectionResult> {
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
    const jobDirectory = join(this.jobsDirectory, randomUUID());
    await mkdir(jobDirectory, { recursive: true, mode: 0o700 });
    try {
      const result = await this.runWithOptionalFallback(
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
      if (result.candidates.length === 0)
        return {
          engine: result.engine,
          runId: result.runId,
          requestedModel,
          model: result.model,
          provider: result.provider,
          cost: result.cost,
          candidates: await this.deriveLegacyCandidates(
            input.workId,
            input.actorId,
            source,
            result.clips,
            options,
          ),
          metadataSource: 'clipflow-fallback',
        };
      return {
        engine: result.engine,
        runId: result.runId,
        requestedModel,
        model: result.model,
        provider: result.provider,
        cost: result.cost,
        candidates: result.candidates,
        metadataSource: 'clipyyy-public',
      };
    } finally {
      await rm(jobDirectory, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }

  private async deriveLegacyCandidates(
    workId: string,
    actorId: string,
    source: ArtifactWithLink,
    clips: readonly ProducedClip[],
    options: ClipEngineOptions,
  ): Promise<ClipCandidate[]> {
    if (!this.transcriptCatalog)
      throw new ClipProductionError(
        'CLIP_ENGINE_FAILED',
        'clipyyy response has no structured metadata and ClipFlow transcription is unavailable',
      );
    const links = await this.links.list(workId, actorId);
    const transcripts = await this.transcriptCatalog.list(workId, actorId);
    const matching = transcripts.filter(
      (transcript) =>
        transcript.audioArtifactId === source.artifact.id ||
        links.some(
          (item) =>
            item.artifact.id === transcript.audioArtifactId &&
            item.link.origin === 'extractedAudio' &&
            item.link.metadata.sourceArtifactId === source.artifact.id &&
            item.link.metadata.sourceSha256 === source.artifact.sha256,
        ),
    );
    if (matching.length === 0)
      throw new ClipProductionError(
        'CLIP_ENGINE_FAILED',
        'clipyyy response has no structured metadata and ClipFlow transcription is unavailable',
      );
    const probe = source.link.metadata.probe as
      | NormalizedMediaProbe
      | undefined;
    const video = primaryVideo(probe);
    const geometry = video ? displayVideoGeometry(video) : undefined;
    if (!geometry)
      throw new ClipProductionError(
        'CLIP_ENGINE_FAILED',
        'source geometry is unavailable for clip framing',
      );
    const candidates: ClipCandidate[] = [];
    for (const [index, clip] of clips.entries()) {
      let selected:
        | {
            transcript: ClipTranscriptView;
            sentences: ClipTranscriptView['segments'];
          }
        | undefined;
      for (const transcript of matching) {
        const sentences = transcript.segments
          .filter(
            (segment) =>
              segment.startMs >= clip.startMs &&
              segment.endMs <= clip.endMs &&
              segment.text.trim().length > 0,
          )
          .sort(
            (left, right) =>
              left.startMs - right.startMs || left.endMs - right.endMs,
          );
        if (
          sentences.length > 0 &&
          (!selected || sentences.length > selected.sentences.length)
        )
          selected = { transcript, sentences };
      }
      if (!selected) continue;
      const first = selected
        .sentences[0] as ClipTranscriptView['segments'][number];
      const last = selected.sentences.at(
        -1,
      ) as ClipTranscriptView['segments'][number];
      const hookStartMs = Math.max(clip.startMs, first.startMs);
      const lastSentenceEndMs = Math.min(clip.endMs, last.endMs);
      let punchlineStartMs = Math.max(hookStartMs, last.startMs);
      if (punchlineStartMs >= lastSentenceEndMs)
        punchlineStartMs = Math.max(
          hookStartMs,
          Math.min(lastSentenceEndMs - 1, hookStartMs + 1),
        );
      if (
        hookStartMs >= punchlineStartMs ||
        punchlineStartMs > lastSentenceEndMs ||
        lastSentenceEndMs > clip.endMs
      )
        continue;
      candidates.push({
        id: clip.id ?? `legacy-clip-${clip.rank ?? index + 1}`,
        rank: clip.rank ?? index + 1,
        startMs: clip.startMs,
        hookStartMs,
        punchlineStartMs,
        lastSentenceEndMs,
        endMs: clip.endMs,
        title: clip.title,
        sentences: selected.sentences.map((sentence) => ({
          startMs: sentence.startMs,
          endMs: sentence.endMs,
          text: sentence.text.trim(),
        })),
        framing: centeredFraming(
          geometry.width,
          geometry.height,
          options.aspect,
          clip.startMs,
        ),
      });
    }
    if (candidates.length === 0)
      throw new ClipProductionError(
        'CLIP_ENGINE_FAILED',
        'no ClipFlow transcript sentences fit the clipyyy intervals',
      );
    return candidates;
  }

  private async reusePrior(input: {
    prior: ArtifactWithLink;
    source: ArtifactWithLink;
    fingerprint: string;
    requestedModel: string;
    signal?: AbortSignal;
  }): Promise<ClipProductionResult> {
    const metadata = input.prior.link.metadata;
    const priorSource = metadata.sourceArtifactId;
    const storedFingerprint = metadata.requestFingerprint;
    if (
      (priorSource !== undefined && priorSource !== input.source.artifact.id) ||
      (storedFingerprint !== undefined &&
        storedFingerprint !== input.fingerprint)
    )
      throw new ClipProductionError(
        'IDEMPOTENCY_CONFLICT',
        'idempotency key belongs to another request',
      );
    const accepted: AcceptedMedia = {
      ...input.prior,
      reused: true,
      metadata,
    };
    const boundaries = metadata.boundaries as
      | { durationMs?: unknown }
      | undefined;
    const quality =
      storedQuality(metadata.quality) ??
      (await this.inspect(
        input.prior.artifact.storageKey,
        typeof boundaries?.durationMs === 'number'
          ? boundaries.durationMs
          : undefined,
        input.signal,
      ));
    const version = await this.registerAccepted(
      input.source,
      accepted,
      quality,
      metadata.options as ClipEngineOptions | undefined,
    );
    return clipResult(accepted, quality, version, {
      requestedModel: input.requestedModel,
      model: input.requestedModel,
      runId: null,
    });
  }

  private async inspect(
    path: string,
    durationMs: number | undefined,
    signal?: AbortSignal,
  ): Promise<Mp4QualityReport | undefined> {
    if (!this.qualityChecker) return undefined;
    const quality = await this.qualityChecker.inspect(
      path,
      {
        allowedVideoCodecs: ['h264'],
        ...(durationMs === undefined ? {} : { durationMs }),
      },
      signal,
    );
    if (!quality.passed)
      throw new ClipProductionError(
        'QUALITY_CHECK_FAILED',
        'clip quality check failed',
        quality,
      );
    return quality;
  }

  private async registerAccepted(
    source: ArtifactWithLink,
    media: AcceptedMedia,
    quality: Mp4QualityReport | undefined,
    options: ClipEngineOptions | undefined,
  ): Promise<ClipVersion | undefined> {
    if (!this.registrar) return undefined;
    if (!quality)
      throw new ClipProductionError(
        'QUALITY_CHECK_FAILED',
        'clip quality report is required',
      );
    const metadata = media.link.metadata;
    const render = {
      ...metadata,
      ...(options ? { options } : {}),
      editSpec: metadataEditSpec(source, metadata),
      quality,
    };
    const registration: RegisterAcceptedClipVersionInput = {
      workId: media.link.workId,
      actorId: media.link.actorId,
      linkId: media.link.id,
      artifactId: media.artifact.id,
      sha256: media.artifact.sha256,
      sizeBytes: media.artifact.sizeBytes,
      clipId: null,
      producerStepId: null,
      provenance: { kind: 'clipyyy' },
      quality,
      snapshot: {
        profile: null,
        render,
        inputs: [
          {
            artifactId: source.artifact.id,
            sha256: source.artifact.sha256,
            sizeBytes: source.artifact.sizeBytes,
          },
        ],
        captions: null,
      },
    };
    try {
      return (await this.registrar.registerAccepted(registration)).version;
    } catch (error) {
      if (
        error instanceof LibraryError &&
        error.code === 'REGISTRATION_CONFLICT'
      )
        throw new ClipProductionError(
          'IDEMPOTENCY_CONFLICT',
          'clip registration conflicts with the existing delivery',
        );
      throw error;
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
