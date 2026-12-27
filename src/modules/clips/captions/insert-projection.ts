import type { TranscriptSegment } from '../../transcription/importers.js';
import type { InsertMap, InsertSpan } from '../composition/insert-timing.js';

export interface TrustedCaptionWord {
  startMs: number;
  endMs: number;
  text: string;
}

export interface TrustedCaptionWords {
  cueIndex: number;
  words: readonly TrustedCaptionWord[];
}

export interface InsertCaptionConflict {
  cueIndex: number;
  role: InsertSpan['role'];
  reason: 'CUE_STRADDLES_CUT' | 'CUE_STRADDLES_INSERT_BOUNDARY';
  boundarySourceMs: number;
  cueStartMs: number;
  cueEndMs: number;
}

export interface InsertCaptionProjection {
  cues: TranscriptSegment[];
  conflicts: InsertCaptionConflict[];
}

function normalizeText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

function projectIntoSpan(
  cue: TranscriptSegment,
  span: InsertSpan,
  text = cue.text,
): TranscriptSegment | undefined {
  const startMs = Math.max(cue.startMs, span.sourceStartMs);
  const endMs = Math.min(cue.endMs, span.sourceEndMs);
  const normalizedText = normalizeText(text);
  if (startMs >= endMs || !normalizedText) return undefined;
  return {
    startMs: span.outputStartMs + startMs - span.sourceStartMs,
    endMs: span.outputStartMs + endMs - span.sourceStartMs,
    text: normalizedText,
  };
}

function trustedWordsForCue(
  trustedWords: readonly TrustedCaptionWords[],
  cueIndex: number,
): readonly TrustedCaptionWord[] | undefined {
  return trustedWords.find((entry) => entry.cueIndex === cueIndex)?.words;
}

/** Projects one source transcript onto the final timeline represented by an insert map. */
export function projectInsertCaptions(
  cues: readonly TranscriptSegment[],
  map: InsertMap,
  insertCaptions: boolean,
  trustedWords: readonly TrustedCaptionWords[] = [],
): InsertCaptionProjection {
  const projected: TranscriptSegment[] = [];
  const conflicts: InsertCaptionConflict[] = [];
  const mainInputFileId = map.spans.find(
    (span) => span.role === 'main',
  )?.inputFileId;
  const spans = map.spans.filter(
    (span) =>
      span.role === 'main' ||
      (insertCaptions && span.inputFileId === mainInputFileId),
  );

  cues.forEach((cue, cueIndex) => {
    const text = normalizeText(cue.text);
    if (!text) return;
    const straddlesCut =
      cue.startMs < map.cutSourceMs && cue.endMs > map.cutSourceMs;
    if (straddlesCut) {
      const words = trustedWordsForCue(trustedWords, cueIndex);
      conflicts.push({
        cueIndex,
        role: 'main',
        reason: 'CUE_STRADDLES_CUT',
        boundarySourceMs: map.cutSourceMs,
        cueStartMs: cue.startMs,
        cueEndMs: cue.endMs,
      });
      if (words?.length)
        for (const word of words)
          for (const span of spans.filter((item) => item.role === 'main')) {
            if (
              word.startMs < span.sourceStartMs ||
              word.endMs > span.sourceEndMs
            )
              continue;
            const result = projectIntoSpan(
              { startMs: word.startMs, endMs: word.endMs, text: word.text },
              span,
            );
            if (result) projected.push(result);
          }
      for (const span of spans.filter((item) => item.role === 'insert')) {
        const overlaps =
          cue.startMs < span.sourceEndMs && cue.endMs > span.sourceStartMs;
        if (!overlaps) continue;
        const crossesInsertBoundary =
          cue.startMs < span.sourceStartMs || cue.endMs > span.sourceEndMs;
        const words = trustedWordsForCue(trustedWords, cueIndex);
        if (crossesInsertBoundary) {
          const boundarySourceMs =
            cue.startMs < span.sourceStartMs
              ? span.sourceStartMs
              : span.sourceEndMs;
          conflicts.push({
            cueIndex,
            role: 'insert',
            reason: 'CUE_STRADDLES_INSERT_BOUNDARY',
            boundarySourceMs,
            cueStartMs: cue.startMs,
            cueEndMs: cue.endMs,
          });
        }
        if (words?.length) {
          for (const word of words) {
            if (
              word.startMs < span.sourceStartMs ||
              word.endMs > span.sourceEndMs
            )
              continue;
            const result = projectIntoSpan(
              { startMs: word.startMs, endMs: word.endMs, text: word.text },
              span,
            );
            if (result) projected.push(result);
          }
        } else if (!crossesInsertBoundary) {
          const result = projectIntoSpan(cue, span, text);
          if (result) projected.push(result);
        }
      }
      return;
    }

    for (const span of spans) {
      if (span.role === 'insert') {
        const overlaps =
          cue.startMs < span.sourceEndMs && cue.endMs > span.sourceStartMs;
        if (!overlaps) continue;
        const crossesBoundary =
          cue.startMs < span.sourceStartMs || cue.endMs > span.sourceEndMs;
        const words = trustedWordsForCue(trustedWords, cueIndex);
        if (crossesBoundary) {
          conflicts.push({
            cueIndex,
            role: 'insert',
            reason: 'CUE_STRADDLES_INSERT_BOUNDARY',
            boundarySourceMs:
              cue.startMs < span.sourceStartMs
                ? span.sourceStartMs
                : span.sourceEndMs,
            cueStartMs: cue.startMs,
            cueEndMs: cue.endMs,
          });
        }
        if (words?.length) {
          for (const word of words) {
            if (
              word.startMs < span.sourceStartMs ||
              word.endMs > span.sourceEndMs
            )
              continue;
            const result = projectIntoSpan(
              { startMs: word.startMs, endMs: word.endMs, text: word.text },
              span,
            );
            if (result) projected.push(result);
          }
        } else if (!crossesBoundary) {
          const result = projectIntoSpan(cue, span, text);
          if (result) projected.push(result);
        }
        continue;
      }
      const result = projectIntoSpan(cue, span, text);
      if (result) projected.push(result);
    }
  });

  projected.sort(
    (left, right) => left.startMs - right.startMs || left.endMs - right.endMs,
  );
  return { cues: projected, conflicts };
}
