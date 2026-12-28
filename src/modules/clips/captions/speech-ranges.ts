import type { TrustedCaptionCueWords } from '../../transcription/caption-words.js';
import type { TranscriptSegment } from '../../transcription/importers.js';

export interface SpeechRange {
  startMs: number;
  endMs: number;
}

function withoutWhitespace(text: string): string {
  return text.replace(/\s+/gu, '');
}

export function buildSpeechRanges(
  cues: readonly TranscriptSegment[],
  trustedWords: readonly TrustedCaptionCueWords[],
  range: SpeechRange,
): SpeechRange[] {
  const wordsByCue = new Map(
    trustedWords.map(({ cueIndex, words }) => [cueIndex, words]),
  );
  const intervals = cues
    .flatMap((cue, index) => {
      const words = wordsByCue.get(index);
      // A partial word list must not silence any text in the parent cue.
      const complete =
        words?.length &&
        withoutWhitespace(words.map(({ text }) => text).join('')) ===
          withoutWhitespace(cue.text);
      return complete ? words : [cue];
    })
    .map(({ startMs, endMs }) => ({
      startMs: Math.max(range.startMs, startMs - 150),
      endMs: Math.min(range.endMs, endMs + 230),
    }))
    .filter(({ startMs, endMs }) => startMs < endMs)
    .sort((left, right) => left.startMs - right.startMs);
  const merged: SpeechRange[] = [];
  for (const interval of intervals) {
    const last = merged.at(-1);
    if (last && interval.startMs <= last.endMs + 250)
      last.endMs = Math.max(last.endMs, interval.endMs);
    else merged.push(interval);
  }
  return merged;
}
