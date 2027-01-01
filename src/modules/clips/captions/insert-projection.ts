import type {
  TrustedCaptionCueWords,
  TrustedCaptionWord,
} from '../../transcription/caption-words.js';
import type { TranscriptSegment } from '../../transcription/importers.js';
import {
  type InsertMap,
  type InsertSpan,
  projectInsertSpanTime,
  retimeInsertMap,
} from '../composition/insert-timing.js';

export interface InsertCaptionConflict {
  cueIndex: number;
  role: InsertSpan['role'];
  reason: 'UNTRUSTED_BOUNDARY' | 'BOUNDARY_INSIDE_WORD';
  boundarySourceMs: number;
  cueStartMs: number;
  cueEndMs: number;
  suggestedAction: 'use_lead' | 'find_pause_or_manual_edit';
  affectedWord?: TrustedCaptionWord;
  suggestedLeadMs?: number;
}

export interface InsertCaptionProjection {
  cues: TranscriptSegment[];
  cueWords: Array<readonly TrustedCaptionWord[] | undefined>;
  conflicts: InsertCaptionConflict[];
}

export function firstCaptionGap(
  cues: readonly TranscriptSegment[],
  earliestMs: number,
  endMs: number,
): number | null {
  let candidate = earliestMs;
  for (const cue of [...cues].sort((a, b) => a.startMs - b.startMs)) {
    if (cue.startMs > candidate) break;
    if (cue.endMs > candidate && cue.text.trim()) candidate = cue.endMs;
  }
  return candidate < endMs ? candidate : null;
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
  projectTime: (span: InsertSpan, ms: number) => number,
  text = cue.text,
): TranscriptSegment | undefined {
  const startMs = Math.max(cue.startMs, span.sourceStartMs);
  const endMs = Math.min(cue.endMs, span.sourceEndMs);
  const normalizedText = normalizeText(text);
  if (startMs >= endMs || !normalizedText) return undefined;
  return {
    startMs: projectTime(span, startMs),
    endMs: projectTime(span, endMs),
    text: normalizedText,
  };
}

function joinWordText(words: readonly TrustedCaptionWord[]): string {
  let text = '';
  for (const word of words) {
    const token = normalizeText(word.text);
    if (!token) continue;
    const attachesLeft = /^[,.;:!?…%)\]}»]/u.test(token);
    text += `${text && !attachesLeft ? ' ' : ''}${token}`;
  }
  return text;
}

function projectTrustedWords(
  words: readonly TrustedCaptionWord[],
  span: InsertSpan,
  projectTime: (span: InsertSpan, ms: number) => number,
): TranscriptSegment | undefined {
  const contained = words
    .filter(
      (word) =>
        word.startMs >= span.sourceStartMs && word.endMs <= span.sourceEndMs,
    )
    .sort((left, right) => left.startMs - right.startMs);
  if (contained.length === 0) return undefined;
  const firstWord = contained[0];
  const lastWord = contained[contained.length - 1];
  if (!firstWord || !lastWord) return undefined;
  const text = joinWordText(contained);
  return text
    ? projectIntoSpan(
        {
          startMs: firstWord.startMs,
          endMs: lastWord.endMs,
          text,
        },
        span,
        projectTime,
      )
    : undefined;
}

function wordsForCue(
  trustedWords: readonly TrustedCaptionCueWords[],
  cueIndex: number,
): readonly TrustedCaptionWord[] | undefined {
  return trustedWords.find((entry) => entry.cueIndex === cueIndex)?.words;
}

function projectWordsIntoSpan(
  words: readonly TrustedCaptionWord[],
  span: InsertSpan,
  projectTime: (span: InsertSpan, ms: number) => number,
): readonly TrustedCaptionWord[] | undefined {
  const contained = words
    .filter(
      (word) =>
        word.startMs >= span.sourceStartMs && word.endMs <= span.sourceEndMs,
    )
    .sort((left, right) => left.startMs - right.startMs);
  if (contained.length !== words.length || contained.length === 0)
    return undefined;
  return contained.map((word) => ({
    startMs: projectTime(span, word.startMs),
    endMs: projectTime(span, word.endMs),
    text: word.text,
  }));
}

function wordsMatchCueText(
  cueText: string,
  words: readonly TrustedCaptionWord[],
): boolean {
  return normalizeText(joinWordText(words)) === normalizeText(cueText);
}

function sourcePunchlineMs(map: InsertMap): number {
  const main = map.spans.find((span) => span.role === 'main');
  const insert = map.spans.find((span) => span.role === 'insert');
  if (!main || !insert) return map.cutSourceMs;
  const insertDurationMs = insert.outputEndMs - insert.outputStartMs;
  return main.sourceStartMs + map.punchlineOutputMs - insertDurationMs;
}

/** Projects ready source cues onto the final timeline without inventing a cut inside a word. */
export function projectInsertCaptions(
  cues: readonly TranscriptSegment[],
  sourceMap: InsertMap,
  insertCaptions: boolean,
  trustedWords: readonly TrustedCaptionCueWords[] = [],
  {
    speed = 1,
    clipKnownWords = false,
  }: { speed?: number; clipKnownWords?: boolean } = {},
): InsertCaptionProjection {
  const map = retimeInsertMap(sourceMap, speed);
  const projectTime = (span: InsertSpan, ms: number) =>
    projectInsertSpanTime(map, span, ms, speed);
  const projected: Array<{
    cue: TranscriptSegment;
    words?: readonly TrustedCaptionWord[];
  }> = [];
  const conflicts: InsertCaptionConflict[] = [];
  const mainSpans = map.spans.filter((span) => span.role === 'main');
  const insertSpan = map.spans.find((span) => span.role === 'insert');
  const mainInputFileId = mainSpans[0]?.inputFileId;
  const allowInsertSpan =
    insertCaptions &&
    insertSpan !== undefined &&
    insertSpan.inputFileId === mainInputFileId;
  const punchlineMs = sourcePunchlineMs(sourceMap);

  function append(
    cue: TranscriptSegment,
    words?: readonly TrustedCaptionWord[],
  ): void {
    projected.push({ cue, ...(words ? { words } : {}) });
  }

  function addConflict(conflict: InsertCaptionConflict): void {
    if (
      conflicts.some(
        (existing) =>
          existing.cueIndex === conflict.cueIndex &&
          existing.role === conflict.role &&
          existing.boundarySourceMs === conflict.boundarySourceMs,
      )
    )
      return;
    conflicts.push(conflict);
  }

  cues.forEach((cue, cueIndex) => {
    const text = normalizeText(cue.text);
    if (!text) return;
    const cutInsideCue =
      cue.startMs < map.cutSourceMs && cue.endMs > map.cutSourceMs;
    const candidateWords = wordsForCue(trustedWords, cueIndex);
    const words =
      candidateWords && wordsMatchCueText(text, candidateWords)
        ? candidateWords
        : undefined;

    if (cutInsideCue) {
      if (!words?.length) {
        addConflict({
          cueIndex,
          role: 'main',
          reason: 'UNTRUSTED_BOUNDARY',
          boundarySourceMs: map.cutSourceMs,
          cueStartMs: cue.startMs,
          cueEndMs: cue.endMs,
          suggestedAction: 'find_pause_or_manual_edit',
        });
      } else {
        const affectedWord = words.find(
          (word) =>
            word.startMs < map.cutSourceMs && word.endMs > map.cutSourceMs,
        );
        if (affectedWord) {
          const suggestedLeadMs = punchlineMs - affectedWord.startMs;
          const sceneStartMs = mainSpans[0]?.sourceStartMs ?? 0;
          addConflict({
            cueIndex,
            role: 'main',
            reason: 'BOUNDARY_INSIDE_WORD',
            boundarySourceMs: map.cutSourceMs,
            cueStartMs: cue.startMs,
            cueEndMs: cue.endMs,
            suggestedAction:
              suggestedLeadMs > 0 &&
              affectedWord.startMs > sceneStartMs &&
              affectedWord.startMs < punchlineMs
                ? 'use_lead'
                : 'find_pause_or_manual_edit',
            affectedWord,
            ...(suggestedLeadMs > 0 &&
            affectedWord.startMs > sceneStartMs &&
            affectedWord.startMs < punchlineMs
              ? { suggestedLeadMs }
              : {}),
          });
        }
      }

      if (words?.length) {
        for (const span of mainSpans) {
          const result = projectTrustedWords(words, span, projectTime);
          if (result)
            append(
              result,
              projectWordsIntoSpan(
                words.filter(
                  (word) =>
                    word.startMs >= span.sourceStartMs &&
                    word.endMs <= span.sourceEndMs,
                ),
                span,
                projectTime,
              ),
            );
        }
      }
    } else {
      for (const span of mainSpans) {
        const result = projectIntoSpan(cue, span, projectTime, text);
        if (result) {
          const selectedWords = clipKnownWords
            ? words
                ?.filter(
                  (word) =>
                    word.endMs > span.sourceStartMs &&
                    word.startMs < span.sourceEndMs,
                )
                .map((word) => ({
                  ...word,
                  startMs: Math.max(word.startMs, span.sourceStartMs),
                  endMs: Math.min(word.endMs, span.sourceEndMs),
                }))
            : words;
          append(
            result,
            selectedWords
              ? projectWordsIntoSpan(selectedWords, span, projectTime)
              : undefined,
          );
        }
      }
    }

    if (!allowInsertSpan || !insertSpan) return;
    if (
      cue.startMs >= insertSpan.sourceEndMs ||
      cue.endMs <= insertSpan.sourceStartMs
    )
      return;
    const boundaries = [
      insertSpan.sourceStartMs,
      insertSpan.sourceEndMs,
    ].filter((boundary) => cue.startMs < boundary && boundary < cue.endMs);
    if (boundaries.length === 0) {
      const result = projectIntoSpan(cue, insertSpan, projectTime, text);
      if (result)
        append(
          result,
          clipKnownWords && words
            ? projectWordsIntoSpan(words, insertSpan, projectTime)
            : undefined,
        );
      return;
    }
    if (!words?.length) {
      for (const boundarySourceMs of boundaries)
        addConflict({
          cueIndex,
          role: 'insert',
          reason: 'UNTRUSTED_BOUNDARY',
          boundarySourceMs,
          cueStartMs: cue.startMs,
          cueEndMs: cue.endMs,
          suggestedAction: 'find_pause_or_manual_edit',
        });
      return;
    }
    for (const boundarySourceMs of boundaries) {
      const affectedWord = words.find(
        (word) =>
          word.startMs < boundarySourceMs && word.endMs > boundarySourceMs,
      );
      if (affectedWord)
        addConflict({
          cueIndex,
          role: 'insert',
          reason: 'BOUNDARY_INSIDE_WORD',
          boundarySourceMs,
          cueStartMs: cue.startMs,
          cueEndMs: cue.endMs,
          suggestedAction: 'find_pause_or_manual_edit',
          affectedWord,
        });
    }
    const result = projectTrustedWords(words, insertSpan, projectTime);
    if (result)
      append(
        result,
        projectWordsIntoSpan(
          words.filter(
            (word) =>
              word.startMs >= insertSpan.sourceStartMs &&
              word.endMs <= insertSpan.sourceEndMs,
          ),
          insertSpan,
          projectTime,
        ),
      );
  });

  projected.sort(
    (left, right) =>
      left.cue.startMs - right.cue.startMs || left.cue.endMs - right.cue.endMs,
  );
  return {
    cues: projected.map((entry) => entry.cue),
    cueWords: projected.map((entry) => entry.words),
    conflicts,
  };
}
