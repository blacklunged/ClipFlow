import type { TranscriptSegment } from '../../transcription/importers.js';
import type {
  TrustedCaptionCueWords,
  TrustedCaptionWord,
} from '../../transcription/caption-words.js';

export interface CaptionRange {
  startMs: number;
  endMs: number;
}

function normalizeCaptionText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

export function validateCaptionRange(range: CaptionRange): void {
  if (
    !Number.isSafeInteger(range.startMs) ||
    !Number.isSafeInteger(range.endMs) ||
    range.startMs < 0 ||
    range.endMs <= range.startMs
  )
    throw new RangeError('INVALID_CAPTION_RANGE');
}

export function projectCaptionRange(
  segments: readonly TranscriptSegment[],
  range: CaptionRange,
): TranscriptSegment[] {
  validateCaptionRange(range);
  const projected: TranscriptSegment[] = [];
  for (const segment of segments) {
    const text = normalizeCaptionText(segment.text);
    if (!text) continue;
    const startMs = Math.max(segment.startMs, range.startMs);
    const endMs = Math.min(segment.endMs, range.endMs);
    if (startMs >= endMs) continue;
    projected.push({
      startMs: startMs - range.startMs,
      endMs: endMs - range.startMs,
      text,
    });
  }
  return projected;
}

function joinWordText(words: readonly TrustedCaptionWord[]): string {
  let text = '';
  for (const word of words) {
    const token = word.text.trim().replace(/\s+/g, ' ');
    if (!token) continue;
    const attachesLeft = /^[,.;:!?…%)\]}»]/u.test(token);
    text += `${text && !attachesLeft ? ' ' : ''}${token}`;
  }
  return text;
}

export function projectCaptionRangeWithWords(
  segments: readonly TranscriptSegment[],
  range: CaptionRange,
  trusted: readonly TrustedCaptionCueWords[] = [],
  clipKnownWords = false,
): {
  cues: TranscriptSegment[];
  cueWords: Array<readonly TrustedCaptionWord[] | undefined>;
} {
  validateCaptionRange(range);
  const cues: TranscriptSegment[] = [];
  const cueWords: Array<readonly TrustedCaptionWord[] | undefined> = [];
  for (const [index, segment] of segments.entries()) {
    const text = normalizeCaptionText(segment.text);
    if (!text) continue;
    const startMs = Math.max(segment.startMs, range.startMs);
    const endMs = Math.min(segment.endMs, range.endMs);
    if (startMs >= endMs) continue;

    const trustedWords = trusted.find(
      (entry) => entry.cueIndex === index,
    )?.words;
    const completeWords =
      trustedWords &&
      trustedWords.length > 0 &&
      (clipKnownWords ||
        trustedWords.every(
          (word) => word.startMs >= range.startMs && word.endMs <= range.endMs,
        )) &&
      joinWordText(trustedWords) === text.replace(/\s+/g, ' ').trim();
    const words = completeWords
      ? trustedWords
          .filter((word) => word.startMs < endMs && word.endMs > startMs)
          .map((word) => ({
            startMs: Math.max(startMs, word.startMs) - range.startMs,
            endMs: Math.min(endMs, word.endMs) - range.startMs,
            text: word.text,
          }))
      : undefined;
    if (clipKnownWords && words?.length === 0) continue;
    cues.push({
      startMs: startMs - range.startMs,
      endMs: endMs - range.startMs,
      text: clipKnownWords && words ? joinWordText(words) : text,
    });
    cueWords.push(words);
  }
  return { cues, cueWords };
}

function srtTimestamp(ms: number): string {
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  const milliseconds = ms % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(milliseconds).padStart(3, '0')}`;
}

export function formatSrt(segments: readonly TranscriptSegment[]): string {
  return segments
    .map(
      (segment, index) =>
        `${index + 1}\n${srtTimestamp(segment.startMs)} --> ${srtTimestamp(segment.endMs)}\n${normalizeCaptionText(segment.text)}\n`,
    )
    .join('\n');
}
