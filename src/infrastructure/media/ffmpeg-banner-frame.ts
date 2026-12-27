import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type {
  MediaProbe,
  MediaStreamSummary,
  NormalizedMediaProbe,
} from '../../modules/sources/media-probe.js';
import { runBoundedProcess } from '../process/bounded-process.js';
import {
  getDefaultMediaResourceManager,
  type MediaResourceManager,
} from '../process/media-resources.js';
import { FfprobeMediaProbe } from './ffprobe-media-probe.js';

export interface BannerFrameRequest {
  inputPath: string;
  outputPath: string;
  positionMs: number;
  crop: { x: number; y: number; width: number; height: number };
  width: number;
  height: number;
  signal?: AbortSignal;
}

export interface FfmpegBannerFrameExtractorOptions {
  resources?: MediaResourceManager;
}

const MAX_OUTPUT_EDGE = 8192;
const MAX_OUTPUT_PIXELS = 33_554_432;
const MAX_STDERR_BYTES = 64 * 1024;

function safeInteger(value: number, name: string, minimum = 0): void {
  if (!Number.isSafeInteger(value) || value < minimum)
    throw new RangeError(`${name} must be a safe integer >= ${minimum}`);
}

function sampleAspectRatio(value: string | null): number {
  if (value === null || value === 'N/A') return 1;
  const match = /^(\d+)(?::|\/)(\d+)$/.exec(value);
  if (!match) throw new RangeError('source sample aspect ratio is invalid');
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  const ratio = numerator / denominator;
  if (
    !Number.isSafeInteger(numerator) ||
    !Number.isSafeInteger(denominator) ||
    numerator <= 0 ||
    denominator <= 0 ||
    !Number.isFinite(ratio) ||
    ratio <= 0
  )
    throw new RangeError('source sample aspect ratio is invalid');
  return ratio;
}

function videoStream(
  probe: NormalizedMediaProbe,
): MediaStreamSummary & { width: number; height: number } {
  const stream = probe.streams.find(
    (candidate) => candidate.kind === 'video' && !candidate.attachedPicture,
  );
  if (
    !stream ||
    stream.width === null ||
    stream.height === null ||
    stream.width <= 0 ||
    stream.height <= 0
  )
    throw new RangeError('source has no usable video stream');
  return stream as MediaStreamSummary & { width: number; height: number };
}

function validateRequest(request: BannerFrameRequest): void {
  if (!request.inputPath || !request.outputPath)
    throw new TypeError('inputPath and outputPath are required');
  safeInteger(request.positionMs, 'positionMs');
  safeInteger(request.crop.x, 'crop.x');
  safeInteger(request.crop.y, 'crop.y');
  safeInteger(request.crop.width, 'crop.width', 1);
  safeInteger(request.crop.height, 'crop.height', 1);
  safeInteger(request.crop.x + request.crop.width, 'crop right edge');
  safeInteger(request.crop.y + request.crop.height, 'crop bottom edge');
  safeInteger(request.width, 'width', 1);
  safeInteger(request.height, 'height', 1);
  if (
    request.width > MAX_OUTPUT_EDGE ||
    request.height > MAX_OUTPUT_EDGE ||
    request.width * request.height > MAX_OUTPUT_PIXELS
  )
    throw new RangeError('output dimensions exceed the banner frame limit');
  if (resolve(request.inputPath) === resolve(request.outputPath))
    throw new RangeError('inputPath and outputPath must differ');
}

function displayGeometry(probe: NormalizedMediaProbe) {
  const stream = videoStream(probe);
  const sar = sampleAspectRatio(stream.sampleAspectRatio);
  const rotation = stream.rotationDegrees ?? 0;
  if (rotation % 90 !== 0)
    throw new RangeError('non-right-angle source rotation is unsupported');
  const quarterTurn = rotation === 90 || rotation === 270;
  const width = quarterTurn ? stream.height : Math.ceil(stream.width * sar);
  const height = quarterTurn ? Math.ceil(stream.width * sar) : stream.height;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height))
    throw new RangeError('source display dimensions are invalid');
  return { stream, sar, rotation, width, height };
}

function filterFor(
  request: BannerFrameRequest,
  geometry: ReturnType<typeof displayGeometry>,
): string {
  const steps: string[] = [];
  // FFmpeg autorotates before the user filter graph. Correct non-square pixels
  // there so crop coordinates refer to square-pixel display geometry.
  if (geometry.sar !== 1) steps.push(`scale=ceil(iw*sar):ih,setsar=1`);
  steps.push(
    `crop=${request.crop.width}:${request.crop.height}:${request.crop.x}:${request.crop.y}`,
    `scale=${request.width}:${request.height}:force_original_aspect_ratio=decrease`,
    `pad=${request.width}:${request.height}:(ow-iw)/2:(oh-ih)/2:color=black@0`,
    'format=rgba',
  );
  return steps.join(',');
}

export class FfmpegBannerFrameExtractor {
  private readonly resources: MediaResourceManager;
  private readonly probe: MediaProbe;
  private readonly ffmpegBinary: string;

  constructor(options: FfmpegBannerFrameExtractorOptions = {}) {
    this.resources = options.resources ?? getDefaultMediaResourceManager();
    this.probe = new FfprobeMediaProbe();
    this.ffmpegBinary = process.env.CLIPFLOW_FFMPEG_BIN ?? 'ffmpeg';
  }

  async extract(request: BannerFrameRequest): Promise<void> {
    validateRequest(request);
    const source = await stat(request.inputPath).catch(() => null);
    if (!source?.isFile())
      throw new RangeError('inputPath is not a regular file');
    const probe = await this.probe.probe(request.inputPath, request.signal);
    const geometry = displayGeometry(probe);
    if (
      request.crop.x + request.crop.width > geometry.width ||
      request.crop.y + request.crop.height > geometry.height
    )
      throw new RangeError('crop rectangle is outside the displayed source');
    if (probe.durationMs === null) {
      if (request.positionMs !== 0)
        throw new RangeError('positionMs cannot be checked for a still source');
    } else if (request.positionMs >= probe.durationMs) {
      throw new RangeError('positionMs is outside the source duration');
    }

    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-threads',
      '1',
      '-filter_threads',
      '1',
      '-i',
      request.inputPath,
      '-ss',
      (request.positionMs / 1000).toFixed(3),
      '-map',
      `0:${geometry.stream.index}`,
      '-vf',
      filterFor(request, geometry),
      '-frames:v',
      '1',
      '-c:v',
      'png',
      '-f',
      'image2',
      '-an',
      '-sn',
      '-dn',
      '-y',
      request.outputPath,
    ];
    const result = await runBoundedProcess(this.ffmpegBinary, args, {
      timeoutMs: 60_000,
      signal: request.signal,
      mediaResources: this.resources,
      resourcePath: request.outputPath,
      maxStdoutBytes: 64 * 1024,
      maxStderrBytes: MAX_STDERR_BYTES,
    });
    if (result.code !== 0)
      throw new Error(result.stderr.trim().slice(-500) || 'ffmpeg failed');
  }
}
