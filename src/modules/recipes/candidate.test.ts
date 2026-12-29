import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  invalidHookFixture,
  outOfRangeFixture,
  recipeCandidateFixtures,
  recipeCandidateFingerprint,
  validateRecipeCandidate,
} from './index.js';

test('validates each recipe fixture and derives pause classes', () => {
  for (const fixture of recipeCandidateFixtures) {
    const candidate = validateRecipeCandidate(
      fixture.response,
      fixture.sourceDurationMs,
    );
    assert.equal(candidate.recipeId, fixture.recipeId);
    assert.ok(candidate.sentences.length > 0);
    assert.ok(candidate.pauses.length >= 1);
    assert.ok(Object.isFrozen(candidate));
    assert.equal(candidate.provenance.model, 'moonshotai/kimi-k3.1-pro');
    assert.equal(candidate.provenance.presetId, fixture.recipeId);
  }
});

test('stand-up fixture keeps a comedic pause as non-trimmable', () => {
  const fixture = recipeCandidateFixtures.find(
    (item) => item.recipeId === 'standup-highlights-v1',
  );
  assert.ok(fixture);
  const candidate = validateRecipeCandidate(
    fixture.response,
    fixture.sourceDurationMs,
  );
  assert.deepEqual(
    candidate.pauses.map((pause) => pause.kind),
    ['replica-break', 'comedic'],
  );
});

test('rejects a candidate whose hook starts after the punchline', () => {
  assert.throws(
    () =>
      validateRecipeCandidate(
        invalidHookFixture.response,
        invalidHookFixture.sourceDurationMs,
      ),
    /RECIPE_INVALID_INPUT/,
  );
});

test('rejects a candidate range beyond the source duration', () => {
  assert.throws(
    () =>
      validateRecipeCandidate(
        outOfRangeFixture.response,
        outOfRangeFixture.sourceDurationMs,
      ),
    /RECIPE_INVALID_INPUT/,
  );
});

test('rejects a provenance preset that does not match the recipe', () => {
  const fixture = recipeCandidateFixtures[0];
  assert.ok(fixture);
  const response = fixture.response as Record<string, unknown>;
  const provenance = response.provenance as Record<string, unknown>;
  assert.throws(
    () =>
      validateRecipeCandidate(
        {
          ...response,
          provenance: { ...provenance, presetId: 'reality-highlights-v1' },
        },
        fixture.sourceDurationMs,
      ),
    /RECIPE_INVALID_INPUT/,
  );
});

test('fingerprint is stable and ignores the transient id', () => {
  const fixture = recipeCandidateFixtures[0];
  assert.ok(fixture);
  const first = validateRecipeCandidate(
    fixture.response,
    fixture.sourceDurationMs,
  );
  const response = fixture.response as Record<string, unknown>;
  const renamed = validateRecipeCandidate(
    { ...response, id: 'different-editorial-id' },
    fixture.sourceDurationMs,
  );
  assert.match(recipeCandidateFingerprint(first), /^[a-f0-9]{64}$/);
  assert.equal(
    recipeCandidateFingerprint(first),
    recipeCandidateFingerprint(first),
  );
  assert.equal(
    recipeCandidateFingerprint(first),
    recipeCandidateFingerprint(renamed),
  );
});
