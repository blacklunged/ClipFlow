import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CLIPYYY_NORMALIZATION_VERSION,
  ClipyyyNormalizationError,
  mergeClipyyyChunks,
  normalizeClipyyyChunk,
} from './clipyyy-normalization.js';

const coverage = { startMs: 10_000, endMs: 14_000 };

function chunk(
  words: Array<{ word: string; start: number; end: number }>,
  sentences: Array<{ text: string; start: number; end: number }> = [],
  range = coverage,
) {
  return normalizeClipyyyChunk(
    { language: 'ru', model: 'small', words, sentences, resources: { rss: 1 } },
    range,
  );
}

test('normalizes pinned clipyyy words and sentences to absolute integer milliseconds', () => {
  assert.equal(CLIPYYY_NORMALIZATION_VERSION, 'clipyyy-normalization-v1');
  assert.deepEqual(
    normalizeClipyyyChunk(
      {
        language: 'ru',
        model: 'small',
        words: [
          { word: 'Привет,', start: 0.1014, end: 0.42 },
          { word: 'мир!', start: 0.42, end: 0.88 },
        ],
        sentences: [{ text: 'Привет, мир!', start: 0.1014, end: 0.88 }],
        extra: 'accepted',
      },
      coverage,
    ),
    {
      coverage,
      words: [
        { startMs: 10_101, endMs: 10_420, text: 'Привет,' },
        { startMs: 10_420, endMs: 10_880, text: 'мир!' },
      ],
      segments: [{ startMs: 10_101, endMs: 10_880, text: 'Привет, мир!' }],
    },
  );
});

test('accepts realistic zero-duration Whisper tokens and sentences as one millisecond', () => {
  const result = chunk(
    [{ word: 'а', start: 1, end: 1 }],
    [{ text: 'А.', start: 1, end: 1 }],
  );
  assert.deepEqual(result.words, [
    { startMs: 11_000, endMs: 11_001, text: 'а' },
  ]);
  assert.deepEqual(result.segments, [
    { startMs: 11_000, endMs: 11_001, text: 'А.' },
  ]);
});

test('rejects zero-duration tokens at the exclusive coverage end', () => {
  assert.throws(
    () => chunk([{ word: 'слово', start: 4, end: 4 }]),
    (error: unknown) =>
      error instanceof ClipyyyNormalizationError && error.field === 'words.0',
  );
  assert.throws(
    () => chunk([], [{ text: 'слово', start: 4, end: 4 }]),
    (error: unknown) =>
      error instanceof ClipyyyNormalizationError &&
      error.field === 'sentences.0',
  );
});

test('rejects malformed, non-finite, unordered and out-of-coverage responses', () => {
  const cases: Array<[unknown, string]> = [
    [{ words: [], sentences: null }, 'sentences'],
    [{ language: 'en', words: [], sentences: [] }, 'language'],
    [{ model: 'large', words: [], sentences: [] }, 'model'],
    [
      { words: [{ word: 'x', start: Number.NaN, end: 1 }], sentences: [] },
      'words.0.start',
    ],
    [
      { words: [{ word: 'x', start: 2, end: 1 }], sentences: [] },
      'words.0.end',
    ],
    [
      { words: [{ word: 'x', start: 0, end: 4.001 }], sentences: [] },
      'words.0',
    ],
    [
      {
        words: [
          { word: 'x', start: 1, end: 1.2 },
          { word: 'y', start: 0.5, end: 0.8 },
        ],
        sentences: [],
      },
      'words.1.start',
    ],
    [
      { words: [{ word: ' ', start: 0, end: 0.2 }], sentences: [] },
      'words.0.text',
    ],
  ];
  for (const [value, field] of cases) {
    assert.throws(
      () =>
        normalizeClipyyyChunk(
          { language: 'ru', model: 'small', ...(value as object) },
          coverage,
        ),
      (error: unknown) =>
        error instanceof ClipyyyNormalizationError && error.field === field,
      field,
    );
  }
});

test('merges overlapping identical words and sentences without duplicate text', () => {
  const first = chunk(
    [
      { word: 'Мы', start: 0.2, end: 0.4 },
      { word: 'здесь', start: 1, end: 1.4 },
    ],
    [{ text: 'Мы здесь.', start: 0.2, end: 1.4 }],
    { startMs: 10_000, endMs: 12_000 },
  );
  const second = chunk(
    [
      { word: 'здесь', start: 0.48, end: 0.92 },
      { word: 'снова.', start: 1, end: 1.3 },
    ],
    [
      { text: 'Мы здесь.', start: 0.18, end: 0.92 },
      { text: 'Снова.', start: 1, end: 1.3 },
    ],
    { startMs: 10_500, endMs: 12_500 },
  );
  const merged = mergeClipyyyChunks([first, second], {
    startMs: 10_000,
    endMs: 12_500,
  });
  assert.deepEqual(merged.words, [
    { startMs: 10_200, endMs: 10_400, text: 'Мы' },
    { startMs: 10_980, endMs: 11_420, text: 'здесь' },
    { startMs: 11_500, endMs: 11_800, text: 'снова.' },
  ]);
  assert.deepEqual(merged.segments, [
    { startMs: 10_200, endMs: 11_400, text: 'Мы здесь.' },
    { startMs: 11_500, endMs: 11_800, text: 'Снова.' },
  ]);
  assert.deepEqual(merged.conflicts, []);
  assert.equal(merged.resultState, 'complete');
});

test('marks conflicting overlap and keeps non-overlapping canonical output', () => {
  const first = chunk(
    [{ word: 'правда', start: 0.5, end: 1 }],
    [{ text: 'Это правда.', start: 0.2, end: 1.2 }],
    { startMs: 10_000, endMs: 11_500 },
  );
  const second = chunk(
    [{ word: 'неправда', start: 0.55, end: 1.05 }],
    [{ text: 'Это неправда.', start: 0.2, end: 1.2 }],
    { startMs: 10_400, endMs: 11_700 },
  );
  const merged = mergeClipyyyChunks([first, second], {
    startMs: 10_000,
    endMs: 11_700,
  });
  assert.deepEqual(merged.words, [
    { startMs: 10_500, endMs: 11_000, text: 'правда' },
  ]);
  assert.deepEqual(merged.segments, [
    { startMs: 10_200, endMs: 11_200, text: 'Это правда.' },
  ]);
  assert.deepEqual(merged.conflicts, [{ startMs: 10_600, endMs: 11_200 }]);
  assert.equal(merged.resultState, 'partial');
});

test('slices cached chunks to requested range and reports partial or empty results', () => {
  const cached = chunk(
    [
      { word: 'начало', start: 0.5, end: 1 },
      { word: 'конец', start: 2.5, end: 3 },
    ],
    [
      { text: 'начало', start: 0.5, end: 1 },
      { text: 'конец', start: 2.5, end: 3 },
    ],
  );
  const sliced = mergeClipyyyChunks([cached], {
    startMs: 10_750,
    endMs: 11_500,
  });
  assert.deepEqual(sliced.words, [
    { startMs: 10_750, endMs: 11_000, text: 'начало' },
  ]);
  assert.deepEqual(sliced.segments, [
    { startMs: 10_750, endMs: 11_000, text: 'начало' },
  ]);
  assert.equal(sliced.resultState, 'complete');

  const partial = mergeClipyyyChunks([cached], {
    startMs: 9_000,
    endMs: 11_500,
  });
  assert.equal(partial.resultState, 'partial');
  assert.equal(
    mergeClipyyyChunks([], { startMs: 10_000, endMs: 11_000 }).resultState,
    'partial',
  );
  assert.equal(
    mergeClipyyyChunks([chunk([], [], { startMs: 10_000, endMs: 11_000 })], {
      startMs: 10_000,
      endMs: 11_000,
    }).resultState,
    'empty',
  );
});

test('keeps coincident point words from one clipyyy chunk without marking the transcript partial', () => {
  const local = chunk(
    [
      { word: 'Ну', start: 0.3, end: 0.3 },
      { word: ',', start: 0.3, end: 0.3 },
      { word: 'да', start: 0.3, end: 0.7 },
    ],
    [{ text: 'Ну, да', start: 0.3, end: 0.7 }],
  );
  const merged = mergeClipyyyChunks([local], coverage);
  assert.equal(merged.resultState, 'complete');
  assert.deepEqual(merged.conflicts, []);
  assert.deepEqual(merged.words, [
    { startMs: 10_300, endMs: 10_301, text: 'Ну,' },
    { startMs: 10_301, endMs: 10_700, text: 'да' },
  ]);
});

test('one-millisecond disagreements from independent clipyyy chunks still require review', () => {
  const left = chunk([{ word: 'да', start: 0.3, end: 0.3 }]);
  const right = chunk([{ word: 'нет', start: 0.3, end: 0.7 }]);
  const merged = mergeClipyyyChunks([left, right], coverage);
  assert.equal(merged.resultState, 'partial');
  assert.deepEqual(merged.conflicts, [{ startMs: 10_300, endMs: 10_301 }]);
});
