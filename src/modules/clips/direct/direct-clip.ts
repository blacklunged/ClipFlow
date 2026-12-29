import type {
  MediaProbe,
  NormalizedMediaProbe,
} from '../../sources/media-probe.js';
import type {
  ArtifactWithLink,
  WorkArtifactRepository,
} from '../../sources/work-artifacts.js';
import type { Mp4QualityReport } from '../quality/mp4-quality.js';
import type {
  ClipVersion,
  RegisterAcceptedClipVersionInput,
  RegisterAcceptedClipVersionResult,
} from '../library/library.js';
import {
  DIRECT_PASS_THROUGH_PROFILE_ID,
  DIRECT_RENDER_FALLBACKS,
  inspectPassThrough,
  type PassThroughFinding,
  type PassThroughResult,
} from './pass-through.js';

export type DirectClipErrorCode =
  | 'NOT_FOUND'
  | 'INVALID_SOURCE'
  | 'INCOMPATIBLE_SOURCE'
  | 'REGISTRATION_CONFLICT';

export class DirectClipError extends Error {
  constructor(
    readonly code: DirectClipErrorCode,
    readonly findings: readonly PassThroughFinding[] = [],
    readonly alternatives: readonly string[] = code === 'INCOMPATIBLE_SOURCE'
      ? DIRECT_RENDER_FALLBACKS
      : [],
  ) {
    super(code);
  }
}

export interface DirectClipRegistrar {
  registerAccepted(
    input: RegisterAcceptedClipVersionInput,
  ): Promise<RegisterAcceptedClipVersionResult>;
}

export interface RegisterDirectClipInput {
  readonly workId: string;
  readonly actorId: string;
  readonly artifactId: string;
  readonly clipId?: string | null;
  readonly signal?: AbortSignal;
}

export interface DirectClipResult {
  readonly version: ClipVersion;
  readonly reused: boolean;
  readonly compatibility: PassThroughResult;
}

function qualityReport(result: PassThroughResult): Mp4QualityReport {
  return {
    passed: result.compatible,
    observed: {
      formatName: result.observed.formatName,
      durationMs: result.observed.durationMs,
      videoDurationMs: result.observed.videoDurationMs,
      audioDurationMs: result.observed.audioDurationMs,
      hasVideo: result.observed.videoCodec !== null,
      hasAudio: result.observed.hasAudio,
      videoCodec: result.observed.videoCodec,
      audioCodec: result.observed.audioCodec,
      audioSilent: null,
    },
    findings: result.findings.map((finding) => ({
      code: 'UNSUPPORTED_VIDEO_PROFILE' as const,
      severity: 'error',
      message: `${finding.code}: ${finding.message}`,
    })),
  };
}

function probeFromMetadata(
  source: ArtifactWithLink,
): NormalizedMediaProbe | null {
  const candidate = source.link.metadata.probe;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
    return null;
  const probe = candidate as Partial<NormalizedMediaProbe>;
  return typeof probe.formatName === 'string' || probe.formatName === null
    ? (probe as NormalizedMediaProbe)
    : null;
}

/** Registers an existing compatible MP4 as a new library version without producing bytes. */
export class DirectClipService {
  constructor(
    private readonly links: Pick<WorkArtifactRepository, 'list'>,
    private readonly library: DirectClipRegistrar,
    private readonly probe: MediaProbe,
  ) {}

  async register(input: RegisterDirectClipInput): Promise<DirectClipResult> {
    const artifacts = await this.links.list(input.workId, input.actorId);
    const source = artifacts.find(
      (item) => item.artifact.id === input.artifactId,
    );
    if (!source) throw new DirectClipError('NOT_FOUND');
    if (
      (source.link.role !== 'video' && source.link.role !== 'clip') ||
      source.artifact.mediaType !== 'video/mp4' ||
      !source.link.filename.toLowerCase().endsWith('.mp4')
    )
      throw new DirectClipError('INVALID_SOURCE');

    const mediaProbe =
      probeFromMetadata(source) ??
      (await this.probe.probe(source.artifact.storageKey, input.signal));
    const compatibility = inspectPassThrough(mediaProbe);
    if (!compatibility.compatible)
      throw new DirectClipError(
        'INCOMPATIBLE_SOURCE',
        compatibility.findings,
        DIRECT_RENDER_FALLBACKS,
      );
    let registered: RegisterAcceptedClipVersionResult;
    try {
      registered = await this.library.registerAccepted({
        workId: input.workId,
        actorId: input.actorId,
        linkId: source.link.id,
        artifactId: source.artifact.id,
        sha256: source.artifact.sha256,
        sizeBytes: source.artifact.sizeBytes,
        clipId: input.clipId,
        provenance: {
          kind: 'direct',
        },
        quality: qualityReport(compatibility),
        snapshot: {
          profile: DIRECT_PASS_THROUGH_PROFILE_ID,
          render: {
            sourceArtifactId: source.artifact.id,
            sourceSha256: source.artifact.sha256,
            durationMs: compatibility.observed.durationMs,
            profile: DIRECT_PASS_THROUGH_PROFILE_ID,
          },
          inputs: [
            {
              artifactId: source.artifact.id,
              sha256: source.artifact.sha256,
              sizeBytes: source.artifact.sizeBytes,
            },
          ],
          captions: null,
        },
      });
    } catch {
      throw new DirectClipError('REGISTRATION_CONFLICT');
    }
    return {
      version: registered.version,
      reused: registered.reused,
      compatibility,
    };
  }
}
