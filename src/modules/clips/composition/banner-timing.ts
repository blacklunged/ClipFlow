import { EditSpecValidationError } from './edit-spec-error.js';
import { type InsertMap, projectInsertSpanTime } from './insert-timing.js';
import { scalePlaybackTimeMs } from './playback.js';

export type BannerTiming =
  | { mode: 'all' }
  | { mode: 'interval'; startMs: number; endMs: number }
  | { mode: 'beforePunchline'; durationMs: number };

// Explicit and resolved intervals use the scene's output timeline in milliseconds.
export function resolveBannerInterval(
  timing: BannerTiming,
  scene: { startMs: number; endMs: number; punchlineMs?: number },
): { startMs: number; endMs: number } {
  const ms = (value: number, field: string): number => {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new EditSpecValidationError(field);
    return value;
  };

  const sceneStartMs = ms(scene.startMs, 'scene.startMs');
  const sceneEndMs = ms(scene.endMs, 'scene.endMs');
  if (sceneEndMs <= sceneStartMs)
    throw new EditSpecValidationError('scene.endMs');
  const sceneDurationMs = sceneEndMs - sceneStartMs;

  if (timing.mode === 'all') return { startMs: 0, endMs: sceneDurationMs };

  if (timing.mode === 'interval') {
    const startMs = ms(timing.startMs, 'timing.startMs');
    const endMs = ms(timing.endMs, 'timing.endMs');
    if (endMs <= startMs) throw new EditSpecValidationError('timing.endMs');
    if (endMs > sceneDurationMs)
      throw new EditSpecValidationError('timing.endMs');
    return { startMs, endMs };
  }

  if (timing.mode === 'beforePunchline') {
    const durationMs = ms(timing.durationMs, 'timing.durationMs');
    if (durationMs === 0)
      throw new EditSpecValidationError('timing.durationMs');
    if (scene.punchlineMs === undefined)
      throw new EditSpecValidationError('scene.punchlineMs');
    const punchlineMs = ms(scene.punchlineMs, 'scene.punchlineMs');
    if (punchlineMs < sceneStartMs || punchlineMs >= sceneEndMs)
      throw new EditSpecValidationError('scene.punchlineMs');
    const punchlineOffsetMs = punchlineMs - sceneStartMs;
    if (durationMs > punchlineOffsetMs)
      throw new EditSpecValidationError('timing.durationMs');
    return {
      startMs: punchlineOffsetMs - durationMs,
      endMs: punchlineOffsetMs,
    };
  }

  throw new EditSpecValidationError('timing.mode');
}

export function resolvePlaybackBannerInterval(
  timing: BannerTiming,
  scene: { startMs: number; endMs: number; punchlineMs?: number },
  outputDurationMs: number,
  speed: number,
  insertion?: InsertMap,
): { startMs: number; endMs: number } {
  if (speed === 1 || timing.mode !== 'beforePunchline') {
    return resolveBannerInterval(timing, {
      ...scene,
      endMs: scene.startMs + outputDurationMs,
    });
  }
  const interval = resolveBannerInterval(timing, scene);
  const project = (offsetMs: number) => {
    if (!insertion) return scalePlaybackTimeMs(offsetMs, speed);
    const sourceMs = scene.startMs + offsetMs;
    const beforeCut = sourceMs < insertion.cutSourceMs;
    return projectInsertSpanTime(
      insertion,
      insertion.spans[beforeCut ? 0 : 2],
      sourceMs,
      speed,
    );
  };
  return {
    startMs: project(interval.startMs),
    endMs: project(interval.endMs),
  };
}
