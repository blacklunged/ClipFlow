import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyPausePolicy,
  classifyPauses,
  hasProvenBoundary,
  type PausePolicyThresholds,
  type SpeechSegment,
  UnprovenBreakError,
} from './index.js';

const thresholds: PausePolicyThresholds = {
  comedicMaxMs: 3_000,
  serviceMinMs: 6_000,
  replicaBreakMaxMs: 4_000,
};

function segments(): SpeechSegment[] {
  return [
    { startMs: 0, endMs: 2_000, text: 'Первая реплика.' },
    { startMs: 3_000, endMs: 5_000, text: 'Вторая реплика без точки' },
    { startMs: 13_000, endMs: 15_000, text: 'Третья реплика.' },
  ];
}

test('hasProvenBoundary detects sentence terminators only', () => {
  assert.equal(hasProvenBoundary('Привет!'), true);
  assert.equal(hasProvenBoundary('Привет.'), true);
  assert.equal(hasProvenBoundary('Привет'), false);
  assert.equal(hasProvenBoundary('   '), false);
});

test('classifyPauses separates comedic, replica-break and service gaps', () => {
  const pauses = classifyPauses(segments(), thresholds);
  assert.equal(pauses.length, 2);
  assert.deepEqual(
    pauses.map((pause) => pause.kind),
    ['replica-break', 'service'],
  );
  assert.deepEqual(
    pauses.map((pause) => pause.durationMs),
    [1_000, 8_000],
  );
  assert.equal(pauses[0]?.provenBoundary, true);
  assert.equal(pauses[1]?.provenBoundary, false);
});

test('a short intra-replica gap is treated as comedic timing', () => {
  const pauses = classifyPauses(
    [
      { startMs: 0, endMs: 2_000, text: 'И вот я думаю' },
      { startMs: 4_000, endMs: 6_000, text: 'что делать' },
    ],
    thresholds,
  );
  assert.equal(pauses.length, 1);
  assert.equal(pauses[0]?.kind, 'comedic');
  assert.equal(pauses[0]?.provenBoundary, false);
});

test('per-kind ceilings promote long gaps to service pauses', () => {
  const proven = classifyPauses(
    [
      { startMs: 0, endMs: 1_000, text: 'Конец первой.' },
      { startMs: 6_000, endMs: 8_000, text: 'Вторая' },
    ],
    thresholds,
  );
  assert.equal(proven[0]?.kind, 'service');
  assert.equal(proven[0]?.reason, 'long-boundary-gap');
  assert.equal(proven[0]?.provenBoundary, true);

  const unproven = classifyPauses(
    [
      { startMs: 0, endMs: 1_000, text: 'Раз два три' },
      { startMs: 6_000, endMs: 8_000, text: 'четыре' },
    ],
    thresholds,
  );
  assert.equal(unproven[0]?.kind, 'service');
  assert.equal(unproven[0]?.reason, 'long-intra-replica-gap');
  assert.equal(unproven[0]?.provenBoundary, false);
});

test('stand-up preserves comedic timing including long service gaps', () => {
  const pauses = classifyPauses(segments(), thresholds);
  const result = applyPausePolicy('preserve-comedic', pauses);
  assert.equal(result.trimmed.length, 0);
  assert.equal(result.preserved.length, 2);
});

test('reality trims proven service pauses but keeps short beats', () => {
  const pauses = [
    {
      startMs: 0,
      endMs: 5_000,
      durationMs: 5_000,
      kind: 'replica-break' as const,
      provenBoundary: true,
      reason: 'sentence-boundary',
    },
    {
      startMs: 5_000,
      endMs: 13_000,
      durationMs: 8_000,
      kind: 'service' as const,
      provenBoundary: true,
      reason: 'long-service-gap',
    },
  ];
  const result = applyPausePolicy('trim-service-pauses', pauses);
  assert.equal(result.trimmed.length, 1);
  assert.equal(result.trimmed[0]?.durationMs, 8_000);
  assert.equal(result.preserved.length, 1);
});

test('reality rejects an unproven intra-replica long break', () => {
  const pauses = classifyPauses(
    [
      { startMs: 0, endMs: 5_000, text: 'И вот я стою и думаю' },
      { startMs: 13_000, endMs: 18_000, text: 'что делать дальше' },
    ],
    thresholds,
  );
  assert.equal(pauses[0]?.kind, 'service');
  assert.throws(
    () => applyPausePolicy('trim-service-pauses', pauses),
    UnprovenBreakError,
  );
});

test('series preserves natural pacing', () => {
  const pauses = classifyPauses(segments(), thresholds);
  const result = applyPausePolicy('preserve-natural', pauses);
  assert.equal(result.trimmed.length, 0);
  assert.equal(result.preserved.length, 2);
});

test('classification rejects malformed thresholds and segments', () => {
  assert.throws(
    () =>
      classifyPauses(segments(), {
        comedicMaxMs: 5_000,
        serviceMinMs: 1_000,
        replicaBreakMaxMs: 4_000,
      }),
    /RECIPE_INVALID_INPUT/,
  );
  assert.throws(() => classifyPauses([], thresholds), /RECIPE_INVALID_INPUT/);
  assert.throws(
    () =>
      classifyPauses([{ startMs: 5_000, endMs: 1_000, text: 'x' }], thresholds),
    /RECIPE_INVALID_INPUT/,
  );
});
