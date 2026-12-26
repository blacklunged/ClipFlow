import {
  type CompositionLayout,
  CompositionLayoutError,
  resolveLayoutWindow,
  validateCompositionLayout,
} from '../composition/layout.js';

export type RenderRequest = Readonly<{
  inputPath: string;
  outputPath: string;
  startMs: number;
  endMs: number;
  profile?: RenderProfileName;
  layout?: CompositionLayout;
  subtitlePath?: string;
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
export interface ClipRenderAdapter {
  render(request: RenderRequest): Promise<void>;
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
  if (!Number.isSafeInteger(request.startMs) || request.startMs < 0)
    throw new RenderValidationError('startMs');
  if (!Number.isSafeInteger(request.endMs) || request.endMs <= request.startMs)
    throw new RenderValidationError('endMs');
  if (
    request.profile !== undefined &&
    !Object.hasOwn(RENDER_PROFILES, request.profile)
  )
    throw new RenderValidationError('profile');
  if (
    request.subtitlePath !== undefined &&
    (!request.subtitlePath.trim() || request.subtitlePath.includes('\0'))
  )
    throw new RenderValidationError('subtitlePath');
  if (request.layout !== undefined) {
    const profile = RENDER_PROFILES[request.profile ?? 'vertical-360-preview'];
    try {
      resolveLayoutWindow(request.layout, profile.width, profile.height);
    } catch (error) {
      if (error instanceof CompositionLayoutError)
        throw new RenderValidationError(`layout.${error.field}`);
      throw error;
    }
    if (request.layout.kind !== 'cover' && request.layout.kind !== 'contain')
      throw new RenderValidationError('layout.kind');
  }
}

function rotationFilter(rotation: number | null): string {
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
  layout?: CompositionLayout,
): string {
  const prefix = buildVideoPrefixFilter(startMs, endMs, video);
  if (layout !== undefined) {
    let validated: CompositionLayout;
    try {
      validated = validateCompositionLayout(layout);
    } catch (error) {
      if (error instanceof CompositionLayoutError)
        throw new RenderValidationError(`layout.${error.field}`);
      throw error;
    }
    if (validated.kind !== 'cover')
      throw new RenderValidationError('layout.kind');
    return [
      prefix,
      buildFocusedVideoFilter(profile.width, profile.height, validated),
      'format=yuv420p',
      'fps=30',
    ].join(',');
  }
  return [
    prefix,
    `scale=${profile.width}:${profile.height}:force_original_aspect_ratio=decrease`,
    `pad=${profile.width}:${profile.height}:(ow-iw)/2:(oh-ih)/2:color=black`,
    'setsar=1',
    'format=yuv420p',
    'fps=30',
  ].join(',');
}

export function buildVideoPrefixFilter(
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
  ].join(',');
}

export function buildFocusedVideoFilter(
  targetWidth: number,
  targetHeight: number,
  focus: { focusX: number; focusY: number; zoom: number },
): string {
  const width = `max(2,trunc(min(iw,ih*${targetWidth}/${targetHeight})/${focus.zoom}/2)*2)`;
  const height = `max(2,trunc(min(ih,iw*${targetHeight}/${targetWidth})/${focus.zoom}/2)*2)`;
  const x = `min(iw-ow,max(0,${focus.focusX}*iw-ow/2))`;
  const y = `min(ih-oh,max(0,${focus.focusY}*ih-oh/2))`;
  return [
    `crop=w='${width}':h='${height}':x='${x}':y='${y}'`,
    `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=increase`,
    `crop=${targetWidth}:${targetHeight}:(iw-ow)/2:(ih-oh)/2`,
    'setsar=1',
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
