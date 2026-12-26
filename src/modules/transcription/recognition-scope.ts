import type { PipelineStepStatus } from '../pipeline/step-state.js';
import type { WorkRepository } from '../pipeline/work.js';
import {
  AudioExtractionError,
  type AudioTrackDescriptor,
  selectAudioTrack,
} from '../sources/audio-extraction.js';
import type {
  ArtifactWithLink,
  MediaRole,
  WorkArtifactRepository,
} from '../sources/work-artifacts.js';
import type {
  TranscriptCacheIdentity,
  TranscriptTimeRange,
} from './cache-coverage.js';
import { CLIPYYY_NORMALIZATION_VERSION } from './clipyyy-normalization.js';
import {
  CLIPYYY_ASR_IDENTITY,
  CLIPYYY_ASR_LANGUAGE,
  CLIPYYY_ASR_MODEL,
  type ClipyyyAsrResources,
} from './clipyyy-profile.js';

export const LOCAL_ASR_COST = {
  currency: 'USD',
  amountMicros: '0',
} as const;

export type RecognitionScopeMode = 'full' | 'selection';

export interface RecognitionScopeSelectionInput {
  readonly sourceArtifactId: string;
  readonly mode: RecognitionScopeMode;
  readonly trackIndex?: number;
  readonly streamIndex?: number;
  readonly startMs?: number;
  readonly endMs?: number;
}

export interface RecognitionScopeRequest
  extends RecognitionScopeSelectionInput {
  readonly workId: string;
  readonly actorId: string;
}

export interface RecognitionScopeExecuteRequest
  extends RecognitionScopeRequest {
  readonly idempotencyKey: string;
}

export type RecognitionScopeErrorCode =
  | 'WORK_NOT_FOUND'
  | 'SOURCE_NOT_FOUND'
  | 'INVALID_RECOGNITION_SCOPE'
  | 'INVALID_TRACK_SELECTION'
  | 'AUDIO_TRACK_NOT_FOUND'
  | 'INVALID_RANGE'
  | 'SOURCE_DURATION_UNAVAILABLE';

export class RecognitionScopeError extends Error {
  constructor(
    readonly code: RecognitionScopeErrorCode,
    readonly field?: string,
    readonly detail?: string,
  ) {
    super(code);
    this.name = 'RecognitionScopeError';
  }
}

export interface RecognitionTrackView {
  readonly trackIndex: number;
  readonly streamIndex: number;
  readonly codec: string | null;
  readonly language: string | null;
  readonly channels: number | null;
  readonly sampleRate: number | null;
  readonly label: string;
}

export interface RecognitionScopePlanView {
  readonly workId: string;
  readonly source: {
    readonly artifactId: string;
    readonly filename: string;
    readonly role: MediaRole;
    readonly sha256: string;
    readonly durationMs: number | null;
  };
  readonly tracks: readonly RecognitionTrackView[];
  readonly selectedTrack: RecognitionTrackView;
  readonly scope: {
    readonly mode: RecognitionScopeMode;
    readonly startMs: number | null;
    readonly endMs: number | null;
    readonly durationMs: number | null;
  };
  readonly directCost: typeof LOCAL_ASR_COST;
  readonly amortizedCost: 'unknown';
  readonly provider: {
    readonly name: 'clipyyy';
    readonly model: typeof CLIPYYY_ASR_MODEL;
    readonly language: typeof CLIPYYY_ASR_LANGUAGE;
    readonly available: boolean;
    readonly reason: string | null;
  };
  readonly manualImportAvailable: true;
  readonly coverage: {
    readonly cacheKey: string;
    readonly cacheHit: boolean;
    readonly requestedIntervals: readonly TranscriptTimeRange[];
    readonly coveredIntervals: readonly TranscriptTimeRange[];
    readonly missingIntervals: readonly TranscriptTimeRange[];
    readonly matchingRecordIds: readonly string[];
  } | null;
}

export interface RecognitionScopeSnapshot {
  readonly identity: TranscriptCacheIdentity;
  readonly interval: TranscriptTimeRange;
}

export interface RecognitionOperationPayload {
  readonly id: string;
  readonly status: PipelineStepStatus;
  readonly error: { code: string } | null;
  readonly resultRef: { transcriptId: string; revision: number } | null;
  readonly resultState: 'complete' | 'partial' | 'empty' | null;
  readonly conflictCount: number;
  readonly resources: (ClipyyyAsrResources & { errorCount: number }) | null;
  readonly directCost: typeof LOCAL_ASR_COST;
  readonly amortizedCost: 'unknown';
  readonly manualImportAvailable: true;
}

export interface RecognitionExecutionPayload {
  readonly created: boolean;
  readonly operation: RecognitionOperationPayload;
}

export interface RecognitionOperationsPort {
  coverage(
    workId: string,
    snapshot: RecognitionScopeSnapshot,
  ): Promise<NonNullable<RecognitionScopePlanView['coverage']>>;
  enqueue(
    workId: string,
    actorId: string,
    key: string,
    snapshot: RecognitionScopeSnapshot,
  ): Promise<RecognitionExecutionPayload>;
  get(
    workId: string,
    actorId: string,
    operationId: string,
  ): Promise<RecognitionOperationPayload>;
  cancel(
    workId: string,
    actorId: string,
    operationId: string,
  ): Promise<RecognitionOperationPayload>;
  unavailableReason(): Promise<string | null>;
}

export interface RecognitionScopeServiceDependencies {
  readonly works: Pick<WorkRepository, 'get'>;
  readonly links: Pick<WorkArtifactRepository, 'list'>;
  readonly recognition: RecognitionOperationsPort;
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeNonnegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function safePositiveInteger(value: unknown): number | null {
  const parsed = safeNonnegativeInteger(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0)
    throw new RecognitionScopeError('INVALID_RECOGNITION_SCOPE', field);
  return value;
}

function optionalSelector(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = safeNonnegativeInteger(value);
  if (parsed === null)
    throw new RecognitionScopeError('INVALID_TRACK_SELECTION', field);
  return parsed;
}

function scopeInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = safeNonnegativeInteger(value);
  if (parsed === null) throw new RecognitionScopeError('INVALID_RANGE', field);
  return parsed;
}

function parseTextInteger(
  value: unknown,
  field: string,
  code:
    | 'INVALID_TRACK_SELECTION'
    | 'INVALID_RECOGNITION_SCOPE'
    | 'INVALID_RANGE',
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value))
    throw new RecognitionScopeError(code, field);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed))
    throw new RecognitionScopeError(code, field);
  return parsed;
}

function parseMode(value: unknown): RecognitionScopeMode {
  if (value === 'full' || value === 'selection') return value;
  throw new RecognitionScopeError('INVALID_RECOGNITION_SCOPE', 'mode');
}

export function parseRecognitionScopeQuery(
  query: UnknownRecord,
): RecognitionScopeSelectionInput {
  const allowed = new Set([
    'sourceArtifactId',
    'mode',
    'trackIndex',
    'streamIndex',
    'startMs',
    'endMs',
  ]);
  for (const key of Object.keys(query)) {
    if (!allowed.has(key))
      throw new RecognitionScopeError('INVALID_RECOGNITION_SCOPE', key);
  }
  const sourceArtifactId = requiredText(
    query.sourceArtifactId,
    'sourceArtifactId',
  );
  const mode = parseMode(query.mode);
  const trackIndex = parseTextInteger(
    query.trackIndex,
    'trackIndex',
    'INVALID_TRACK_SELECTION',
  );
  const streamIndex = parseTextInteger(
    query.streamIndex,
    'streamIndex',
    'INVALID_TRACK_SELECTION',
  );
  const parsedStart = parseTextInteger(
    query.startMs,
    'startMs',
    'INVALID_RANGE',
  );
  const parsedEnd = parseTextInteger(query.endMs, 'endMs', 'INVALID_RANGE');
  const startMs = parsedStart;
  const endMs = parsedEnd;
  return {
    sourceArtifactId,
    mode,
    ...(trackIndex === undefined ? {} : { trackIndex }),
    ...(streamIndex === undefined ? {} : { streamIndex }),
    ...(startMs === undefined ? {} : { startMs }),
    ...(endMs === undefined ? {} : { endMs }),
  };
}

export function parseRecognitionExecuteBody(value: unknown): {
  readonly selection: RecognitionScopeSelectionInput;
} {
  if (!isRecord(value))
    throw new RecognitionScopeError('INVALID_RECOGNITION_SCOPE', 'body');
  const allowed = new Set([
    'sourceArtifactId',
    'mode',
    'trackIndex',
    'streamIndex',
    'startMs',
    'endMs',
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key))
      throw new RecognitionScopeError('INVALID_RECOGNITION_SCOPE', key);
  }
  const sourceArtifactId = requiredText(
    value.sourceArtifactId,
    'sourceArtifactId',
  );
  const mode = parseMode(value.mode);
  const trackIndex = optionalSelector(value.trackIndex, 'trackIndex');
  const streamIndex = optionalSelector(value.streamIndex, 'streamIndex');
  const startMs = scopeInteger(value.startMs, 'startMs');
  const endMs = scopeInteger(value.endMs, 'endMs');
  return {
    selection: {
      sourceArtifactId,
      mode,
      ...(trackIndex === undefined ? {} : { trackIndex }),
      ...(streamIndex === undefined ? {} : { streamIndex }),
      ...(startMs === undefined ? {} : { startMs }),
      ...(endMs === undefined ? {} : { endMs }),
    },
  };
}

function sourceDurationMs(source: ArtifactWithLink): number | null {
  const probe = isRecord(source.link.metadata.probe)
    ? source.link.metadata.probe
    : null;
  const candidates = [probe?.durationMs, source.link.metadata.durationMs];
  for (const candidate of candidates) {
    const durationMs = safePositiveInteger(candidate);
    if (durationMs !== null) return durationMs;
  }
  return null;
}

function sourceTracks(source: ArtifactWithLink): AudioTrackDescriptor[] {
  const probe = isRecord(source.link.metadata.probe)
    ? source.link.metadata.probe
    : null;
  if (probe && Array.isArray(probe.streams)) {
    const tracks: AudioTrackDescriptor[] = [];
    for (const item of probe.streams) {
      if (!isRecord(item) || item.kind !== 'audio') continue;
      const streamIndex = safeNonnegativeInteger(item.index);
      if (streamIndex === null) continue;
      tracks.push({
        trackIndex: tracks.length,
        streamIndex,
        codec: text(item.codec),
        language: text(item.language),
        channels: safePositiveInteger(item.channels),
        sampleRate: safePositiveInteger(item.sampleRate),
      });
    }
    if (tracks.length > 0) return tracks;
  }

  const stored = isRecord(source.link.metadata.track)
    ? source.link.metadata.track
    : null;
  if (!stored) return [];
  const trackIndex = safeNonnegativeInteger(stored.trackIndex);
  const streamIndex = safeNonnegativeInteger(stored.streamIndex);
  if (trackIndex === null || streamIndex === null) return [];
  return [
    {
      trackIndex,
      streamIndex,
      codec: text(stored.codec),
      language: text(stored.language) ?? text(source.link.metadata.language),
      channels: safePositiveInteger(stored.channels),
      sampleRate: safePositiveInteger(stored.sampleRate),
    },
  ];
}

function channelLabel(channels: number | null): string | null {
  if (channels === null) return null;
  const mod10 = channels % 10;
  const mod100 = channels % 100;
  const noun =
    mod10 === 1 && mod100 !== 11
      ? 'канал'
      : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)
        ? 'канала'
        : 'каналов';
  return `${channels} ${noun}`;
}

function trackLabel(track: AudioTrackDescriptor): string {
  const parts = [`дорожка ${track.trackIndex}`, `поток ${track.streamIndex}`];
  if (track.codec) parts.push(track.codec.toUpperCase());
  if (track.language) parts.push(track.language);
  const channels = channelLabel(track.channels);
  if (channels) parts.push(channels);
  if (track.sampleRate !== null) {
    const kilohertz = track.sampleRate / 1000;
    const value = Number.isInteger(kilohertz)
      ? String(kilohertz)
      : kilohertz.toFixed(1);
    parts.push(`${value} кГц`);
  }
  return parts.join(' · ');
}

function toTrackView(track: AudioTrackDescriptor): RecognitionTrackView {
  return { ...track, label: trackLabel(track) };
}

function identityFor(
  source: ArtifactWithLink,
  track: AudioTrackDescriptor,
): TranscriptCacheIdentity {
  return {
    sourceArtifactId: source.artifact.id,
    sourceSha256: source.artifact.sha256,
    audioRef: `artifact:${source.artifact.sha256}:track:${track.trackIndex}:stream:${track.streamIndex}`,
    trackIndex: track.trackIndex,
    streamIndex: track.streamIndex,
    language: CLIPYYY_ASR_LANGUAGE,
    contractVersion: 'clipyyy-transcribe-v1',
    normalizationVersion: CLIPYYY_NORMALIZATION_VERSION,
    asr: CLIPYYY_ASR_IDENTITY,
  };
}

function selectedTrackFor(
  tracks: readonly AudioTrackDescriptor[],
  selection: Pick<RecognitionScopeRequest, 'trackIndex' | 'streamIndex'>,
): AudioTrackDescriptor {
  if (
    selection.trackIndex === undefined &&
    selection.streamIndex === undefined
  ) {
    const first = tracks[0];
    if (first) return first;
    throw new RecognitionScopeError('AUDIO_TRACK_NOT_FOUND');
  }
  try {
    return selectAudioTrack(tracks, {
      ...(selection.trackIndex === undefined
        ? {}
        : { trackIndex: selection.trackIndex }),
      ...(selection.streamIndex === undefined
        ? {}
        : { streamIndex: selection.streamIndex }),
    });
  } catch (error) {
    if (error instanceof AudioExtractionError)
      throw new RecognitionScopeError(
        error.code === 'INVALID_TRACK_SELECTION'
          ? 'INVALID_TRACK_SELECTION'
          : 'AUDIO_TRACK_NOT_FOUND',
        error.code === 'INVALID_TRACK_SELECTION'
          ? 'trackIndex'
          : selection.streamIndex === undefined
            ? 'trackIndex'
            : 'streamIndex',
        error.detail,
      );
    throw error;
  }
}

interface ResolvedRecognitionScope {
  readonly workId: string;
  readonly actorId: string;
  readonly source: ArtifactWithLink;
  readonly sourceDurationMs: number | null;
  readonly tracks: readonly RecognitionTrackView[];
  readonly selectedTrack: AudioTrackDescriptor;
  readonly interval: TranscriptTimeRange | null;
}

export class RecognitionScopeService {
  constructor(
    private readonly dependencies: RecognitionScopeServiceDependencies,
  ) {}

  async plan(
    input: RecognitionScopeRequest,
  ): Promise<RecognitionScopePlanView> {
    const resolved = await this.resolve(input);
    const reason = await this.dependencies.recognition.unavailableReason();
    const coverage = resolved.interval
      ? await this.dependencies.recognition.coverage(resolved.workId, {
          identity: identityFor(resolved.source, resolved.selectedTrack),
          interval: resolved.interval,
        })
      : null;

    return {
      workId: resolved.workId,
      source: {
        artifactId: resolved.source.artifact.id,
        filename: resolved.source.link.filename,
        role: resolved.source.link.role,
        sha256: resolved.source.artifact.sha256,
        durationMs: resolved.sourceDurationMs,
      },
      tracks: resolved.tracks,
      selectedTrack: toTrackView(resolved.selectedTrack),
      scope: {
        mode: input.mode,
        startMs: resolved.interval?.startMs ?? null,
        endMs: resolved.interval?.endMs ?? null,
        durationMs:
          resolved.interval === null
            ? null
            : resolved.interval.endMs - resolved.interval.startMs,
      },
      directCost: LOCAL_ASR_COST,
      amortizedCost: 'unknown',
      provider: {
        name: 'clipyyy',
        model: CLIPYYY_ASR_MODEL,
        language: CLIPYYY_ASR_LANGUAGE,
        available: reason === null,
        reason,
      },
      manualImportAvailable: true,
      coverage,
    };
  }

  async execute(
    input: RecognitionScopeExecuteRequest,
  ): Promise<RecognitionExecutionPayload> {
    const resolved = await this.resolve(input);
    if (!resolved.interval)
      throw new RecognitionScopeError('SOURCE_DURATION_UNAVAILABLE', 'scope');
    return this.dependencies.recognition.enqueue(
      resolved.workId,
      resolved.actorId,
      input.idempotencyKey,
      {
        identity: identityFor(resolved.source, resolved.selectedTrack),
        interval: resolved.interval,
      },
    );
  }

  getOperation(workId: string, actorId: string, operationId: string) {
    return this.dependencies.recognition.get(workId, actorId, operationId);
  }

  cancel(workId: string, actorId: string, operationId: string) {
    return this.dependencies.recognition.cancel(workId, actorId, operationId);
  }

  private async resolve(
    input: RecognitionScopeRequest,
  ): Promise<ResolvedRecognitionScope> {
    const workId = requiredText(input.workId, 'workId');
    const actorId = requiredText(input.actorId, 'actorId');
    const sourceArtifactId = requiredText(
      input.sourceArtifactId,
      'sourceArtifactId',
    );
    const mode = parseMode(input.mode);
    const trackIndex = optionalSelector(input.trackIndex, 'trackIndex');
    const streamIndex = optionalSelector(input.streamIndex, 'streamIndex');

    const work = await this.dependencies.works.get(workId, actorId);
    if (!work) throw new RecognitionScopeError('WORK_NOT_FOUND');
    const links = await this.dependencies.links.list(workId, actorId);
    const source = links.find(
      (item) =>
        item.artifact.id === sourceArtifactId &&
        (item.link.role === 'video' || item.link.role === 'audio'),
    );
    if (!source)
      throw new RecognitionScopeError('SOURCE_NOT_FOUND', 'sourceArtifactId');

    const tracks = sourceTracks(source);
    if (tracks.length === 0)
      throw new RecognitionScopeError(
        'AUDIO_TRACK_NOT_FOUND',
        'sourceArtifactId',
        'source has no audio tracks',
      );
    const selectedTrack = selectedTrackFor(tracks, {
      ...(trackIndex === undefined ? {} : { trackIndex }),
      ...(streamIndex === undefined ? {} : { streamIndex }),
    });
    const durationMs = sourceDurationMs(source);
    const hasStart = input.startMs !== undefined;
    const hasEnd = input.endMs !== undefined;
    let interval: TranscriptTimeRange | null;
    if (mode === 'full') {
      if (hasStart || hasEnd)
        throw new RecognitionScopeError(
          'INVALID_RANGE',
          hasStart ? 'startMs' : 'endMs',
        );
      interval = durationMs === null ? null : { startMs: 0, endMs: durationMs };
    } else {
      if (!hasStart || !hasEnd)
        throw new RecognitionScopeError(
          'INVALID_RANGE',
          hasStart ? 'endMs' : 'startMs',
        );
      const startMs = scopeInteger(input.startMs, 'startMs');
      const endMs = scopeInteger(input.endMs, 'endMs');
      if (startMs === undefined || endMs === undefined)
        throw new RecognitionScopeError('INVALID_RANGE', 'mode');
      if (durationMs === null)
        throw new RecognitionScopeError(
          'SOURCE_DURATION_UNAVAILABLE',
          'sourceArtifactId',
        );
      if (startMs < 0 || endMs <= startMs || endMs > durationMs)
        throw new RecognitionScopeError('INVALID_RANGE', 'bounds');
      interval = { startMs, endMs };
    }

    return {
      workId,
      actorId,
      source,
      sourceDurationMs: durationMs,
      tracks: tracks.map(toTrackView),
      selectedTrack,
      interval,
    };
  }
}
