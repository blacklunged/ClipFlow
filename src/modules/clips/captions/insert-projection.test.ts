import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildInsertMap } from '../composition/insert-timing.js';
import { projectInsertCaptions } from './insert-projection.js';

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
      reason: 'CUE_STRADDLES_CUT',
      boundarySourceMs: 140_000,
      cueStartMs: 139_000,
      cueEndMs: 141_000,
    },
  ]);
});

test('splits a straddling cue only using its trusted word timings', () => {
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
  assert.deepEqual(result.conflicts, [
    {
      cueIndex: 0,
      role: 'main',
      reason: 'CUE_STRADDLES_CUT',
      boundarySourceMs: 140_000,
      cueStartMs: 139_000,
      cueEndMs: 141_000,
    },
  ]);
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
      reason: 'CUE_STRADDLES_INSERT_BOUNDARY',
      boundarySourceMs: 30_000,
      cueStartMs: 29_000,
      cueEndMs: 31_000,
    },
  ]);
});
