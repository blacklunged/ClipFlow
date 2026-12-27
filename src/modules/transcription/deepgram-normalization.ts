import {
  type DeepgramInspectionIssue,
  type DeepgramInspectionState,
  type DeepgramResponseInspection,
  type DeepgramUtterance,
  type DeepgramWord,
  inspectDeepgramResponse,
} from './deepgram-contract.js';

export const DEEPGRAM_NORMALIZATION_VERSION = 'deepgram-normalization-v1';

export interface DeepgramTimeRange {
  readonly startMs: number;
  readonly endMs: number;
}

export interface DeepgramChunkInput {
  readonly id: string;
  readonly response: unknown;
  readonly chunkOffsetMs: number;
  /** Absolute source interval covered by the submitted audio chunk. */
  readonly coverage?: DeepgramTimeRange;
}

export interface DeepgramTranscriptWord {
  readonly id: string;
  readonly word: string;
  readonly punctuated_word?: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly confidence: number;
  readonly language?: string;
  readonly speaker?: number;
  readonly speaker_confidence?: number;
}

export interface DeepgramTranscriptUtterance {
  readonly id: string;
  readonly providerId?: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly transcript: string;
  readonly confidence?: number;
  readonly channel?: number;
  readonly speaker?: number;
  readonly languages?: readonly string[];
  readonly wordIds: readonly string[];
}

export interface NormalizedDeepgramChunk {
  readonly id: string;
  readonly state: DeepgramInspectionState;
  readonly requestId: string;
  readonly transcript: string;
  readonly confidence: number | null;
  readonly chunkOffsetMs: number;
  readonly coverage: DeepgramTimeRange;
  readonly words: readonly DeepgramTranscriptWord[];
  readonly utterances: readonly DeepgramTranscriptUtterance[];
  readonly issues: readonly DeepgramInspectionIssue[];
}

export interface DeepgramTranscriptChunk {
  readonly id: string;
  readonly state: DeepgramInspectionState;
  readonly requestId: string;
  readonly chunkOffsetMs: number;
  readonly coverage: DeepgramTimeRange;
  readonly transcript: string;
  readonly confidence: number | null;
  readonly issues: readonly DeepgramInspectionIssue[];
}

export interface NormalizedDeepgramTranscript {
  readonly state: DeepgramInspectionState;
  readonly coverage: readonly DeepgramTimeRange[];
  readonly chunks: readonly DeepgramTranscriptChunk[];
  readonly words: readonly DeepgramTranscriptWord[];
  readonly utterances: readonly DeepgramTranscriptUtterance[];
  readonly issues: readonly DeepgramInspectionIssue[];
}

export type DeepgramNormalizationErrorCode =
  | 'INVALID_DEEPGRAM_CHUNK'
  | 'DUPLICATE_DEEPGRAM_CHUNK_ID'
  | 'UNORDERED_DEEPGRAM_CHUNKS'
  | 'DEEPGRAM_WORD_OUTSIDE_COVERAGE';

export class DeepgramNormalizationError extends Error {
  constructor(
    readonly code: DeepgramNormalizationErrorCode,
    readonly field?: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(code);
  }
}

export class DeepgramOverlapConflictError extends Error {
  readonly code = 'DEEPGRAM_OVERLAP_CONFLICT';

  constructor(
    readonly chunkIndex: number,
    readonly chunkId: string,
    readonly overlap: DeepgramTimeRange,
    readonly existingWords: readonly DeepgramTranscriptWord[],
    readonly incomingWords: readonly DeepgramTranscriptWord[],
  ) {
    super('DEEPGRAM_OVERLAP_CONFLICT');
  }
}

interface RawChunkInput {
  readonly id: string;
  readonly response: unknown;
  readonly chunkOffsetMs: number;
  readonly coverage?: DeepgramTimeRange;
}

interface UtteranceNode extends DeepgramTranscriptUtterance {
  readonly chunkId: string;
}

function invalid(
  field: string,
  details?: Readonly<Record<string, unknown>>,
): never {
  throw new DeepgramNormalizationError(
    'INVALID_DEEPGRAM_CHUNK',
    field,
    details,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertSafeInteger(
  value: unknown,
  field: string,
  details?: Readonly<Record<string, unknown>>,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    invalid(field, details);
  return value;
}

function validateTimeRange(value: unknown, field: string): DeepgramTimeRange {
  if (!isRecord(value)) invalid(field);
  const startMs = assertSafeInteger(value.startMs, `${field}.startMs`);
  const endMs = assertSafeInteger(value.endMs, `${field}.endMs`);
  if (endMs < startMs) invalid(field, { startMs, endMs });
  return { startMs, endMs };
}

function validateChunkInput(value: unknown, index: number): RawChunkInput {
  if (!isRecord(value)) invalid(`chunks.${index}`);
  if (typeof value.id !== 'string' || value.id.trim().length === 0)
    invalid(`chunks.${index}.id`);
  const id = value.id;
  const chunkOffsetMs = assertSafeInteger(
    value.chunkOffsetMs,
    `chunks.${index}.chunkOffsetMs`,
  );
  if (value.coverage === undefined)
    return { id, response: value.response, chunkOffsetMs };

  const coverage = validateTimeRange(
    value.coverage,
    `chunks.${index}.coverage`,
  );
  if (coverage.startMs !== chunkOffsetMs)
    invalid(`chunks.${index}.coverage.startMs`, {
      expectedMs: chunkOffsetMs,
      actualMs: coverage.startMs,
    });
  return { id, response: value.response, chunkOffsetMs, coverage };
}

function toSourceMs(seconds: number, chunkOffsetMs: number): number {
  const value = Math.round(seconds * 1000) + chunkOffsetMs;
  if (!Number.isSafeInteger(value) || value < 0) invalid('chunkOffsetMs');
  return value;
}

function ensureInsideCoverage(
  startMs: number,
  endMs: number,
  coverage: DeepgramTimeRange,
  field: string,
): void {
  if (
    startMs < coverage.startMs ||
    endMs > coverage.endMs ||
    (coverage.startMs === coverage.endMs && startMs !== endMs)
  )
    throw new DeepgramNormalizationError(
      'DEEPGRAM_WORD_OUTSIDE_COVERAGE',
      field,
      { startMs, endMs, coverage },
    );
  if (
    coverage.endMs > coverage.startMs &&
    (startMs >= coverage.endMs || endMs < coverage.startMs)
  )
    throw new DeepgramNormalizationError(
      'DEEPGRAM_WORD_OUTSIDE_COVERAGE',
      field,
      { startMs, endMs, coverage },
    );
}

function normalizedWordId(chunkId: string, index: number): string {
  return `word:${encodeURIComponent(chunkId)}:${index}`;
}

function normalizedUtteranceId(chunkId: string, index: number): string {
  return `utterance:${encodeURIComponent(chunkId)}:${index}`;
}

function normalizeWord(
  word: DeepgramWord,
  index: number,
  chunk: RawChunkInput,
  coverage: DeepgramTimeRange,
): DeepgramTranscriptWord {
  const startMs = toSourceMs(word.start, chunk.chunkOffsetMs);
  const endMs = toSourceMs(word.end, chunk.chunkOffsetMs);
  if (endMs < startMs || startMs < 0 || !Number.isSafeInteger(startMs))
    invalid('chunks.coverage', { wordIndex: index });
  ensureInsideCoverage(startMs, endMs, coverage, `words.${index}`);

  const result: {
    -readonly [K in keyof DeepgramTranscriptWord]: DeepgramTranscriptWord[K];
  } = {
    id: normalizedWordId(chunk.id, index),
    word: word.word,
    startMs,
    endMs,
    confidence: word.confidence,
  };
  if (word.punctuated_word !== undefined)
    result.punctuated_word = word.punctuated_word;
  if (word.language !== undefined) result.language = word.language;
  if (word.speaker !== undefined) result.speaker = word.speaker;
  if (word.speaker_confidence !== undefined)
    result.speaker_confidence = word.speaker_confidence;
  return result;
}

function wordReferenceKey(
  word: Pick<DeepgramWord, 'word' | 'start' | 'end'>,
  chunkOffsetMs: number,
): string {
  return JSON.stringify([
    toSourceMs(word.start, chunkOffsetMs),
    toSourceMs(word.end, chunkOffsetMs),
    word.word,
  ]);
}

function mapUtteranceWordIds(
  utterance: DeepgramUtterance,
  words: readonly DeepgramTranscriptWord[],
  wordKeys: ReadonlyMap<string, readonly string[]>,
  chunkOffsetMs: number,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const rawWord of utterance.words) {
    const key = wordReferenceKey(rawWord, chunkOffsetMs);
    const candidates = wordKeys.get(key);
    if (!candidates || candidates.length === 0) continue;
    const candidate = candidates[0];
    if (candidate !== undefined && !seen.has(candidate)) {
      seen.add(candidate);
      ids.push(candidate);
    }
  }
  if (ids.length === 0 && utterance.words.length === 0) {
    for (const word of words) {
      if (
        word.startMs >= toSourceMs(utterance.start, chunkOffsetMs) &&
        word.startMs < toSourceMs(utterance.end, chunkOffsetMs)
      )
        ids.push(word.id);
    }
  }
  return ids;
}

function normalizeUtterance(
  utterance: DeepgramUtterance,
  index: number,
  chunk: RawChunkInput,
  coverage: DeepgramTimeRange,
  words: readonly DeepgramTranscriptWord[],
  wordKeys: ReadonlyMap<string, readonly string[]>,
): DeepgramTranscriptUtterance {
  const startMs = toSourceMs(utterance.start, chunk.chunkOffsetMs);
  const endMs = toSourceMs(utterance.end, chunk.chunkOffsetMs);
  if (endMs < startMs) invalid(`utterances.${index}`, { startMs, endMs });
  ensureInsideCoverage(startMs, endMs, coverage, `utterances.${index}`);

  const result: {
    -readonly [K in keyof DeepgramTranscriptUtterance]: DeepgramTranscriptUtterance[K];
  } = {
    id: normalizedUtteranceId(chunk.id, index),
    startMs,
    endMs,
    transcript: utterance.transcript,
    confidence: utterance.confidence,
    channel: utterance.channel,
    wordIds: mapUtteranceWordIds(
      utterance,
      words,
      wordKeys,
      chunk.chunkOffsetMs,
    ),
  };
  if (utterance.id !== undefined) result.providerId = utterance.id;
  if (utterance.speaker !== undefined) result.speaker = utterance.speaker;
  if (utterance.languages !== undefined)
    result.languages = [...utterance.languages];
  return result;
}

function resolveCoverage(
  input: RawChunkInput,
  inspection: DeepgramResponseInspection,
): DeepgramTimeRange {
  if (input.coverage !== undefined) return input.coverage;
  return {
    startMs: input.chunkOffsetMs,
    endMs: toSourceMs(inspection.metadata.duration, input.chunkOffsetMs),
  };
}

export function normalizeDeepgramChunk(
  value: DeepgramChunkInput,
  index = 0,
): NormalizedDeepgramChunk {
  const input = validateChunkInput(value, index);
  const inspection = inspectDeepgramResponse(input.response);
  const coverage = resolveCoverage(input, inspection);
  const words = inspection.words.map((word, wordIndex) =>
    normalizeWord(word, wordIndex, input, coverage),
  );
  const wordKeys = new Map<string, string[]>();
  for (const word of words) {
    const key = JSON.stringify([word.startMs, word.endMs, word.word]);
    const existing = wordKeys.get(key);
    if (existing) existing.push(word.id);
    else wordKeys.set(key, [word.id]);
  }
  const utterances = inspection.utterances.map((utterance, utteranceIndex) =>
    normalizeUtterance(
      utterance,
      utteranceIndex,
      input,
      coverage,
      words,
      wordKeys,
    ),
  );
  return {
    id: input.id,
    state: inspection.state,
    requestId: inspection.metadata.request_id,
    transcript: inspection.transcript,
    confidence: inspection.confidence,
    chunkOffsetMs: input.chunkOffsetMs,
    coverage,
    words,
    utterances,
    issues: [...inspection.issues],
  };
}

function overlapOf(
  left: DeepgramTimeRange,
  right: DeepgramTimeRange,
): DeepgramTimeRange | null {
  const startMs = Math.max(left.startMs, right.startMs);
  const endMs = Math.min(left.endMs, right.endMs);
  return startMs < endMs ? { startMs, endMs } : null;
}

function wordIntersects(
  word: DeepgramTranscriptWord,
  range: DeepgramTimeRange,
): boolean {
  if (word.startMs === word.endMs)
    return word.startMs >= range.startMs && word.startMs < range.endMs;
  return word.startMs < range.endMs && word.endMs > range.startMs;
}

function wordComparisonKey(word: DeepgramTranscriptWord): string {
  return JSON.stringify([word.startMs, word.endMs, word.word]);
}

function hasPunctuationConflict(
  existing: DeepgramTranscriptWord,
  incoming: DeepgramTranscriptWord,
): boolean {
  return (
    existing.punctuated_word !== undefined &&
    incoming.punctuated_word !== undefined &&
    existing.punctuated_word !== incoming.punctuated_word
  );
}

function preserveOptionalWordFields(
  canonical: DeepgramTranscriptWord,
  duplicate: DeepgramTranscriptWord,
): DeepgramTranscriptWord {
  const punctuatedWord = canonical.punctuated_word ?? duplicate.punctuated_word;
  const language = canonical.language ?? duplicate.language;
  const speaker = canonical.speaker ?? duplicate.speaker;
  const speakerConfidence =
    canonical.speaker_confidence ?? duplicate.speaker_confidence;
  if (
    punctuatedWord === canonical.punctuated_word &&
    language === canonical.language &&
    speaker === canonical.speaker &&
    speakerConfidence === canonical.speaker_confidence
  )
    return canonical;
  return {
    ...canonical,
    ...(punctuatedWord === undefined
      ? {}
      : { punctuated_word: punctuatedWord }),
    ...(language === undefined ? {} : { language }),
    ...(speaker === undefined ? {} : { speaker }),
    ...(speakerConfidence === undefined
      ? {}
      : { speaker_confidence: speakerConfidence }),
  };
}

function reconcileOverlap(
  chunkIndex: number,
  incoming: NormalizedDeepgramChunk,
  existingWords: readonly DeepgramTranscriptWord[],
  overlap: DeepgramTimeRange,
): {
  readonly words: DeepgramTranscriptWord[];
  readonly idMap: Map<string, string>;
} {
  const existingInOverlap = existingWords.filter((word) =>
    wordIntersects(word, overlap),
  );
  const incomingInOverlap = incoming.words.filter((word) =>
    wordIntersects(word, overlap),
  );
  const existingBuckets = new Map<
    string,
    Array<{ word: DeepgramTranscriptWord; matched: boolean }>
  >();
  for (const word of existingInOverlap) {
    const key = wordComparisonKey(word);
    const bucket = existingBuckets.get(key);
    if (bucket) bucket.push({ word, matched: false });
    else existingBuckets.set(key, [{ word, matched: false }]);
  }

  const idMap = new Map<string, string>();
  const replacements = new Map<string, DeepgramTranscriptWord>();
  const unmatchedIncoming: DeepgramTranscriptWord[] = [];
  const matchedIncomingIds = new Set<string>();
  for (const word of incomingInOverlap) {
    const bucket = existingBuckets.get(wordComparisonKey(word));
    const match = bucket?.find(
      (item) => !item.matched && !hasPunctuationConflict(item.word, word),
    );
    if (!match) {
      unmatchedIncoming.push(word);
      continue;
    }
    match.matched = true;
    matchedIncomingIds.add(word.id);
    idMap.set(word.id, match.word.id);
    replacements.set(
      match.word.id,
      preserveOptionalWordFields(match.word, word),
    );
  }
  const unmatchedExisting = [...existingBuckets.values()]
    .flat()
    .filter((item) => !item.matched)
    .map((item) => item.word);

  if (unmatchedExisting.length > 0 || unmatchedIncoming.length > 0)
    throw new DeepgramOverlapConflictError(
      chunkIndex,
      incoming.id,
      overlap,
      unmatchedExisting,
      unmatchedIncoming,
    );

  const merged = existingWords.map((word) => replacements.get(word.id) ?? word);
  for (const word of incoming.words) {
    if (matchedIncomingIds.has(word.id)) continue;
    idMap.set(word.id, word.id);
    merged.push(word);
  }
  return { words: merged, idMap };
}

function mergeCoverage(
  coverage: DeepgramTimeRange[],
  incoming: DeepgramTimeRange,
): void {
  const previous = coverage[coverage.length - 1];
  if (previous && incoming.startMs <= previous.endMs) {
    coverage[coverage.length - 1] = {
      startMs: previous.startMs,
      endMs: Math.max(previous.endMs, incoming.endMs),
    };
  } else {
    coverage.push({ ...incoming });
  }
}

class UnionFind {
  private readonly parents: number[];

  constructor(size: number) {
    this.parents = Array.from({ length: size }, (_, index) => index);
  }

  find(index: number): number {
    const parent = this.parents[index];
    if (parent === undefined || parent === index) return index;
    const root = this.find(parent);
    this.parents[index] = root;
    return root;
  }

  union(left: number, right: number): void {
    const leftRoot = this.find(left);
    const rightRoot = this.find(right);
    if (leftRoot !== rightRoot) this.parents[rightRoot] = leftRoot;
  }
}

function sameStringArray(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function deriveMergedText(
  wordIds: readonly string[],
  wordsById: ReadonlyMap<
    string,
    { word: DeepgramTranscriptWord; index: number }
  >,
): string {
  return [...wordIds]
    .sort((left, right) => {
      const leftIndex = wordsById.get(left)?.index ?? Number.MAX_SAFE_INTEGER;
      const rightIndex = wordsById.get(right)?.index ?? Number.MAX_SAFE_INTEGER;
      return leftIndex - rightIndex;
    })
    .map((id) => {
      const word = wordsById.get(id)?.word;
      return word?.punctuated_word ?? word?.word ?? '';
    })
    .filter((word) => word.length > 0)
    .join(' ');
}

function mergeUtteranceGroup(
  nodes: readonly UtteranceNode[],
  wordsById: ReadonlyMap<
    string,
    { word: DeepgramTranscriptWord; index: number }
  >,
): DeepgramTranscriptUtterance {
  const first = nodes[0];
  if (!first) throw new Error('Utterance group cannot be empty');
  if (nodes.length === 1) return first;

  const sameAsFirst = nodes.every(
    (node) =>
      node.startMs === first.startMs &&
      node.endMs === first.endMs &&
      node.transcript === first.transcript &&
      node.confidence === first.confidence &&
      node.channel === first.channel &&
      node.providerId === first.providerId &&
      node.speaker === first.speaker &&
      sameStringArray(node.languages, first.languages) &&
      node.wordIds.length === first.wordIds.length &&
      node.wordIds.every((id, index) => id === first.wordIds[index]),
  );
  if (sameAsFirst) return first;

  const wordIds = [...new Set(nodes.flatMap((node) => [...node.wordIds]))].sort(
    (left, right) => {
      const leftIndex = wordsById.get(left)?.index ?? Number.MAX_SAFE_INTEGER;
      const rightIndex = wordsById.get(right)?.index ?? Number.MAX_SAFE_INTEGER;
      return leftIndex - rightIndex;
    },
  );
  const groupWords = wordIds
    .map((id) => wordsById.get(id)?.word)
    .filter((word): word is DeepgramTranscriptWord => word !== undefined);
  const confidence = nodes.every(
    (node) =>
      node.confidence !== undefined && node.confidence === first.confidence,
  )
    ? first.confidence
    : undefined;
  const channel = nodes.every((node) => node.channel === first.channel)
    ? first.channel
    : undefined;
  const sameSpeakerSource = nodes.every(
    (node) => node.chunkId === first.chunkId,
  );
  const speaker =
    sameSpeakerSource &&
    nodes.every(
      (node) => node.speaker !== undefined && node.speaker === first.speaker,
    )
      ? first.speaker
      : undefined;
  const languages = nodes.every((node) =>
    sameStringArray(node.languages, first.languages),
  )
    ? first.languages
    : undefined;
  const providerId = nodes.every(
    (node) =>
      node.providerId !== undefined && node.providerId === first.providerId,
  )
    ? first.providerId
    : undefined;
  return {
    id: first.id,
    ...(providerId === undefined ? {} : { providerId }),
    startMs:
      groupWords.length > 0
        ? Math.min(...groupWords.map((word) => word.startMs))
        : Math.min(...nodes.map((node) => node.startMs)),
    endMs:
      groupWords.length > 0
        ? Math.max(...groupWords.map((word) => word.endMs))
        : Math.max(...nodes.map((node) => node.endMs)),
    transcript:
      groupWords.length > 0
        ? deriveMergedText(wordIds, wordsById)
        : first.transcript,
    ...(confidence === undefined ? {} : { confidence }),
    ...(channel === undefined ? {} : { channel }),
    ...(speaker === undefined ? {} : { speaker }),
    ...(languages === undefined ? {} : { languages: [...languages] }),
    wordIds,
  };
}

function mergeUtterances(
  nodes: readonly UtteranceNode[],
  words: readonly DeepgramTranscriptWord[],
): DeepgramTranscriptUtterance[] {
  const wordsById = new Map(
    words.map((word, index) => [word.id, { word, index }] as const),
  );
  const unionFind = new UnionFind(nodes.length);
  const ownerByWord = new Map<string, number>();
  for (const [nodeIndex, node] of nodes.entries()) {
    for (const wordId of node.wordIds) {
      const previous = ownerByWord.get(wordId);
      if (previous === undefined) ownerByWord.set(wordId, nodeIndex);
      else unionFind.union(previous, nodeIndex);
    }
  }

  const groups = new Map<number, UtteranceNode[]>();
  for (const [nodeIndex, node] of nodes.entries()) {
    const root = unionFind.find(nodeIndex);
    const group = groups.get(root);
    if (group) group.push(node);
    else groups.set(root, [node]);
  }

  const seenEmpty = new Set<string>();
  const result: DeepgramTranscriptUtterance[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    if (!first) continue;
    if (first.wordIds.length === 0) {
      const key = JSON.stringify([
        first.startMs,
        first.endMs,
        first.transcript,
        first.confidence,
        first.channel,
        first.providerId,
        first.speaker,
        first.languages,
      ]);
      if (seenEmpty.has(key)) continue;
      seenEmpty.add(key);
    }
    result.push(mergeUtteranceGroup(group, wordsById));
  }
  return result.sort(
    (left, right) =>
      left.startMs - right.startMs ||
      left.endMs - right.endMs ||
      left.id.localeCompare(right.id),
  );
}

function mergeState(
  chunks: readonly NormalizedDeepgramChunk[],
): DeepgramInspectionState {
  if (chunks.some((chunk) => chunk.state === 'partial')) return 'partial';
  if (chunks.every((chunk) => chunk.state === 'empty')) return 'empty';
  return 'complete';
}

export function mergeDeepgramChunks(
  values: readonly DeepgramChunkInput[],
): NormalizedDeepgramTranscript {
  if (!Array.isArray(values) || values.length === 0)
    throw new DeepgramNormalizationError('INVALID_DEEPGRAM_CHUNK', 'chunks');

  const seenIds = new Set<string>();
  for (const [index, value] of values.entries()) {
    if (!isRecord(value) || typeof value.id !== 'string') continue;
    if (seenIds.has(value.id))
      throw new DeepgramNormalizationError(
        'DUPLICATE_DEEPGRAM_CHUNK_ID',
        `chunks.${index}.id`,
        { id: value.id },
      );
    seenIds.add(value.id);
  }

  const normalizedChunks = values.map((value, index) =>
    normalizeDeepgramChunk(value, index),
  );
  const summaries: DeepgramTranscriptChunk[] = [];
  const mergedCoverage: DeepgramTimeRange[] = [];
  let words: DeepgramTranscriptWord[] = [];
  let utteranceNodes: UtteranceNode[] = [];
  const issues: DeepgramInspectionIssue[] = [];

  for (const [chunkIndex, chunk] of normalizedChunks.entries()) {
    const previousCoverage = mergedCoverage[mergedCoverage.length - 1];
    if (previousCoverage && chunk.coverage.startMs < previousCoverage.startMs)
      throw new DeepgramNormalizationError(
        'UNORDERED_DEEPGRAM_CHUNKS',
        'coverage',
        { previous: previousCoverage, incoming: chunk.coverage },
      );
    const overlap = previousCoverage
      ? overlapOf(previousCoverage, chunk.coverage)
      : null;
    const reconciled = overlap
      ? reconcileOverlap(chunkIndex, chunk, words, overlap)
      : {
          words: [...words, ...chunk.words],
          idMap: new Map(chunk.words.map((word) => [word.id, word.id])),
        };
    words = reconciled.words;
    mergeCoverage(mergedCoverage, chunk.coverage);

    for (const utterance of chunk.utterances) {
      const wordIds: string[] = [];
      const seenWordIds = new Set<string>();
      for (const wordId of utterance.wordIds) {
        const mergedId = reconciled.idMap.get(wordId);
        if (mergedId === undefined || seenWordIds.has(mergedId)) continue;
        seenWordIds.add(mergedId);
        wordIds.push(mergedId);
      }
      utteranceNodes.push({
        ...utterance,
        wordIds,
        chunkId: chunk.id,
      });
    }
    for (const issue of chunk.issues)
      if (!issues.includes(issue)) issues.push(issue);
    summaries.push({
      id: chunk.id,
      state: chunk.state,
      requestId: chunk.requestId,
      chunkOffsetMs: chunk.chunkOffsetMs,
      coverage: chunk.coverage,
      transcript: chunk.transcript,
      confidence: chunk.confidence,
      issues: chunk.issues,
    });
  }

  utteranceNodes = utteranceNodes.sort(
    (left, right) =>
      left.startMs - right.startMs ||
      left.endMs - right.endMs ||
      left.id.localeCompare(right.id),
  );
  return {
    state: mergeState(normalizedChunks),
    coverage: mergedCoverage,
    chunks: summaries,
    words,
    utterances: mergeUtterances(utteranceNodes, words),
    issues,
  };
}
