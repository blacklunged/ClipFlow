import {
  type CaptionStyleSettings,
  parseCaptionStyle,
} from '../clips/captions/caption-fonts.js';
import {
  BANNER_CANVAS,
  type BannerRect,
  parseBannerRect,
} from '../clips/composition/banner-settings.js';
import { validateCompositionLayout } from '../clips/composition/layout.js';
import { CatalogValidationError } from './errors.js';

export interface WorkspacePresetSettings {
  title: string;
  autoRender: boolean;
  sceneCount: number;
  minDurationMs: number;
  maxDurationMs: number;
  layout: {
    kind: 'cover' | 'circle';
    centerX: number;
    centerY: number;
    sizeByWidth: number;
    focusX: number;
    focusY: number;
    zoom: number;
  };
  captionStyle: CaptionStyleSettings | null;
  insertAtMs: number | null;
  bannerRect?: BannerRect;
  bannerKeyColor?: string;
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
  if (!isRecord(value) || (value.kind !== 'cover' && value.kind !== 'circle'))
    return fail('layout.kind');
  const layout = {
    kind: value.kind,
    centerX: unit(value.centerX, 'centerX'),
    centerY: unit(value.centerY, 'centerY'),
    sizeByWidth: unit(value.sizeByWidth, 'sizeByWidth'),
    focusX: unit(value.focusX, 'focusX'),
    focusY: unit(value.focusY, 'focusY'),
    zoom: typeof value.zoom === 'number' ? value.zoom : fail('layout.zoom'),
  };
  if (
    Object.keys(value).some((key) => !Object.hasOwn(layout, key)) ||
    !Number.isFinite(layout.zoom) ||
    layout.zoom < 1 ||
    layout.zoom > 4
  )
    return fail('layout');
  if (layout.kind === 'circle') {
    try {
      validateCompositionLayout({ ...layout, background: { kind: 'blur' } });
    } catch {
      return fail('layout');
    }
  }
  return { ...layout, kind: value.kind };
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

function parseRect(value: unknown): BannerRect {
  try {
    const rect = parseBannerRect(value, 'bannerRect');
    if (
      rect.x + rect.width > BANNER_CANVAS.width ||
      rect.y + rect.height > BANNER_CANVAS.height
    )
      return fail('bannerRect');
    return rect;
  } catch {
    return fail('bannerRect');
  }
}

export function parseWorkspacePresetSettings(
  value: unknown,
): WorkspacePresetSettings {
  if (!isRecord(value)) return fail('settings');
  const {
    title,
    autoRender,
    sceneCount,
    minDurationMs,
    maxDurationMs,
    layout,
    captionStyle,
    insertAtMs,
    bannerRect,
    bannerKeyColor,
    ...extra
  } = value;
  if (Object.keys(extra).length) return fail(Object.keys(extra)[0]);
  if (typeof title !== 'string' || !title.trim() || title.length > 120)
    return fail('title');
  if (typeof autoRender !== 'boolean') return fail('autoRender');
  const min = integer(minDurationMs, 1000, 180_000, 'minDurationMs');
  const max = integer(maxDurationMs, min, 180_000, 'maxDurationMs');
  if (
    bannerKeyColor !== undefined &&
    (typeof bannerKeyColor !== 'string' ||
      !/^#[a-fA-F0-9]{6}$/.test(bannerKeyColor))
  )
    return fail('bannerKeyColor');
  return {
    title: title.trim(),
    autoRender,
    sceneCount: integer(sceneCount, 1, 10, 'sceneCount'),
    minDurationMs: min,
    maxDurationMs: max,
    layout: parseLayout(layout),
    captionStyle: parseStyle(captionStyle),
    insertAtMs:
      insertAtMs === null
        ? null
        : integer(insertAtMs, 1, 180_000, 'insertAtMs'),
    ...(bannerRect === undefined ? {} : { bannerRect: parseRect(bannerRect) }),
    ...(bannerKeyColor === undefined ? {} : { bannerKeyColor }),
  };
}
