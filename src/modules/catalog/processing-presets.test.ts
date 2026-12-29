import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createProcessingPresetSnapshot,
  getProcessingPreset,
  isProcessingPresetId,
  listProcessingPresets,
  PROCESSING_PRESET_REGISTRY,
  UnknownProcessingPresetError,
} from './index.js';

test('registry exposes the four initial recipes at version 1', () => {
  const ids = PROCESSING_PRESET_REGISTRY.map(
    (preset) => preset.presetId,
  ).sort();
  assert.deepEqual(ids, [
    'funny-direct-v1',
    'reality-highlights-v1',
    'series-story-scene-v1',
    'standup-highlights-v1',
  ]);
  assert.ok(PROCESSING_PRESET_REGISTRY.every((preset) => preset.version === 1));
});

test('isProcessingPresetId guards known ids only', () => {
  assert.equal(isProcessingPresetId('funny-direct-v1'), true);
  assert.equal(isProcessingPresetId('unknown-v1'), false);
  assert.equal(isProcessingPresetId(42), false);
});

test('getProcessingPreset resolves a version and rejects unknown ones', () => {
  const preset = getProcessingPreset('standup-highlights-v1', 1);
  assert.equal(preset.pausePolicy, 'preserve-comedic');
  assert.throws(
    () => getProcessingPreset('standup-highlights-v1', 99),
    UnknownProcessingPresetError,
  );
  const error = (() => {
    try {
      getProcessingPreset('nope-v1', 1);
      return null;
    } catch (caught) {
      return caught as UnknownProcessingPresetError;
    }
  })();
  assert.equal(error?.code, 'CATALOG_UNKNOWN_PRESET');
});

test('funny-direct is the only direct pass-through recipe', () => {
  const direct = listProcessingPresets('funny-direct-v1');
  assert.equal(direct.length, 1);
  assert.equal(direct[0]?.supportsDirectPassThrough, true);
  const others = PROCESSING_PRESET_REGISTRY.filter(
    (preset) => preset.presetId !== 'funny-direct-v1',
  );
  assert.ok(
    others.every((preset) => preset.supportsDirectPassThrough === false),
  );
});

test('snapshot carries id, version, mode and a stable fingerprint', () => {
  const snapshot = createProcessingPresetSnapshot('series-story-scene-v1', 1);
  assert.equal(snapshot.presetId, 'series-story-scene-v1');
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.mode, 'story-scene');
  assert.match(snapshot.fingerprint, /^[a-f0-9]{64}$/);
  const again = createProcessingPresetSnapshot('series-story-scene-v1', 1);
  assert.equal(snapshot.fingerprint, again.fingerprint);
  assert.ok(Object.isFrozen(snapshot));
});
