import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveBannerInterval } from './banner-timing.js';
import { EditSpecValidationError } from './edit-spec.js';

const scene = { startMs: 120_000, endMs: 165_000, punchlineMs: 140_000 };

test('resolves all banner timing modes to half-open scene-relative intervals', () => {
  assert.deepEqual(resolveBannerInterval({ mode: 'all' }, scene), {
    startMs: 0,
    endMs: 45_000,
  });
  assert.deepEqual(
    resolveBannerInterval(
      { mode: 'interval', startMs: 5_000, endMs: 12_000 },
      scene,
    ),
    { startMs: 5_000, endMs: 12_000 },
  );
  assert.deepEqual(
    resolveBannerInterval(
      { mode: 'beforePunchline', durationMs: 3_000 },
      scene,
    ),
    { startMs: 17_000, endMs: 20_000 },
  );
});

test('keeps a before-punchline interval exactly at the scene start when it fits', () => {
  assert.deepEqual(
    resolveBannerInterval(
      {
        mode: 'beforePunchline',
        durationMs: 20_000,
      },
      { startMs: 120_000, endMs: 165_000, punchlineMs: 140_000 },
    ),
    { startMs: 0, endMs: 20_000 },
  );
});

test('rejects impossible or invalid timing with the corresponding field', () => {
  const expectField = (run: () => unknown, field: string) =>
    assert.throws(
      run,
      (error: unknown) =>
        error instanceof EditSpecValidationError && error.field === field,
    );

  expectField(
    () =>
      resolveBannerInterval(
        { mode: 'interval', startMs: 0, endMs: 45_001 },
        scene,
      ),
    'timing.endMs',
  );
  expectField(
    () =>
      resolveBannerInterval(
        { mode: 'beforePunchline', durationMs: 20_001 },
        scene,
      ),
    'timing.durationMs',
  );
  expectField(
    () =>
      resolveBannerInterval(
        { mode: 'interval', startMs: 1.5, endMs: 2 },
        scene,
      ),
    'timing.startMs',
  );
  expectField(
    () =>
      resolveBannerInterval({ mode: 'beforePunchline', durationMs: 0 }, scene),
    'timing.durationMs',
  );
  expectField(
    () =>
      resolveBannerInterval(
        { mode: 'beforePunchline', durationMs: 3_000 },
        { startMs: 120_000, endMs: 165_000, punchlineMs: 165_001 },
      ),
    'scene.punchlineMs',
  );
  expectField(
    () => resolveBannerInterval({ mode: 'all' }, { startMs: 10, endMs: 10 }),
    'scene.endMs',
  );
  expectField(
    () =>
      resolveBannerInterval(
        { mode: 'all' },
        {
          startMs: Number.MAX_SAFE_INTEGER,
          endMs: Number.MAX_SAFE_INTEGER + 1,
        },
      ),
    'scene.endMs',
  );
});
