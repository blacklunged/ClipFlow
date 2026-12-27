import type { TranscriptSegment } from '../../transcription/importers.js';
import {
  BANNER_CANVAS,
  type BannerRect,
} from '../composition/banner-settings.js';
import { CAPTION_STYLE, wrapCaptionText } from './ass.js';

export interface BannerCaptionConflict {
  startMs: number;
  endMs: number;
  rect: BannerRect;
  captionRect: BannerRect;
  suggestedRect: BannerRect | null;
  cueIndex: number;
}

const OUTLINE = CAPTION_STYLE.outline;
const ROW_HEIGHT = Math.ceil(CAPTION_STYLE.fontSize * 1.22) + OUTLINE * 2;
const PLACEMENT_STEP = 8;

function glyphWidth(character: string): number {
  if (/\s/u.test(character)) return CAPTION_STYLE.fontSize * 0.34;
  if (/[ilI1|.,:;'!]/u.test(character)) return CAPTION_STYLE.fontSize * 0.34;
  if (/[mwMWЖШЩФЫЮ]/u.test(character)) return CAPTION_STYLE.fontSize * 0.9;
  return CAPTION_STYLE.fontSize * 0.62;
}

function lineWidth(text: string): number {
  return Math.ceil(
    Array.from(text).reduce(
      (sum, character) => sum + glyphWidth(character),
      0,
    ) +
      OUTLINE * 2 +
      4,
  );
}

function lineRects(cue: TranscriptSegment): BannerRect[] {
  const { lines } = wrapCaptionText(cue.text);
  const blockHeight = lines.length * ROW_HEIGHT;
  // ASS alignment=2 anchors the text block at the horizontal center and the
  // bottom margin (1920 - 220). Include the outline around every row.
  const blockBottom = BANNER_CANVAS.height - CAPTION_STYLE.marginVertical;
  const blockTop = blockBottom - blockHeight;
  return lines.map((line, index) => {
    const width = lineWidth(line);
    return {
      x: Math.floor((BANNER_CANVAS.width - width) / 2),
      y: blockTop + index * ROW_HEIGHT,
      width,
      height: ROW_HEIGHT,
    };
  });
}

function overlaps(left: BannerRect, right: BannerRect): boolean {
  return (
    left.x < right.x + right.width &&
    left.x + left.width > right.x &&
    left.y < right.y + right.height &&
    left.y + left.height > right.y
  );
}

function findSuggestedRect(
  rect: BannerRect,
  captionRects: readonly BannerRect[],
): BannerRect | null {
  if (rect.width > BANNER_CANVAS.width || rect.height > BANNER_CANVAS.height)
    return null;
  const maxX = BANNER_CANVAS.width - rect.width;
  const maxY = BANNER_CANVAS.height - rect.height;
  const startX = Math.min(maxX, Math.max(0, rect.x));
  const startY = Math.min(maxY, Math.max(0, rect.y));
  // Search nearest integer positions first, then scan the whole canvas on an
  // 8 px grid so narrow free gaps are not missed by a coarse placement grid.
  const maxRadius =
    Math.ceil(maxX / PLACEMENT_STEP) + Math.ceil(maxY / PLACEMENT_STEP);
  for (let radius = 0; radius <= maxRadius; radius += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      const dy = radius - Math.abs(dx);
      for (const sign of dy === 0 ? [1] : [-1, 1]) {
        const x = startX + dx * PLACEMENT_STEP;
        const y = startY + sign * dy * PLACEMENT_STEP;
        if (x < 0 || y < 0 || x > maxX || y > maxY) continue;
        const candidate = { ...rect, x, y };
        if (captionRects.every((caption) => !overlaps(candidate, caption)))
          return candidate;
      }
    }
  }
  return null;
}

/**
 * Finds the first caption collision for a banner in 1080x1920 output space.
 * Text extents are conservative DejaVu Sans estimates; final libass glyph
 * rasterization can differ slightly and should still be visually reviewed.
 */
export function findBannerCaptionOverlap(
  rect: BannerRect,
  interval: { startMs: number; endMs: number },
  cues: readonly TranscriptSegment[],
): BannerCaptionConflict | undefined {
  if (
    !Number.isSafeInteger(interval.startMs) ||
    !Number.isSafeInteger(interval.endMs) ||
    interval.startMs < 0 ||
    interval.endMs <= interval.startMs
  )
    throw new RangeError('INVALID_CAPTION_RANGE');

  const active = cues.flatMap((cue, cueIndex) => {
    const startMs = Math.max(interval.startMs, cue.startMs);
    const endMs = Math.min(interval.endMs, cue.endMs);
    if (startMs >= endMs) return [];
    return [{ cue, cueIndex, startMs, endMs, rects: lineRects(cue) }];
  });
  const conflict = active.find((entry) =>
    entry.rects.some((caption) => overlaps(rect, caption)),
  );
  if (!conflict) return undefined;
  const captionRect = conflict.rects.find((caption) => overlaps(rect, caption));
  if (!captionRect) return undefined;
  const suggestedRect = findSuggestedRect(
    rect,
    active.flatMap((entry) => entry.rects),
  );
  return {
    startMs: conflict.startMs,
    endMs: conflict.endMs,
    rect: { ...rect },
    captionRect,
    suggestedRect,
    cueIndex: conflict.cueIndex,
  };
}
