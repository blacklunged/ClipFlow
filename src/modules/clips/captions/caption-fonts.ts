export interface CaptionFontDescriptor {
  id: string;
  family: string;
  version: string;
  fileName: string;
  filePath: string;
  sha256: string;
}

export interface PublicCaptionFont {
  id: string;
  family: string;
  version: string;
  sha256: string;
}

export interface CaptionStyleSettings {
  fontId: string;
  fontSize: number;
  wordHighlight: boolean;
  splitLongCues?: boolean;
  singleLine?: boolean;
  singleWord?: boolean;
  anchorX?: number;
  anchorY?: number;
}

export interface ResolvedCaptionStyle extends CaptionStyleSettings {
  family: string;
  version: string;
  sha256: string;
}

export const DEFAULT_CAPTION_STYLE: Readonly<CaptionStyleSettings> =
  Object.freeze({
    fontId: 'dejavu-sans',
    fontSize: 64,
    wordHighlight: false,
  });

export const CAPTION_FONT_CATALOG: readonly CaptionFontDescriptor[] = [
  {
    id: 'dejavu-sans',
    family: 'DejaVu Sans',
    version: '2.37-8',
    fileName: 'DejaVuSans.ttf',
    filePath: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    sha256: 'ae7b7855e115a5966d8b1b3f80f254ccc117ec86f9965e202ee2940453837280',
  },
  {
    id: 'lato',
    family: 'Lato',
    version: '2.015-1',
    fileName: 'Lato-Regular.ttf',
    filePath: '/usr/share/fonts/truetype/lato/Lato-Regular.ttf',
    sha256: '6f6940be0835c3ddec9199e5fc42be4cbc61ebcfd58c623fdf719366253f1780',
  },
];

export const CAPTION_FONT_OPTIONS: readonly PublicCaptionFont[] =
  CAPTION_FONT_CATALOG.map(({ id, family, version, sha256 }) => ({
    id,
    family,
    version,
    sha256,
  }));

export class CaptionFontError extends Error {
  constructor(
    readonly code:
      | 'CAPTION_FONT_UNKNOWN'
      | 'CAPTION_FONT_UNAVAILABLE'
      | 'CAPTION_FONT_CHECKSUM_MISMATCH',
    readonly field?: string,
  ) {
    super(code);
  }
}

export function captionFontDescriptor(fontId: string): CaptionFontDescriptor {
  const font = CAPTION_FONT_CATALOG.find((item) => item.id === fontId);
  if (!font) throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'fontId');
  return font;
}

export const DEFAULT_CAPTION_ANCHOR = Object.freeze({ x: 0.5, y: 1700 / 1920 });

function parseCaptionAnchor(
  value: unknown,
  field: 'anchorX' | 'anchorY',
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  )
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', field);
  return value === DEFAULT_CAPTION_ANCHOR[field === 'anchorX' ? 'x' : 'y']
    ? undefined
    : value;
}

function parseCaptionPlacement(input: Record<string, unknown>) {
  if (input.singleWord !== undefined && typeof input.singleWord !== 'boolean')
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'singleWord');
  return {
    singleWord: input.singleWord,
    anchorX: parseCaptionAnchor(input.anchorX, 'anchorX'),
    anchorY: parseCaptionAnchor(input.anchorY, 'anchorY'),
  };
}

export function resolveCaptionStyle(
  input?: Partial<CaptionStyleSettings>,
): ResolvedCaptionStyle {
  if (input?.fontId !== undefined && typeof input.fontId !== 'string')
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'fontId');
  if (
    input?.wordHighlight !== undefined &&
    typeof input.wordHighlight !== 'boolean'
  )
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'wordHighlight');
  if (
    input?.splitLongCues !== undefined &&
    typeof input.splitLongCues !== 'boolean'
  )
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'splitLongCues');
  if (input?.singleLine !== undefined && typeof input.singleLine !== 'boolean')
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'singleLine');
  if (input?.singleWord !== undefined && typeof input.singleWord !== 'boolean')
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'singleWord');
  const anchorX = parseCaptionAnchor(input?.anchorX, 'anchorX');
  const anchorY = parseCaptionAnchor(input?.anchorY, 'anchorY');
  const fontId = input?.fontId ?? DEFAULT_CAPTION_STYLE.fontId;
  const fontSize = input?.fontSize ?? DEFAULT_CAPTION_STYLE.fontSize;
  const wordHighlight =
    input?.wordHighlight ?? DEFAULT_CAPTION_STYLE.wordHighlight;
  if (!Number.isSafeInteger(fontSize) || fontSize < 32 || fontSize > 112)
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'fontSize');
  const font = captionFontDescriptor(fontId);
  return {
    fontId: font.id,
    fontSize,
    wordHighlight,
    ...(input?.splitLongCues ? { splitLongCues: true } : {}),
    ...(input?.singleLine ? { singleLine: true } : {}),
    ...(input?.singleWord ? { singleWord: true } : {}),
    ...(anchorX === undefined ? {} : { anchorX }),
    ...(anchorY === undefined ? {} : { anchorY }),
    family: font.family,
    version: font.version,
    sha256: font.sha256,
  };
}

export function parseCaptionStyle(value: unknown): ResolvedCaptionStyle {
  if (value === undefined) return resolveCaptionStyle();
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'captionStyle');
  const input = value as Record<string, unknown>;
  if (
    Object.keys(input).some(
      (key) =>
        ![
          'fontId',
          'fontSize',
          'wordHighlight',
          'splitLongCues',
          'singleLine',
          'singleWord',
          'anchorX',
          'anchorY',
        ].includes(key),
    )
  )
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'captionStyle');
  if (typeof input.fontId !== 'string')
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'fontId');
  if (
    !Number.isSafeInteger(input.fontSize) ||
    (input.fontSize as number) < 32 ||
    (input.fontSize as number) > 112
  )
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'fontSize');
  if (
    input.wordHighlight !== undefined &&
    typeof input.wordHighlight !== 'boolean'
  )
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'wordHighlight');
  if (
    input.splitLongCues !== undefined &&
    typeof input.splitLongCues !== 'boolean'
  )
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'splitLongCues');
  if (input.singleLine !== undefined && typeof input.singleLine !== 'boolean')
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'singleLine');
  return resolveCaptionStyle({
    ...parseCaptionPlacement(input),
    splitLongCues: input.splitLongCues,
    singleLine: input.singleLine,
    fontId: input.fontId,
    fontSize: input.fontSize as number,
    ...(input.wordHighlight === undefined
      ? {}
      : { wordHighlight: input.wordHighlight }),
  });
}

export function parseResolvedCaptionStyle(
  value: unknown,
): ResolvedCaptionStyle {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'captionStyle');
  const input = value as Record<string, unknown>;
  if (
    input.splitLongCues !== undefined &&
    typeof input.splitLongCues !== 'boolean'
  )
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'splitLongCues');
  if (input.singleLine !== undefined && typeof input.singleLine !== 'boolean')
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'singleLine');
  const style = resolveCaptionStyle({
    ...parseCaptionPlacement(input),
    splitLongCues: input.splitLongCues,
    singleLine: input.singleLine,
    fontId: typeof input.fontId === 'string' ? input.fontId : undefined,
    fontSize: typeof input.fontSize === 'number' ? input.fontSize : undefined,
    wordHighlight:
      typeof input.wordHighlight === 'boolean'
        ? input.wordHighlight
        : undefined,
  });
  if (
    typeof input.fontId !== 'string' ||
    typeof input.fontSize !== 'number' ||
    input.family !== style.family ||
    input.version !== style.version ||
    input.sha256 !== style.sha256
  )
    throw new CaptionFontError('CAPTION_FONT_UNKNOWN', 'captionStyle');
  return style;
}

export function isDefaultCaptionStyle(style: ResolvedCaptionStyle): boolean {
  return (
    style.fontId === DEFAULT_CAPTION_STYLE.fontId &&
    style.fontSize === DEFAULT_CAPTION_STYLE.fontSize &&
    !style.wordHighlight &&
    !style.splitLongCues &&
    !style.singleLine &&
    !style.singleWord &&
    style.anchorX === undefined &&
    style.anchorY === undefined
  );
}
