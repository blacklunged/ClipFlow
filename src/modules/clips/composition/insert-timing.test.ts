import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildInsertMap,
  locateInsertOutput,
  locateInsertSource,
} from './insert-timing.js';

const scene = {
  artifactId: 'main',
  startMs: 120000,
  punchlineMs: 140000,
  endMs: 165000,
};
const insert = { artifactId: 'main', startMs: 30000, endMs: 35000, leadMs: 0 };

test('keeps each scene part and projects the punchline after the insert', () => {
  const map = buildInsertMap(scene, insert);
  assert.equal(map.outputDurationMs, 50000);
  assert.equal(map.punchlineOutputMs, 25000);
  assert.deepEqual(
    map.spans.map(({ outputStartMs, outputEndMs }) => [
      outputStartMs,
      outputEndMs,
    ]),
    [
      [0, 20000],
      [20000, 25000],
      [25000, 50000],
    ],
  );
  assert.equal(
    buildInsertMap(scene, { ...insert, leadMs: 500 }).spans[1].outputStartMs,
    19500,
  );
  assert.equal(locateInsertOutput(map, 25000)?.sourceMs, 140000);
  assert.equal(locateInsertOutput(map, 50000), undefined);
});

test('distinguishes repeated occurrences and rejects a cut at the scene start', () => {
  const map = buildInsertMap(scene, {
    ...insert,
    startMs: 145000,
    endMs: 150000,
  });
  assert.deepEqual(locateInsertSource(map, 'main', 145000), [
    { occurrence: 1, role: 'insert', outputMs: 20000 },
    { occurrence: 2, role: 'main', outputMs: 30000 },
  ]);
  assert.throws(
    () => buildInsertMap(scene, { ...insert, leadMs: 20000 }),
    /insert.leadMs/,
  );
});
