import { stat } from 'node:fs/promises';
import {
  type ExtractedHighlightFrame,
  type HighlightFrameDirection,
  type HighlightFrameExtractor,
  HighlightFrameError,
  selectFrameIndex,
} from '../../modules/highlights/frames.js';
import type { HighlightSourceInfo } from '../../modules/highlights/repository.js';
import {
  BoundedProcessError,
  runBoundedProcess,
} from '../process/bounded-process.js';
import {
  getDefaultMediaResourceManager,
  type MediaResourceManager,
} from '../process/media-resources.js';

type FramePoint = Readonly<{
  rawTimeSec: number;
  timestampMs: number;
}>;

type ProcessRunner = typeof runBoundedProcess;

export interface FfmpegFrameExtractorOptions {
  ffmpegBinary?: string;
  ffprobeBinary?: string;
  ffmpegTimeoutMs?: number;
  ffprobeTimeoutMs?: number;
  resources?: MediaResourceManager;
  timelineCacheSize?: number;
  frameCacheSize?: number;
  maxTimelineBytes?: number;
  maxFrameBytes?: number;
}

export function parseFrameTimeline(output: string): FramePoint[] {
  const raw: number[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(-?\d+(?:\.\d+)?)/.exec(line);
    if (!match) continue;
    const value = Number(match[1]);
    if (Number.isFinite(value)) raw.push(value);
  }
  if (raw.length === 0) return [];
  const first = raw[0] as number;
  return raw.map((rawTimeSec) => ({
    rawTimeSec,
    timestampMs: Math.max(0, Math.round((rawTimeSec - first) * 1000)),
  }));
}

function touchCache<T>(
  cache: Map<string, T>,
  key: string,
  value: T,
  size: number,
): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > size) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function cachedValue<T>(cache: Map<string, T>, key: string): T | undefined {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

export class FfmpegExactFrameExtractor implements HighlightFrameExtractor {
  private readonly ffmpegBinary: string;
  private readonly ffprobeBinary: string;
  private readonly ffmpegTimeoutMs: number;
  private readonly ffprobeTimeoutMs: number;
  private readonly resources: MediaResourceManager;
  private readonly timelineCacheSize: number;
  private readonly frameCacheSize: number;
  private readonly maxTimelineBytes: number;
  private readonly maxFrameBytes: number;
  private readonly timelines = new Map<string, readonly FramePoint[]>();
  private readonly pendingTimelines = new Map<
    string,
    Promise<readonly FramePoint[]>
  >();
  private readonly frames = new Map<string, Buffer>();

  constructor(
    options: FfmpegFrameExtractorOptions = {},
    private readonly run: ProcessRunner = runBoundedProcess,
  ) {
    this.ffmpegBinary =
      options.ffmpegBinary ?? process.env.CLIPFLOW_FFMPEG_BIN ?? 'ffmpeg';
    this.ffprobeBinary =
      options.ffprobeBinary ?? process.env.CLIPFLOW_FFPROBE_BIN ?? 'ffprobe';
    this.ffmpegTimeoutMs = options.ffmpegTimeoutMs ?? 60_000;
    this.ffprobeTimeoutMs = options.ffprobeTimeoutMs ?? 30_000;
    this.resources = options.resources ?? getDefaultMediaResourceManager();
    this.timelineCacheSize = options.timelineCacheSize ?? 8;
    this.frameCacheSize = options.frameCacheSize ?? 64;
    this.maxTimelineBytes = options.maxTimelineBytes ?? 16 * 1024 * 1024;
    this.maxFrameBytes = options.maxFrameBytes ?? 2 * 1024 * 1024;
  }

  async extract(
    source: HighlightSourceInfo,
    positionMs: number,
    direction: HighlightFrameDirection,
    signal?: AbortSignal,
  ): Promise<ExtractedHighlightFrame> {
    const info = await stat(source.storageKey).catch(() => null);
    if (!info?.isFile()) throw new HighlightFrameError('SOURCE_NOT_FOUND');
    const timeline = await this.timeline(source, signal);
    const timestamps = timeline.map((point) => point.timestampMs);
    const frameIndex = selectFrameIndex(timestamps, positionMs, direction);
    if (frameIndex === null)
      throw new HighlightFrameError('FRAME_NOT_FOUND', 'direction');
    const point = timeline[frameIndex] as FramePoint;
    const cacheKey = `${source.sha256}:${point.timestampMs}`;
    const cached = cachedValue(this.frames, cacheKey);
    if (cached)
      return {
        sourceArtifactId: source.id,
        timestampMs: point.timestampMs,
        frameIndex,
        totalFrames: timeline.length,
        mediaType: 'image/jpeg',
        bytes: cached,
        cached: true,
      };
    const bytes = await this.extractFrame(source, point.rawTimeSec, signal);
    touchCache(this.frames, cacheKey, bytes, this.frameCacheSize);
    return {
      sourceArtifactId: source.id,
      timestampMs: point.timestampMs,
      frameIndex,
      totalFrames: timeline.length,
      mediaType: 'image/jpeg',
      bytes,
      cached: false,
    };
  }

  private async timeline(
    source: HighlightSourceInfo,
    signal?: AbortSignal,
  ): Promise<readonly FramePoint[]> {
    const cached = cachedValue(this.timelines, source.sha256);
    if (cached) return cached;
    const pending = this.pendingTimelines.get(source.sha256);
    if (pending) return pending;
    const operation = this.readTimeline(source, signal)
      .then((timeline) => {
        touchCache(
          this.timelines,
          source.sha256,
          timeline,
          this.timelineCacheSize,
        );
        return timeline;
      })
      .finally(() => {
        this.pendingTimelines.delete(source.sha256);
      });
    this.pendingTimelines.set(source.sha256, operation);
    return operation;
  }

  private async readTimeline(
    source: HighlightSourceInfo,
    signal?: AbortSignal,
  ): Promise<readonly FramePoint[]> {
    let result: Awaited<ReturnType<ProcessRunner>>;
    try {
      result = await this.run(
        this.ffprobeBinary,
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_frames',
          '-show_entries',
          'frame=best_effort_timestamp_time',
          '-of',
          'default=noprint_wrappers=1:nokey=1',
          source.storageKey,
        ],
        {
          timeoutMs: this.ffprobeTimeoutMs,
          signal,
          mediaResources: this.resources,
          resourcePath: source.storageKey,
          maxStdoutBytes: this.maxTimelineBytes,
          maxStderrBytes: 64 * 1024,
        },
      );
    } catch (error) {
      if (error instanceof BoundedProcessError && error.code === 'ABORTED')
        throw error;
      throw new HighlightFrameError('FRAME_EXTRACTION_FAILED');
    }
    if (result.code !== 0)
      throw new HighlightFrameError('FRAME_EXTRACTION_FAILED');
    const timeline = parseFrameTimeline(result.stdout.toString('utf8'));
    if (timeline.length === 0)
      throw new HighlightFrameError('FRAME_EXTRACTION_FAILED');
    return timeline;
  }

  private async extractFrame(
    source: HighlightSourceInfo,
    rawTimeSec: number,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const lower = Math.max(0, rawTimeSec - 2);
    const low = Math.max(0, rawTimeSec - 0.0005).toFixed(6);
    const high = (rawTimeSec + 0.0005).toFixed(6);
    const start = lower.toFixed(6);
    let result: Awaited<ReturnType<ProcessRunner>>;
    try {
      result = await this.run(
        this.ffmpegBinary,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-ss',
          start,
          '-copyts',
          '-i',
          source.storageKey,
          '-vf',
          `select='between(t,${low},${high})',scale='min(720,iw)':-2`,
          '-fps_mode',
          'vfr',
          '-frames:v',
          '1',
          '-an',
          '-sn',
          '-dn',
          '-f',
          'image2pipe',
          '-vcodec',
          'mjpeg',
          'pipe:1',
        ],
        {
          timeoutMs: this.ffmpegTimeoutMs,
          signal,
          mediaResources: this.resources,
          resourcePath: source.storageKey,
          maxStdoutBytes: this.maxFrameBytes,
          maxStderrBytes: 64 * 1024,
        },
      );
    } catch (error) {
      if (error instanceof BoundedProcessError && error.code === 'ABORTED')
        throw error;
      throw new HighlightFrameError('FRAME_EXTRACTION_FAILED');
    }
    if (
      result.code !== 0 ||
      result.stdout.length < 4 ||
      result.stdout[0] !== 0xff ||
      result.stdout[1] !== 0xd8
    )
      throw new HighlightFrameError('FRAME_EXTRACTION_FAILED');
    return result.stdout;
  }
}
