import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  audioMixRequiresRender,
  CatalogValidationError,
  validateAudioMixSpec,
} from './index.js';

const sha = 'a'.repeat(64);

function baseMix() {
  return {
    source: {
      gainDb: 0,
      normalize: false,
      levelChanges: [],
      muteIntervals: [],
      fades: [],
    },
    music: null,
  };
}

test('a vanilla source mix requires no render', () => {
  const spec = validateAudioMixSpec(baseMix(), { outputDurationMs: 30_000 });
  assert.equal(audioMixRequiresRender(spec), false);
});

test('music or a source-track edit forces the render path', () => {
  const withMusic = validateAudioMixSpec(
    {
      ...baseMix(),
      music: {
        artifactId: 'music-1',
        sha256: sha,
        offsetMs: 0,
        loop: true,
        gainDb: -6,
        ducking: null,
      },
    },
    { outputDurationMs: 30_000 },
  );
  assert.equal(audioMixRequiresRender(withMusic), true);
  const withGain = validateAudioMixSpec(
    { ...baseMix(), source: { ...baseMix().source, gainDb: -3 } },
    { outputDurationMs: 30_000 },
  );
  assert.equal(audioMixRequiresRender(withGain), true);
});

test('overlapping level changes are rejected', () => {
  assert.throws(
    () =>
      validateAudioMixSpec(
        {
          ...baseMix(),
          source: {
            ...baseMix().source,
            levelChanges: [
              { startMs: 0, endMs: 5000, gainDb: -3 },
              { startMs: 4000, endMs: 8000, gainDb: -6 },
            ],
          },
        },
        { outputDurationMs: 30_000 },
      ),
    CatalogValidationError,
  );
});

test('a mute interval overlapping a level change is an incompatible type', () => {
  assert.throws(
    () =>
      validateAudioMixSpec(
        {
          ...baseMix(),
          source: {
            ...baseMix().source,
            levelChanges: [{ startMs: 0, endMs: 5000, gainDb: -3 }],
            muteIntervals: [{ startMs: 4000, endMs: 6000 }],
          },
        },
        { outputDurationMs: 30_000 },
      ),
    CatalogValidationError,
  );
});

test('gain, interval bounds and music offset are range-checked', () => {
  assert.throws(
    () =>
      validateAudioMixSpec({
        ...baseMix(),
        source: { ...baseMix().source, gainDb: 40 },
      }),
    CatalogValidationError,
  );
  assert.throws(
    () =>
      validateAudioMixSpec(
        {
          ...baseMix(),
          source: {
            ...baseMix().source,
            fades: [{ startMs: 0, endMs: 40_000, direction: 'in' }],
          },
        },
        { outputDurationMs: 30_000 },
      ),
    CatalogValidationError,
  );
  assert.throws(
    () =>
      validateAudioMixSpec({
        ...baseMix(),
        music: {
          artifactId: 'music-1',
          sha256: sha,
          offsetMs: -1,
          loop: false,
          gainDb: 0,
          ducking: null,
        },
      }),
    CatalogValidationError,
  );
});

test('fade direction must be in or out', () => {
  assert.throws(
    () =>
      validateAudioMixSpec({
        ...baseMix(),
        source: {
          ...baseMix().source,
          fades: [{ startMs: 0, endMs: 500, direction: 'sideways' }],
        },
      }),
    CatalogValidationError,
  );
});

test('ducking requires a valid ratio and reduction range', () => {
  assert.throws(
    () =>
      validateAudioMixSpec({
        ...baseMix(),
        music: {
          artifactId: 'music-1',
          sha256: sha,
          offsetMs: 0,
          loop: false,
          gainDb: 0,
          ducking: {
            thresholdDb: -20,
            ratio: 0.5,
            attackMs: 20,
            releaseMs: 200,
            reductionDb: 12,
          },
        },
      }),
    CatalogValidationError,
  );
  const ok = validateAudioMixSpec({
    ...baseMix(),
    music: {
      artifactId: 'music-1',
      sha256: sha,
      offsetMs: 1000,
      loop: true,
      gainDb: -6,
      ducking: {
        thresholdDb: -20,
        ratio: 8,
        attackMs: 20,
        releaseMs: 200,
        reductionDb: 12,
      },
    },
  });
  assert.equal(ok.music?.ducking?.ratio, 8);
});
