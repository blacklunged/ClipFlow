import { createHash } from 'node:crypto';
import type { WorkspacePresetSettings } from '../../modules/catalog/workspace-preset-settings.js';

export function playbackFilters(
  settings: WorkspacePresetSettings | undefined,
  sceneId: string,
  renderGeneration: number,
) {
  const playback = settings?.playback;
  if (!settings?.varyVideo)
    return playback && (playback.speed !== 1 || playback.pitchSemitones !== 0)
      ? { playback }
      : {};
  // The scene UUID and render generation make the sample stable across retries
  // of the same queue submission and distinct for a new render.
  const digest = createHash('sha256')
    .update(JSON.stringify(['video-variation-v1', sceneId, renderGeneration]))
    .digest();
  const centered = (offset: number) =>
    digest.readUInt16BE(offset) / 65535 - 0.5;
  return {
    ...(playback && (playback.speed !== 1 || playback.pitchSemitones !== 0)
      ? { playback }
      : {}),
    videoVariation: {
      seed: digest.readUInt32BE(0) >>> 1,
      brightness: centered(4) * 0.016,
      contrast: 1 + centered(6) * 0.035,
      saturation: 1 + centered(8) * 0.055,
      noise: 2,
    },
  };
}
