import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import type { AcceptedObject } from './accepted-object.js';
import type { AcceptedMedia, MediaIntake } from './media-intake.js';
import { stageObject, type StagedObject } from './stage-object.js';
import type {
  ArtifactWithLink,
  MediaOrigin,
  WorkArtifact,
  WorkArtifactRepository,
} from './work-artifacts.js';

export const AUDIO_SOURCE_PREPARATION_VERSION = 'audio-source-v1';
export const AUDIO_EXTRACTION_PROFILE = 'asr-wav-16k-mono';
export const AUDIO_EXTRACTION_VERSION = 'audio-extract-v1';

export interface AudioRange {
  readonly startMs: number;
  readonly endMs: number;
}

export interface AudioTrackSelection {
  /** Zero-based position among audio streams in container order. */
  readonly trackIndex?: number;
  /** Absolute ffprobe stream index, validated against audio streams only. */
  readonly streamIndex?: number;
}

export interface AudioTrackDescriptor {
  readonly trackIndex: number;
  readonly streamIndex: number;
  readonly codec: string | null;
  readonly language: string | null;
  readonly channels: number | null;
  readonly sampleRate: number | null;
}

export interface AudioSourceInspection {
  readonly durationMs: number;
  readonly startTimeMs: number | null;
  readonly tracks: readonly AudioTrackDescriptor[];
}

export interface AudioPreparationParameters {
  readonly mode: 'extract' | 'passthrough';
  readonly profile: string;
  readonly version: string;
  readonly format: string | null;
  readonly codec: string | null;
  readonly sampleRateHz: number | null;
  readonly channels: number | null;
}

export interface AudioExtractionRequest {
  readonly sourcePath: string;
  readonly sourceStartTimeMs: number | null;
  readonly streamIndex: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly signal?: AbortSignal;
}

export interface ExtractedAudioFile {
  readonly filePath: string;
  readonly mediaType: string;
  readonly durationMs: number;
  cleanup(): Promise<void>;
}

export interface AudioExtractionMedia {
  readonly preparation: AudioPreparationParameters;
  inspectSource(
    sourcePath: string,
    signal?: AbortSignal,
  ): Promise<AudioSourceInspection>;
  extract(request: AudioExtractionRequest): Promise<ExtractedAudioFile>;
}

export interface AudioRangeInput {
  readonly startMs: number;
  readonly endMs: number;
  readonly paddingMs?: number;
  readonly sourceDurationMs: number;
}

export interface CalculatedAudioRange {
  readonly requested: AudioRange;
  readonly actual: AudioRange;
  readonly paddingMs: number;
  readonly offsetMs: number;
  readonly durationMs: number;
}

export interface AudioExtractionOriginInput {
  readonly sourceArtifactId: string;
  readonly sourceSha256: string;
  readonly sourceDurationMs: number;
  readonly track: AudioTrackDescriptor;
  readonly requestedRange: AudioRange;
  readonly actualRange: AudioRange;
  readonly paddingMs: number;
  readonly offsetMs: number;
  readonly preparation: AudioPreparationParameters;
}

export type AudioExtractionErrorCode =
  | 'NOT_FOUND'
  | 'INVALID_SOURCE'
  | 'INVALID_TRACK_SELECTION'
  | 'AUDIO_TRACK_NOT_FOUND'
  | 'INVALID_RANGE'
  | 'AUDIO_RANGE_EMPTY'
  | 'SOURCE_DURATION_UNAVAILABLE'
  | 'INVALID_OFFSET'
  | 'EXTRACTION_FAILED'
  | 'ABORTED'
  | 'TIMEOUT';

export class AudioExtractionError extends Error {
  constructor(
    readonly code: AudioExtractionErrorCode,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

export interface PrepareAudioInput {
  readonly workId: string;
  readonly actorId: string;
  readonly sourceArtifactId: string;
  readonly track?: AudioTrackSelection;
  readonly startMs?: number;
  readonly endMs?: number;
  readonly paddingMs?: number;
  readonly offsetMs?: number;
  readonly signal?: AbortSignal;
}

export interface AcceptStandaloneAudioInput {
  readonly workId: string;
  readonly actorId: string;
  readonly origin: Exclude<MediaOrigin, 'extractedAudio'>;
  readonly originRef?: string;
  readonly filename: string;
  readonly staged: StagedObject;
  readonly offsetMs?: number;
  readonly metadata?: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface PreparedAudio {
  readonly artifact: AcceptedObject;
  readonly link: WorkArtifact;
  readonly reused: boolean;
  readonly metadata: Record<string, unknown>;
  readonly sourceArtifactId: string;
  readonly sourceSha256: string;
  readonly track: AudioTrackDescriptor;
  readonly language: string | null;
  readonly requestedRange: AudioRange | null;
  readonly actualRange: AudioRange | null;
  readonly paddingMs: number;
  readonly offsetMs: number;
  readonly durationMs: number;
  readonly preparation: AudioPreparationParameters;
}

export interface AudioPreparationServiceDependencies {
  readonly links: WorkArtifactRepository;
  readonly intake: MediaIntake;
  readonly media: AudioExtractionMedia;
  readonly stagingDirectory: string;
}

function assertSafeInteger(
  value: number,
  code: AudioExtractionErrorCode,
  name: string,
): number {
  if (!Number.isSafeInteger(value))
    throw new AudioExtractionError(code, `${name} must be a safe integer`);
  return value;
}

function assertNonnegativeInteger(
  value: number,
  code: AudioExtractionErrorCode,
  name: string,
): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new AudioExtractionError(
      code,
      `${name} must be a nonnegative safe integer`,
    );
  return value;
}

export function calculateAudioRange(
  input: AudioRangeInput,
): CalculatedAudioRange {
  const sourceDurationMs = assertSafeInteger(
    input.sourceDurationMs,
    'SOURCE_DURATION_UNAVAILABLE',
    'sourceDurationMs',
  );
  if (sourceDurationMs <= 0)
    throw new AudioExtractionError(
      'SOURCE_DURATION_UNAVAILABLE',
      'source duration must be positive',
    );

  const startMs = assertSafeInteger(input.startMs, 'INVALID_RANGE', 'startMs');
  const endMs = assertSafeInteger(input.endMs, 'INVALID_RANGE', 'endMs');
  const paddingMs = assertNonnegativeInteger(
    input.paddingMs ?? 0,
    'INVALID_RANGE',
    'paddingMs',
  );
  if (startMs < 0 || endMs <= startMs)
    throw new AudioExtractionError(
      'INVALID_RANGE',
      'expected 0 <= startMs < endMs',
    );
  if (startMs >= sourceDurationMs)
    throw new AudioExtractionError(
      'AUDIO_RANGE_EMPTY',
      'requested range starts after source duration',
    );

  const actualStartMs = paddingMs >= startMs ? 0 : startMs - paddingMs;
  const actualEndMs =
    endMs >= sourceDurationMs || paddingMs >= sourceDurationMs - endMs
      ? sourceDurationMs
      : endMs + paddingMs;
  if (actualEndMs <= actualStartMs)
    throw new AudioExtractionError(
      'AUDIO_RANGE_EMPTY',
      'range is empty after clipping to source duration',
    );

  return {
    requested: { startMs, endMs },
    actual: { startMs: actualStartMs, endMs: actualEndMs },
    paddingMs,
    offsetMs: actualStartMs,
    durationMs: actualEndMs - actualStartMs,
  };
}

export function selectAudioTrack(
  tracks: readonly AudioTrackDescriptor[],
  selection: AudioTrackSelection = {},
): AudioTrackDescriptor {
  if (selection.trackIndex !== undefined && selection.streamIndex !== undefined)
    throw new AudioExtractionError(
      'INVALID_TRACK_SELECTION',
      'choose either trackIndex or streamIndex',
    );
  if (selection.trackIndex !== undefined)
    assertNonnegativeInteger(
      selection.trackIndex,
      'INVALID_TRACK_SELECTION',
      'trackIndex',
    );
  if (selection.streamIndex !== undefined)
    assertNonnegativeInteger(
      selection.streamIndex,
      'INVALID_TRACK_SELECTION',
      'streamIndex',
    );

  const selected =
    selection.streamIndex !== undefined
      ? tracks.find((track) => track.streamIndex === selection.streamIndex)
      : tracks.find(
          (track) => track.trackIndex === (selection.trackIndex ?? 0),
        );
  if (!selected)
    throw new AudioExtractionError(
      'AUDIO_TRACK_NOT_FOUND',
      selection.streamIndex !== undefined
        ? `streamIndex ${selection.streamIndex}`
        : `trackIndex ${selection.trackIndex ?? 0}`,
    );
  return selected;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort())
      result[key] = canonicalize((value as Record<string, unknown>)[key]);
    return result;
  }
  return value;
}

export function buildAudioExtractionOriginRef(
  input: AudioExtractionOriginInput,
): string {
  const payload = canonicalize({
    sourceArtifactId: input.sourceArtifactId,
    sourceSha256: input.sourceSha256,
    sourceDurationMs: input.sourceDurationMs,
    track: input.track,
    requestedRange: input.requestedRange,
    actualRange: input.actualRange,
    paddingMs: input.paddingMs,
    offsetMs: input.offsetMs,
    preparation: input.preparation,
  });
  const digest = createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
  return `extracted-audio:${digest}`;
}

function validateOffsetMs(value: number | undefined): number {
  if (value === undefined) return 0;
  return assertNonnegativeInteger(value, 'INVALID_OFFSET', 'offsetMs');
}

function passthroughPreparation(
  sourceMediaType: string,
  track: AudioTrackDescriptor,
): AudioPreparationParameters {
  return {
    mode: 'passthrough',
    profile: 'existing-audio',
    version: AUDIO_SOURCE_PREPARATION_VERSION,
    format: sourceMediaType,
    codec: track.codec,
    sampleRateHz: track.sampleRate,
    channels: track.channels,
  };
}

function buildAudioMetadata(
  descriptor: Pick<
    PreparedAudio,
    | 'sourceArtifactId'
    | 'sourceSha256'
    | 'track'
    | 'language'
    | 'requestedRange'
    | 'actualRange'
    | 'paddingMs'
    | 'offsetMs'
    | 'durationMs'
    | 'preparation'
  >,
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    sourceArtifactId: descriptor.sourceArtifactId,
    sourceSha256: descriptor.sourceSha256,
    track: {
      trackIndex: descriptor.track.trackIndex,
      streamIndex: descriptor.track.streamIndex,
      codec: descriptor.track.codec,
      language: descriptor.track.language,
      channels: descriptor.track.channels,
      sampleRate: descriptor.track.sampleRate,
    },
    language: descriptor.language,
    requestedRange: descriptor.requestedRange,
    actualRange: descriptor.actualRange,
    paddingMs: descriptor.paddingMs,
    offsetMs: descriptor.offsetMs,
    durationMs: descriptor.durationMs,
    preparation: descriptor.preparation,
  };
}

function metadataNumber(
  metadata: Record<string, unknown>,
  key: string,
): number | null {
  const value = metadata[key];
  return typeof value === 'number' && Number.isSafeInteger(value)
    ? value
    : null;
}

/** Prepares selected audio fragments and accepts standalone audio sources. */
export class AudioPreparationService {
  constructor(
    private readonly dependencies: AudioPreparationServiceDependencies,
  ) {}

  async prepare(input: PrepareAudioInput): Promise<PreparedAudio> {
    const source = await this.findSource(
      input.workId,
      input.actorId,
      input.sourceArtifactId,
    );
    if (!['video', 'clip', 'audio'].includes(source.link.role))
      throw new AudioExtractionError(
        'INVALID_SOURCE',
        'source artifact must be video, clip or audio',
      );

    const inspection = await this.dependencies.media.inspectSource(
      source.artifact.storageKey,
      input.signal,
    );
    if (
      !Number.isSafeInteger(inspection.durationMs) ||
      inspection.durationMs <= 0
    )
      throw new AudioExtractionError('SOURCE_DURATION_UNAVAILABLE');
    const track = selectAudioTrack(inspection.tracks, input.track);
    const hasRange = input.startMs !== undefined || input.endMs !== undefined;

    if (source.link.role === 'audio' && !hasRange) {
      const offsetMs = validateOffsetMs(input.offsetMs);
      const paddingMs = input.paddingMs ?? 0;
      if (!Number.isSafeInteger(paddingMs) || paddingMs < 0)
        throw new AudioExtractionError(
          'INVALID_RANGE',
          'paddingMs must be a nonnegative safe integer',
        );
      if (paddingMs !== 0)
        throw new AudioExtractionError(
          'INVALID_RANGE',
          'paddingMs requires a selected range',
        );
      const preparation = passthroughPreparation(
        source.artifact.mediaType ?? 'application/octet-stream',
        track,
      );
      const descriptor = {
        sourceArtifactId: input.sourceArtifactId,
        sourceSha256: source.artifact.sha256,
        track,
        language: track.language,
        requestedRange: null,
        actualRange: null,
        paddingMs: 0,
        offsetMs,
        durationMs: inspection.durationMs,
        preparation,
      } satisfies Pick<
        PreparedAudio,
        | 'sourceArtifactId'
        | 'sourceSha256'
        | 'track'
        | 'language'
        | 'requestedRange'
        | 'actualRange'
        | 'paddingMs'
        | 'offsetMs'
        | 'durationMs'
        | 'preparation'
      >;
      return {
        artifact: source.artifact,
        link: source.link,
        reused: true,
        metadata: {
          ...source.link.metadata,
          ...buildAudioMetadata(descriptor),
        },
        ...descriptor,
      };
    }

    if ((input.startMs === undefined) !== (input.endMs === undefined))
      throw new AudioExtractionError(
        'INVALID_RANGE',
        'startMs and endMs must be provided together',
      );
    const requested =
      input.startMs !== undefined && input.endMs !== undefined
        ? { startMs: input.startMs, endMs: input.endMs }
        : { startMs: 0, endMs: inspection.durationMs };
    const calculated = calculateAudioRange({
      ...requested,
      paddingMs: input.paddingMs,
      sourceDurationMs: inspection.durationMs,
    });
    if (input.offsetMs !== undefined) {
      const explicitOffset = validateOffsetMs(input.offsetMs);
      if (explicitOffset !== calculated.offsetMs)
        throw new AudioExtractionError(
          'INVALID_OFFSET',
          `offsetMs must equal actual start ${calculated.offsetMs}`,
        );
    }

    const preparation = this.dependencies.media.preparation;
    const originRef = buildAudioExtractionOriginRef({
      sourceArtifactId: input.sourceArtifactId,
      sourceSha256: source.artifact.sha256,
      sourceDurationMs: inspection.durationMs,
      track,
      requestedRange: calculated.requested,
      actualRange: calculated.actual,
      paddingMs: calculated.paddingMs,
      offsetMs: calculated.offsetMs,
      preparation,
    });
    const prior = await this.dependencies.links.findByOrigin(
      input.workId,
      'extractedAudio',
      originRef,
    );
    if (prior) {
      const fallback = {
        sourceArtifactId: input.sourceArtifactId,
        sourceSha256: source.artifact.sha256,
        track,
        language: track.language,
        requestedRange: calculated.requested,
        actualRange: calculated.actual,
        paddingMs: calculated.paddingMs,
        offsetMs: calculated.offsetMs,
        durationMs: calculated.durationMs,
        preparation,
      } satisfies Pick<
        PreparedAudio,
        | 'sourceArtifactId'
        | 'sourceSha256'
        | 'track'
        | 'language'
        | 'requestedRange'
        | 'actualRange'
        | 'paddingMs'
        | 'offsetMs'
        | 'durationMs'
        | 'preparation'
      >;
      return {
        ...prior,
        reused: true,
        metadata: prior.link.metadata,
        ...fallback,
        durationMs:
          metadataNumber(prior.link.metadata, 'durationMs') ??
          fallback.durationMs,
      };
    }

    const extracted = await this.dependencies.media.extract({
      sourcePath: source.artifact.storageKey,
      sourceStartTimeMs: inspection.startTimeMs,
      streamIndex: track.streamIndex,
      startMs: calculated.actual.startMs,
      endMs: calculated.actual.endMs,
      signal: input.signal,
    });
    let staged: StagedObject | null = null;
    try {
      staged = await stageObject(
        createReadStream(extracted.filePath),
        this.dependencies.stagingDirectory,
        { signal: input.signal },
      );
      const descriptor = {
        sourceArtifactId: input.sourceArtifactId,
        sourceSha256: source.artifact.sha256,
        track,
        language: track.language,
        requestedRange: calculated.requested,
        actualRange: calculated.actual,
        paddingMs: calculated.paddingMs,
        offsetMs: calculated.offsetMs,
        durationMs: extracted.durationMs,
        preparation,
      } satisfies Pick<
        PreparedAudio,
        | 'sourceArtifactId'
        | 'sourceSha256'
        | 'track'
        | 'language'
        | 'requestedRange'
        | 'actualRange'
        | 'paddingMs'
        | 'offsetMs'
        | 'durationMs'
        | 'preparation'
      >;
      const accepted = await this.dependencies.intake.accept({
        workId: input.workId,
        actorId: input.actorId,
        role: 'audio',
        origin: 'extractedAudio',
        originRef,
        filename: `audio-${track.trackIndex}.wav`,
        staged,
        metadata: buildAudioMetadata(descriptor),
        signal: input.signal,
      });
      return this.acceptedPrepared(accepted, descriptor);
    } catch (error) {
      if (staged) await unlink(staged.tempPath).catch(() => undefined);
      throw error;
    } finally {
      await extracted.cleanup().catch(() => undefined);
    }
  }

  async acceptStandalone(
    input: AcceptStandaloneAudioInput,
  ): Promise<AcceptedMedia> {
    const offsetMs = validateOffsetMs(input.offsetMs);
    const preparation: AudioPreparationParameters = {
      mode: 'passthrough',
      profile: 'existing-audio',
      version: AUDIO_SOURCE_PREPARATION_VERSION,
      format: null,
      codec: null,
      sampleRateHz: null,
      channels: null,
    };
    return this.dependencies.intake.accept({
      workId: input.workId,
      actorId: input.actorId,
      role: 'audio',
      origin: input.origin,
      originRef: input.originRef,
      filename: input.filename,
      staged: input.staged,
      metadata: {
        ...input.metadata,
        schemaVersion: 1,
        offsetMs,
        preparation,
      },
      signal: input.signal,
    });
  }

  private async findSource(
    workId: string,
    actorId: string,
    sourceArtifactId: string,
  ): Promise<ArtifactWithLink> {
    const artifacts = await this.dependencies.links.list(workId, actorId);
    const source = artifacts.find(
      (item) => item.artifact.id === sourceArtifactId,
    );
    if (!source)
      throw new AudioExtractionError('NOT_FOUND', 'source artifact not found');
    return source;
  }

  private acceptedPrepared(
    accepted: AcceptedMedia,
    fallback: Pick<
      PreparedAudio,
      | 'sourceArtifactId'
      | 'sourceSha256'
      | 'track'
      | 'language'
      | 'requestedRange'
      | 'actualRange'
      | 'paddingMs'
      | 'offsetMs'
      | 'durationMs'
      | 'preparation'
    >,
  ): PreparedAudio {
    return {
      artifact: accepted.artifact,
      link: accepted.link,
      reused: accepted.reused,
      metadata: accepted.metadata,
      ...fallback,
      durationMs: accepted.reused
        ? (metadataNumber(accepted.metadata, 'durationMs') ??
          fallback.durationMs)
        : fallback.durationMs,
    };
  }
}
