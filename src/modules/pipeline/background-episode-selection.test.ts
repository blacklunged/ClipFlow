import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getRecipe, recipePromptFingerprint } from '../recipes/recipes.js';
import {
  BackgroundEpisodeSelectionService,
  EpisodeSelectionError,
  type EpisodeSelectionInputs,
} from './background-episode-selection.js';

const baseRequest = {
  sourceArtifactId: 'source-artifact',
  transcriptId: 'transcript-1',
  revision: 1,
  genre: 'series',
  count: 2,
  minSeconds: 15,
  maxSeconds: 45,
};

test('workspace recipe is persisted as additive Stage A request provenance', async () => {
  const captured: unknown[] = [];
  const selection = new BackgroundEpisodeSelectionService(
    {
      async create(input) {
        captured.push(input);
        return {
          run: { id: 'selection-run', status: 'queued', statusUrl: '/status' },
          stepId: 'selection-step',
        } as never;
      },
    },
    {
      async load() {
        return {} as never;
      },
    } as unknown as EpisodeSelectionInputs,
  );

  await selection.enqueue(
    'work-1',
    'actor-1',
    {
      ...baseRequest,
      recipeId: 'reality-highlights-v1',
      recipePromptFingerprint: recipePromptFingerprint(
        getRecipe('reality-highlights-v1'),
      ),
    },
    'selection-workspace-1',
  );

  const run = captured[0] as {
    requestPayload: Record<string, unknown>;
    requestFingerprint: string;
  };
  assert.deepEqual(run.requestPayload, {
    kind: 'episode-selection-v1',
    ...baseRequest,
    recipeId: 'reality-highlights-v1',
    recipePromptFingerprint: recipePromptFingerprint(
      getRecipe('reality-highlights-v1'),
    ),
  });
  const legacy = captured.length;
  await selection.enqueue(
    'work-1',
    'actor-1',
    baseRequest,
    'selection-legacy-1',
  );
  const legacyRun = captured[legacy] as {
    requestPayload: Record<string, unknown>;
    requestFingerprint: string;
  };
  assert.equal(Object.hasOwn(legacyRun.requestPayload, 'recipeId'), false);
  assert.notEqual(run.requestFingerprint, legacyRun.requestFingerprint);
  const updated = captured.length;
  await selection.enqueue(
    'work-1',
    'actor-1',
    {
      ...baseRequest,
      selectionOptions: {
        model: 'deepseek',
        criteria: '  Ищи неожиданные ответы.  ',
      },
    },
    'selection-custom-1',
  );
  const customRun = captured[updated] as typeof legacyRun;
  assert.deepEqual(customRun.requestPayload.selectionOptions, {
    model: 'deepseek',
    criteria: 'Ищи неожиданные ответы.',
  });
  assert.notEqual(customRun.requestFingerprint, legacyRun.requestFingerprint);
  assert.notEqual(
    getRecipe('reality-highlights-v1').prompt,
    getRecipe('series-story-scene-v1').prompt,
  );
});

test('episode selection rejects an unknown registry recipe', async () => {
  const selection = new BackgroundEpisodeSelectionService(
    {
      async create() {
        throw new Error('unexpected pipeline enqueue');
      },
    },
    {
      async load() {
        return {} as never;
      },
    } as unknown as EpisodeSelectionInputs,
  );

  await assert.rejects(
    selection.enqueue(
      'work-1',
      'actor-1',
      {
        ...baseRequest,
        recipeId: 'untrusted-recipe',
        recipePromptFingerprint: 'f'.repeat(64),
      },
      'selection-invalid-recipe',
    ),
    (error: unknown) =>
      error instanceof EpisodeSelectionError &&
      error.code === 'INVALID_EPISODE_SELECTION',
  );
});

test('episode selection rejects unknown models and oversize criteria', async () => {
  const selection = new BackgroundEpisodeSelectionService(
    {
      async create() {
        throw new Error('unexpected pipeline enqueue');
      },
    },
    {} as EpisodeSelectionInputs,
  );
  for (const selectionOptions of [
    { model: 'unknown' },
    { criteria: 'a'.repeat(2001) },
  ]) {
    await assert.rejects(
      selection.enqueue(
        'work-1',
        'actor-1',
        { ...baseRequest, selectionOptions },
        'selection-invalid-options',
      ),
      (error: unknown) =>
        error instanceof EpisodeSelectionError &&
        error.code === 'INVALID_EPISODE_SELECTION_OPTIONS',
    );
  }
});
