import type { RenderVideoVariation } from '../../modules/clips/render/clip-renderer.js';

/** Builds a source-picture filter chain from the saved render parameters. */
export function buildVideoVariationFilter(
  variation: RenderVideoVariation | undefined,
  range?: { start: number; end: number },
): string {
  if (!variation) return '';
  const { seed, brightness, contrast, saturation, noise } = variation;
  const filters: string[] = [];
  const enable = range
    ? `:enable='gte(n,${range.start})*lt(n,${range.end})'`
    : '';
  if (brightness !== 0 || contrast !== 1 || saturation !== 1) {
    filters.push(
      `eq=brightness=${brightness}:contrast=${contrast}:saturation=${saturation}${enable}`,
    );
  }
  if (noise > 0) {
    // FFmpeg uses the global seed for the noise pattern, even on one plane.
    filters.push(
      'format=yuv420p|yuv422p|yuv444p',
      `noise=all_seed=${seed}:c0_strength=${noise}:c0_flags=t+u${enable}`,
    );
  }
  return filters.join(',');
}
