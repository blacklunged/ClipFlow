import type { TranscriptTimeRange } from './cache-coverage.js';
import { CLIPYYY_ASR_LANGUAGE, CLIPYYY_ASR_MODEL } from './clipyyy-profile.js';
import type { TranscriptSegment } from './importers.js';

export const CLIPYYY_NORMALIZATION_VERSION = 'clipyyy-normalization-v1';

export interface NormalizedClipyyyChunk {
  readonly coverage: TranscriptTimeRange;
  readonly words: readonly TranscriptSegment[];
  readonly segments: readonly TranscriptSegment[];
}

export interface MergedClipyyyTranscript {
  readonly words: TranscriptSegment[];
  readonly segments: TranscriptSegment[];
  readonly conflicts: TranscriptTimeRange[];
  readonly resultState: 'complete' | 'partial' | 'empty';
}

export class ClipyyyNormalizationError extends Error {
  readonly code = 'INVALID_CLIPYYY_TRANSCRIPT';

  constructor(
    readonly field: string,
    message = 'Invalid clipyyy transcript',
  ) {
    super(`${message}: ${field}`);
    this.name = 'ClipyyyNormalizationError';
  }
}

function invalid(field: string, message?: string): never {
  throw new ClipyyyNormalizationError(field, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateCoverage(value: TranscriptTimeRange): TranscriptTimeRange {
  if (
    !Number.isSafeInteger(value.startMs) ||
    !Number.isSafeInteger(value.endMs) ||
    value.startMs < 0 ||
    value.endMs <= value.startMs
  )
    invalid('coverage');
  return { startMs: value.startMs, endMs: value.endMs };
}

function normalizeText(value: unknown, field: string): string {
  if (typeof value !== 'string') invalid(field);
  const text = value.replace(/\s+/gu, ' ').trim();
  if (!text) invalid(field);
  return text;
}

function secondsToMs(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    invalid(field);
  const ms = Math.round(value * 1_000);
  if (!Number.isSafeInteger(ms)) invalid(field);
  return ms;
}

function normalizeItem(
  value: unknown,
  field: string,
  coverage: TranscriptTimeRange,
  allowZeroDuration: boolean,
  textField: 'word' | 'text',
): TranscriptSegment {
  if (!isRecord(value)) invalid(field);
  const startOffsetMs = secondsToMs(value.start, `${field}.start`);
  const rawEndOffsetMs = secondsToMs(value.end, `${field}.end`);
  if (rawEndOffsetMs < startOffsetMs) invalid(`${field}.end`);
  const durationMs = coverage.endMs - coverage.startMs;
  if (startOffsetMs > durationMs || rawEndOffsetMs > durationMs)
    invalid(field, 'Transcript item outside coverage');

  const startMs = coverage.startMs + startOffsetMs;
  let endMs = coverage.startMs + rawEndOffsetMs;
  if (endMs === startMs) {
    // faster-whisper can report zero-duration punctuation/very short tokens.
    // Preserve the point as a one-millisecond half-open interval, but only
    // when that interval remains inside the submitted audio coverage.
    if (!allowZeroDuration || startMs >= coverage.endMs)
      invalid(field, 'Zero-duration sentence or word at coverage boundary');
    endMs += 1;
  }

  return {
    startMs,
    endMs,
    text: normalizeText(value[textField], `${field}.text`),
  };
}

function validateOrdered(
  values: readonly TranscriptSegment[],
  field: string,
): TranscriptSegment[] {
  let previousStart = -1;
  for (const [index, value] of values.entries()) {
    if (value.startMs < previousStart)
      invalid(
        `${field}.${index}.start`,
        'Items are not in chronological order',
      );
    previousStart = value.startMs;
  }
  return [...values];
}

export function normalizeClipyyyChunk(
  value: unknown,
  coverageValue: TranscriptTimeRange,
): NormalizedClipyyyChunk {
  const coverage = validateCoverage(coverageValue);
  if (!isRecord(value)) invalid('response');
  if (value.language !== CLIPYYY_ASR_LANGUAGE) invalid('language');
  if (value.model !== CLIPYYY_ASR_MODEL) invalid('model');
  if (!Array.isArray(value.words)) invalid('words');
  if (!Array.isArray(value.sentences)) invalid('sentences');

  const words = validateOrdered(
    value.words.map((item, index) =>
      normalizeItem(item, `words.${index}`, coverage, true, 'word'),
    ),
    'words',
  );
  const segments = validateOrdered(
    value.sentences.map((item, index) =>
      normalizeItem(item, `sentences.${index}`, coverage, true, 'text'),
    ),
    'sentences',
  );
  return { coverage, words, segments };
}

function intersect(
  left: TranscriptTimeRange,
  right: TranscriptTimeRange,
): TranscriptTimeRange | null {
  const startMs = Math.max(left.startMs, right.startMs);
  const endMs = Math.min(left.endMs, right.endMs);
  return startMs < endMs ? { startMs, endMs } : null;
}

interface CachedSegment {
  segment: TranscriptSegment;
  original: TranscriptSegment;
  chunk: NormalizedClipyyyChunk;
}

function clipSegments(
  chunks: readonly NormalizedClipyyyChunk[],
  requested: TranscriptTimeRange,
  key: 'words' | 'segments',
): CachedSegment[] {
  const result: CachedSegment[] = [];
  for (const chunk of chunks) {
    const covered = intersect(chunk.coverage, requested);
    if (!covered) continue;
    for (const original of chunk[key]) {
      const overlap = intersect(original, covered);
      if (overlap)
        result.push({ segment: { ...original, ...overlap }, original, chunk });
    }
  }
  return result.sort(
    ({ segment: a }, { segment: b }) =>
      a.startMs - b.startMs || a.endMs - b.endMs,
  );
}

function textKey(text: string): string {
  return text
    .normalize('NFKC')
    .toLocaleLowerCase('ru')
    .replace(/\s+/gu, ' ')
    .trim();
}

function mergeSegments(
  chunks: readonly NormalizedClipyyyChunk[],
  requested: TranscriptTimeRange,
  key: 'words' | 'segments',
  conflicts: TranscriptTimeRange[],
): TranscriptSegment[] {
  const candidates = clipSegments(chunks, requested, key);
  const result: CachedSegment[] = [];
  for (const item of candidates) {
    const candidate = item.segment;
    const previous = result.at(-1);
    const prior = previous?.segment;
    if (!previous || !prior || candidate.startMs >= prior.endMs) {
      result.push(item);
      continue;
    }

    if (textKey(prior.text) === textKey(candidate.text)) {
      // Keep the first stable occurrence when an overlapping chunk repeats the text.
      if (candidate.endMs > prior.endMs && candidate.startMs <= prior.startMs)
        previous.segment = { ...prior, endMs: candidate.endMs };
      continue;
    }

    // Whisper can emit point words whose one-millisecond expansion overlaps a
    // word from the same observation. Keep both tokens without fabricating a time gap.
    if (
      key === 'words' &&
      previous.chunk === item.chunk &&
      previous.original.startMs === item.original.startMs &&
      previous.original.endMs - previous.original.startMs === 1 &&
      prior.endMs - candidate.startMs === 1
    ) {
      if (candidate.endMs > prior.endMs) {
        result.push({
          ...item,
          segment: { ...candidate, startMs: prior.endMs },
        });
      } else {
        const separator = /^[,.;:!?…%)\]}»]/u.test(candidate.text) ? '' : ' ';
        previous.segment = {
          ...prior,
          text: prior.text + separator + candidate.text,
        };
      }
      continue;
    }

    const conflict = intersect(prior, candidate);
    if (conflict) conflicts.push(conflict);
  }
  return result.map(({ segment }) => segment);
}

function mergeRanges(
  ranges: readonly TranscriptTimeRange[],
): TranscriptTimeRange[] {
  const sorted = [...ranges].sort((a, b) => a.startMs - b.startMs);
  const merged: TranscriptTimeRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (!last || range.startMs > last.endMs) merged.push({ ...range });
    else
      merged[merged.length - 1] = {
        startMs: last.startMs,
        endMs: Math.max(last.endMs, range.endMs),
      };
  }
  return merged;
}

export function mergeClipyyyChunks(
  chunks: readonly NormalizedClipyyyChunk[],
  requestedValue: TranscriptTimeRange,
): MergedClipyyyTranscript {
  const requested = validateCoverage(requestedValue);
  const conflicts: TranscriptTimeRange[] = [];
  const words = mergeSegments(chunks, requested, 'words', conflicts);
  const segments = mergeSegments(chunks, requested, 'segments', conflicts);
  const coverage = mergeRanges(
    chunks
      .map((chunk) => intersect(validateCoverage(chunk.coverage), requested))
      .filter((range): range is TranscriptTimeRange => range !== null),
  );
  const onlyCoverage = coverage[0];
  const complete =
    coverage.length === 1 &&
    onlyCoverage !== undefined &&
    onlyCoverage.startMs <= requested.startMs &&
    onlyCoverage.endMs >= requested.endMs;
  const resultState =
    complete && words.length === 0 && segments.length === 0
      ? 'empty'
      : complete && conflicts.length === 0
        ? 'complete'
        : 'partial';
  return { words, segments, conflicts: mergeRanges(conflicts), resultState };
}
