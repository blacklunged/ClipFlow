import type { TrustedCaptionWord } from '../../transcription/caption-words.js';
import type { TranscriptSegment } from '../../transcription/importers.js';
import {
  DEFAULT_CAPTION_STYLE,
  isDefaultCaptionStyle,
  type ResolvedCaptionStyle,
  resolveCaptionStyle,
} from './caption-fonts.js';
import { CAPTION_LAYOUT, positionCaptionLines } from './layout.js';

export { CAPTION_LAYOUT } from './layout.js';

export const CAPTION_STYLE_REF = 'ru-default-v1';

export const CAPTION_STYLE = Object.freeze({
  fontName: 'DejaVu Sans',
  fontSize: 64,
  primaryColour: '&H00FFFFFF',
  secondaryColour: '&H000000FF',
  outlineColour: '&H00000000',
  backColour: '&H00000000',
  bold: 0,
  italic: 0,
  underline: 0,
  strikeOut: 0,
  scaleX: 100,
  scaleY: 100,
  spacing: 0,
  angle: 0,
  borderStyle: 1,
  outline: 5,
  shadow: 0,
  alignment: 2,
  marginLeft: 80,
  marginRight: 80,
  marginVertical: 220,
  encoding: 1,
});

export class CaptionLayoutError extends Error {
  readonly code = 'CAPTION_TOO_WIDE';

  constructor(
    readonly segmentIndex: number,
    readonly text: string,
    readonly lines: readonly string[],
  ) {
    super('CAPTION_TOO_WIDE');
  }
}

export interface WrappedCaption {
  lines: string[];
  overflow: boolean;
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

export function wrapCaptionText(
  value: string,
  maxCharsPerLine: number = CAPTION_LAYOUT.maxCharsPerLine,
  maxLines: number = CAPTION_LAYOUT.maxLines,
): WrappedCaption {
  const text = normalizeText(value);
  if (!text) return { lines: [], overflow: false };
  const words = text.split(' ');
  const lines: string[] = [];
  let line = '';
  let overflow = false;
  for (const word of words) {
    if (Array.from(word).length > maxCharsPerLine) overflow = true;
    const candidate = line ? `${line} ${word}` : word;
    if (Array.from(candidate).length <= maxCharsPerLine) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    line = word;
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) overflow = true;
  return { lines, overflow };
}

function styleLineCapacity(style: ResolvedCaptionStyle): number {
  return Math.max(
    8,
    Math.floor(
      (CAPTION_LAYOUT.maxCharsPerLine * CAPTION_STYLE.fontSize) /
        style.fontSize,
    ),
  );
}

export function wrapCaptionTextForStyle(
  value: string,
  style: ResolvedCaptionStyle,
): WrappedCaption {
  const text = normalizeText(value);
  if (
    (style.singleLine ||
      style.singleWord ||
      style.anchorX !== undefined ||
      style.anchorY !== undefined) &&
    text &&
    !text.includes(' ')
  )
    return { lines: [text], overflow: false };
  return wrapCaptionText(
    text,
    styleLineCapacity(style),
    style.singleLine ? 1 : CAPTION_LAYOUT.maxLines,
  );
}

export function escapeAssText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}');
}

function assTimestamp(ms: number): string {
  const totalCentiseconds = Math.round(ms / 10);
  const hours = Math.floor(totalCentiseconds / 360_000);
  const minutes = Math.floor((totalCentiseconds % 360_000) / 6000);
  const seconds = Math.floor((totalCentiseconds % 6000) / 100);
  const centiseconds = totalCentiseconds % 100;
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(centiseconds).padStart(2, '0')}`;
}

export function assCueTiming(cue: TranscriptSegment) {
  const startMs = Math.round(cue.startMs / 10) * 10;
  return {
    startMs,
    endMs: Math.max(startMs + 10, Math.round(cue.endMs / 10) * 10),
  };
}

function assRangeTiming(startMs: number, endMs: number) {
  const roundedStart = Math.round(startMs / 10) * 10;
  return {
    startMs: roundedStart,
    endMs: Math.max(roundedStart + 10, Math.round(endMs / 10) * 10),
  };
}

function normalizeCueText(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function joinWordText(words: readonly TrustedCaptionWord[]): string {
  let text = '';
  for (const word of words) {
    const token = normalizeCueText(word.text);
    if (!token) continue;
    const attachesLeft = /^[,.;:!?…%)\]}»]/u.test(token);
    text += `${text && !attachesLeft ? ' ' : ''}${token}`;
  }
  return text;
}

function trustedCueWords(
  cue: TranscriptSegment,
  words: readonly TrustedCaptionWord[] | undefined,
): readonly TrustedCaptionWord[] | undefined {
  if (!words?.length) return undefined;
  if (normalizeCueText(joinWordText(words)) !== normalizeCueText(cue.text))
    return undefined;
  let previousEnd = -1;
  for (const word of words) {
    if (
      word.startMs < cue.startMs ||
      word.endMs > cue.endMs ||
      word.endMs <= word.startMs ||
      word.startMs < previousEnd
    )
      return undefined;
    previousEnd = word.endMs;
  }
  return words;
}

export function hasUntimedCaptionCues(
  cues: readonly TranscriptSegment[],
  cueWords: readonly (readonly TrustedCaptionWord[] | undefined)[],
): boolean {
  return cues.some((cue, index) => !trustedCueWords(cue, cueWords[index]));
}

export function singleWordCaptionCues(
  cues: readonly TranscriptSegment[],
  cueWords: readonly (readonly TrustedCaptionWord[] | undefined)[],
): { cue: TranscriptSegment; cueIndex: number; isWord: boolean }[] {
  const events = cues.flatMap((cue, cueIndex) => {
    const words = trustedCueWords(cue, cueWords[cueIndex]);
    const firstTick = Math.ceil(cue.startMs / 10) * 10;
    const lastTick = Math.floor(cue.endMs / 10) * 10;
    return (words ?? [cue]).map((event) => ({
      cue: {
        text: normalizeText(event.text),
        startMs: Math.max(firstTick, Math.round(event.startMs / 10) * 10),
        endMs: Math.min(lastTick, Math.round(event.endMs / 10) * 10),
      },
      cueIndex,
      isWord: Boolean(words),
    }));
  });
  events.sort((left, right) => left.cue.startMs - right.cue.startMs);
  let previousEnd = 0;
  return events.filter(({ cue }) => {
    cue.startMs = Math.max(cue.startMs, previousEnd);
    if (!cue.text || cue.startMs >= cue.endMs) return false;
    previousEnd = cue.endMs;
    return true;
  });
}

export function prepareCaptionCues(
  cues: readonly TranscriptSegment[],
  cueWords: readonly (readonly TrustedCaptionWord[] | undefined)[],
  style: ResolvedCaptionStyle,
) {
  const segments: TranscriptSegment[] = [];
  const words: (readonly TrustedCaptionWord[] | undefined)[] = [];
  for (const [index, cue] of cues.entries()) {
    if (
      !style.splitLongCues ||
      (style.singleWord && trustedCueWords(cue, cueWords[index])) ||
      !wrapCaptionTextForStyle(cue.text, style).overflow
    ) {
      segments.push(cue);
      words.push(cueWords[index]);
      continue;
    }

    const trusted = trustedCueWords(cue, cueWords[index]);
    const tokens = normalizeCueText(cue.text).split(' ');
    const timedTokens = trusted?.length === tokens.length ? trusted : undefined;
    const groups: { offset: number; text: string }[] = [];
    let offset = 0;
    let text = '';
    for (const [tokenIndex, token] of tokens.entries()) {
      if (text && wrapCaptionTextForStyle(`${text} ${token}`, style).overflow) {
        groups.push({ offset, text });
        offset = tokenIndex;
        text = '';
      }
      text = text ? `${text} ${token}` : token;
    }
    groups.push({ offset, text });
    if (groups.length < 2)
      throw new CaptionLayoutError(index, cue.text, [cue.text]);

    // Bound estimated cuts to ASS's centisecond resolution and the original cue.
    const timing = assCueTiming(cue);
    const durationMs = timing.endMs - timing.startMs;
    const estimated = !timedTokens;
    if (estimated && durationMs < groups.length * 10)
      throw new CaptionLayoutError(
        index,
        cue.text,
        groups.map((group) => group.text),
      );
    function startFor(tokenOffset: number) {
      if (!tokenOffset) return estimated ? timing.startMs : cue.startMs;
      return (
        timedTokens?.[tokenOffset]?.startMs ??
        timing.startMs +
          Math.round((durationMs * tokenOffset) / tokens.length / 10) * 10
      );
    }
    let startMs = startFor(0);
    for (const [groupIndex, group] of groups.entries()) {
      const next = groups[groupIndex + 1];
      const endMs = next
        ? estimated
          ? Math.min(
              timing.endMs - (groups.length - groupIndex - 1) * 10,
              Math.max(startMs + 10, startFor(next.offset)),
            )
          : startFor(next.offset)
        : estimated
          ? timing.endMs
          : cue.endMs;
      segments.push({ startMs, endMs, text: group.text });
      words.push(timedTokens?.slice(group.offset, next?.offset));
      startMs = endMs;
    }
  }
  return { segments, words };
}

function cueEventText(
  lines: readonly string[],
  words: readonly TrustedCaptionWord[] | undefined,
  activeWord: number | undefined,
): string {
  if (!words || activeWord === undefined)
    return lines.map(escapeAssText).join('\\N');
  const tokens = lines.flatMap((line) => line.split(' '));
  if (tokens.length !== words.length)
    return lines.map(escapeAssText).join('\\N');
  let tokenIndex = 0;
  return lines
    .map((line) =>
      line
        .split(' ')
        .map((token) => {
          const index = tokenIndex;
          tokenIndex += 1;
          const escaped = escapeAssText(token);
          if (index !== activeWord) return escaped;
          return `{\\c${CAPTION_STYLE.secondaryColour}&}${escaped}{\\c${CAPTION_STYLE.primaryColour}&}`;
        })
        .join(' '),
    )
    .join('\\N');
}

function dialogueEvent(startMs: number, endMs: number, text: string): string {
  return `Dialogue: 0,${assTimestamp(startMs)},${assTimestamp(endMs)},Caption,,0,0,0,,${text}`;
}

export function generateAss(
  segments: readonly TranscriptSegment[],
  inputStyle:
    | Partial<ResolvedCaptionStyle>
    | ResolvedCaptionStyle = DEFAULT_CAPTION_STYLE,
  cueWords: readonly (readonly TrustedCaptionWord[] | undefined)[] = [],
): string {
  const style = resolveCaptionStyle(inputStyle);
  const events: string[] = [];
  const displayCues = style.singleWord
    ? singleWordCaptionCues(segments, cueWords)
    : segments.map((cue, cueIndex) => ({ cue, cueIndex, isWord: false }));
  for (const { cue: segment, cueIndex: index, isWord } of displayCues) {
    const wrapped = isWord
      ? { lines: [segment.text], overflow: false }
      : wrapCaptionTextForStyle(segment.text, style);
    if (wrapped.overflow || wrapped.lines.length === 0)
      throw new CaptionLayoutError(index, segment.text, wrapped.lines);
    // Disable libass auto wrapping and fit an indivisible long word horizontally.
    const lineLength = Array.from(wrapped.lines[0] ?? '').length;
    const scale = Math.max(
      1,
      Math.min(100, Math.floor((100 * styleLineCapacity(style)) / lineLength)),
    );
    const positioned =
      style.singleWord ||
      style.anchorX !== undefined ||
      style.anchorY !== undefined;
    const placement = positioned
      ? positionCaptionLines(wrapped.lines, style)
      : undefined;
    const lineOverride = placement
      ? `{\\an2\\pos(${placement.x},${placement.y})\\q2\\fscx${placement.scaleX}}`
      : style.singleLine
        ? `{\\q2\\fscx${scale}}`
        : '';
    const words =
      style.wordHighlight && !style.singleWord
        ? trustedCueWords(segment, cueWords[index])
        : undefined;
    if (!words) {
      const { startMs, endMs } = assCueTiming(segment);
      events.push(
        dialogueEvent(
          startMs,
          endMs,
          lineOverride +
            (isWord && style.wordHighlight
              ? `{\\c${CAPTION_STYLE.secondaryColour}&}`
              : '') +
            wrapped.lines.map(escapeAssText).join('\\N'),
        ),
      );
      continue;
    }
    const firstWord = words[0] as TrustedCaptionWord;
    if (firstWord.startMs > segment.startMs) {
      const timing = assRangeTiming(segment.startMs, firstWord.startMs);
      events.push(
        dialogueEvent(
          timing.startMs,
          timing.endMs,
          lineOverride + cueEventText(wrapped.lines, undefined, undefined),
        ),
      );
    }
    for (const [wordIndex, word] of words.entries()) {
      const endMs = words[wordIndex + 1]?.startMs ?? segment.endMs;
      if (word.startMs >= endMs) continue;
      const timing = assRangeTiming(word.startMs, endMs);
      events.push(
        dialogueEvent(
          timing.startMs,
          timing.endMs,
          lineOverride + cueEventText(wrapped.lines, words, wordIndex),
        ),
      );
    }
  }
  const styleRef = isDefaultCaptionStyle(style)
    ? CAPTION_STYLE_REF
    : `${style.fontId}-${style.fontSize}-${style.wordHighlight ? 'words' : 'plain'}${style.splitLongCues ? '-split' : ''}${style.singleLine ? '-line' : ''}${style.singleWord ? '-single-word-v1' : ''}${style.anchorX !== undefined || style.anchorY !== undefined ? `-anchor-v1-${style.anchorX ?? 'default'}-${style.anchorY ?? 'default'}` : ''}`;
  return [
    '[Script Info]',
    `; Generated by ClipFlow ${styleRef}`,
    'ScriptType: v4.00+',
    `PlayResX: ${CAPTION_LAYOUT.width}`,
    `PlayResY: ${CAPTION_LAYOUT.height}`,
    'ScaledBorderAndShadow: yes',
    'WrapStyle: 0',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Caption,${style.family},${style.fontSize},${CAPTION_STYLE.primaryColour},${CAPTION_STYLE.secondaryColour},${CAPTION_STYLE.outlineColour},${CAPTION_STYLE.backColour},${CAPTION_STYLE.bold},${CAPTION_STYLE.italic},${CAPTION_STYLE.underline},${CAPTION_STYLE.strikeOut},${CAPTION_STYLE.scaleX},${CAPTION_STYLE.scaleY},${CAPTION_STYLE.spacing},${CAPTION_STYLE.angle},${CAPTION_STYLE.borderStyle},${CAPTION_STYLE.outline},${CAPTION_STYLE.shadow},${CAPTION_STYLE.alignment},${CAPTION_STYLE.marginLeft},${CAPTION_STYLE.marginRight},${CAPTION_STYLE.marginVertical},${CAPTION_STYLE.encoding}`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    '',
  ].join('\n');
}
