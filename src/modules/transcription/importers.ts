import { TranscriptionError, type TranscriptionErrorCode } from './errors.js';

export type TranscriptImportFormat = 'srt' | 'vtt' | 'json';
export type TranscriptTimeBase = 'source' | 'fragment';

export interface TranscriptSegment {
  startMs: number;
  endMs: number;
  text: string;
}

export interface TranscriptImportOptions {
  timeBase: TranscriptTimeBase;
  fragmentStartMs?: number;
}

function invalid(
  code: TranscriptionErrorCode,
  field?: string,
): TranscriptionError {
  return new TranscriptionError(code, field);
}

function normalizeText(value: string, field: string): string {
  const lines = value
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) throw invalid('INVALID_TRANSCRIPT', field);
  return lines.join('\n');
}

function validateSegment(value: unknown, field: string): TranscriptSegment {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw invalid('INVALID_TRANSCRIPT', field);
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some(
      (key) => !['startMs', 'endMs', 'text'].includes(key),
    )
  )
    throw invalid('INVALID_TRANSCRIPT', field);
  const { startMs, endMs, text } = record;
  if (
    typeof startMs !== 'number' ||
    typeof endMs !== 'number' ||
    !Number.isSafeInteger(startMs) ||
    !Number.isSafeInteger(endMs) ||
    startMs < 0 ||
    endMs <= startMs
  )
    throw invalid('INVALID_TIME_RANGE', field);
  if (typeof text !== 'string')
    throw invalid('INVALID_TRANSCRIPT', `${field}.text`);
  return {
    startMs,
    endMs,
    text: normalizeText(text, `${field}.text`),
  };
}

export function validateTranscriptSegments(
  value: unknown,
  field = 'segments',
): TranscriptSegment[] {
  if (!Array.isArray(value)) throw invalid('INVALID_TRANSCRIPT', field);
  if (value.length === 0) throw invalid('EMPTY_TRANSCRIPT', field);
  const segments: TranscriptSegment[] = [];
  let previousEnd = 0;
  for (const [index, item] of value.entries()) {
    const segment = validateSegment(item, `${field}.${index}`);
    if (segment.startMs < previousEnd)
      throw invalid('INVALID_TIME_RANGE', `${field}.${index}.startMs`);
    previousEnd = segment.endMs;
    segments.push(segment);
  }
  return segments;
}

function parseTimestamp(value: string, field: string): number {
  const match = /^(?:(\d+):)?(\d{2}):(\d{2})[,.](\d{3})$/.exec(value);
  if (!match) throw invalid('INVALID_TRANSCRIPT', field);
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const milliseconds = Number(match[4]);
  if (minutes >= 60 || seconds >= 60)
    throw invalid('INVALID_TIME_RANGE', field);
  const result = ((hours * 60 + minutes) * 60 + seconds) * 1000 + milliseconds;
  if (!Number.isSafeInteger(result)) throw invalid('INVALID_TIME_RANGE', field);
  return result;
}

function parseTimingLine(
  line: string,
  field: string,
  allowShortTimestamp: boolean,
): { startMs: number; endMs: number } {
  const arrow = line.indexOf('-->');
  if (arrow < 0) throw invalid('INVALID_TRANSCRIPT', field);
  const startText = line.slice(0, arrow).trim();
  const endSection = line
    .slice(arrow + 3)
    .trim()
    .split(/\s+/)[0];
  const timestampPattern = allowShortTimestamp
    ? /^(?:\d+:)?\d{2}:\d{2}[,.]\d{3}$/
    : /^\d+:\d{2}:\d{2}[,.]\d{3}$/;
  if (!timestampPattern.test(startText) || !endSection)
    throw invalid('INVALID_TRANSCRIPT', field);
  const startMs = parseTimestamp(startText, `${field}.startMs`);
  const endMs = parseTimestamp(endSection, `${field}.endMs`);
  if (endMs <= startMs) throw invalid('INVALID_TIME_RANGE', field);
  return { startMs, endMs };
}

function decodeVttEntities(value: string): string {
  return value
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseSubtitleBlocks(
  content: string,
  options: { vtt: boolean },
): TranscriptSegment[] {
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.includes('-->')) throw invalid('UNTIMED_TEXT');
  const blocks = normalized
    .split(/\n[ \t]*\n+/)
    .map((block) => block.trim())
    .filter(Boolean);
  const segments: TranscriptSegment[] = [];
  for (const [blockIndex, block] of blocks.entries()) {
    const lines = block.split('\n').map((line) => line.trim());
    if (options.vtt && /^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(lines[0] ?? ''))
      continue;
    const timingIndex = lines.findIndex((line) => line.includes('-->'));
    if (timingIndex < 0) {
      if (options.vtt && blockIndex === 0 && lines[0]?.startsWith('WEBVTT'))
        continue;
      throw invalid('INVALID_TRANSCRIPT', `blocks.${blockIndex}`);
    }
    if (timingIndex > 1)
      throw invalid('INVALID_TRANSCRIPT', `blocks.${blockIndex}`);
    if (timingIndex === 1 && !/^\d+$/.test(lines[0] ?? ''))
      throw invalid('INVALID_TRANSCRIPT', `blocks.${blockIndex}.id`);
    const timing = parseTimingLine(
      lines[timingIndex],
      `blocks.${blockIndex}.timing`,
      options.vtt,
    );
    const rawText = lines.slice(timingIndex + 1).join('\n');
    const text = options.vtt ? decodeVttEntities(rawText) : rawText;
    segments.push({
      startMs: timing.startMs,
      endMs: timing.endMs,
      text: normalizeText(text, `blocks.${blockIndex}.text`),
    });
  }
  if (segments.length === 0) throw invalid('EMPTY_TRANSCRIPT');
  return segments;
}

function parseJsonTranscript(content: string): TranscriptSegment[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new TranscriptionError('INVALID_TRANSCRIPT', 'content', undefined, {
      cause: error,
    });
  }
  if (typeof parsed === 'string') throw invalid('UNTIMED_TEXT');
  if (Array.isArray(parsed)) return validateTranscriptSegments(parsed);
  if (parsed === null || typeof parsed !== 'object')
    throw invalid('INVALID_TRANSCRIPT', 'content');
  const record = parsed as Record<string, unknown>;
  if ('segments' in record) {
    if (
      record.kind !== undefined &&
      (record.kind !== 'transcript' || record.schemaVersion !== 1)
    )
      throw invalid('INVALID_TRANSCRIPT', 'content');
    return validateTranscriptSegments(record.segments);
  }
  if ('text' in record || 'content' in record || 'lines' in record)
    throw invalid('UNTIMED_TEXT');
  throw invalid('INVALID_TRANSCRIPT', 'content');
}

export function parseTranscriptImport(
  format: TranscriptImportFormat,
  content: string,
  options: TranscriptImportOptions,
): TranscriptSegment[] {
  if (typeof content !== 'string' || content.trim().length === 0)
    throw invalid('EMPTY_TRANSCRIPT', 'content');
  if (options.timeBase !== 'source' && options.timeBase !== 'fragment')
    throw invalid('INVALID_IMPORT_REQUEST', 'timeBase');
  let segments: TranscriptSegment[];
  if (format === 'srt') segments = parseSubtitleBlocks(content, { vtt: false });
  else if (format === 'vtt')
    segments = parseSubtitleBlocks(content, { vtt: true });
  else if (format === 'json') segments = parseJsonTranscript(content);
  else throw invalid('INVALID_IMPORT_REQUEST', 'format');

  if (options.timeBase === 'source') {
    if (options.fragmentStartMs !== undefined)
      throw invalid('INVALID_IMPORT_REQUEST', 'fragmentStartMs');
    return validateTranscriptSegments(segments);
  }
  const fragmentStartMs = options.fragmentStartMs;
  if (
    typeof fragmentStartMs !== 'number' ||
    !Number.isSafeInteger(fragmentStartMs) ||
    fragmentStartMs < 0
  )
    throw invalid('INVALID_TIME_RANGE', 'fragmentStartMs');
  return validateTranscriptSegments(
    segments.map((segment) => ({
      startMs: segment.startMs + fragmentStartMs,
      endMs: segment.endMs + fragmentStartMs,
      text: segment.text,
    })),
  );
}
