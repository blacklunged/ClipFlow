import { isPlainObject, isSha256 } from './canonical.js';
import { CatalogValidationError } from './errors.js';

// AudioMixSpec is a closed contract, not a free FFmpeg filter graph. Times are
// integer milliseconds in half-open intervals [startMs, endMs) on the result
// timeline. Levels are decibels with an explicit range.
export const MIN_GAIN_DB = -60;
export const MAX_GAIN_DB = 12;
export const MIN_DUCKING_THRESHOLD_DB = -60;
export const MAX_DUCKING_THRESHOLD_DB = 0;

export type FadeDirection = 'in' | 'out';

export interface AudioInterval {
  readonly startMs: number;
  readonly endMs: number;
}

export interface LevelChange extends AudioInterval {
  readonly gainDb: number;
}

export interface MuteInterval extends AudioInterval {}

export interface Fade extends AudioInterval {
  readonly direction: FadeDirection;
}

export interface DuckingSpec {
  readonly thresholdDb: number;
  readonly ratio: number;
  readonly attackMs: number;
  readonly releaseMs: number;
  readonly reductionDb: number;
}

export interface MusicTrack {
  readonly artifactId: string;
  readonly sha256: string;
  readonly offsetMs: number;
  readonly loop: boolean;
  readonly gainDb: number;
  readonly ducking: DuckingSpec | null;
}

export interface SourceTrackMix {
  readonly gainDb: number;
  readonly normalize: boolean;
  readonly levelChanges: readonly LevelChange[];
  readonly muteIntervals: readonly MuteInterval[];
  readonly fades: readonly Fade[];
}

export interface AudioMixSpec {
  readonly source: SourceTrackMix;
  readonly music: MusicTrack | null;
}

export interface AudioMixValidationOptions {
  // When known, every interval must stay inside the result duration.
  readonly outputDurationMs?: number;
}

function fail(field: string): never {
  throw new CatalogValidationError(field);
}

function boolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') return fail(field);
  return value;
}

function integer(value: unknown, field: string, min = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < min)
    return fail(field);
  return value as number;
}

function gainDb(value: unknown, field: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < MIN_GAIN_DB ||
    value > MAX_GAIN_DB
  )
    return fail(field);
  return value;
}

function interval(value: unknown, field: string): AudioInterval {
  if (!isPlainObject(value)) return fail(field);
  const startMs = integer(value.startMs, `${field}.startMs`);
  const endMs = integer(value.endMs, `${field}.endMs`);
  if (startMs >= endMs) return fail(field);
  return { startMs, endMs };
}

function assertWithinOutput(
  span: AudioInterval,
  field: string,
  outputDurationMs: number | undefined,
): void {
  if (outputDurationMs !== undefined && span.endMs > outputDurationMs)
    fail(field);
}

function assertNoOverlap(spans: readonly AudioInterval[], field: string): void {
  const sorted = [...spans].sort((a, b) => a.startMs - b.startMs);
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1] as AudioInterval;
    const current = sorted[index] as AudioInterval;
    if (current.startMs < previous.endMs) fail(field);
  }
}

function assertDisjoint(
  left: readonly AudioInterval[],
  leftField: string,
  right: readonly AudioInterval[],
  rightField: string,
): void {
  for (const a of left) {
    for (const b of right) {
      if (a.startMs < b.endMs && b.startMs < a.endMs) {
        fail(`${leftField}|${rightField}`);
      }
    }
  }
}

function parseLevelChanges(
  value: unknown,
  outputDurationMs: number | undefined,
): readonly LevelChange[] {
  if (!Array.isArray(value)) return fail('source.levelChanges');
  return value.map((item, index) => {
    const field = `source.levelChanges.${index}`;
    const span = interval(item, field);
    assertWithinOutput(span, field, outputDurationMs);
    const itemGain = gainDb(
      (item as Record<string, unknown>).gainDb,
      `${field}.gainDb`,
    );
    return Object.freeze({ ...span, gainDb: itemGain });
  });
}

function parseMuteIntervals(
  value: unknown,
  outputDurationMs: number | undefined,
): readonly MuteInterval[] {
  if (!Array.isArray(value)) return fail('source.muteIntervals');
  return value.map((item, index) => {
    const field = `source.muteIntervals.${index}`;
    const span = interval(item, field);
    assertWithinOutput(span, field, outputDurationMs);
    return Object.freeze({ ...span });
  });
}

function parseFades(
  value: unknown,
  outputDurationMs: number | undefined,
): readonly Fade[] {
  if (!Array.isArray(value)) return fail('source.fades');
  return value.map((item, index) => {
    const field = `source.fades.${index}`;
    const span = interval(item, field);
    assertWithinOutput(span, field, outputDurationMs);
    const direction = (item as Record<string, unknown>).direction;
    if (direction !== 'in' && direction !== 'out')
      return fail(`${field}.direction`);
    return Object.freeze({ ...span, direction });
  });
}

function parseDucking(value: unknown): DuckingSpec {
  if (!isPlainObject(value)) return fail('music.ducking');
  const thresholdDb = value.thresholdDb;
  if (
    typeof thresholdDb !== 'number' ||
    !Number.isFinite(thresholdDb) ||
    thresholdDb < MIN_DUCKING_THRESHOLD_DB ||
    thresholdDb > MAX_DUCKING_THRESHOLD_DB
  )
    return fail('music.ducking.thresholdDb');
  const ratio = value.ratio;
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 1)
    return fail('music.ducking.ratio');
  const reductionDb = value.reductionDb;
  if (
    typeof reductionDb !== 'number' ||
    !Number.isFinite(reductionDb) ||
    reductionDb < 0 ||
    reductionDb > Math.abs(MIN_GAIN_DB)
  )
    return fail('music.ducking.reductionDb');
  return Object.freeze({
    thresholdDb,
    ratio,
    attackMs: integer(value.attackMs, 'music.ducking.attackMs'),
    releaseMs: integer(value.releaseMs, 'music.ducking.releaseMs'),
    reductionDb,
  });
}

function parseMusicTrack(value: unknown): MusicTrack {
  if (!isPlainObject(value)) return fail('music');
  const artifactId = value.artifactId;
  if (typeof artifactId !== 'string' || artifactId.length === 0)
    return fail('music.artifactId');
  if (!isSha256(value.sha256)) return fail('music.sha256');
  return Object.freeze({
    artifactId,
    sha256: value.sha256,
    offsetMs: integer(value.offsetMs, 'music.offsetMs'),
    loop: boolean(value.loop, 'music.loop'),
    gainDb: gainDb(value.gainDb, 'music.gainDb'),
    ducking:
      value.ducking === undefined || value.ducking === null
        ? null
        : parseDucking(value.ducking),
  });
}

export function validateAudioMixSpec(
  input: unknown,
  options: AudioMixValidationOptions = {},
): AudioMixSpec {
  if (!isPlainObject(input)) return fail('audioMix');
  if (!isPlainObject(input.source)) return fail('source');
  const source = input.source;
  const normalize = boolean(source.normalize, 'source.normalize');
  const levelChanges = parseLevelChanges(
    source.levelChanges,
    options.outputDurationMs,
  );
  const muteIntervals = parseMuteIntervals(
    source.muteIntervals,
    options.outputDurationMs,
  );
  const fades = parseFades(source.fades, options.outputDurationMs);
  assertNoOverlap(levelChanges, 'source.levelChanges');
  assertNoOverlap(muteIntervals, 'source.muteIntervals');
  assertDisjoint(
    levelChanges,
    'source.levelChanges',
    muteIntervals,
    'source.muteIntervals',
  );
  const music =
    input.music === undefined || input.music === null
      ? null
      : parseMusicTrack(input.music);
  return Object.freeze({
    source: Object.freeze({
      gainDb: gainDb(source.gainDb, 'source.gainDb'),
      normalize,
      levelChanges: Object.freeze(levelChanges),
      muteIntervals: Object.freeze(muteIntervals),
      fades: Object.freeze(fades),
    }),
    music,
  });
}

// Any music or source-track edit moves the run off the direct pass-through
// path, because the source bytes can no longer be reused unchanged.
export function audioMixRequiresRender(spec: AudioMixSpec | null): boolean {
  if (spec === null) return false;
  if (spec.music !== null) return true;
  const source = spec.source;
  return (
    source.gainDb !== 0 ||
    source.normalize ||
    source.levelChanges.length > 0 ||
    source.muteIntervals.length > 0 ||
    source.fades.length > 0
  );
}
