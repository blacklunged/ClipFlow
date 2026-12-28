import type { TranscriptSegment } from '../../transcription/importers.js';
import {
  BANNER_CANVAS,
  type BannerRect,
} from '../composition/banner-settings.js';
import { assCueTiming, CAPTION_STYLE, wrapCaptionTextForStyle } from './ass.js';
import {
  type ResolvedCaptionStyle,
  resolveCaptionStyle,
} from './caption-fonts.js';

export interface BannerCaptionConflict {
  startMs: number;
  endMs: number;
  rect: BannerRect;
  captionRect: BannerRect;
  suggestedRect: BannerRect | null;
  cueIndex: number;
}

const OUTLINE = CAPTION_STYLE.outline;

function rowHeight(style: ResolvedCaptionStyle): number {
  return Math.ceil(style.fontSize * 1.22) + OUTLINE * 2;
}

function glyphWidth(character: string, style: ResolvedCaptionStyle): number {
  if (/\s/u.test(character)) return style.fontSize * 0.34;
  if (/[ilI1|.,:;'!]/u.test(character)) return style.fontSize * 0.34;
  if (/[mwMWЖШЩФЫЮ]/u.test(character)) return style.fontSize;
  if (/[A-ZА-ЯЁ]/u.test(character)) return style.fontSize * 0.78;
  if (!/[\p{Script=Latin}\p{Script=Cyrillic}\p{N}\p{P}]/u.test(character))
    return style.fontSize * 1.1;
  return style.fontSize * 0.62;
}

function lineWidth(text: string, style: ResolvedCaptionStyle): number {
  return Math.ceil(
    Array.from(text).reduce(
      (sum, character) => sum + glyphWidth(character, style),
      0,
    ) +
      OUTLINE * 2 +
      4,
  );
}

function lineRects(
  cue: TranscriptSegment,
  style: ResolvedCaptionStyle,
): BannerRect[] {
  const { lines } = wrapCaptionTextForStyle(cue.text, style);
  const height = rowHeight(style);
  const blockHeight = lines.length * height;
  // ASS alignment=2 anchors the text block at the horizontal center and the
  // bottom margin (1920 - 220). Include the outline around every row.
  const blockBottom =
    BANNER_CANVAS.height - CAPTION_STYLE.marginVertical + OUTLINE;
  const blockTop = blockBottom - blockHeight;
  return lines.map((line, index) => {
    const width = lineWidth(line, style);
    return {
      x: Math.floor((BANNER_CANVAS.width - width) / 2),
      y: blockTop + index * height,
      width,
      height,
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
  // All lines in a row are centered. Its widest bounds cover all shorter lines.
  const rows = new Map<number, BannerRect>();
  for (const caption of captionRects) {
    const row = rows.get(caption.y);
    if (!row || row.width < caption.width) rows.set(caption.y, caption);
  }
  const xPositions = new Set([rect.x, 0, maxX]);
  const yPositions = new Set([rect.y, 0, maxY]);
  for (const row of rows.values()) {
    xPositions.add(row.x - rect.width);
    xPositions.add(row.x + row.width);
    yPositions.add(row.y - rect.height);
    yPositions.add(row.y + row.height);
  }
  let best: BannerRect | null = null;
  let distance = Infinity;
  for (const x of xPositions) {
    for (const y of yPositions) {
      if (x < 0 || y < 0 || x > maxX || y > maxY) continue;
      const candidate = { ...rect, x, y };
      const offset = Math.abs(x - rect.x) + Math.abs(y - rect.y);
      if (
        offset >= distance ||
        [...rows.values()].some((row) => overlaps(candidate, row))
      )
        continue;
      best = candidate;
      distance = offset;
    }
  }
  return best;
}

/**
 * Finds the first caption collision for a banner in 1080x1920 output space.
 * Text extents are conservative estimates for the selected font and size; final libass glyph
 * rasterization can differ slightly and should still be visually reviewed.
 */
export function findBannerCaptionOverlap(
  rect: BannerRect,
  interval: { startMs: number; endMs: number },
  cues: readonly TranscriptSegment[],
  inputStyle: ResolvedCaptionStyle = resolveCaptionStyle(),
): BannerCaptionConflict | undefined {
  if (
    !Number.isSafeInteger(interval.startMs) ||
    !Number.isSafeInteger(interval.endMs) ||
    interval.startMs < 0 ||
    interval.endMs <= interval.startMs
  )
    throw new RangeError('INVALID_CAPTION_RANGE');

  const active = cues.flatMap((cue, cueIndex) => {
    const rendered = assCueTiming(cue);
    const startMs = Math.max(interval.startMs, rendered.startMs);
    const endMs = Math.min(interval.endMs, rendered.endMs);
    if (startMs >= endMs) return [];
    return [{ cueIndex, startMs, endMs, rects: lineRects(cue, inputStyle) }];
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
