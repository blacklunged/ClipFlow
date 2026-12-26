import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AUDIO_EXTRACTION_PROFILE,
  AUDIO_EXTRACTION_VERSION,
  AudioExtractionError,
  type AudioExtractionMedia,
  type AudioExtractionRequest,
  type AudioPreparationParameters,
  type AudioSourceInspection,
  type AudioTrackDescriptor,
  type ExtractedAudioFile,
} from '../../modules/sources/audio-extraction.js';
import {
  MediaProbeError,
  type MediaProbe,
  type NormalizedMediaProbe,
} from '../../modules/sources/media-probe.js';
import type { BoundedProcessResult } from '../process/bounded-process.js';
import {
  getDefaultMediaResourceManager,
  type MediaResourceManager,
} from '../process/media-resources.js';
import {
  FfmpegExecutionError,
  FfmpegExecutor,
  type FfmpegExecutionOptions,
} from './ffmpeg-executor.js';
import { FfprobeMediaProbe } from './ffprobe-media-probe.js';

const OUTPUT_DURATION_TOLERANCE_MS = 250;

const DEFAULT_PREPARATION: AudioPreparationParameters = {
  mode: 'extract',
  profile: AUDIO_EXTRACTION_PROFILE,
  version: AUDIO_EXTRACTION_VERSION,
  format: 'wav',
  codec: 'pcm_s16le',
  sampleRateHz: 16_000,
  channels: 1,
};

export interface AudioLanguageProbe {
  probe(
    filePath: string,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<number, string | null>>;
}

export interface FfmpegRunner {
  run(
    args: readonly string[],
    options?: FfmpegExecutionOptions,
  ): Promise<BoundedProcessResult>;
}

export interface FfmpegAudioExtractorOptions {
  readonly ffmpegBinary?: string;
  readonly ffprobeBinary?: string;
  readonly ffmpegTimeoutMs?: number;
  readonly ffprobeTimeoutMs?: number;
  readonly probe?: MediaProbe;
  readonly executor?: FfmpegRunner;
  readonly languageProbe?: AudioLanguageProbe;
  readonly resources?: MediaResourceManager;
  readonly tempDirectory?: string;
  readonly maxOutputBytes?: number;
  readonly preparation?: AudioPreparationParameters;
}

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

function safeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function languageTag(tags: UnknownRecord | null): string | null {
  if (!tags) return null;
  for (const [key, value] of Object.entries(tags)) {
    const normalizedKey = key.toLowerCase();
    if (normalizedKey !== 'language' && normalizedKey !== 'lang') continue;
    const language = text(value);
    if (language) return language;
  }
  return null;
}

function toAudioError(
  error: unknown,
  signal?: AbortSignal,
): AudioExtractionError {
  if (error instanceof AudioExtractionError) return error;
  if (signal?.aborted) return new AudioExtractionError('ABORTED');
  if (error instanceof FfmpegExecutionError) {
    if (error.code === 'ABORTED') return new AudioExtractionError('ABORTED');
    if (error.code === 'TIMEOUT') return new AudioExtractionError('TIMEOUT');
    return new AudioExtractionError('EXTRACTION_FAILED', error.message);
  }
  if (error instanceof MediaProbeError) {
    if (error.code === 'ABORTED') return new AudioExtractionError('ABORTED');
    if (error.code === 'TIMEOUT') return new AudioExtractionError('TIMEOUT');
    return new AudioExtractionError('EXTRACTION_FAILED', error.message);
  }
  return new AudioExtractionError(
    'EXTRACTION_FAILED',
    error instanceof Error ? error.message : undefined,
  );
}

class FfprobeLanguageProbe implements AudioLanguageProbe {
  constructor(
    private readonly executor: FfmpegRunner,
    private readonly timeoutMs: number,
  ) {}

  async probe(
    filePath: string,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<number, string | null>> {
    let result: BoundedProcessResult;
    try {
      result = await this.executor.run(
        ['-v', 'error', '-print_format', 'json', '-show_streams', filePath],
        {
          timeoutMs: this.timeoutMs,
          signal,
          maxStderrBytes: 64 * 1024,
          resourcePath: filePath,
        },
      );
    } catch (error) {
      throw toAudioError(error, signal);
    }
    if (result.code !== 0)
      throw new AudioExtractionError(
        'EXTRACTION_FAILED',
        result.stderr.trim().slice(-500) || `ffprobe exit ${result.code}`,
      );
    let payload: unknown;
    try {
      payload = JSON.parse(result.stdout.toString('utf8'));
    } catch {
      throw new AudioExtractionError(
        'EXTRACTION_FAILED',
        'invalid ffprobe language output',
      );
    }
    const root = record(payload);
    const streams = Array.isArray(root?.streams) ? root.streams : null;
    if (!streams)
      throw new AudioExtractionError(
        'EXTRACTION_FAILED',
        'ffprobe language output has no streams',
      );

    const languages = new Map<number, string | null>();
    for (const item of streams) {
      const stream = record(item);
      if (stream?.codec_type !== 'audio') continue;
      const index = safeInteger(stream.index);
      if (index === null) continue;
      languages.set(index, languageTag(record(stream.tags)));
    }
    return languages;
  }
}

function validateExtractionRequest(request: AudioExtractionRequest): void {
  if (
    !request.sourcePath ||
    request.sourcePath.includes('\0') ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(request.sourcePath)
  )
    throw new AudioExtractionError(
      'INVALID_SOURCE',
      'source must be a local accepted file',
    );
  if (!Number.isSafeInteger(request.streamIndex) || request.streamIndex < 0)
    throw new AudioExtractionError(
      'INVALID_TRACK_SELECTION',
      'streamIndex must be a nonnegative safe integer',
    );
  if (
    !Number.isSafeInteger(request.startMs) ||
    !Number.isSafeInteger(request.endMs) ||
    request.startMs < 0 ||
    request.endMs <= request.startMs
  )
    throw new AudioExtractionError(
      'INVALID_RANGE',
      'expected 0 <= startMs < endMs',
    );
}

export class FfmpegAudioExtractor implements AudioExtractionMedia {
  readonly preparation: AudioPreparationParameters;
  private readonly probe: MediaProbe;
  private readonly executor: FfmpegRunner;
  private readonly languageProbe: AudioLanguageProbe;
  private readonly ffmpegTimeoutMs: number;
  private readonly tempDirectory: string;
  private readonly maxOutputBytes: number;

  constructor(options: FfmpegAudioExtractorOptions = {}) {
    const resources = options.resources ?? getDefaultMediaResourceManager();
    const ffprobeBinary =
      options.ffprobeBinary ?? process.env.CLIPFLOW_FFPROBE_BIN ?? 'ffprobe';
    const ffprobeTimeoutMs = options.ffprobeTimeoutMs ?? 30_000;
    this.preparation = options.preparation ?? DEFAULT_PREPARATION;
    this.probe =
      options.probe ?? new FfprobeMediaProbe(ffprobeBinary, ffprobeTimeoutMs);
    this.executor =
      options.executor ??
      new FfmpegExecutor(
        options.ffmpegBinary ?? process.env.CLIPFLOW_FFMPEG_BIN ?? 'ffmpeg',
        resources,
      );
    this.languageProbe =
      options.languageProbe ??
      new FfprobeLanguageProbe(
        new FfmpegExecutor(ffprobeBinary, resources),
        ffprobeTimeoutMs,
      );
    this.ffmpegTimeoutMs = options.ffmpegTimeoutMs ?? 120_000;
    this.tempDirectory = options.tempDirectory ?? tmpdir();
    this.maxOutputBytes = options.maxOutputBytes ?? 512 * 1024 * 1024;
  }

  async inspectSource(
    sourcePath: string,
    signal?: AbortSignal,
  ): Promise<AudioSourceInspection> {
    let probed: NormalizedMediaProbe;
    try {
      probed = await this.probe.probe(sourcePath, signal);
    } catch (error) {
      throw toAudioError(error, signal);
    }
    if (
      probed.durationMs === null ||
      !Number.isSafeInteger(probed.durationMs) ||
      probed.durationMs <= 0
    )
      throw new AudioExtractionError('SOURCE_DURATION_UNAVAILABLE');

    const audioStreams = probed.streams
      .filter((stream) => stream.kind === 'audio')
      .sort((left, right) => left.index - right.index);
    const languages =
      audioStreams.length > 0
        ? await this.languageProbe.probe(sourcePath, signal)
        : new Map<number, string | null>();
    const tracks = audioStreams.map(
      (stream, trackIndex): AudioTrackDescriptor => ({
        trackIndex,
        streamIndex: stream.index,
        codec: stream.codec,
        language: languages.get(stream.index) ?? null,
        channels: stream.channels,
        sampleRate: stream.sampleRate,
      }),
    );
    return {
      durationMs: probed.durationMs,
      startTimeMs: probed.startTimeMs,
      tracks,
    };
  }

  async extract(request: AudioExtractionRequest): Promise<ExtractedAudioFile> {
    validateExtractionRequest(request);
    const directory = await mkdtemp(
      join(this.tempDirectory, 'clipflow-audio-'),
    );
    const outputPath = join(directory, 'audio.wav');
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
        (request.sourceStartTimeMs ?? 0) + request.startMs,
      );
      const args = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-y',
        '-ss',
        (absoluteStartMs / 1000).toFixed(6),
        '-i',
        request.sourcePath,
        '-map',
        `0:${request.streamIndex}`,
        '-vn',
        '-sn',
        '-dn',
        '-t',
        (expectedDurationMs / 1000).toFixed(6),
        '-c:a',
        this.preparation.codec ?? 'pcm_s16le',
        '-ar',
        String(this.preparation.sampleRateHz ?? 16_000),
        '-ac',
        String(this.preparation.channels ?? 1),
        '-avoid_negative_ts',
        'make_zero',
        '-f',
        this.preparation.format ?? 'wav',
        outputPath,
      ];

      let result: BoundedProcessResult;
      try {
        result = await this.executor.run(args, {
          timeoutMs: this.ffmpegTimeoutMs,
          signal: request.signal,
          maxStderrBytes: 64 * 1024,
          resourcePath: request.sourcePath,
        });
      } catch (error) {
        throw toAudioError(error, request.signal);
      }
      if (result.code !== 0)
        throw new AudioExtractionError(
          'EXTRACTION_FAILED',
          result.stderr.trim().slice(-500) || `ffmpeg exit ${result.code}`,
        );

      const info = await stat(outputPath).catch(() => null);
      if (!info?.isFile() || info.size <= 0 || info.size > this.maxOutputBytes)
        throw new AudioExtractionError(
          'EXTRACTION_FAILED',
          'extracted audio file is missing or invalid',
        );

      let outputProbe: NormalizedMediaProbe;
      try {
        outputProbe = await this.probe.probe(outputPath, request.signal);
      } catch (error) {
        throw toAudioError(error, request.signal);
      }
      const audioStreams = outputProbe.streams.filter(
        (stream) => stream.kind === 'audio',
      );
      const videoStreams = outputProbe.streams.filter(
        (stream) => stream.kind === 'video' && !stream.attachedPicture,
      );
      if (audioStreams.length !== 1 || videoStreams.length > 0)
        throw new AudioExtractionError(
          'EXTRACTION_FAILED',
          'extracted file must contain exactly one audio stream and no video',
        );
      const outputDurationMs = outputProbe.durationMs ?? expectedDurationMs;
      if (
        outputDurationMs <= 0 ||
        Math.abs(outputDurationMs - expectedDurationMs) >
          OUTPUT_DURATION_TOLERANCE_MS
      )
        throw new AudioExtractionError(
          'EXTRACTION_FAILED',
          `unexpected extracted duration ${outputDurationMs}ms`,
        );
      return {
        filePath: outputPath,
        mediaType: 'audio/wav',
        durationMs: outputDurationMs,
        cleanup,
      };
    } catch (error) {
      await cleanup().catch(() => undefined);
      throw error;
    }
  }
}
