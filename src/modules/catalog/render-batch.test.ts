import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildRenderBatch,
  CatalogValidationError,
  createRenderPresetSnapshot,
  parseRenderPreset,
  renderBatchRuns,
} from './index.js';

function presetSnapshot() {
  return createRenderPresetSnapshot(
    parseRenderPreset({
      id: 'reality-default',
      version: 1,
      processingPresetId: 'reality-highlights-v1',
      processingPresetVersion: 1,
      renderProfile: 'vertical-1080-v1',
      layers: [],
      captions: { enabled: true, styleId: 'caption-a' },
      audioMix: null,
    }),
  );
}

const shaA = 'a'.repeat(64);
const shaB = 'b'.repeat(64);
const shaC = 'c'.repeat(64);

test('a batch of three inputs produces three independent runs', () => {
  const batch = buildRenderBatch('batch-1', presetSnapshot(), [
    { artifactId: 'src-1', sha256: shaA, role: 'source' },
    { artifactId: 'src-2', sha256: shaB, role: 'source' },
    { artifactId: 'src-3', sha256: shaC, role: 'source' },
  ]);
  assert.equal(batch.items.length, 3);
  const runs = renderBatchRuns(batch);
  assert.equal(runs.length, 3);
  assert.equal(new Set(runs.map((run) => run.requestKey)).size, 3);
  for (const run of runs)
    assert.equal(run.presetFingerprint, batch.presetFingerprint);
});

test('fingerprint is independent of listing order', () => {
  const inputs = [
    { artifactId: 'src-1', sha256: shaA, role: 'source' as const },
    { artifactId: 'src-2', sha256: shaB, role: 'source' as const },
  ];
  const forward = buildRenderBatch('batch-1', presetSnapshot(), inputs);
  const reverse = buildRenderBatch(
    'batch-1',
    presetSnapshot(),
    [...inputs].reverse(),
  );
  assert.equal(forward.fingerprint, reverse.fingerprint);
  assert.deepEqual(
    forward.items.map((item) => item.requestKey),
    reverse.items.map((item) => item.requestKey),
  );
});

test('duplicate artifact role pairs are rejected', () => {
  assert.throws(
    () =>
      buildRenderBatch('batch-1', presetSnapshot(), [
        { artifactId: 'src-1', sha256: shaA, role: 'source' },
        { artifactId: 'src-1', sha256: shaA, role: 'source' },
      ]),
    CatalogValidationError,
  );
});

test('an empty input list is rejected', () => {
  assert.throws(
    () => buildRenderBatch('batch-1', presetSnapshot(), []),
    CatalogValidationError,
  );
});

test('the same logical batch yields the same fingerprint on rebuild', () => {
  const inputs = [
    { artifactId: 'src-1', sha256: shaA, role: 'banner' as const },
  ];
  const first = buildRenderBatch('batch-1', presetSnapshot(), inputs);
  const second = buildRenderBatch('batch-1', presetSnapshot(), inputs);
  assert.equal(first.fingerprint, second.fingerprint);
  assert.equal(first.items[0]?.requestKey, second.items[0]?.requestKey);
});
