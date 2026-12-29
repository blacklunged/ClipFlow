import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildSelectionCacheKey,
  lookupSelectionCache,
  type SelectionCacheIdentity,
} from './index.js';

const hash = 'a'.repeat(64);

function identity(
  overrides: Partial<SelectionCacheIdentity> = {},
): SelectionCacheIdentity {
  return {
    sourceArtifactId: 'artifact-1',
    sourceSha256: hash,
    trackIndex: 0,
    streamIndex: 1,
    language: 'ru',
    provider: 'openrouter',
    model: 'moonshotai/kimi-k3.1-pro',
    engineRevision: 'fb45e2b0efc300e8f5a090618dc4f4a3c61016e2',
    recipeId: 'standup-highlights-v1',
    presetVersion: 1,
    promptFingerprint: 'b'.repeat(64),
    range: { startMs: 0, endMs: 60_000 },
    ...overrides,
  };
}

test('buildSelectionCacheKey is stable and hex', () => {
  const key = buildSelectionCacheKey(identity());
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(key, buildSelectionCacheKey(identity()));
});

test('a change in range, model or recipe changes the cache key', () => {
  const base = buildSelectionCacheKey(identity());
  assert.notEqual(
    base,
    buildSelectionCacheKey(identity({ range: { startMs: 0, endMs: 30_000 } })),
  );
  assert.notEqual(
    base,
    buildSelectionCacheKey(identity({ model: 'minimax/minimax-m4' })),
  );
  assert.notEqual(
    base,
    buildSelectionCacheKey(identity({ recipeId: 'reality-highlights-v1' })),
  );
});

test('lookup reports a hit only for an identical identity', () => {
  const key = buildSelectionCacheKey(identity());
  const records = [
    {
      id: 'run-1',
      cacheKey: key,
      resultState: 'complete' as const,
      candidateCount: 2,
      costUsd: 0.0031,
    },
  ];
  const hit = lookupSelectionCache({ identity: identity(), records });
  assert.equal(hit.hit, true);
  assert.equal(hit.record?.id, 'run-1');
  const miss = lookupSelectionCache({
    identity: identity({ range: { startMs: 0, endMs: 10_000 } }),
    records,
  });
  assert.equal(miss.hit, false);
  assert.equal(miss.record, null);
});

test('invalid identities and records are rejected', () => {
  assert.throws(
    () => buildSelectionCacheKey(identity({ sourceSha256: 'not-hex' })),
    /RECIPE_INVALID_INPUT/,
  );
  assert.throws(
    () => buildSelectionCacheKey(identity({ recipeId: 'unknown-v1' })),
    /RECIPE_INVALID_INPUT/,
  );
  assert.throws(
    () =>
      lookupSelectionCache({
        identity: identity(),
        records: [
          {
            id: 'x',
            cacheKey: 'y',
            resultState: 'complete' as const,
            candidateCount: 1,
            costUsd: -1,
          },
        ],
      }),
    /RECIPE_INVALID_INPUT/,
  );
});
