import { displayVideoGeometry } from '../../sources/media-probe.js';
import type {
  MediaStreamSummary,
  NormalizedMediaProbe,
} from '../../sources/media-probe.js';

export const DIRECT_PASS_THROUGH_PROFILE_ID = 'youtube-shorts-pass-through-v1';
export const DIRECT_PASS_THROUGH_PROFILE_VERSION = 1;
export const DIRECT_PASS_THROUGH_CHECKED_AT = '2026-12-29';
export const DIRECT_RENDER_FALLBACKS = [
  'vertical-pad-no-crop',
  'vertical-crop',
] as const;

const MAX_SHORT_DURATION_MS = 3 * 60_000;
const MAX_UPLOAD_BYTES = 256 * 1024 * 1024 * 1024 - 1;

export interface PassThroughFinding {
  readonly code: string;
  readonly message: string;
  readonly value?: unknown;
}

export interface PassThroughObserved {
  readonly formatName: string | null;
  readonly durationMs: number | null;
  readonly videoDurationMs: number | null;
  readonly audioDurationMs: number | null;
  readonly sizeBytes: number | null;
  readonly videoCodec: string | null;
  readonly audioCodec: string | null;
  readonly displayWidth: number | null;
  readonly displayHeight: number | null;
  readonly aspectRatio: number | null;
  readonly frameRate: number | null;
  readonly variableFrameRate: boolean | null;
  readonly hasAudio: boolean;
}

export interface PassThroughResult {
  readonly profileId: string;
  readonly profileVersion: number;
  readonly checkedAt: string;
  readonly compatible: boolean;
  readonly observed: PassThroughObserved;
  readonly findings: readonly PassThroughFinding[];
}

function normalizedCodec(value: string | null): string | null {
  return value?.trim().toLowerCase() || null;
}

function primaryVideo(probe: NormalizedMediaProbe): MediaStreamSummary | null {
  return (
    probe.streams.find(
      (stream) => stream.kind === 'video' && !stream.attachedPicture,
    ) ?? null
  );
}

function videoRate(stream: MediaStreamSummary): number | null {
  return stream.averageFrameRate ?? stream.frameRate;
}

function isMp4Container(formatName: string | null): boolean {
  return (
    formatName
      ?.toLowerCase()
      .split(',')
      .some((name) => name.trim() === 'mp4') ?? false
  );
}

/** Technical compatibility only. It never claims that YouTube will accept or promote a file. */
export function inspectPassThrough(
  probe: NormalizedMediaProbe,
): PassThroughResult {
  const findings: PassThroughFinding[] = [];
  const videos = probe.streams.filter(
    (stream) => stream.kind === 'video' && !stream.attachedPicture,
  );
  const audio = probe.streams.filter((stream) => stream.kind === 'audio');
  const extras = probe.streams.filter(
    (stream) =>
      (stream.kind !== 'video' && stream.kind !== 'audio') ||
      (stream.kind === 'video' && stream.attachedPicture),
  );
  const video = primaryVideo(probe);
  const videoCodec = normalizedCodec(video?.codec ?? null);
  const audioCodec =
    audio.length === 1 ? normalizedCodec(audio[0].codec) : null;
  const geometry = video ? displayVideoGeometry(video) : undefined;
  const rate = video ? videoRate(video) : null;
  const aspectRatio = geometry ? geometry.width / geometry.height : null;

  if (!isMp4Container(probe.formatName))
    findings.push({
      code: 'CONTAINER_NOT_MP4',
      message: 'container is not MP4',
    });
  if (videos.length !== 1)
    findings.push({
      code: 'VIDEO_STREAM_COUNT',
      message: 'exactly one primary video stream is required',
      value: videos.length,
    });
  if (!video) {
    findings.push({
      code: 'VIDEO_MISSING',
      message: 'video stream is missing',
    });
  } else {
    if (videoCodec !== 'h264')
      findings.push({
        code: 'VIDEO_CODEC_UNSUPPORTED',
        message: 'pass-through requires H.264 video',
        value: video.codec,
      });
    if (!geometry)
      findings.push({
        code: 'GEOMETRY_UNKNOWN',
        message: 'video geometry or rotation is not verifiable',
      });
    else {
      if (geometry.width % 2 !== 0 || geometry.height % 2 !== 0)
        findings.push({
          code: 'DIMENSIONS_NOT_EVEN',
          message: 'H.264 pass-through requires even physical dimensions',
          value: { width: geometry.width, height: geometry.height },
        });
      if (aspectRatio === null || aspectRatio < 9 / 16 || aspectRatio > 1)
        findings.push({
          code: 'ASPECT_RATIO_NOT_SHORTS',
          message: 'source must be vertical or square within 9:16..1:1',
          value: aspectRatio,
        });
    }
    if (video.variableFrameRate)
      findings.push({
        code: 'VARIABLE_FRAME_RATE',
        message:
          'VFR requires the normal render path for a stable Shorts delivery',
      });
    if (rate === null || !Number.isFinite(rate) || rate <= 0 || rate > 60)
      findings.push({
        code: 'FRAME_RATE_UNSUPPORTED',
        message: 'frame rate must be known and no higher than 60 fps',
        value: rate,
      });
  }
  if (
    probe.durationMs === null ||
    !Number.isSafeInteger(probe.durationMs) ||
    probe.durationMs <= 0 ||
    probe.durationMs > MAX_SHORT_DURATION_MS
  )
    findings.push({
      code: 'DURATION_OUT_OF_RANGE',
      message: 'duration must be positive and no longer than three minutes',
      value: probe.durationMs,
    });
  if (
    probe.sizeBytes === null ||
    !Number.isSafeInteger(probe.sizeBytes) ||
    probe.sizeBytes <= 0 ||
    probe.sizeBytes > MAX_UPLOAD_BYTES
  )
    findings.push({
      code: 'SIZE_OUT_OF_RANGE',
      message: 'file size is missing or outside the upload limit',
      value: probe.sizeBytes,
    });
  if (audio.length > 1)
    findings.push({
      code: 'AUDIO_STREAM_COUNT',
      message: 'at most one audio stream is supported by pass-through',
      value: audio.length,
    });
  const unsupportedAudio = audio.find(
    (stream) => normalizedCodec(stream.codec) !== 'aac',
  );
  if (unsupportedAudio)
    findings.push({
      code: 'AUDIO_CODEC_UNSUPPORTED',
      message: 'pass-through audio must be AAC',
      value: unsupportedAudio.codec,
    });
  if (extras.length > 0)
    findings.push({
      code: 'EXTRA_STREAMS_UNSUPPORTED',
      message: 'subtitle, data, attachment or cover streams require rendering',
      value: extras.map((stream) => stream.index),
    });

  return {
    profileId: DIRECT_PASS_THROUGH_PROFILE_ID,
    profileVersion: DIRECT_PASS_THROUGH_PROFILE_VERSION,
    checkedAt: DIRECT_PASS_THROUGH_CHECKED_AT,
    compatible: findings.length === 0,
    observed: {
      formatName: probe.formatName,
      durationMs: probe.durationMs,
      videoDurationMs: video?.durationMs ?? null,
      audioDurationMs: audio.length === 1 ? audio[0].durationMs : null,
      sizeBytes: probe.sizeBytes,
      videoCodec,
      audioCodec,
      displayWidth: geometry?.width ?? null,
      displayHeight: geometry?.height ?? null,
      aspectRatio,
      frameRate: rate,
      variableFrameRate: video?.variableFrameRate ?? null,
      hasAudio: audio.length > 0,
    },
    findings,
  };
}
