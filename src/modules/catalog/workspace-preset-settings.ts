import {
  type CaptionStyleSettings,
  parseCaptionStyle,
} from '../clips/captions/caption-fonts.js';
import {
  BANNER_CANVAS,
  type BannerRect,
  parseBannerRect,
} from '../clips/composition/banner-settings.js';
import { MAX_INSERT_FREEZE_BLUR } from '../clips/composition/insert-settings.js';
import {
  type LayoutKind,
  validateCompositionLayout,
} from '../clips/composition/layout.js';
import {
  parseRenderPlayback,
  type RenderPlayback,
} from '../clips/composition/playback.js';
import { CatalogValidationError } from './errors.js';

export interface WorkspacePresetSettings {
  title: string;
  autoRender: boolean;
  varyVideo?: boolean;
  playback?: RenderPlayback;
  sceneCount: number;
  minDurationMs: number;
  maxDurationMs: number;
  layout: {
    kind: LayoutKind;
    centerX: number;
    centerY: number;
    sizeByWidth: number;
    focusX: number;
    focusY: number;
    zoom: number;
    widthByWidth?: number;
    heightByHeight?: number;
    backgroundKind?: 'asset' | 'blur' | 'solid';
    backgroundColor?: string;
  };
  captionStyle: CaptionStyleSettings | null;
  insertAtMs: number | null;
  insertKeyColor?: string | null;
  insertRect?: BannerRect;
  insertFreezeBlur?: number;
  bannerRect?: BannerRect;
  bannerKeyColor?: string | null;
}

export const DEFAULT_WORKSPACE_SETTINGS: WorkspacePresetSettings = {
  title: '',
  autoRender: false,
  sceneCount: 5,
  minDurationMs: 15_000,
  maxDurationMs: 60_000,
  layout: {
    kind: 'cover',
    centerX: 0.5,
    centerY: 0.453125,
    sizeByWidth: 5 / 6,
    focusX: 0.5,
    focusY: 0.5,
    zoom: 1,
  },
  captionStyle: null,
  insertAtMs: null,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(field: string): never {
  throw new CatalogValidationError(`workspace.${field}`);
}

function integer(value: unknown, min: number, max: number, field: string) {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  )
    return fail(field);
  return value;
}

function unit(value: unknown, field: string) {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  )
    return fail(`layout.${field}`);
  return value;
}

function parseLayout(value: unknown): WorkspacePresetSettings['layout'] {
  if (
    !isRecord(value) ||
    (value.kind !== 'cover' &&
      value.kind !== 'circle' &&
      value.kind !== 'square' &&
      value.kind !== 'contain')
  )
    return fail('layout.kind');
  const layout = {
    kind: value.kind as LayoutKind,
    centerX: unit(value.centerX, 'centerX'),
    centerY: unit(value.centerY, 'centerY'),
    sizeByWidth: unit(value.sizeByWidth, 'sizeByWidth'),
    focusX: unit(value.focusX, 'focusX'),
    focusY: unit(value.focusY, 'focusY'),
    zoom: typeof value.zoom === 'number' ? value.zoom : fail('layout.zoom'),
    ...(value.widthByWidth === undefined
      ? {}
      : { widthByWidth: unit(value.widthByWidth, 'widthByWidth') }),
    ...(value.heightByHeight === undefined
      ? {}
      : { heightByHeight: unit(value.heightByHeight, 'heightByHeight') }),
    ...(value.backgroundKind === undefined
      ? {}
      : { backgroundKind: value.backgroundKind }),
    ...(value.backgroundColor === undefined
      ? {}
      : { backgroundColor: value.backgroundColor }),
  };
  if (
    Object.keys(value).some((key) => !Object.hasOwn(layout, key)) ||
    !Number.isFinite(layout.zoom) ||
    layout.zoom < 1 ||
    layout.zoom > 4
  )
    return fail('layout');
  const {
    kind,
    widthByWidth,
    heightByHeight,
    backgroundKind,
    backgroundColor,
    ...geometry
  } = layout;
  if (
    backgroundKind !== undefined &&
    backgroundKind !== 'asset' &&
    backgroundKind !== 'blur' &&
    backgroundKind !== 'solid'
  )
    return fail('layout.backgroundKind');
  if (
    backgroundColor !== undefined &&
    (typeof backgroundColor !== 'string' ||
      !/^#[a-fA-F0-9]{6}$/.test(backgroundColor))
  )
    return fail('layout.backgroundColor');
  if (kind !== 'cover') {
    try {
      validateCompositionLayout(
        kind === 'contain'
          ? {
              kind,
              centerX: geometry.centerX,
              centerY: geometry.centerY,
              widthByWidth: widthByWidth ?? 1,
              heightByHeight: heightByHeight ?? 1,
              background: { kind: 'blur' },
            }
          : { kind, ...geometry, background: { kind: 'blur' } },
      );
    } catch {
      return fail('layout');
    }
  }
  return {
    ...geometry,
    kind,
    ...(widthByWidth === undefined ? {} : { widthByWidth }),
    ...(heightByHeight === undefined ? {} : { heightByHeight }),
    ...(backgroundKind === undefined ? {} : { backgroundKind }),
    ...(backgroundColor === undefined ? {} : { backgroundColor }),
  };
}

function parseStyle(value: unknown): CaptionStyleSettings | null {
  if (value === null) return null;
  if (!isRecord(value)) return fail('captionStyle');
  try {
    const { fontId, fontSize, wordHighlight, singleLine, splitLongCues } =
      parseCaptionStyle(value);
    return {
      fontId,
      fontSize,
      wordHighlight,
      ...(singleLine ? { singleLine } : {}),
      ...(splitLongCues ? { splitLongCues } : {}),
    };
  } catch {
    return fail('captionStyle');
  }
}

function parseRect(
  value: unknown,
  field: 'bannerRect' | 'insertRect',
): BannerRect {
  try {
    const rect = parseBannerRect(value, field);
    if (
      rect.x + rect.width > BANNER_CANVAS.width ||
      rect.y + rect.height > BANNER_CANVAS.height
    )
      return fail(field);
    return rect;
  } catch {
    return fail(field);
  }
}

export function parseWorkspacePresetSettings(
  value: unknown,
): WorkspacePresetSettings {
  if (!isRecord(value)) return fail('settings');
  const {
    title,
    autoRender,
    varyVideo,
    playback,
    sceneCount,
    minDurationMs,
    maxDurationMs,
    layout,
    captionStyle,
    insertAtMs,
    insertKeyColor,
    insertRect,
    insertFreezeBlur,
    bannerRect,
    bannerKeyColor,
    ...extra
  } = value;
  if (Object.keys(extra).length) return fail(Object.keys(extra)[0]);
  if (typeof title !== 'string' || !title.trim() || title.length > 120)
    return fail('title');
  if (typeof autoRender !== 'boolean') return fail('autoRender');
  if (varyVideo !== undefined && typeof varyVideo !== 'boolean')
    return fail('varyVideo');
  let parsedPlayback: RenderPlayback | undefined;
  if (playback !== undefined) {
    try {
      parsedPlayback = parseRenderPlayback(playback) ?? {
        speed: 1,
        pitchSemitones: 0,
      };
    } catch {
      return fail('playback');
    }
  }
  const min = integer(minDurationMs, 1000, 180_000, 'minDurationMs');
  const max = integer(maxDurationMs, min, 180_000, 'maxDurationMs');
  if (
    bannerKeyColor !== undefined &&
    bannerKeyColor !== null &&
    (typeof bannerKeyColor !== 'string' ||
      !/^#[a-fA-F0-9]{6}$/.test(bannerKeyColor))
  )
    return fail('bannerKeyColor');
  if (
    insertKeyColor !== undefined &&
    insertKeyColor !== null &&
    (typeof insertKeyColor !== 'string' ||
      !/^#[a-fA-F0-9]{6}$/.test(insertKeyColor))
  )
    return fail('insertKeyColor');
  return {
    title: title.trim(),
    autoRender,
    ...(varyVideo === undefined ? {} : { varyVideo }),
    ...(parsedPlayback ? { playback: parsedPlayback } : {}),
    sceneCount: integer(sceneCount, 1, 10, 'sceneCount'),
    minDurationMs: min,
    maxDurationMs: max,
    layout: parseLayout(layout),
    captionStyle: parseStyle(captionStyle),
    insertAtMs:
      insertAtMs === null
        ? null
        : integer(insertAtMs, 1, 180_000, 'insertAtMs'),
    ...(insertKeyColor === undefined ? {} : { insertKeyColor }),
    ...(insertRect === undefined
      ? {}
      : { insertRect: parseRect(insertRect, 'insertRect') }),
    ...(insertFreezeBlur === undefined
      ? {}
      : {
          insertFreezeBlur: integer(
            insertFreezeBlur,
            0,
            MAX_INSERT_FREEZE_BLUR,
            'insertFreezeBlur',
          ),
        }),
    ...(bannerRect === undefined
      ? {}
      : { bannerRect: parseRect(bannerRect, 'bannerRect') }),
    ...(bannerKeyColor === undefined ? {} : { bannerKeyColor }),
  };
}
