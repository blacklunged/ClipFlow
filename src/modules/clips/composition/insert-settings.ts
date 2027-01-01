import {
  BANNER_CANVAS,
  type BannerKey,
  type BannerRect,
} from './banner-settings.js';
import { EditSpecValidationError } from './edit-spec-error.js';
import { buildInsertMap } from './insert-timing.js';

export const DEFAULT_INSERT_FREEZE_BLUR = 18;
export const MAX_INSERT_FREEZE_BLUR = 48;

export interface InsertSettings {
  artifactId: string;
  startMs: number;
  endMs: number;
  punchlineMs: number;
  leadMs: number;
  audio: 'source' | 'silence';
  captions: 'off' | 'source';
  fit?: 'contain';
  chromaKey?: { rect: BannerRect; key: BannerKey };
  overlayRect?: BannerRect;
  freezeBlur?: number;
}

export class InsertSettingsError extends Error {
  constructor(
    readonly field: string,
    readonly code:
      | 'INVALID_INSERTION'
      | 'INSERT_CAPTION_GAP_NOT_FOUND'
      | 'INSERT_AUDIO_MISSING' = 'INVALID_INSERTION',
  ) {
    super(code);
  }
}

function object(value: unknown, keys: readonly string[], field: string) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    throw new InsertSettingsError(field);
  return value as Record<string, unknown>;
}

function integer(value: unknown, field: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min)
    throw new InsertSettingsError(field);
  return value;
}

function fraction(value: unknown, field: string, min: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < min ||
    value > 1
  )
    throw new InsertSettingsError(field);
  return value;
}

function parseOverlayRect(value: unknown, field: string): BannerRect {
  const bounds = object(value, ['x', 'y', 'width', 'height'], field);
  const rect = {
    x: integer(bounds.x, `${field}.x`),
    y: integer(bounds.y, `${field}.y`),
    width: integer(bounds.width, `${field}.width`, 1),
    height: integer(bounds.height, `${field}.height`, 1),
  };
  if (
    rect.x + rect.width > BANNER_CANVAS.width ||
    rect.y + rect.height > BANNER_CANVAS.height
  )
    throw new InsertSettingsError(field);
  return rect;
}

function parseChromaKey(
  value: unknown,
): NonNullable<InsertSettings['chromaKey']> {
  const field = 'insertion.chromaKey';
  const input = object(value, ['rect', 'key'], field);
  const rect = parseOverlayRect(input.rect, `${field}.rect`);
  const key = object(
    input.key,
    ['color', 'similarity', 'blend'],
    `${field}.key`,
  );
  if (typeof key.color !== 'string' || !/^[0-9a-f]{6}$/i.test(key.color))
    throw new InsertSettingsError(`${field}.key.color`);
  return {
    rect,
    key: {
      color: key.color.toLowerCase(),
      similarity: fraction(key.similarity, `${field}.key.similarity`, 0.01),
      blend: fraction(key.blend, `${field}.key.blend`, 0),
    },
  };
}

export function parseInsertSettings(value: unknown): InsertSettings {
  const input = object(
    value,
    [
      'artifactId',
      'startMs',
      'endMs',
      'punchlineMs',
      'leadMs',
      'audio',
      'captions',
      'chromaKey',
      'fit',
      'overlayRect',
      'freezeBlur',
    ],
    'insertion',
  );
  const { artifactId, audio, captions, fit, freezeBlur } = input;
  if (
    typeof artifactId !== 'string' ||
    !artifactId.trim() ||
    artifactId.length > 256
  )
    throw new InsertSettingsError('insertion.artifactId');
  if (audio !== 'source' && audio !== 'silence')
    throw new InsertSettingsError('insertion.audio');
  if (captions !== 'off' && captions !== 'source')
    throw new InsertSettingsError('insertion.captions');
  if (fit !== undefined && fit !== 'contain')
    throw new InsertSettingsError('insertion.fit');
  const blur =
    freezeBlur === undefined
      ? undefined
      : integer(freezeBlur, 'insertion.freezeBlur');
  if (blur !== undefined && blur > MAX_INSERT_FREEZE_BLUR)
    throw new InsertSettingsError('insertion.freezeBlur');
  return {
    artifactId: artifactId.trim(),
    startMs: integer(input.startMs, 'insertion.startMs'),
    endMs: integer(input.endMs, 'insertion.endMs', 1),
    punchlineMs: integer(input.punchlineMs, 'insertion.punchlineMs', 1),
    leadMs: integer(input.leadMs, 'insertion.leadMs'),
    audio,
    captions,
    ...(fit === undefined ? {} : { fit }),
    ...(blur === undefined ? {} : { freezeBlur: blur }),
    ...(input.overlayRect === undefined
      ? {}
      : {
          overlayRect: parseOverlayRect(
            input.overlayRect,
            'insertion.overlayRect',
          ),
        }),
    ...(input.chromaKey !== undefined
      ? { chromaKey: parseChromaKey(input.chromaKey) }
      : {}),
  };
}

export function resolveInsertTiming(
  settings: InsertSettings,
  scene: { artifactId: string; startMs: number; endMs: number },
  material: { durationMs: number; hasAudio: boolean },
) {
  if (
    !Number.isSafeInteger(material.durationMs) ||
    settings.endMs > material.durationMs
  )
    throw new InsertSettingsError('insertion.endMs');
  if (settings.audio === 'source' && !material.hasAudio)
    throw new InsertSettingsError('insertion.audio', 'INSERT_AUDIO_MISSING');
  const internal = scene.artifactId === settings.artifactId;
  if (settings.captions === 'source' && !internal)
    throw new InsertSettingsError('insertion.captions');
  try {
    const map = buildInsertMap(
      { ...scene, punchlineMs: settings.punchlineMs },
      settings,
    );
    return {
      map,
      repeatsScene:
        internal &&
        scene.startMs < settings.endMs &&
        settings.startMs < scene.endMs,
    };
  } catch (error) {
    if (!(error instanceof EditSpecValidationError)) throw error;
    throw new InsertSettingsError(`insertion.${error.field.split('.').at(-1)}`);
  }
}
