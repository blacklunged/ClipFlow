import type {
  RecipeCandidate,
  RecipeCandidateProvenance,
} from './candidate.js';
import type { RecipeId } from './recipes.js';

// Synthetic selection responses for the three recipes. They exercise each pause
// policy and the error paths without any provider, network or paid call.
export interface RecipeCandidateFixture {
  readonly recipeId: RecipeId;
  readonly sourceDurationMs: number;
  readonly response: unknown;
}

function provenance(
  recipeId: RecipeId,
  presetId: RecipeCandidateProvenance['presetId'],
): RecipeCandidateProvenance {
  return {
    provider: 'openrouter',
    model: 'moonshotai/kimi-k3.1-pro',
    prompt: `recipe:${recipeId}:v1`,
    selectionRunId: `run-${recipeId}`,
    presetId,
    presetVersion: 1,
    engineRevision: 'fb45e2b0efc300e8f5a090618dc4f4a3c61016e2',
  };
}

const standup: RecipeCandidateFixture = {
  recipeId: 'standup-highlights-v1',
  sourceDurationMs: 60_000,
  response: {
    id: 'cand-standup-1',
    rank: 1,
    recipeId: 'standup-highlights-v1',
    startMs: 12_000,
    endMs: 30_000,
    hookStartMs: 12_000,
    punchlineStartMs: 22_000,
    lastSentenceEndMs: 27_000,
    context: 'Comic builds up a doctor joke.',
    reason: 'Setup, punchline and immediate audience reaction are complete.',
    confidence: 0.82,
    sentences: [
      { startMs: 12_000, endMs: 16_000, text: 'Приходит мужик к врачу.' },
      { startMs: 17_500, endMs: 20_000, text: 'Доктор, у меня проблема' },
      { startMs: 22_000, endMs: 27_000, text: 'И тут зал просто взорвался!' },
    ],
    provenance: provenance('standup-highlights-v1', 'standup-highlights-v1'),
  },
};

const reality: RecipeCandidateFixture = {
  recipeId: 'reality-highlights-v1',
  sourceDurationMs: 40_000,
  response: {
    id: 'cand-reality-1',
    rank: 1,
    recipeId: 'reality-highlights-v1',
    startMs: 0,
    endMs: 20_000,
    hookStartMs: 0,
    punchlineStartMs: 12_000,
    lastSentenceEndMs: 18_000,
    context: 'Participant reacts and walks out.',
    reason: 'Setup, reaction and a short dramatic beat are kept.',
    confidence: 0.74,
    sentences: [
      {
        startMs: 0,
        endMs: 5_000,
        text: 'Сегодня мы разбираем очень странную ситуацию.',
      },
      { startMs: 12_000, endMs: 18_000, text: 'И тут он просто встал и ушёл.' },
    ],
    provenance: provenance('reality-highlights-v1', 'reality-highlights-v1'),
  },
};

const series: RecipeCandidateFixture = {
  recipeId: 'series-story-scene-v1',
  sourceDurationMs: 40_000,
  response: {
    id: 'cand-series-1',
    rank: 1,
    recipeId: 'series-story-scene-v1',
    startMs: 0,
    endMs: 15_000,
    hookStartMs: 0,
    punchlineStartMs: 9_000,
    lastSentenceEndMs: 15_000,
    context: 'Two characters resolve an argument.',
    reason: 'A coherent scene with a revealing closing line.',
    confidence: 0.68,
    sentences: [
      { startMs: 0, endMs: 4_000, text: 'Ты серьёзно так думаешь?' },
      {
        startMs: 9_000,
        endMs: 15_000,
        text: 'Нет. Я просто ждал, когда ты это скажешь.',
      },
    ],
    provenance: provenance('series-story-scene-v1', 'series-story-scene-v1'),
  },
};

export const recipeCandidateFixtures: readonly RecipeCandidateFixture[] = [
  standup,
  reality,
  series,
];

// An intentionally invalid response: the hook starts after the punchline.
export const invalidHookFixture: RecipeCandidateFixture = {
  recipeId: 'standup-highlights-v1',
  sourceDurationMs: 60_000,
  response: {
    ...(standup.response as Record<string, unknown>),
    id: 'cand-invalid-hook',
    hookStartMs: 25_000,
  },
};

// An intentionally invalid response: the range exceeds the source duration.
export const outOfRangeFixture: RecipeCandidateFixture = {
  recipeId: 'series-story-scene-v1',
  sourceDurationMs: 40_000,
  response: {
    ...(series.response as Record<string, unknown>),
    id: 'cand-out-of-range',
    endMs: 90_000,
    lastSentenceEndMs: 90_000,
  },
};

// A reality response with a long intra-replica gap and no proven boundary.
export const unprovenBreakFixture: RecipeCandidateFixture = {
  recipeId: 'reality-highlights-v1',
  sourceDurationMs: 40_000,
  response: {
    id: 'cand-unproven-break',
    rank: 1,
    recipeId: 'reality-highlights-v1',
    startMs: 0,
    endMs: 20_000,
    hookStartMs: 0,
    punchlineStartMs: 12_000,
    lastSentenceEndMs: 18_000,
    context: 'Mid-replica gap without a boundary.',
    reason: 'A pause with no sentence terminator.',
    confidence: 0.5,
    sentences: [
      { startMs: 0, endMs: 5_000, text: 'И вот я стою и думаю' },
      { startMs: 12_000, endMs: 18_000, text: 'что делать дальше' },
    ],
    provenance: provenance('reality-highlights-v1', 'reality-highlights-v1'),
  },
};

export type { RecipeCandidate };
