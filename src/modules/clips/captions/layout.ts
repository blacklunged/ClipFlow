import {
  type CaptionStyleSettings,
  DEFAULT_CAPTION_ANCHOR,
} from './caption-fonts.js';

export const CAPTION_LAYOUT = Object.freeze({
  width: 1080,
  height: 1920,
  maxCharsPerLine: 24,
  maxLines: 2,
});

const horizontalMargin = 80;
const verticalMargin = 80;
const outline = 5;

type CaptionPlacementStyle = Pick<
  CaptionStyleSettings,
  'fontSize' | 'anchorX' | 'anchorY'
>;

function glyphWidth(character: string): number {
  if (/\s|[ilI1|.,:;'!]/u.test(character)) return 0.4;
  if (/[mwMWЖШЩФЫЮ]/u.test(character)) return 1.05;
  if (/[A-ZА-ЯЁ]/u.test(character)) return 0.92;
  if (!/[\p{Script=Latin}\p{Script=Cyrillic}\p{N}\p{P}]/u.test(character))
    return 1.16;
  return 0.8;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function positionCaptionLines(
  lines: readonly string[],
  style: CaptionPlacementStyle,
) {
  const horizontalPadding = outline * 2 + 4;
  const maxWidth = CAPTION_LAYOUT.width - horizontalMargin * 2;
  const rawWidths = lines.map(
    (line) =>
      Array.from(line).reduce(
        (sum, character) => sum + glyphWidth(character),
        0,
      ) * style.fontSize,
  );
  const rawWidth = Math.max(1, ...rawWidths);
  const scaleX = Math.min(
    100,
    (100 * (maxWidth - horizontalPadding)) / rawWidth,
  );
  const widths = rawWidths.map(
    (width) => Math.ceil((width * scaleX) / 100) + horizontalPadding,
  );
  const width = Math.max(0, ...widths);
  const rowHeight = Math.ceil(style.fontSize * 1.22) + outline * 2;
  const height = rowHeight * lines.length;
  const x = clamp(
    Math.round(
      (style.anchorX ?? DEFAULT_CAPTION_ANCHOR.x) * CAPTION_LAYOUT.width,
    ),
    horizontalMargin + Math.ceil(width / 2),
    CAPTION_LAYOUT.width - horizontalMargin - Math.ceil(width / 2),
  );
  const y = clamp(
    Math.round(
      (style.anchorY ?? DEFAULT_CAPTION_ANCHOR.y) * CAPTION_LAYOUT.height,
    ),
    verticalMargin + height,
    CAPTION_LAYOUT.height - verticalMargin - outline,
  );
  return { x, y, scaleX, rowHeight, widths };
}
