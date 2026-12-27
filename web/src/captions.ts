import type { TranscriptSegmentView, TranscriptView } from './api.js';
import { parseTimecodeMs } from './highlights.ts';

export interface EditableTranscriptSegment {
  start: string;
  end: string;
  text: string;
}

export interface CaptionMatch {
  transcriptId: string;
  revision: number;
  sourceArtifactId: string;
  segmentIndex: number;
  startMs: number;
  endMs: number;
  text: string;
}

export interface CaptionSceneSeek {
  requestId: number;
  sourceArtifactId: string;
  startMs: number;
}

export function editableTranscript(
  transcript: TranscriptView,
): EditableTranscriptSegment[] {
  return transcript.segments.map((segment) => ({
    start: String(segment.startMs),
    end: String(segment.endMs),
    text: segment.text,
  }));
}

export function parseEditableTranscript(
  segments: readonly EditableTranscriptSegment[],
): TranscriptSegmentView[] {
  if (segments.length === 0) throw new Error('Добавьте хотя бы одну реплику.');
  const parsed: TranscriptSegmentView[] = [];
  let previousEnd = 0;
  for (const [index, segment] of segments.entries()) {
    const startMs = parseTimecodeMs(segment.start);
    const endMs = parseTimecodeMs(segment.end);
    const text = segment.text.trim();
    if (startMs === null || endMs === null)
      throw new Error(`Реплика ${index + 1}: время должно быть целым в мс.`);
    if (startMs < 0 || endMs <= startMs)
      throw new Error(`Реплика ${index + 1}: конец должен быть позже начала.`);
    if (startMs < previousEnd)
      throw new Error(`Реплика ${index + 1}: интервалы пересекаются.`);
    if (!text) throw new Error(`Реплика ${index + 1}: текст пуст.`);
    previousEnd = endMs;
    parsed.push({ startMs, endMs, text });
  }
  return parsed;
}

export function splitTranscriptSegment(
  segment: TranscriptSegmentView,
): [TranscriptSegmentView, TranscriptSegmentView] {
  const words = segment.text.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2)
    throw new Error('Для разделения нужны минимум два слова.');
  if (segment.endMs - segment.startMs < 2)
    throw new Error('Для разделения нужен интервал хотя бы 2 мс.');
  const splitAt =
    segment.startMs + Math.floor((segment.endMs - segment.startMs) / 2);
  const wordBoundary = Math.ceil(words.length / 2);
  return [
    {
      startMs: segment.startMs,
      endMs: splitAt,
      text: words.slice(0, wordBoundary).join(' '),
    },
    {
      startMs: splitAt,
      endMs: segment.endMs,
      text: words.slice(wordBoundary).join(' '),
    },
  ];
}

export function mergeTranscriptSegments(
  first: TranscriptSegmentView,
  second: TranscriptSegmentView,
): TranscriptSegmentView {
  const firstText = first.text.trim();
  const secondText = second.text.trim();
  if (!firstText || !secondText)
    throw new Error('Нельзя объединить пустую реплику.');
  return {
    startMs: Math.min(first.startMs, second.startMs),
    endMs: Math.max(first.endMs, second.endMs),
    text: `${firstText} ${secondText}`,
  };
}

export function findCaptionMatches(
  transcripts: readonly TranscriptView[],
  query: string,
): CaptionMatch[] {
  const needle = query.trim().toLocaleLowerCase('ru-RU');
  if (!needle) return [];
  const matches: CaptionMatch[] = [];
  for (const transcript of transcripts) {
    for (const [segmentIndex, segment] of transcript.segments.entries()) {
      if (!segment.text.toLocaleLowerCase('ru-RU').includes(needle)) continue;
      matches.push({
        transcriptId: transcript.id,
        revision: transcript.revision,
        sourceArtifactId: transcript.audioArtifactId,
        segmentIndex,
        startMs: segment.startMs,
        endMs: segment.endMs,
        text: segment.text,
      });
    }
  }
  return matches.sort(
    (left, right) =>
      left.startMs - right.startMs ||
      left.transcriptId.localeCompare(right.transcriptId) ||
      left.segmentIndex - right.segmentIndex,
  );
}

export function captionSceneSeek(
  match: CaptionMatch,
  requestId: number,
): CaptionSceneSeek {
  if (!Number.isSafeInteger(requestId) || requestId < 1)
    throw new Error('Некорректный идентификатор перехода к сцене.');
  return {
    requestId,
    sourceArtifactId: match.sourceArtifactId,
    startMs: match.startMs,
  };
}
