import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { rotationFilter } from '../../modules/clips/render/clip-renderer.js';
import {
  displayVideoGeometry,
  primaryVideo,
} from '../../modules/sources/media-probe.js';
import {
  getDefaultMediaResourceManager,
  type MediaResourceManager,
} from '../process/media-resources.js';
import { FfmpegExecutionError, FfmpegExecutor } from './ffmpeg-executor.js';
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

export class FfmpegBannerFrameExtractor {
  private readonly probe = new FfprobeMediaProbe();
  private readonly executor: FfmpegExecutor;

  constructor(options: FfmpegBannerFrameExtractorOptions = {}) {
    this.executor = new FfmpegExecutor(
      undefined,
      options.resources ?? getDefaultMediaResourceManager(),
    );
  }

  async extract(request: BannerFrameRequest): Promise<void> {
    validateRequest(request);
    const source = await stat(request.inputPath).catch(() => null);
    if (!source?.isFile())
      throw new RangeError('inputPath is not a regular file');
    const probe = await this.probe.probe(request.inputPath, request.signal);
    const stream = primaryVideo(probe);
    const geometry = stream && displayVideoGeometry(stream);
    if (!stream || !geometry)
      throw new RangeError('source display geometry is invalid');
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
      '-noautorotate',
      '-ss',
      (request.positionMs / 1000).toFixed(3),
      '-i',
      request.inputPath,
      '-map',
      `0:${stream.index}`,
      '-vf',
      [
        `scale=${geometry.squarePixelWidth}:ih`,
        'setsar=1',
        rotationFilter(geometry.rotation),
        'format=rgba',
        `crop=${request.crop.width}:${request.crop.height}:${request.crop.x}:${request.crop.y}`,
        `scale=${request.width}:${request.height}:force_original_aspect_ratio=decrease`,
        `pad=${request.width}:${request.height}:(ow-iw)/2:(oh-ih)/2:color=black@0`,
      ].join(','),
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
    await this.executor.run(args, {
      timeoutMs: 60_000,
      signal: request.signal,
      resourcePath: request.outputPath,
      maxStderrBytes: MAX_STDERR_BYTES,
    });
    const output = await stat(request.outputPath).catch(() => null);
    if (!output?.isFile() || output.size === 0)
      throw new FfmpegExecutionError(
        'FAILED',
        'No frame at the requested position',
      );
  }
}
