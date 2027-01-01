import { EditSpecValidationError } from './edit-spec-error.js';

export interface RenderPlayback {
  speed: number;
  pitchSemitones: number;
  audioProfile?: 'room-v1';
}

export const PLAYBACK_FILTER_VERSION = 'playback-v1';

export function parseRenderPlayback(
  value: unknown,
): RenderPlayback | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new EditSpecValidationError('playback');
  if (
    Object.keys(value).some(
      (key) =>
        key !== 'speed' && key !== 'pitchSemitones' && key !== 'audioProfile',
    )
  )
    throw new EditSpecValidationError('playback');
  const { speed, pitchSemitones, audioProfile } = value as Record<
    string,
    unknown
  >;
  if (
    typeof speed !== 'number' ||
    !Number.isFinite(speed) ||
    speed < 0.95 ||
    speed > 1.05
  )
    throw new EditSpecValidationError('playback.speed');
  if (
    typeof pitchSemitones !== 'number' ||
    !Number.isFinite(pitchSemitones) ||
    pitchSemitones < -1 ||
    pitchSemitones > 1
  )
    throw new EditSpecValidationError('playback.pitchSemitones');
  if (audioProfile !== undefined && audioProfile !== 'room-v1')
    throw new EditSpecValidationError('playback.audioProfile');
  if (audioProfile) return { speed, pitchSemitones, audioProfile };
  return speed === 1 && pitchSemitones === 0
    ? undefined
    : { speed, pitchSemitones };
}

export function scalePlaybackTimeMs(timeMs: number, speed: number): number {
  return Math.round(timeMs / speed);
}

export function scenePlaybackDurationMs(
  startMs: number,
  endMs: number,
  playback?: RenderPlayback,
): number {
  return scalePlaybackTimeMs(endMs - startMs, playback?.speed ?? 1);
}

export interface RenderVideoVariation {
  seed: number;
  brightness: number;
  contrast: number;
  saturation: number;
  noise: number;
}

export const VIDEO_VARIATION_FILTER_VERSION = 'video-variation-v1';

export function parseRenderVideoVariation(
  value: unknown,
): RenderVideoVariation | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new EditSpecValidationError('videoVariation');
  const input = value as Record<string, unknown>;
  if (
    Object.keys(input).some(
      (key) =>
        !['seed', 'brightness', 'contrast', 'saturation', 'noise'].includes(
          key,
        ),
    )
  )
    throw new EditSpecValidationError('videoVariation');
  function number(
    key: string,
    min: number,
    max: number,
    integer = false,
  ): number {
    const item = input[key];
    if (
      typeof item !== 'number' ||
      !Number.isFinite(item) ||
      item < min ||
      item > max ||
      (integer && !Number.isSafeInteger(item))
    )
      throw new EditSpecValidationError(`videoVariation.${key}`);
    return item;
  }
  const seed = number('seed', 0, 2147483647, true);
  const brightness = number('brightness', -0.008, 0.008);
  const contrast = number('contrast', 0.9825, 1.0175);
  const saturation = number('saturation', 0.9725, 1.0275);
  const noise = number('noise', 0, 2, true);
  return brightness === 0 && contrast === 1 && saturation === 1 && noise === 0
    ? undefined
    : { seed, brightness, contrast, saturation, noise };
}
