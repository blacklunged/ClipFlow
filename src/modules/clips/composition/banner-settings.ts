import type { BannerTiming } from './banner-timing.js';

export const BANNER_CANVAS = { width: 1080, height: 1920 } as const;

export interface BannerRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BannerKey {
  color: string;
  similarity: number;
  blend: number;
}

type BannerMaterial =
  | { kind: 'png' | 'frame'; artifactId: string; key?: BannerKey }
  | {
      kind: 'video';
      artifactId: string;
      startMs: number;
      key?: BannerKey;
      loop?: true;
    };

export interface BannerSettings {
  material: BannerMaterial;
  rect: BannerRect;
  timing: BannerTiming;
  punchlineMs?: number;
  captionsOnTop?: true;
}

export class BannerSettingsError extends Error {
  constructor(
    readonly field: string,
    readonly code:
      | 'INVALID_BANNER'
      | 'BANNER_INSERTION_CONFLICT'
      | 'BANNER_VIDEO_TOO_SHORT' = 'INVALID_BANNER',
  ) {
    super(code);
  }
}

export function bannerObject(
  value: unknown,
  keys: readonly string[],
  field: string,
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new BannerSettingsError(field);
  const extra = Object.keys(value).find((key) => !keys.includes(key));
  if (extra) throw new BannerSettingsError(field);
  return value as Record<string, unknown>;
}

export function bannerInteger(value: unknown, field: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min)
    throw new BannerSettingsError(field);
  return value;
}

export function bannerArtifactId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256)
    throw new BannerSettingsError(field);
  return value.trim();
}

export function parseBannerRect(value: unknown, field: string): BannerRect {
  const rect = bannerObject(value, ['x', 'y', 'width', 'height'], field);
  return {
    x: bannerInteger(rect.x, `${field}.x`),
    y: bannerInteger(rect.y, `${field}.y`),
    width: bannerInteger(rect.width, `${field}.width`, 1),
    height: bannerInteger(rect.height, `${field}.height`, 1),
  };
}

function keyNumber(value: unknown, min: number, field: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < min ||
    value > 1
  )
    throw new BannerSettingsError(field);
  return value;
}

function parseBannerKey(value: unknown): BannerKey {
  const field = 'banner.material.key';
  const key = bannerObject(value, ['color', 'similarity', 'blend'], field);
  if (typeof key.color !== 'string' || !/^[0-9a-f]{6}$/i.test(key.color))
    throw new BannerSettingsError(`${field}.color`);
  return {
    color: key.color.toLowerCase(),
    similarity: keyNumber(key.similarity, 0.01, `${field}.similarity`),
    blend: keyNumber(key.blend, 0, `${field}.blend`),
  };
}

function parseMaterial(value: unknown): BannerMaterial {
  const material = bannerObject(
    value,
    ['kind', 'artifactId', 'startMs', 'key', 'loop'],
    'banner.material',
  );
  const artifactId = bannerArtifactId(
    material.artifactId,
    'banner.material.artifactId',
  );
  if (material.kind === 'video') {
    if (material.loop !== undefined && typeof material.loop !== 'boolean')
      throw new BannerSettingsError('banner.material.loop');
    return {
      kind: 'video',
      artifactId,
      startMs: bannerInteger(material.startMs, 'banner.material.startMs'),
      ...(material.loop ? { loop: true as const } : {}),
      ...(material.key === undefined
        ? {}
        : { key: parseBannerKey(material.key) }),
    };
  }
  if (
    (material.kind === 'png' || material.kind === 'frame') &&
    material.startMs === undefined &&
    material.loop === undefined
  )
    return {
      kind: material.kind,
      artifactId,
      ...(material.key === undefined
        ? {}
        : { key: parseBannerKey(material.key) }),
    };
  throw new BannerSettingsError('banner.material.kind');
}

function parseTiming(value: unknown): BannerTiming {
  const timing = bannerObject(
    value,
    ['mode', 'startMs', 'endMs', 'durationMs'],
    'banner.timing',
  );
  if (timing.mode === 'all' && Object.keys(timing).length === 1)
    return { mode: 'all' };
  if (timing.mode === 'interval' && timing.durationMs === undefined)
    return {
      mode: 'interval',
      startMs: bannerInteger(timing.startMs, 'banner.timing.startMs'),
      endMs: bannerInteger(timing.endMs, 'banner.timing.endMs', 1),
    };
  if (
    timing.mode === 'beforePunchline' &&
    timing.startMs === undefined &&
    timing.endMs === undefined
  )
    return {
      mode: 'beforePunchline',
      durationMs: bannerInteger(
        timing.durationMs,
        'banner.timing.durationMs',
        1,
      ),
    };
  throw new BannerSettingsError('banner.timing.mode');
}

export function parseBannerSettings(value: unknown): BannerSettings {
  const settings = bannerObject(
    value,
    ['material', 'rect', 'timing', 'punchlineMs', 'captionsOnTop'],
    'banner',
  );
  const material = parseMaterial(settings.material);
  const rect = parseBannerRect(settings.rect, 'banner.rect');
  if (
    rect.x + rect.width > BANNER_CANVAS.width ||
    rect.y + rect.height > BANNER_CANVAS.height
  )
    throw new BannerSettingsError('banner.rect');
  const timing = parseTiming(settings.timing);
  if (
    settings.captionsOnTop !== undefined &&
    typeof settings.captionsOnTop !== 'boolean'
  )
    throw new BannerSettingsError('banner.captionsOnTop');
  const parsed: BannerSettings = {
    material,
    rect,
    timing,
    ...(settings.captionsOnTop ? { captionsOnTop: true } : {}),
  };
  if (timing.mode === 'beforePunchline')
    return {
      ...parsed,
      punchlineMs: bannerInteger(settings.punchlineMs, 'banner.punchlineMs'),
    };
  if (settings.punchlineMs !== undefined)
    throw new BannerSettingsError('banner.punchlineMs');
  return parsed;
}
