import { createHash } from 'node:crypto';
import type { WorkspacePresetSettings } from '../../modules/catalog/workspace-preset-settings.js';
import type {
  RenderPlayback,
  RenderVideoVariation,
} from '../../modules/clips/composition/playback.js';

export function playbackFilters(
  settings: WorkspacePresetSettings | undefined,
  sceneId: string,
  renderGeneration: number,
): { playback: RenderPlayback; videoVariation?: RenderVideoVariation } {
  // Preview and export use the same scene UUID and generation to sample effects.
  const digest = createHash('sha256')
    .update(JSON.stringify(['video-variation-v1', sceneId, renderGeneration]))
    .digest();
  const magnitude = 0.4 + (0.7 - 0.4) * (digest.readUInt32BE(10) / 0xffffffff);
  const playback: RenderPlayback = {
    speed: settings?.playback?.speed ?? 1,
    pitchSemitones: (digest.readUInt8(14) & 1) === 0 ? magnitude : -magnitude,
    audioProfile: 'room-v1',
  };
  if (!settings?.varyVideo) return { playback };
  const centered = (offset: number) =>
    digest.readUInt16BE(offset) / 65535 - 0.5;
  return {
    playback,
    videoVariation: {
      seed: digest.readUInt32BE(0) >>> 1,
      brightness: centered(4) * 0.016,
      contrast: 1 + centered(6) * 0.035,
      saturation: 1 + centered(8) * 0.055,
      noise: 2,
    },
  };
}
