import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SOURCE_WINDOW_AUDIO_BITRATE_KBPS,
  SOURCE_WINDOW_MAX_HEIGHT,
  SOURCE_WINDOW_MAX_WIDTH,
  SOURCE_WINDOW_VIDEO_BITRATE_KBPS,
} from '../../contracts/preview.js';
import {
  type NormalizedMediaProbe,
  normalizeFfprobe,
} from '../../modules/sources/media-probe.js';
import { PreviewError } from '../../modules/sources/previews/preview-error.js';
import {
  type GeneratedWindowFile,
  type PreviewSource,
  type SourceWindowGenerationRequest,
  type SourceWindowMedia,
  validateSourcePath,
} from '../../modules/sources/previews/preview-media.js';
import {
  getDefaultMediaResourceManager,
  type MediaResourceManager,
} from '../process/media-resources.js';
import {
  PreviewProcessError,
  type PreviewProcessResult,
  type PreviewProcessRunner,
  runPreviewProcess,
} from './ffmpeg-source-preview.js';

const OUTPUT_DURATION_TOLERANCE_MS = 500;

export interface FfmpegSourceWindowOptions {
  readonly ffmpegBinary?: string;
  readonly ffprobeBinary?: string;
  readonly ffmpegTimeoutMs?: number;
  readonly ffprobeTimeoutMs?: number;
  readonly processRunner?: PreviewProcessRunner;
  readonly resources?: MediaResourceManager;
  readonly maxWindowBytes?: number;
  readonly tempDirectory?: string;
}

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function streamBitrateKbps(
  rawProbe: unknown,
  kind: 'video' | 'audio',
): number | null {
  const root = record(rawProbe);
  const streams = Array.isArray(root?.streams) ? root.streams : [];
  for (const item of streams) {
    const stream = record(item);
    if (!stream || stream.codec_type !== kind) continue;
    const disposition = record(stream.disposition);
    if (kind === 'video' && disposition?.attached_pic === 1) continue;
    const bitRate = finiteNumber(stream.bit_rate);
    if (bitRate !== null && bitRate >= 0) return Math.round(bitRate / 1000);
  }
  return null;
}

function windowScaleFilter(): string {
  return `scale=w='min(${SOURCE_WINDOW_MAX_WIDTH},iw)':h='min(${SOURCE_WINDOW_MAX_HEIGHT},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
}

export class FfmpegSourceWindow implements SourceWindowMedia {
  readonly generatorVersion = 'source-window-360p-v1';
  private readonly ffmpegBinary: string;
  private readonly ffprobeBinary: string;
  private readonly ffmpegTimeoutMs: number;
  private readonly ffprobeTimeoutMs: number;
  private readonly processRunner: PreviewProcessRunner;
  private readonly resources: MediaResourceManager;
  private readonly maxWindowBytes: number;
  private readonly tempDirectory: string;

  constructor(options: FfmpegSourceWindowOptions = {}) {
    this.ffmpegBinary =
      options.ffmpegBinary ?? process.env.CLIPFLOW_FFMPEG_BIN ?? 'ffmpeg';
    this.ffprobeBinary =
      options.ffprobeBinary ?? process.env.CLIPFLOW_FFPROBE_BIN ?? 'ffprobe';
    this.ffmpegTimeoutMs = options.ffmpegTimeoutMs ?? 120_000;
    this.ffprobeTimeoutMs = options.ffprobeTimeoutMs ?? 30_000;
    this.processRunner = options.processRunner ?? runPreviewProcess;
    this.resources = options.resources ?? getDefaultMediaResourceManager();
    this.maxWindowBytes = options.maxWindowBytes ?? 16 * 1024 * 1024;
    this.tempDirectory = options.tempDirectory ?? tmpdir();
  }

  async generate(
    request: SourceWindowGenerationRequest,
  ): Promise<GeneratedWindowFile> {
    await this.assertLocalSource(request.source);
    const directory = await mkdtemp(
      join(this.tempDirectory, 'clipflow-preview-'),
    );
    const outputPath = join(directory, 'window.mp4');
    let disposed = false;
    const cleanup = async () => {
      if (disposed) return;
      disposed = true;
      await rm(directory, { recursive: true, force: true });
    };
    try {
      const expectedDurationMs = request.endMs - request.startMs;
      const absoluteStartMs = Math.max(
        0,
        (request.source.startTimeMs ?? 0) + request.startMs,
      );
      const absoluteEndMs = absoluteStartMs + expectedDurationMs;
      const seekStartMs = Math.max(0, absoluteStartMs - 2_000);
      const trimStart = (absoluteStartMs / 1000).toFixed(6);
      const trimEnd = (absoluteEndMs / 1000).toFixed(6);
      const videoFilter = `trim=start=${trimStart}:end=${trimEnd},setpts=PTS-STARTPTS,${windowScaleFilter()}`;
      const hasInputAudio = request.source.hasAudio === true;
      const args = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-y',
        '-ss',
        (seekStartMs / 1000).toFixed(6),
        '-copyts',
        '-i',
        request.source.storageKey,
        '-vf',
        videoFilter,
        ...(hasInputAudio
          ? [
              '-af',
              `atrim=start=${trimStart}:end=${trimEnd},asetpts=PTS-STARTPTS`,
            ]
          : []),
        '-map',
        '0:v:0',
        ...(hasInputAudio ? ['-map', '0:a:0'] : []),
        '-fps_mode',
        'vfr',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-profile:v',
        'main',
        '-b:v',
        `${SOURCE_WINDOW_VIDEO_BITRATE_KBPS}k`,
        '-maxrate',
        '500k',
        '-bufsize',
        '1000k',
        '-pix_fmt',
        'yuv420p',
        '-g',
        '30',
        '-keyint_min',
        '30',
        '-force_key_frames',
        'expr:gte(t,n_forced*1)',
        ...(hasInputAudio
          ? [
              '-c:a',
              'aac',
              '-b:a',
              `${SOURCE_WINDOW_AUDIO_BITRATE_KBPS}k`,
              '-ar',
              '48000',
              '-ac',
              '2',
            ]
          : []),
        '-movflags',
        '+faststart',
        '-avoid_negative_ts',
        'make_zero',
        '-sn',
        '-dn',
        outputPath,
      ];
      let result: PreviewProcessResult;
      try {
        result = await this.processRunner(this.ffmpegBinary, args, {
          timeoutMs: this.ffmpegTimeoutMs,
          signal: request.signal,
          captureStdout: false,
          maxStdoutBytes: 0,
          maxStderrBytes: 64 * 1024,
          mediaResources: this.resources,
          resourcePath: request.source.storageKey,
        });
      } catch (error) {
        this.rethrowProcessError(error, request.signal);
      }
      if (result.code !== 0)
        throw new PreviewError('PREVIEW_GENERATION_FAILED');
      const info = await stat(outputPath).catch(() => null);
      if (!info?.isFile() || info.size === 0 || info.size > this.maxWindowBytes)
        throw new PreviewError('PREVIEW_GENERATION_FAILED');
      const output = await this.probeOutput(outputPath, request.signal);
      const video = output.probe.streams.find(
        (stream) => stream.kind === 'video' && !stream.attachedPicture,
      );
      const audio = output.probe.streams.find(
        (stream) => stream.kind === 'audio',
      );
      if (
        !video ||
        video.width === null ||
        video.width <= 0 ||
        video.height === null ||
        video.height <= 0
      )
        throw new PreviewError('PREVIEW_GENERATION_FAILED');
      const hasAudio = audio !== undefined;
      if (request.source.hasAudio === true && !hasAudio)
        throw new PreviewError('PREVIEW_GENERATION_FAILED');
      if (
        output.probe.durationMs !== null &&
        Math.abs(output.probe.durationMs - expectedDurationMs) >
          OUTPUT_DURATION_TOLERANCE_MS
      )
        throw new PreviewError('PREVIEW_GENERATION_FAILED');
      return {
        filePath: outputPath,
        width: video.width,
        height: video.height,
        mediaType: 'video/mp4',
        hasAudio,
        videoBitrateKbps: streamBitrateKbps(output.raw, 'video'),
        audioBitrateKbps: hasAudio
          ? streamBitrateKbps(output.raw, 'audio')
          : null,
        cleanup,
      };
    } catch (error) {
      await cleanup().catch(() => undefined);
      throw error;
    }
  }

  private async probeOutput(
    filePath: string,
    signal?: AbortSignal,
  ): Promise<{ raw: unknown; probe: NormalizedMediaProbe }> {
    let result: PreviewProcessResult;
    try {
      result = await this.processRunner(
        this.ffprobeBinary,
        [
          '-v',
          'error',
          '-print_format',
          'json',
          '-show_format',
          '-show_streams',
          filePath,
        ],
        {
          timeoutMs: this.ffprobeTimeoutMs,
          signal,
          captureStdout: true,
          maxStdoutBytes: 2 * 1024 * 1024,
          maxStderrBytes: 64 * 1024,
          mediaResources: this.resources,
          resourcePath: filePath,
        },
      );
    } catch (error) {
      this.rethrowProcessError(error, signal);
    }
    if (result.code !== 0) throw new PreviewError('PREVIEW_GENERATION_FAILED');
    let raw: unknown;
    try {
      raw = JSON.parse(result.stdout.toString('utf8'));
    } catch {
      throw new PreviewError('PREVIEW_GENERATION_FAILED');
    }
    try {
      return { raw, probe: normalizeFfprobe(raw) };
    } catch {
      throw new PreviewError('PREVIEW_GENERATION_FAILED');
    }
  }

  private async assertLocalSource(source: PreviewSource): Promise<void> {
    try {
      validateSourcePath(source);
    } catch {
      throw new PreviewError('SOURCE_NOT_FOUND');
    }
    const info = await stat(source.storageKey).catch(() => null);
    if (!info?.isFile()) throw new PreviewError('SOURCE_NOT_FOUND');
  }

  private rethrowProcessError(error: unknown, signal?: AbortSignal): never {
    if (error instanceof PreviewError) throw error;
    if (signal?.aborted) throw new PreviewError('ABORTED');
    if (error instanceof PreviewProcessError && error.code === 'ABORTED')
      throw new PreviewError('ABORTED');
    throw new PreviewError('PREVIEW_GENERATION_FAILED');
  }
}
