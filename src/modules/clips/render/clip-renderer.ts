import type { BannerKey, BannerRect } from '../composition/banner-settings.js';
import {
  type FramingMap,
  FramingMapError,
  parseFramingMap,
} from '../composition/framing.js';
import type { InsertSettings } from '../composition/insert-settings.js';
import type { InsertMap } from '../composition/insert-timing.js';
import {
  type BackgroundFit,
  type CompositionLayout,
  CompositionLayoutError,
  resolveLayoutWindow,
  validateCompositionLayout,
} from '../composition/layout.js';

import {
  type RenderPlayback,
  type RenderVideoVariation,
  parseRenderPlayback,
  parseRenderVideoVariation,
  scenePlaybackDurationMs,
} from '../composition/playback.js';
import { EditSpecValidationError } from '../composition/edit-spec-error.js';

export {
  type RenderPlayback,
  type RenderVideoVariation,
  scenePlaybackDurationMs,
};

export interface InsertRenderLayer {
  inputPath: string;
  streamIndex: number;
  audio: InsertSettings['audio'];
  map: InsertMap;
  chromaKey?: InsertSettings['chromaKey'];
  overlayRect?: InsertSettings['overlayRect'];
  freezeBlur?: InsertSettings['freezeBlur'];
  fit?: InsertSettings['fit'];
}

export interface BannerRenderLayer {
  inputPath: string;
  streamIndex: number;
  interval: { startMs: number; endMs: number };
  rect: BannerRect;
  key?: BannerKey;
  video?: { startMs: number; key?: BannerKey; loop?: true };
}

export interface BackgroundRenderLayer {
  inputPath: string;
  streamIndex: number;
  kind: 'image' | 'video';
  fit: BackgroundFit;
  focusX: number;
  focusY: number;
  startMs?: number;
  loop?: boolean;
}

export type RenderRequest = Readonly<{
  inputPath: string;
  outputPath: string;
  startMs: number;
  endMs: number;
  profile?: RenderProfileName;
  layout?: CompositionLayout;
  background?: BackgroundRenderLayer;
  framing?: FramingMap;
  subtitlePath?: string;
  banner?: BannerRenderLayer;
  insertion?: InsertRenderLayer;
  playback?: RenderPlayback;
  videoVariation?: RenderVideoVariation;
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
  try {
    parseRenderPlayback(request.playback);
    parseRenderVideoVariation(request.videoVariation);
  } catch (error) {
    if (error instanceof EditSpecValidationError)
      throw new RenderValidationError(error.field);
    throw error;
  }
  if (!request.inputPath) throw new RenderValidationError('inputPath');
  if (!request.outputPath) throw new RenderValidationError('outputPath');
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
  if (request.layout !== undefined) {
    const profile = RENDER_PROFILES[request.profile ?? 'vertical-360-preview'];
    try {
      resolveLayoutWindow(request.layout, profile.width, profile.height);
    } catch (error) {
      if (error instanceof CompositionLayoutError)
        throw new RenderValidationError(`layout.${error.field}`);
      throw error;
    }
    validateBackgroundConsistency(request.layout, request.background);
  } else if (request.background !== undefined) {
    throw new RenderValidationError('background');
  }
  if (request.framing !== undefined) {
    try {
      parseFramingMap(request.framing);
    } catch (error) {
      if (error instanceof FramingMapError)
        throw new RenderValidationError(`framing.${error.field}`);
      throw error;
    }
  }
}

function validateBackgroundConsistency(
  layout: CompositionLayout,
  background: BackgroundRenderLayer | undefined,
): void {
  if (layout.kind === 'cover') {
    if (background !== undefined) throw new RenderValidationError('background');
    return;
  }
  const expected = layout.background.kind;
  if (expected !== 'image' && expected !== 'video') {
    if (background !== undefined) throw new RenderValidationError('background');
    return;
  }
  if (!background || background.kind !== expected)
    throw new RenderValidationError('background');
  if (!background.inputPath.trim() || background.inputPath.includes('\0'))
    throw new RenderValidationError('background.inputPath');
  if (
    !Number.isSafeInteger(background.streamIndex) ||
    background.streamIndex < 0
  )
    throw new RenderValidationError('background.streamIndex');
  if (background.fit !== 'cover' && background.fit !== 'contain')
    throw new RenderValidationError('background.fit');
  if (
    !Number.isFinite(background.focusX) ||
    background.focusX < 0 ||
    background.focusX > 1
  )
    throw new RenderValidationError('background.focusX');
  if (
    !Number.isFinite(background.focusY) ||
    background.focusY < 0 ||
    background.focusY > 1
  )
    throw new RenderValidationError('background.focusY');
  if (expected === 'video') {
    if (
      !Number.isSafeInteger(background.startMs) ||
      (background.startMs as number) < 0
    )
      throw new RenderValidationError('background.startMs');
    if (typeof background.loop !== 'boolean')
      throw new RenderValidationError('background.loop');
  } else if (
    background.startMs !== undefined ||
    background.loop !== undefined
  ) {
    throw new RenderValidationError('background');
  }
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
  layout?: CompositionLayout,
  playback?: RenderPlayback,
  videoVariationFilter?: string,
): string {
  const prefix = buildVideoPrefixFilter(startMs, endMs, video, playback);
  const variation = videoVariationFilter ? [videoVariationFilter] : [];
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
      ...variation,
      buildFocusedVideoFilter(profile.width, profile.height, validated),
      'format=yuv420p',
      buildVideoPlaybackFpsFilter(startMs, endMs, playback),
    ].join(',');
  }
  return [
    prefix,
    ...variation,
    `scale=${profile.width}:${profile.height}:force_original_aspect_ratio=decrease`,
    `pad=${profile.width}:${profile.height}:(ow-iw)/2:(oh-ih)/2:color=black`,
    'setsar=1',
    'format=yuv420p',
    buildVideoPlaybackFpsFilter(startMs, endMs, playback),
  ].join(',');
}

export function buildVideoPrefixFilter(
  startMs: number,
  endMs: number,
  video: RenderVideoMetadata,
  playback?: RenderPlayback,
): string {
  return [
    `trim=start=${startMs / 1000}:end=${endMs / 1000}`,
    playback && playback.speed !== 1
      ? `settb=AVTB,setpts=(PTS-STARTPTS)/${playback.speed}`
      : 'setpts=PTS-STARTPTS',
    'scale=iw*sar:ih',
    'setsar=1',
    rotationFilter(video.rotationDegrees),
  ].join(',');
}

export function buildVideoPlaybackFpsFilter(
  startMs: number,
  endMs: number,
  playback?: RenderPlayback,
): string {
  if (!playback || playback.speed === 1) return 'fps=30';
  const frames = Math.ceil(
    (scenePlaybackDurationMs(startMs, endMs, playback) * 30) / 1000,
  );
  return `fps=30,tpad=stop_mode=clone:stop=2,trim=end_frame=${frames}`;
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
  playback?: RenderPlayback,
): string {
  const durationMs = scenePlaybackDurationMs(startMs, endMs, playback);
  if (!hasAudio)
    return `anullsrc=r=48000:cl=stereo,atrim=duration=${durationMs / 1000},asetpts=PTS-STARTPTS`;
  return `atrim=start=${startMs / 1000}:end=${endMs / 1000},asetpts=PTS-STARTPTS${buildAudioPlaybackSuffix(playback, durationMs)}`;
}

/** Applies playback to a zero-based source audio segment. */
export function buildAudioPlaybackSuffix(
  playback: RenderPlayback | undefined,
  durationMs: number,
): string {
  if (
    !playback ||
    (playback.speed === 1 &&
      playback.pitchSemitones === 0 &&
      !playback.audioProfile)
  )
    return '';
  const filters = ['aresample=48000'];
  if (playback.speed !== 1) filters.push(`atempo=${playback.speed}`);
  if (playback.pitchSemitones !== 0)
    filters.push(
      `rubberband=pitch=${2 ** (playback.pitchSemitones / 12)}:pitchq=quality`,
    );
  if (playback.audioProfile === 'room-v1')
    filters.push('highpass=f=85', 'lowpass=f=15000', 'aecho=0.8:0.88:12:0.08');
  const samples = durationMs * 48;
  filters.push(
    `apad=whole_len=${samples}`,
    `atrim=end_sample=${samples}`,
    'asetpts=N/SR/TB',
  );
  return `,${filters.join(',')}`;
}
