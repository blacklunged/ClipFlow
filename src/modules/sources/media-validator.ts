import type { MediaDescriptor, MediaValidator } from './media-intake.js';
import {
  MediaProbeError,
  type MediaProbe,
  type NormalizedMediaProbe,
} from './media-probe.js';
import type { MediaRole } from './work-artifacts.js';

export type MediaValidationErrorCode =
  | 'CORRUPT_MEDIA'
  | 'NO_VIDEO_STREAM'
  | 'NO_AUDIO_STREAM'
  | 'UNSUPPORTED_MEDIA'
  | 'DECODE_FAILED'
  | 'ABORTED';

export class MediaValidationError extends Error {
  constructor(
    readonly code: MediaValidationErrorCode,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

export type MediaDecodeErrorCode = 'DECODE_FAILED' | 'ABORTED' | 'TIMEOUT';

export class MediaDecodeError extends Error {
  constructor(
    readonly code: MediaDecodeErrorCode,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

export interface FullDecoder {
  decode(filePath: string, signal?: AbortSignal): Promise<void>;
}

function imageType(probe: NormalizedMediaProbe): string {
  const codec = probe.streams.find((stream) => stream.kind === 'video')?.codec;
  if (codec === 'png') return 'image/png';
  if (codec === 'mjpeg' || codec === 'jpeg') return 'image/jpeg';
  if (codec === 'webp') return 'image/webp';
  if (codec === 'gif') return 'image/gif';
  if (codec === 'bmp') return 'image/bmp';
  if (probe.formatName?.includes('png')) return 'image/png';
  return 'application/octet-stream';
}

function audioType(probe: NormalizedMediaProbe): string {
  const format = probe.formatName ?? '';
  if (format.includes('mp3')) return 'audio/mpeg';
  if (format.includes('wav')) return 'audio/wav';
  if (format.includes('flac')) return 'audio/flac';
  if (format.includes('ogg')) return 'audio/ogg';
  if (format.includes('aac')) return 'audio/aac';
  if (format.includes('webm')) return 'audio/webm';
  if (format.includes('matroska')) return 'audio/x-matroska';
  const codec = probe.streams.find((stream) => stream.kind === 'audio')?.codec;
  if (codec === 'mp3') return 'audio/mpeg';
  if (codec === 'pcm_s16le' || codec === 'pcm_s24le') return 'audio/wav';
  if (codec === 'aac') return 'audio/aac';
  if (codec === 'opus') return 'audio/opus';
  return 'application/octet-stream';
}

function videoType(probe: NormalizedMediaProbe): string {
  const format = probe.formatName ?? '';
  if (format.includes('mp4') || format.includes('mov')) return 'video/mp4';
  if (format.includes('webm')) return 'video/webm';
  if (format.includes('matroska')) return 'video/x-matroska';
  if (format.includes('mpegts')) return 'video/mp2t';
  if (format.includes('avi')) return 'video/x-msvideo';
  return 'application/octet-stream';
}

/** Validates a staged file against the role declared by the caller. */
export class RoleMediaValidator implements MediaValidator {
  constructor(
    private readonly probe: MediaProbe,
    private readonly decoder: FullDecoder,
  ) {}

  async validate(
    filePath: string,
    role: MediaRole,
    signal?: AbortSignal,
  ): Promise<MediaDescriptor> {
    let probed: NormalizedMediaProbe;
    try {
      probed = await this.probe.probe(filePath, signal);
    } catch (error) {
      if (error instanceof MediaProbeError) {
        if (error.code === 'ABORTED') throw new MediaValidationError('ABORTED');
        if (error.code === 'CORRUPT_MEDIA' || error.code === 'INVALID_OUTPUT')
          throw new MediaValidationError('CORRUPT_MEDIA', error.detail);
        if (error.code === 'TIMEOUT')
          throw new MediaValidationError('CORRUPT_MEDIA', 'ffprobe timeout');
      }
      throw error;
    }

    const videos = probed.streams.filter(
      (stream) => stream.kind === 'video' && !stream.attachedPicture,
    );
    const audios = probed.streams.filter((stream) => stream.kind === 'audio');
    const warnings: string[] = [];

    if (role === 'image') {
      try {
        await this.decoder.decode(filePath, signal);
      } catch (error) {
        if (error instanceof MediaDecodeError && error.code === 'ABORTED')
          throw new MediaValidationError('ABORTED');
        if (error instanceof MediaDecodeError)
          throw new MediaValidationError('DECODE_FAILED', error.detail);
        throw error;
      }
      const image = videos.find(
        (stream) => (stream.width ?? 0) > 0 && (stream.height ?? 0) > 0,
      );
      if (!image)
        throw new MediaValidationError(
          'CORRUPT_MEDIA',
          'image has no dimensions',
        );
      return {
        kind: 'image',
        mediaType: imageType(probed),
        metadata: { probeVersion: 1, probe: probed, warnings },
      };
    }

    if (role === 'audio') {
      if (!audios.length) throw new MediaValidationError('NO_AUDIO_STREAM');
      return {
        kind: 'audio',
        mediaType: audioType(probed),
        metadata: { probeVersion: 1, probe: probed, warnings },
      };
    }

    if (
      !videos.length ||
      (videos[0].width ?? 0) <= 0 ||
      (videos[0].height ?? 0) <= 0
    )
      throw new MediaValidationError('NO_VIDEO_STREAM');
    if (!audios.length) warnings.push('NO_AUDIO_STREAM');
    if (role === 'clip') {
      try {
        await this.decoder.decode(filePath, signal);
      } catch (error) {
        if (error instanceof MediaDecodeError && error.code === 'ABORTED')
          throw new MediaValidationError('ABORTED');
        if (error instanceof MediaDecodeError)
          throw new MediaValidationError('DECODE_FAILED', error.detail);
        throw error;
      }
    }
    return {
      kind: role === 'clip' ? 'clip' : 'video',
      mediaType: videoType(probed),
      metadata: { probeVersion: 1, probe: probed, warnings },
    };
  }
}
