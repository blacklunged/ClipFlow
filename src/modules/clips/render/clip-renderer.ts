import { access, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type FfmpegExecutionOptions,
  FfmpegExecutor,
} from '../../../infrastructure/media/ffmpeg-executor.js';
import { FfprobeMediaProbe } from '../../../infrastructure/media/ffprobe-media-probe.js';
import type {
  MediaProbe,
  NormalizedMediaProbe,
} from '../../sources/media-probe.js';

export type RenderRequest = Readonly<{
  inputPath: string;
  outputPath: string;
  startMs: number;
  endMs: number;
  profile?: RenderProfileName;
  signal?: AbortSignal;
}>;

export type RenderProfileName = 'vertical-360-preview' | 'vertical-1080-v1';

export type RenderProfile = Readonly<{
  name: RenderProfileName;
  width: 360 | 1080;
  height: 640 | 1920;
  videoBitrate: string;
}>;

export const RENDER_PROFILES: Readonly<
  Record<RenderProfileName, RenderProfile>
> = {
  'vertical-360-preview': {
    name: 'vertical-360-preview',
    width: 360,
    height: 640,
    videoBitrate: '900k',
  },
  'vertical-1080-v1': {
    name: 'vertical-1080-v1',
    width: 1080,
    height: 1920,
    videoBitrate: '5M',
  },
};

export interface FfmpegRunner {
  run(
    args: readonly string[],
    options?: FfmpegExecutionOptions,
  ): Promise<unknown>;
}

export class RenderValidationError extends Error {
  constructor(readonly field: string) {
    super(`INVALID_RENDER_REQUEST: ${field}`);
  }
}

function validateRequest(request: RenderRequest): void {
  if (!request.inputPath) throw new RenderValidationError('inputPath');
  if (!request.outputPath) throw new RenderValidationError('outputPath');
  if (!Number.isSafeInteger(request.startMs) || request.startMs < 0)
    throw new RenderValidationError('startMs');
  if (!Number.isSafeInteger(request.endMs) || request.endMs <= request.startMs)
    throw new RenderValidationError('endMs');
  if (request.profile !== undefined && !(request.profile in RENDER_PROFILES))
    throw new RenderValidationError('profile');
}

function rotationFilter(rotation: number | null): string {
  const degrees = (((rotation ?? 0) % 360) + 360) % 360;
  if (degrees === 90) return 'transpose=clockwise';
  if (degrees === 180) return 'hflip,vflip';
  if (degrees === 270) return 'transpose=cclockwise';
  return 'null';
}

export function buildVideoFilter(
  profile: RenderProfile,
  startMs: number,
  endMs: number,
  probe: NormalizedMediaProbe,
): string {
  const video = probe.streams.find((stream) => stream.kind === 'video');
  if (!video) throw new RenderValidationError('input.video');
  return [
    `trim=start=${startMs / 1000}:end=${endMs / 1000}`,
    'setpts=PTS-STARTPTS',
    rotationFilter(video.rotationDegrees),
    'setsar=1',
    `scale=${profile.width}:${profile.height}:force_original_aspect_ratio=decrease`,
    `pad=${profile.width}:${profile.height}:(ow-iw)/2:(oh-ih)/2:color=black`,
    'setsar=1',
    'format=yuv420p',
    'fps=30',
  ].join(',');
}

export function buildAudioFilter(startMs: number, endMs: number): string {
  return `atrim=start=${startMs / 1000}:end=${endMs / 1000},asetpts=PTS-STARTPTS`;
}

export class ClipRenderer {
  constructor(
    private readonly executor: FfmpegRunner = new FfmpegExecutor(),
    private readonly probe: MediaProbe = new FfprobeMediaProbe(),
  ) {}

  async render(request: RenderRequest): Promise<void> {
    validateRequest(request);
    await access(request.inputPath);
    const profile = RENDER_PROFILES[request.profile ?? 'vertical-360-preview'];
    const inputProbe = await this.probe.probe(
      request.inputPath,
      request.signal,
    );
    const outputDirectory = await mkdtemp(join(tmpdir(), 'clipflow-render-'));
    const temporaryOutput = join(outputDirectory, 'result.mp4');
    try {
      await this.executor.run(
        [
          '-hide_banner',
          '-nostdin',
          '-y',
          '-noautorotate',
          '-i',
          request.inputPath,
          '-filter_complex',
          `[0:v:0]${buildVideoFilter(profile, request.startMs, request.endMs, inputProbe)}[v];[0:a:0]${buildAudioFilter(request.startMs, request.endMs)}[a]`,
          '-map',
          '[v]',
          '-map',
          '[a]',
          '-c:v',
          'libx264',
          '-preset',
          'medium',
          '-b:v',
          profile.videoBitrate,
          '-pix_fmt',
          'yuv420p',
          '-r',
          '30',
          '-c:a',
          'aac',
          '-ar',
          '48000',
          '-ac',
          '2',
          '-movflags',
          '+faststart',
          temporaryOutput,
        ],
        { signal: request.signal, onProgress: undefined },
      );
      await mkdir(dirname(request.outputPath), { recursive: true });
      await rename(temporaryOutput, request.outputPath);
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
    }
  }
}
