import { createHash } from 'node:crypto';
import type { ProcessingPresetId } from '../catalog/index.js';
import { UnknownRecipeError } from './errors.js';
import type { PausePolicy, PausePolicyThresholds } from './pause-policy.js';

// The three AI recipes of the B04 package. A recipe fixes the prompt and the
// pause policy; it never draws a frame or calls a provider on its own.
export type RecipeId =
  'standup-highlights-v1' | 'reality-highlights-v1' | 'series-story-scene-v1';

export interface RecipeResponseSchema {
  readonly type: 'object';
  readonly fields: readonly string[];
}

export interface RecipeDefinition {
  readonly recipeId: RecipeId;
  readonly presetId: ProcessingPresetId;
  readonly presetVersion: number;
  readonly pausePolicy: PausePolicy;
  readonly thresholds: PausePolicyThresholds;
  readonly prompt: string;
  readonly responseSchema: RecipeResponseSchema;
}

// Provisional thresholds. B04 fixtures calibrate the exact durations; the
// contract and validation do not depend on these numbers.
const DEFINITIONS: readonly RecipeDefinition[] = [
  {
    recipeId: 'standup-highlights-v1',
    presetId: 'standup-highlights-v1',
    presetVersion: 1,
    pausePolicy: 'preserve-comedic',
    thresholds: {
      comedicMaxMs: 3_000,
      serviceMinMs: 12_000,
      replicaBreakMaxMs: 4_000,
    },
    prompt: [
      'Select complete stand-up bits from the Russian transcript.',
      'Keep enough setup to understand the punchline, the payoff, and the immediate audience reaction.',
      'Preserve internal comedic pauses; the timing is part of the joke.',
      'Skip announcements, repeated bits and fragments that end before the reaction.',
    ].join(' '),
    responseSchema: {
      type: 'object',
      fields: [
        'id',
        'rank',
        'startMs',
        'endMs',
        'hookStartMs',
        'punchlineStartMs',
        'lastSentenceEndMs',
        'context',
        'reason',
        'confidence',
      ],
    },
  },
  {
    recipeId: 'reality-highlights-v1',
    presetId: 'reality-highlights-v1',
    presetVersion: 1,
    pausePolicy: 'trim-service-pauses',
    thresholds: {
      comedicMaxMs: 2_000,
      serviceMinMs: 4_000,
      replicaBreakMaxMs: 5_000,
    },
    prompt: [
      'Select self-contained moments from a reality show or talk format in Russian.',
      'Keep the setup, the reaction, and a short dramatic beat.',
      'Long service pauses and announcements may be trimmed; never cut in the middle of a replica without a proven boundary.',
      'Do not mix unrelated scenes into one highlight.',
    ].join(' '),
    responseSchema: {
      type: 'object',
      fields: [
        'id',
        'rank',
        'startMs',
        'endMs',
        'hookStartMs',
        'punchlineStartMs',
        'lastSentenceEndMs',
        'context',
        'reason',
        'confidence',
      ],
    },
  },
  {
    recipeId: 'series-story-scene-v1',
    presetId: 'series-story-scene-v1',
    presetVersion: 1,
    pausePolicy: 'preserve-natural',
    thresholds: {
      comedicMaxMs: 5_000,
      serviceMinMs: 15_000,
      replicaBreakMaxMs: 6_000,
    },
    prompt: [
      'Select a coherent scene from a Russian scripted series.',
      'Keep the setup, the conflict or revealing exchange, and its immediate payoff.',
      'Preserve natural pauses and pacing; do not remove long pauses automatically.',
      'Avoid credits, recaps, repeated scenes, and fragments that need context from the episode.',
    ].join(' '),
    responseSchema: {
      type: 'object',
      fields: [
        'id',
        'rank',
        'startMs',
        'endMs',
        'hookStartMs',
        'punchlineStartMs',
        'lastSentenceEndMs',
        'context',
        'reason',
        'confidence',
      ],
    },
  },
];

export const RECIPE_REGISTRY: readonly RecipeDefinition[] = DEFINITIONS;

export function isRecipeId(value: unknown): value is RecipeId {
  return (
    typeof value === 'string' &&
    RECIPE_REGISTRY.some((recipe) => recipe.recipeId === value)
  );
}

export function listRecipes(): readonly RecipeDefinition[] {
  return RECIPE_REGISTRY;
}

export function getRecipe(recipeId: unknown): RecipeDefinition {
  if (typeof recipeId !== 'string' || recipeId.trim().length === 0)
    throw new UnknownRecipeError(String(recipeId));
  const recipe = RECIPE_REGISTRY.find((item) => item.recipeId === recipeId);
  if (!recipe) throw new UnknownRecipeError(recipeId);
  return recipe;
}

export function recipePromptFingerprint(recipe: RecipeDefinition): string {
  return createHash('sha256')
    .update(JSON.stringify(recipe.prompt))
    .digest('hex');
}
