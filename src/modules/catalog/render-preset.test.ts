import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CatalogValidationError,
  collectRenderPresetMaterials,
  createRenderPresetSnapshot,
  parseRenderPreset,
  PASS_THROUGH_RENDER_PROFILE,
  renderPresetForcesRender,
  renderPresetFingerprint,
  UnknownProcessingPresetError,
  validateRenderPresetMaterials,
} from './index.js';

const bgSha = 'b'.repeat(64);
const musicSha = 'c'.repeat(64);

function validPreset(overrides: Record<string, unknown> = {}) {
  return {
    id: 'standup-default',
    version: 1,
    processingPresetId: 'standup-highlights-v1',
    processingPresetVersion: 1,
    renderProfile: 'vertical-1080-v1',
    layers: [
      {
        role: 'background',
        artifactId: 'bg-1',
        sha256: bgSha,
        startMs: null,
        endMs: null,
      },
    ],
    captions: { enabled: true, styleId: 'caption-a' },
    audioMix: {
      source: {
        gainDb: 0,
        normalize: false,
        levelChanges: [],
        muteIntervals: [],
        fades: [],
      },
      music: {
        artifactId: 'music-1',
        sha256: musicSha,
        offsetMs: 0,
        loop: true,
        gainDb: -6,
        ducking: null,
      },
    },
    ...overrides,
  };
}

test('parseRenderPreset validates and freezes a preset', () => {
  const preset = parseRenderPreset(validPreset());
  assert.equal(preset.processingPresetId, 'standup-highlights-v1');
  assert.equal(preset.layers.length, 1);
  assert.equal(preset.captions.styleId, 'caption-a');
  assert.ok(Object.isFrozen(preset));
  assert.ok(Object.isFrozen(preset.layers));
});

test('unknown top-level keys are rejected', () => {
  assert.throws(
    () => parseRenderPreset(validPreset({ extra: true })),
    CatalogValidationError,
  );
});

test('duplicate layer roles are rejected', () => {
  assert.throws(
    () =>
      parseRenderPreset(
        validPreset({
          layers: [
            {
              role: 'banner',
              artifactId: 'a',
              sha256: bgSha,
              startMs: null,
              endMs: null,
            },
            {
              role: 'banner',
              artifactId: 'b',
              sha256: bgSha,
              startMs: null,
              endMs: null,
            },
          ],
        }),
      ),
    CatalogValidationError,
  );
});

test('unknown processing preset version is rejected before a run', () => {
  assert.throws(
    () => parseRenderPreset(validPreset({ processingPresetVersion: 7 })),
    UnknownProcessingPresetError,
  );
});

test('materials are checked by artifact id and checksum', () => {
  const preset = parseRenderPreset(validPreset());
  assert.equal(collectRenderPresetMaterials(preset).length, 2);
  validateRenderPresetMaterials(preset, [
    { artifactId: 'bg-1', sha256: bgSha },
    { artifactId: 'music-1', sha256: musicSha },
  ]);
  assert.throws(
    () =>
      validateRenderPresetMaterials(preset, [
        { artifactId: 'bg-1', sha256: bgSha },
      ]),
    CatalogValidationError,
  );
  assert.throws(
    () =>
      validateRenderPresetMaterials(preset, [
        { artifactId: 'bg-1', sha256: 'd'.repeat(64) },
        { artifactId: 'music-1', sha256: musicSha },
      ]),
    CatalogValidationError,
  );
});

test('fingerprint is stable for equal presets', () => {
  const a = parseRenderPreset(validPreset());
  const b = parseRenderPreset(validPreset());
  assert.equal(renderPresetFingerprint(a), renderPresetFingerprint(b));
  assert.equal(
    createRenderPresetSnapshot(a).fingerprint,
    renderPresetFingerprint(b),
  );
});

test('direct pass-through requires the pass-through profile and no styling', () => {
  const direct = parseRenderPreset({
    id: 'funny-default',
    version: 1,
    processingPresetId: 'funny-direct-v1',
    processingPresetVersion: 1,
    renderProfile: PASS_THROUGH_RENDER_PROFILE,
    layers: [],
    captions: { enabled: false, styleId: null },
    audioMix: null,
  });
  assert.equal(renderPresetForcesRender(direct), false);
  const withCaptions = parseRenderPreset({
    ...{
      id: 'funny-default',
      version: 1,
      processingPresetId: 'funny-direct-v1',
      processingPresetVersion: 1,
      renderProfile: PASS_THROUGH_RENDER_PROFILE,
      layers: [],
      audioMix: null,
    },
    captions: { enabled: true, styleId: null },
  });
  assert.equal(renderPresetForcesRender(withCaptions), true);
});
