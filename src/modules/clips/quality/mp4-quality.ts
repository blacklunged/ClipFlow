import type {
  MediaProbe,
  NormalizedMediaProbe,
} from '../../sources/media-probe.js';
import type { FullDecoder } from '../../sources/media-validator.js';

export type QualityFindingCode =
  | 'NOT_MP4'
  | 'VIDEO_STREAM_MISSING'
  | 'UNSUPPORTED_VIDEO_PROFILE'
  | 'AUDIO_STREAM_MISSING'
  | 'AUDIO_SILENT'
  | 'DURATION_MISMATCH'
  | 'VIDEO_DURATION_MISMATCH'
  | 'AUDIO_DURATION_MISMATCH'
  | 'FULL_DECODE_FAILED'
  | 'PROBE_FAILED';

export interface QualityFinding {
  code: QualityFindingCode;
  severity: 'error' | 'warning';
  message: string;
}

export interface Mp4QualityReport {
  passed: boolean;
  observed: {
    formatName: string | null;
    durationMs: number | null;
    videoDurationMs: number | null;
    audioDurationMs: number | null;
    hasVideo: boolean;
    hasAudio: boolean;
    videoCodec: string | null;
    audioCodec: string | null;
    audioSilent: boolean | null;
  };
  findings: QualityFinding[];
}

export interface Mp4QualityExpectation {
  durationMs?: number;
  durationToleranceMs?: number;
  allowedVideoCodecs?: readonly string[];
}

export interface SilenceDetector {
  detect(filePath: string, signal?: AbortSignal): Promise<boolean>;
}

function stream(probe: NormalizedMediaProbe, kind: 'video' | 'audio') {
  return (
    probe.streams.find((item) => item.kind === kind && !item.attachedPicture) ??
    null
  );
}

export class Mp4QualityChecker {
  constructor(
    private readonly probe: MediaProbe,
    private readonly decoder: FullDecoder,
    private readonly silence?: SilenceDetector,
  ) {}

  async inspect(
    filePath: string,
    expected: Mp4QualityExpectation = {},
    signal?: AbortSignal,
  ): Promise<Mp4QualityReport> {
    const findings: QualityFinding[] = [];
    let probe: NormalizedMediaProbe;
    try {
      probe = await this.probe.probe(filePath, signal);
    } catch (error) {
      return {
        passed: false,
        observed: emptyObserved(),
        findings: [
          {
            code: 'PROBE_FAILED',
            severity: 'error',
            message: error instanceof Error ? error.message : 'probe failed',
          },
        ],
      };
    }
    const video = stream(probe, 'video');
    const audio = stream(probe, 'audio');
    const audioSilent =
      audio && this.silence
        ? await this.silence.detect(filePath, signal)
        : null;
    if (
      !probe.formatName
        ?.split(',')
        .some((format) => format === 'mp4' || format === 'mov')
    )
      findings.push({
        code: 'NOT_MP4',
        severity: 'error',
        message: `format=${probe.formatName ?? 'unknown'}`,
      });
    if (!video)
      findings.push({
        code: 'VIDEO_STREAM_MISSING',
        severity: 'error',
        message: 'video stream is missing',
      });
    if (!audio)
      findings.push({
        code: 'AUDIO_STREAM_MISSING',
        severity: 'warning',
        message: 'audio stream is missing',
      });
    if (audioSilent)
      findings.push({
        code: 'AUDIO_SILENT',
        severity: 'warning',
        message: 'audio is silent',
      });
    if (
      video &&
      expected.allowedVideoCodecs &&
      !expected.allowedVideoCodecs.includes(video.codec ?? '')
    )
      findings.push({
        code: 'UNSUPPORTED_VIDEO_PROFILE',
        severity: 'error',
        message: `codec=${video.codec ?? 'unknown'}`,
      });
    const tolerance = expected.durationToleranceMs ?? 250;
    if (
      expected.durationMs !== undefined &&
      (probe.durationMs === null ||
        Math.abs(probe.durationMs - expected.durationMs) > tolerance)
    )
      findings.push({
        code: 'DURATION_MISMATCH',
        severity: 'error',
        message: `observed=${probe.durationMs ?? 'unknown'} expected=${expected.durationMs} tolerance=${tolerance}`,
      });
    if (
      video &&
      probe.durationMs !== null &&
      video.durationMs !== null &&
      Math.abs(video.durationMs - probe.durationMs) > tolerance
    )
      findings.push({
        code: 'VIDEO_DURATION_MISMATCH',
        severity: 'error',
        message: `container=${probe.durationMs} video=${video.durationMs}`,
      });
    if (
      audio &&
      probe.durationMs !== null &&
      audio.durationMs !== null &&
      Math.abs(audio.durationMs - probe.durationMs) > tolerance
    )
      findings.push({
        code: 'AUDIO_DURATION_MISMATCH',
        severity: 'error',
        message: `container=${probe.durationMs} audio=${audio.durationMs}`,
      });
    try {
      await this.decoder.decode(filePath, signal);
    } catch (error) {
      findings.push({
        code: 'FULL_DECODE_FAILED',
        severity: 'error',
        message: error instanceof Error ? error.message : 'full decode failed',
      });
    }
    return {
      passed: !findings.some((finding) => finding.severity === 'error'),
      observed: {
        formatName: probe.formatName,
        durationMs: probe.durationMs,
        videoDurationMs: video?.durationMs ?? null,
        audioDurationMs: audio?.durationMs ?? null,
        hasVideo: video !== null,
        hasAudio: audio !== null,
        videoCodec: video?.codec ?? null,
        audioCodec: audio?.codec ?? null,
        audioSilent,
      },
      findings,
    };
  }
}

function emptyObserved(): Mp4QualityReport['observed'] {
  return {
    formatName: null,
    durationMs: null,
    videoDurationMs: null,
    audioDurationMs: null,
    hasVideo: false,
    hasAudio: false,
    videoCodec: null,
    audioCodec: null,
    audioSilent: null,
  };
}
