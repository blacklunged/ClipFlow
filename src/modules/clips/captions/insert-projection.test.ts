import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildInsertMap } from '../composition/insert-timing.js';
import { firstCaptionGap, projectInsertCaptions } from './insert-projection.js';

test('midroll selection keeps a clear point or advances beyond overlapping captions', () => {
  const cues = [
    { startMs: 18_000, endMs: 20_000, text: 'Вторая реплика' },
    { startMs: 12_000, endMs: 18_000, text: 'Первая реплика' },
    { startMs: 19_000, endMs: 22_000, text: 'Пересечение' },
    { startMs: 22_001, endMs: 25_000, text: 'Следующая реплика' },
  ];
  assert.equal(firstCaptionGap(cues, 11_000, 30_000), 11_000);
  assert.equal(firstCaptionGap(cues, 15_000, 30_000), 22_000);
  assert.equal(firstCaptionGap(cues, 22_000, 30_000), 22_000);
  assert.equal(firstCaptionGap(cues, 15_000, 22_000), null);
});

const map = buildInsertMap(
  {
    artifactId: 'source',
    startMs: 120_000,
    punchlineMs: 140_000,
    endMs: 165_000,
  },
  { artifactId: 'source', startMs: 30_000, endMs: 35_000, leadMs: 0 },
);

test('projects a later main cue through the insert map', () => {
  assert.deepEqual(
    projectInsertCaptions(
      [{ startMs: 145_000, endMs: 147_000, text: 'Развязка' }],
      map,
      false,
    ),
    {
      cues: [{ startMs: 30_000, endMs: 32_000, text: 'Развязка' }],
      cueWords: [undefined],
      conflicts: [],
    },
  );
});

test('honors half-open boundaries around the cut and insert', () => {
  const result = projectInsertCaptions(
    [
      { startMs: 139_000, endMs: 140_000, text: 'До разрыва' },
      { startMs: 140_000, endMs: 141_000, text: 'После разрыва' },
      { startMs: 31_000, endMs: 32_000, text: 'Вставка' },
    ],
    map,
    true,
  );
  assert.deepEqual(result.cues, [
    { startMs: 19_000, endMs: 20_000, text: 'До разрыва' },
    { startMs: 21_000, endMs: 22_000, text: 'Вставка' },
    { startMs: 25_000, endMs: 26_000, text: 'После разрыва' },
  ]);
  assert.deepEqual(result.conflicts, []);
});

test('returns an actionable conflict rather than duplicating a cue across the cut', () => {
  const result = projectInsertCaptions(
    [{ startMs: 139_000, endMs: 141_000, text: 'Фраза через стык' }],
    map,
    false,
  );
  assert.deepEqual(result.cues, []);
  assert.deepEqual(result.conflicts, [
    {
      cueIndex: 0,
      role: 'main',
      reason: 'UNTRUSTED_BOUNDARY',
      boundarySourceMs: 140_000,
      cueStartMs: 139_000,
      cueEndMs: 141_000,
      suggestedAction: 'find_pause_or_manual_edit',
    },
  ]);
});

test('joins trusted words into coherent cues when the cut falls in a gap', () => {
  const result = projectInsertCaptions(
    [{ startMs: 139_000, endMs: 141_000, text: 'Слово разрывается' }],
    map,
    false,
    [
      {
        cueIndex: 0,
        words: [
          { startMs: 139_000, endMs: 139_700, text: 'Слово' },
          { startMs: 140_100, endMs: 140_900, text: 'разрывается' },
        ],
      },
    ],
  );
  assert.deepEqual(result.cues, [
    { startMs: 19_000, endMs: 19_700, text: 'Слово' },
    { startMs: 25_100, endMs: 25_900, text: 'разрывается' },
  ]);
  assert.deepEqual(result.cueWords, [
    [{ startMs: 19_000, endMs: 19_700, text: 'Слово' }],
    [{ startMs: 25_100, endMs: 25_900, text: 'разрывается' }],
  ]);
  assert.deepEqual(result.conflicts, []);
});

test('reports a cut inside a trusted word and suggests a lead that keeps M fixed', () => {
  const result = projectInsertCaptions(
    [{ startMs: 139_000, endMs: 141_000, text: 'Токен после' }],
    map,
    false,
    [
      {
        cueIndex: 0,
        words: [
          { startMs: 139_000, endMs: 140_400, text: 'Токен' },
          { startMs: 140_500, endMs: 140_900, text: 'после' },
        ],
      },
    ],
  );
  assert.deepEqual(result.cues, [
    { startMs: 25_500, endMs: 25_900, text: 'после' },
  ]);
  assert.deepEqual(result.conflicts, [
    {
      cueIndex: 0,
      role: 'main',
      reason: 'BOUNDARY_INSIDE_WORD',
      boundarySourceMs: 140_000,
      cueStartMs: 139_000,
      cueEndMs: 141_000,
      suggestedAction: 'use_lead',
      affectedWord: { startMs: 139_000, endMs: 140_400, text: 'Токен' },
      suggestedLeadMs: 1_000,
    },
  ]);
});

test('does not use trusted timings whose joined tokens differ from the cue', () => {
  const result = projectInsertCaptions(
    [{ startMs: 139_000, endMs: 141_000, text: 'Original caption' }],
    map,
    false,
    [
      {
        cueIndex: 0,
        words: [
          { startMs: 139_000, endMs: 139_500, text: 'Different' },
          { startMs: 140_500, endMs: 141_000, text: 'text' },
        ],
      },
    ],
  );
  assert.deepEqual(result.cues, []);
  assert.equal(result.conflicts[0]?.reason, 'UNTRUSTED_BOUNDARY');
});

test('does not project captions on an insert backed by a different artifact', () => {
  const externalInsert = buildInsertMap(
    {
      artifactId: 'source',
      startMs: 120_000,
      punchlineMs: 140_000,
      endMs: 165_000,
    },
    { artifactId: 'ad', startMs: 1_000, endMs: 6_000, leadMs: 0 },
  );
  assert.deepEqual(
    projectInsertCaptions(
      [{ startMs: 2_000, endMs: 3_000, text: 'Не титр источника' }],
      externalInsert,
      true,
    ).cues,
    [],
  );
});

test('does not show a whole cue on a partial insert overlap without trusted words', () => {
  const result = projectInsertCaptions(
    [{ startMs: 29_000, endMs: 31_000, text: 'Граница вставки' }],
    map,
    true,
  );
  assert.deepEqual(result.cues, []);
  assert.deepEqual(result.conflicts, [
    {
      cueIndex: 0,
      role: 'insert',
      reason: 'UNTRUSTED_BOUNDARY',
      boundarySourceMs: 30_000,
      cueStartMs: 29_000,
      cueEndMs: 31_000,
      suggestedAction: 'find_pause_or_manual_edit',
    },
  ]);
});

test('retimes cue and word boundaries while keeping insert captions at source speed', () => {
  const cues = [
    { startMs: 139_000, endMs: 140_000, text: 'Перед' },
    { startMs: 140_000, endMs: 141_000, text: 'После' },
    { startMs: 31_000, endMs: 32_000, text: 'Вставка' },
  ];
  const result = projectInsertCaptions(
    cues,
    map,
    true,
    cues.map((cue, cueIndex) => ({ cueIndex, words: [cue] })),
    { speed: 1.05, clipKnownWords: true },
  );
  assert.deepEqual(result.cues, [
    { startMs: 18_095, endMs: 19_048, text: 'Перед' },
    { startMs: 20_048, endMs: 21_048, text: 'Вставка' },
    { startMs: 24_048, endMs: 25_000, text: 'После' },
  ]);
  assert.deepEqual(
    result.cueWords,
    result.cues.map((cue) => [cue]),
  );
  assert.deepEqual(result.conflicts, []);
});
