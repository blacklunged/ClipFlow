import assert from 'node:assert/strict';
import test from 'node:test';

import { parseInsertSettings, resolveInsertTiming } from './insert-settings.js';

const scene = { artifactId: 'main', startMs: 120000, endMs: 165000 };
const settings = parseInsertSettings({
  artifactId: 'main',
  startMs: 30000,
  endMs: 35000,
  punchlineMs: 140000,
  leadMs: 500,
  audio: 'silence',
  captions: 'off',
});

test('accepts other ranges within the file and warns only for repeated content', () => {
  const media = { durationMs: 180000, hasAudio: false };
  const result = resolveInsertTiming(settings, scene, media);
  assert.equal(result.repeatsScene, false);
  assert.equal(result.map.spans[1].outputStartMs, 19500);
  assert.equal(
    resolveInsertTiming(
      { ...settings, startMs: 119000, endMs: 121000 },
      scene,
      media,
    ).repeatsScene,
    true,
  );
  assert.equal(
    resolveInsertTiming(
      { ...settings, startMs: 115000, endMs: 120000 },
      scene,
      media,
    ).repeatsScene,
    false,
  );
  assert.throws(
    () => resolveInsertTiming({ ...settings, endMs: 180001 }, scene, media),
    { field: 'insertion.endMs' },
  );
  assert.throws(
    () => resolveInsertTiming({ ...settings, audio: 'source' }, scene, media),
    { code: 'INSERT_AUDIO_MISSING' },
  );
  assert.throws(() => parseInsertSettings({ ...settings, audio: undefined }), {
    field: 'insertion.audio',
  });
});
