import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DeepgramContractError } from './deepgram-contract.js';
import {
  type DeepgramChunkInput,
  DeepgramNormalizationError,
  DeepgramOverlapConflictError,
  mergeDeepgramChunks,
  normalizeDeepgramChunk,
} from './deepgram-normalization.js';

interface FixtureWord {
  word: string;
  start: number;
  end: number;
  confidence: number;
  punctuated_word?: string;
  language?: string;
  speaker?: number;
  speaker_confidence?: number;
}

function asObject(value: unknown): Record<string, unknown> {
  assert.ok(
    value !== null && typeof value === 'object' && !Array.isArray(value),
  );
  return value as Record<string, unknown>;
}

function loadFixture(): Record<string, unknown> {
  return asObject(
    JSON.parse(
      readFileSync(
        'docs/contracts/examples/asr-deepgram-response.json',
        'utf8',
      ),
    ),
  );
}

function primaryAlternative(
  response: Record<string, unknown>,
): Record<string, unknown> {
  const results = asObject(response.results);
  assert.ok(Array.isArray(results.channels));
  const channel = asObject(results.channels[0]);
  assert.ok(Array.isArray(channel.alternatives));
  return asObject(channel.alternatives[0]);
}

function responseWithWords(
  words: readonly FixtureWord[],
  durationSeconds: number,
): Record<string, unknown> {
  const response = loadFixture();
  const alternative = primaryAlternative(response);
  const transcript = words
    .map((word) => word.punctuated_word ?? word.word)
    .join(' ');
  alternative.transcript = transcript;
  alternative.words = structuredClone(words);

  const metadata = asObject(response.metadata);
  metadata.duration = durationSeconds;
  const results = asObject(response.results);
  results.utterances =
    words.length === 0
      ? []
      : [
          {
            start: Math.min(...words.map((word) => word.start)),
            end: Math.max(...words.map((word) => word.end)),
            confidence: 0.95,
            channel: 0,
            transcript,
            words: structuredClone(words),
            id: 'utterance-source',
          },
        ];
  return response;
}

test('normalization rounds seconds exactly and adds the chunk offset once', () => {
  const response = responseWithWords(
    [
      {
        word: 'добрый',
        start: 0.1004,
        end: 0.1016,
        confidence: 0.971,
        punctuated_word: 'Добрый',
        language: 'ru',
        speaker: 3,
        speaker_confidence: 0.9,
      },
      {
        word: 'тест',
        start: 0.3814,
        end: 0.3816,
        confidence: 0.962,
        punctuated_word: 'тест.',
      },
    ],
    0.5,
  );
  const chunkOffsetMs = 120_000;
  const normalized = normalizeDeepgramChunk({
    id: 'part-1',
    response,
    chunkOffsetMs,
    coverage: { startMs: chunkOffsetMs, endMs: 121_000 },
  });

  assert.equal(normalized.state, 'complete');
  assert.deepEqual(normalized.coverage, {
    startMs: 120_000,
    endMs: 121_000,
  });
  assert.deepEqual(normalized.words[0], {
    id: 'word:part-1:0',
    word: 'добрый',
    punctuated_word: 'Добрый',
    startMs: 120_100,
    endMs: 120_102,
    confidence: 0.971,
    language: 'ru',
    speaker: 3,
    speaker_confidence: 0.9,
  });
  assert.deepEqual(normalized.words[1], {
    id: 'word:part-1:1',
    word: 'тест',
    punctuated_word: 'тест.',
    startMs: 120_381,
    endMs: 120_382,
    confidence: 0.962,
  });
  assert.equal('speaker' in normalized.words[1], false);
  assert.equal('language' in normalized.words[1], false);
});

test('two overlapping chunks produce one deduplicated word sequence', () => {
  const first = responseWithWords(
    [
      {
        word: 'добрый',
        start: 0,
        end: 0.2,
        confidence: 0.9,
        punctuated_word: 'Добрый',
      },
      {
        word: 'день',
        start: 0.45,
        end: 0.5,
        confidence: 0.91,
        punctuated_word: 'день',
      },
      {
        word: 'это',
        start: 0.5,
        end: 0.7,
        confidence: 0.92,
        punctuated_word: 'Это',
      },
      {
        word: 'тест',
        start: 0.7,
        end: 0.9,
        confidence: 0.93,
        punctuated_word: 'тест.',
      },
    ],
    1,
  );
  const second = responseWithWords(
    [
      {
        word: 'день',
        start: 0.05,
        end: 0.1,
        confidence: 0.81,
        punctuated_word: 'день',
        language: 'ru',
        speaker: 4,
      },
      {
        word: 'это',
        start: 0.1,
        end: 0.3,
        confidence: 0.82,
        punctuated_word: 'Это',
      },
      {
        word: 'тест',
        start: 0.3,
        end: 0.5,
        confidence: 0.83,
        punctuated_word: 'тест.',
      },
      {
        word: 'новый',
        start: 0.8,
        end: 1,
        confidence: 0.84,
        punctuated_word: 'Новый',
      },
    ],
    1,
  );
  const merged = mergeDeepgramChunks([
    { id: 'part-a', response: first, chunkOffsetMs: 10_000 },
    { id: 'part-b', response: second, chunkOffsetMs: 10_400 },
  ]);

  assert.equal(merged.state, 'complete');
  assert.deepEqual(merged.coverage, [{ startMs: 10_000, endMs: 11_400 }]);
  assert.deepEqual(
    merged.words.map((word) => word.word),
    ['добрый', 'день', 'это', 'тест', 'новый'],
  );
  assert.equal(new Set(merged.words.map((word) => word.id)).size, 5);
  assert.equal(merged.words[1]?.language, 'ru');
  assert.equal(merged.words[1]?.speaker, 4);
  assert.equal('language' in (merged.words[4] ?? {}), false);
  assert.deepEqual(
    merged.chunks.map((chunk) => chunk.coverage),
    [
      { startMs: 10_000, endMs: 11_000 },
      { startMs: 10_400, endMs: 11_400 },
    ],
  );
  assert.equal(merged.utterances.length, 1);
  assert.deepEqual(
    merged.utterances[0]?.wordIds,
    merged.words.map((word) => word.id),
  );
  assert.equal('words' in (merged.utterances[0] ?? {}), false);
});

test('valid empty response is distinct from malformed responses', () => {
  const empty = mergeDeepgramChunks([
    {
      id: 'empty-part',
      response: responseWithWords([], 1.42),
      chunkOffsetMs: 5_000,
    },
  ]);

  assert.equal(empty.state, 'empty');
  assert.deepEqual(empty.words, []);
  assert.deepEqual(empty.utterances, []);
  assert.deepEqual(empty.coverage, [{ startMs: 5_000, endMs: 6_420 }]);
  assert.equal(empty.chunks[0]?.state, 'empty');

  for (const response of ['{"metadata":', undefined]) {
    assert.throws(
      () => mergeDeepgramChunks([{ id: 'broken', response, chunkOffsetMs: 0 }]),
      (error: unknown) =>
        error instanceof DeepgramContractError &&
        error.code === 'INVALID_DEEPGRAM_RESPONSE',
    );
  }
});

test('overlapping text conflict returns structured details', () => {
  const first = responseWithWords(
    [
      {
        word: 'день',
        start: 0.3,
        end: 0.5,
        confidence: 0.9,
        punctuated_word: 'день',
      },
    ],
    1,
  );
  const second = responseWithWords(
    [
      {
        word: 'ночь',
        start: 0.1,
        end: 0.3,
        confidence: 0.9,
        punctuated_word: 'ночь',
      },
    ],
    1,
  );

  assert.throws(
    () =>
      mergeDeepgramChunks([
        { id: 'left', response: first, chunkOffsetMs: 1_000 },
        { id: 'right', response: second, chunkOffsetMs: 1_200 },
      ]),
    (error: unknown) => {
      assert.ok(error instanceof DeepgramOverlapConflictError);
      assert.equal(error.code, 'DEEPGRAM_OVERLAP_CONFLICT');
      assert.equal(error.chunkIndex, 1);
      assert.equal(error.chunkId, 'right');
      assert.deepEqual(error.overlap, { startMs: 1_200, endMs: 2_000 });
      assert.deepEqual(
        error.existingWords.map((word) => word.word),
        ['день'],
      );
      assert.deepEqual(
        error.incomingWords.map((word) => word.word),
        ['ночь'],
      );
      return true;
    },
  );
});

test('partial responses stay explicitly partial without rebuilding words from utterances', () => {
  const missingUtterances = loadFixture();
  delete asObject(missingUtterances.results).utterances;
  const fromMissingUtterances = mergeDeepgramChunks([
    { id: 'partial-utterances', response: missingUtterances, chunkOffsetMs: 0 },
  ]);
  assert.equal(fromMissingUtterances.state, 'partial');
  assert.deepEqual(fromMissingUtterances.issues, ['MISSING_UTTERANCES']);
  assert.equal(fromMissingUtterances.words.length, 4);
  assert.deepEqual(fromMissingUtterances.utterances, []);

  const missingWords = loadFixture();
  primaryAlternative(missingWords).words = [];
  const fromMissingWords = mergeDeepgramChunks([
    { id: 'partial-words', response: missingWords, chunkOffsetMs: 0 },
  ]);
  assert.equal(fromMissingWords.state, 'partial');
  assert.deepEqual(fromMissingWords.issues, ['MISSING_WORDS']);
  assert.deepEqual(fromMissingWords.words, []);
});

test('chunk ids remain stable and duplicate ids are rejected', () => {
  const input: DeepgramChunkInput = {
    id: 'stable-part',
    response: loadFixture(),
    chunkOffsetMs: 0,
  };
  const first = normalizeDeepgramChunk(input);
  const second = normalizeDeepgramChunk(input);
  assert.deepEqual(first, second);
  assert.deepEqual(
    first.words.map((word) => word.id),
    [
      'word:stable-part:0',
      'word:stable-part:1',
      'word:stable-part:2',
      'word:stable-part:3',
    ],
  );
  assert.equal(
    first.utterances[0]?.providerId,
    '00000000-0000-4000-8000-000000000003',
  );

  assert.throws(
    () => mergeDeepgramChunks([input, input]),
    (error: unknown) =>
      error instanceof DeepgramNormalizationError &&
      error.code === 'DUPLICATE_DEEPGRAM_CHUNK_ID',
  );
});

test('ordered coverage is enforced', () => {
  const response = loadFixture();
  assert.throws(
    () =>
      mergeDeepgramChunks([
        { id: 'later', response, chunkOffsetMs: 2_000 },
        { id: 'earlier', response, chunkOffsetMs: 1_000 },
      ]),
    (error: unknown) =>
      error instanceof DeepgramNormalizationError &&
      error.code === 'UNORDERED_DEEPGRAM_CHUNKS',
  );
});
