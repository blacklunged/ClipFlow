import type { BannerKey, BannerRect } from '../composition/banner-settings.js';

import type { InsertSettings } from '../composition/insert-settings.js';
import type { InsertMap } from '../composition/insert-timing.js';

export interface InsertRenderLayer {
  inputPath: string;
  streamIndex: number;
  audio: InsertSettings['audio'];
  map: InsertMap;
  chromaKey?: InsertSettings['chromaKey'];
}

export interface BannerRenderLayer {
  inputPath: string;
  streamIndex: number;
  interval: { startMs: number; endMs: number };
  rect: BannerRect;
  video?: { startMs: number; key: BannerKey };
}

export type RenderRequest = Readonly<{
  inputPath: string;
  outputPath: string;
  startMs: number;
  endMs: number;
  profile?: RenderProfileName;
  subtitlePath?: string;
  banner?: BannerRenderLayer;
  insertion?: InsertRenderLayer;
  timeoutMs?: number;
  signal?: AbortSignal;
}>;

export type RenderProfileName = 'vertical-360-preview' | 'vertical-1080-v1';
export type RenderProfile = Readonly<{
  name: RenderProfileName;
  width: 360 | 1080;
  height: 640 | 1920;
  videoBitrate: string;
}>;
export type RenderVideoMetadata = Readonly<{ rotationDegrees: number | null }>;
export interface InsertRenderTiming {
  framesPerSecond: number;
  entryFrame: number;
  exitFrame: number;
  outputFrames: number;
}

export interface ClipRenderAdapter {
  render(
    request: RenderRequest,
  ): Promise<void> | Promise<InsertRenderTiming | undefined>;
}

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

export class RenderValidationError extends Error {
  constructor(readonly field: string) {
    super(`INVALID_RENDER_REQUEST: ${field}`);
  }
}

export function validateRenderRequest(request: RenderRequest): void {
  if (!request.inputPath) throw new RenderValidationError('inputPath');
  if (!request.outputPath) throw new RenderValidationError('outputPath');
  if (request.banner && request.insertion)
    throw new RenderValidationError('insertion');
  if (!Number.isSafeInteger(request.startMs) || request.startMs < 0)
    throw new RenderValidationError('startMs');
  if (!Number.isSafeInteger(request.endMs) || request.endMs <= request.startMs)
    throw new RenderValidationError('endMs');
  if (request.profile !== undefined && !(request.profile in RENDER_PROFILES))
    throw new RenderValidationError('profile');
  if (
    request.subtitlePath !== undefined &&
    (!request.subtitlePath.trim() || request.subtitlePath.includes('\0'))
  )
    throw new RenderValidationError('subtitlePath');
}

export function rotationFilter(rotation: number | null): string {
  const degrees = (((rotation ?? 0) % 360) + 360) % 360;
  if (degrees === 90) return 'transpose=cclock';
  if (degrees === 180) return 'hflip,vflip';
  if (degrees === 270) return 'transpose=clock';
  return 'null';
}

export function buildVideoFilter(
  profile: RenderProfile,
  startMs: number,
  endMs: number,
  video: RenderVideoMetadata,
): string {
  return [
    `trim=start=${startMs / 1000}:end=${endMs / 1000}`,
    'setpts=PTS-STARTPTS',
    'scale=iw*sar:ih',
    'setsar=1',
    rotationFilter(video.rotationDegrees),
    `scale=${profile.width}:${profile.height}:force_original_aspect_ratio=decrease`,
    `pad=${profile.width}:${profile.height}:(ow-iw)/2:(oh-ih)/2:color=black`,
    'setsar=1',
    'format=yuv420p',
    'fps=30',
  ].join(',');
}

export function buildAudioFilter(
  startMs: number,
  endMs: number,
  hasAudio = true,
): string {
  if (!hasAudio)
    return `anullsrc=r=48000:cl=stereo,atrim=duration=${(endMs - startMs) / 1000},asetpts=PTS-STARTPTS`;
  return `atrim=start=${startMs / 1000}:end=${endMs / 1000},asetpts=PTS-STARTPTS`;
}
