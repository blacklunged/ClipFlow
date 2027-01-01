import {
  CaptionFontError,
  parseResolvedCaptionStyle,
} from '../captions/caption-fonts.js';
import { BannerSettingsError, parseBannerSettings } from './banner-settings.js';
import { resolvePlaybackBannerInterval } from './banner-timing.js';
import { EditSpecValidationError } from './edit-spec-error.js';
import { FramingMapError, parseFramingMap } from './framing.js';
import { InsertSettingsError, parseInsertSettings } from './insert-settings.js';
import {
  buildInsertMap,
  type InsertMap,
  retimeInsertMap,
} from './insert-timing.js';
import {
  parseRenderPlayback,
  parseRenderVideoVariation,
  PLAYBACK_FILTER_VERSION,
  VIDEO_VARIATION_FILTER_VERSION,
  scalePlaybackTimeMs,
} from './playback.js';
import {
  type CompositionLayout,
  CompositionLayoutError,
  validateCompositionLayout,
} from './layout.js';

export { EditSpecValidationError } from './edit-spec-error.js';

export const SUPPORTED_EFFECTS = new Set([
  'blurBackground',
  'crop',
  'captions',
  'banner',
  'insert',
]);

export type EditSpecSnapshot = Readonly<Record<string, unknown>>;

function fail(field: string): never {
  throw new EditSpecValidationError(field);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return fail(field);
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) return fail(field);
  return value;
}

function ms(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) return fail(field);
  return value as number;
}

function cloneAndFreeze(value: unknown): unknown {
  if (Array.isArray(value)) return Object.freeze(value.map(cloneAndFreeze));
  if (value && typeof value === 'object') {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value))
      copy[key] = cloneAndFreeze(item);
    return Object.freeze(copy);
  }
  return value;
}

export function validateEditSpecSnapshot(value: unknown): EditSpecSnapshot {
  const spec = record(value, 'editSpec');
  const playback = parseRenderPlayback(spec.playback);
  const videoVariation = parseRenderVideoVariation(spec.videoVariation);
  if (
    playback
      ? spec.playbackFilterVersion !== PLAYBACK_FILTER_VERSION
      : spec.playbackFilterVersion !== undefined
  )
    return fail('editSpec.playbackFilterVersion');
  if (
    videoVariation
      ? spec.videoVariationFilterVersion !== VIDEO_VARIATION_FILTER_VERSION
      : spec.videoVariationFilterVersion !== undefined
  )
    return fail('editSpec.videoVariationFilterVersion');
  const speed = playback?.speed ?? 1;
  let layout: CompositionLayout | undefined;
  if (Object.hasOwn(spec, 'layout')) {
    try {
      layout = validateCompositionLayout(spec.layout);
    } catch (error) {
      if (error instanceof CompositionLayoutError) {
        const field =
          error.field === 'layout'
            ? 'editSpec.layout'
            : error.field.startsWith('layout.')
              ? `editSpec.${error.field}`
              : `editSpec.layout.${error.field}`;
        return fail(field);
      }
      throw error;
    }
  }
  const files = spec.inputFiles;
  if (!Array.isArray(files) || files.length === 0)
    return fail('editSpec.inputFiles');
  const ids = new Set<string>();
  const fileSha256 = new Map<string, string>();
  for (const [index, item] of files.entries()) {
    const field = `editSpec.inputFiles.${index}`;
    const file = record(item, field);
    if (
      Object.keys(file).some(
        (key) => !['id', 'sha256', 'sizeBytes'].includes(key),
      )
    )
      return fail(
        `${field}.${Object.keys(file).find((key) => !['id', 'sha256', 'sizeBytes'].includes(key))}`,
      );
    const id = text(file.id, `${field}.id`);
    if (ids.has(id)) return fail(`${field}.id`);
    ids.add(id);
    fileSha256.set(id, file.sha256 as string);
    if (typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256))
      return fail(`${field}.sha256`);
    if (!Number.isSafeInteger(file.sizeBytes) || (file.sizeBytes as number) < 0)
      return fail(`${field}.sizeBytes`);
  }
  if (
    typeof spec.sourceArtifactId !== 'string' ||
    !ids.has(spec.sourceArtifactId)
  )
    return fail('editSpec.sourceArtifactId');
  if (
    layout &&
    layout.kind !== 'cover' &&
    (layout.background.kind === 'image' || layout.background.kind === 'video')
  ) {
    const background = layout.background;
    if (!ids.has(background.artifactId))
      return fail('editSpec.layout.background.artifactId');
    if (fileSha256.get(background.artifactId) !== background.sha256)
      return fail('editSpec.layout.background.sha256');
  }
  const duration = ms(spec.outputDurationMs, 'editSpec.outputDurationMs');
  if (duration <= 0) return fail('editSpec.outputDurationMs');
  const map = spec.timeMap;
  if (!Array.isArray(map) || map.length === 0) return fail('editSpec.timeMap');
  let output = 0;
  let mainSourceStart = 0;
  for (const [index, item] of map.entries()) {
    const field = `editSpec.timeMap.${index}`;
    const segment = record(item, field);
    const inputId = text(segment.inputFileId, `${field}.inputFileId`);
    if (!ids.has(inputId)) return fail(`${field}.inputFileId`);
    const sourceStart = ms(segment.sourceStartMs, `${field}.sourceStartMs`);
    const sourceEnd = ms(segment.sourceEndMs, `${field}.sourceEndMs`);
    const outputStart = ms(segment.outputStartMs, `${field}.outputStartMs`);
    const outputEnd = ms(segment.outputEndMs, `${field}.outputEndMs`);
    if (sourceEnd <= sourceStart) return fail(field);
    if (outputStart !== output || outputEnd <= outputStart) return fail(field);
    if (outputEnd > duration) return fail(`${field}.outputEndMs`);
    if (index === 0) mainSourceStart = sourceStart;
    const expectedDuration =
      segment.role === 'insert'
        ? sourceEnd - sourceStart
        : scalePlaybackTimeMs(sourceEnd - mainSourceStart, speed) -
          scalePlaybackTimeMs(sourceStart - mainSourceStart, speed);
    if (outputEnd - outputStart !== expectedDuration) return fail(field);
    output = outputEnd;
  }
  if (output !== duration) return fail('editSpec.timeMap');
  if (!Array.isArray(spec.effects)) return fail('editSpec.effects');
  let hasBanner = false;
  let insertMap: InsertMap | undefined;
  let hasInsert = false;
  let hasCrop = false;
  let hasCaptions = false;
  for (const [index, item] of spec.effects.entries()) {
    const field = `editSpec.effects.${index}`;
    const effect = record(item, field);
    const kind = text(effect.kind, `${field}.kind`);
    if (!SUPPORTED_EFFECTS.has(kind)) return fail(`${field}.kind`);
    if (kind === 'crop') {
      if (hasCrop) return fail(field);
      hasCrop = true;
      try {
        parseFramingMap(effect.framing);
      } catch (error) {
        if (error instanceof FramingMapError)
          return fail(`${field}.framing.${error.field}`);
        throw error;
      }
    }
    if (kind === 'captions') {
      if (hasCaptions) return fail(field);
      hasCaptions = true;
      if (
        typeof effect.transcriptId !== 'string' ||
        !effect.transcriptId.trim() ||
        !Number.isSafeInteger(effect.revision) ||
        (effect.revision as number) < 1
      )
        return fail(field);
      if (Object.hasOwn(effect, 'style')) {
        try {
          parseResolvedCaptionStyle(effect.style);
        } catch (error) {
          if (error instanceof CaptionFontError) return fail(`${field}.style`);
          throw error;
        }
      }
    }
    if (kind === 'insert') {
      if (hasInsert || map.length !== 3) return fail(field);
      hasInsert = true;
      const first = record(map[0], 'editSpec.timeMap.0');
      const last = record(map[2], 'editSpec.timeMap.2');
      try {
        const settings = parseInsertSettings(effect.settings);
        if (!ids.has(settings.artifactId))
          return fail(`${field}.settings.artifactId`);
        if (
          settings.captions === 'source' &&
          settings.artifactId !== spec.sourceArtifactId
        )
          return fail(`${field}.settings.captions`);
        const expected = retimeInsertMap(
          buildInsertMap(
            {
              artifactId: spec.sourceArtifactId,
              startMs: first.sourceStartMs as number,
              endMs: last.sourceEndMs as number,
              punchlineMs: settings.punchlineMs,
            },
            settings,
          ),
          speed,
        );
        insertMap = expected;
        if (expected.cutSourceMs !== effect.cutSourceMs)
          return fail(`${field}.cutSourceMs`);
        if (expected.punchlineOutputMs !== effect.punchlineOutputMs)
          return fail(`${field}.punchlineOutputMs`);
        for (const [index, span] of expected.spans.entries()) {
          const actual = record(map[index], `editSpec.timeMap.${index}`);
          if (
            Object.entries(span).some(([key, value]) => actual[key] !== value)
          )
            return fail(`editSpec.timeMap.${index}`);
        }
      } catch (error) {
        if (
          error instanceof InsertSettingsError ||
          (error instanceof EditSpecValidationError &&
            !error.field.startsWith('editSpec.'))
        )
          return fail(
            `${field}.settings.${error.field.split('.').slice(1).join('.')}`,
          );
        throw error;
      }
    }
    if (kind !== 'banner') continue;
    if (
      hasBanner ||
      (map.length !== 1 && map.length !== 3) ||
      (speed !== 1 && map.length === 3 && !insertMap)
    )
      return fail(field);
    hasBanner = true;
    const segment = record(map[0], 'editSpec.timeMap.0');
    if (segment.inputFileId !== spec.sourceArtifactId)
      return fail('editSpec.timeMap.0.inputFileId');
    try {
      const settings = parseBannerSettings(effect.settings);
      if (!ids.has(settings.material.artifactId))
        return fail(`${field}.settings.material.artifactId`);
      const expected = resolvePlaybackBannerInterval(
        settings.timing,
        {
          startMs: segment.sourceStartMs as number,
          endMs: ms(
            record(map.at(-1), 'editSpec.timeMap').sourceEndMs,
            'editSpec.timeMap.sourceEndMs',
          ),
          punchlineMs: settings.punchlineMs,
        },
        duration,
        speed,
        insertMap,
      );
      const interval = record(effect.interval, `${field}.interval`);
      if (
        interval.startMs !== expected.startMs ||
        interval.endMs !== expected.endMs
      )
        return fail(`${field}.interval`);
    } catch (error) {
      if (error instanceof BannerSettingsError)
        return fail(`${field}.settings.${error.field}`);
      if (
        error instanceof EditSpecValidationError &&
        !error.field.startsWith('editSpec.')
      )
        return fail(`${field}.settings.${error.field}`);
      throw error;
    }
  }
  if (hasBanner && map.length === 3 && !hasInsert)
    return fail('editSpec.effects');
  const snapshot = { ...spec };
  if (layout) snapshot.layout = layout;
  return cloneAndFreeze(snapshot) as EditSpecSnapshot;
}
