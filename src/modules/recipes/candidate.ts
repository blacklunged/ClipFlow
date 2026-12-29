import { fingerprintOf } from '../catalog/canonical.js';
import type { ProcessingPresetId } from '../catalog/index.js';
import { RecipeValidationError } from './errors.js';
import {
  classifyPauses,
  type ClassifiedPause,
  type SpeechSegment,
} from './pause-policy.js';
import { getRecipe, isRecipeId, type RecipeId } from './recipes.js';

// Provenance is saved before the paid call so a cached or reused result can be
// explained without reading the provider response again.
export interface RecipeCandidateProvenance {
  readonly provider: string;
  readonly model: string;
  readonly prompt: string;
  readonly selectionRunId: string;
  readonly presetId: ProcessingPresetId;
  readonly presetVersion: number;
  readonly engineRevision: string;
}

export interface RecipeCandidate {
  readonly id: string;
  readonly rank: number;
  readonly recipeId: RecipeId;
  readonly startMs: number;
  readonly endMs: number;
  readonly hookStartMs: number;
  readonly punchlineStartMs: number;
  readonly lastSentenceEndMs: number;
  readonly context: string;
  readonly reason: string;
  readonly confidence: number;
  readonly sentences: readonly SpeechSegment[];
  readonly pauses: readonly ClassifiedPause[];
  readonly provenance: RecipeCandidateProvenance;
}

function fail(field: string): never {
  throw new RecipeValidationError(field);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) fail(field);
  return value.trim();
}

function integerInRange(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isSafeInteger(value)) fail(field);
  const resolved = value as number;
  if (resolved < minimum || resolved > maximum) fail(field);
  return resolved;
}

function validateSentences(
  value: unknown,
  startMs: number,
  endMs: number,
): SpeechSegment[] {
  if (!Array.isArray(value) || value.length === 0) fail('sentences');
  const sentences: SpeechSegment[] = [];
  let previousEnd = startMs;
  for (const [index, item] of value.entries()) {
    const field = `sentences.${index}`;
    if (!isPlainObject(item)) fail(field);
    const segStart = integerInRange(
      item.startMs,
      `${field}.startMs`,
      startMs,
      endMs,
    );
    const segEnd = integerInRange(item.endMs, `${field}.endMs`, startMs, endMs);
    if (segEnd <= segStart || segStart < previousEnd) fail(field);
    sentences.push({
      startMs: segStart,
      endMs: segEnd,
      text: nonEmptyString(item.text, `${field}.text`),
    });
    previousEnd = segEnd;
  }
  return sentences;
}

function validateProvenance(
  value: unknown,
  presetId: ProcessingPresetId,
  presetVersion: number,
): RecipeCandidateProvenance {
  if (!isPlainObject(value)) fail('provenance');
  const resolvedPresetId = nonEmptyString(
    value.presetId,
    'provenance.presetId',
  );
  if (resolvedPresetId !== presetId) fail('provenance.presetId');
  if (value.presetVersion !== presetVersion) fail('provenance.presetVersion');
  return {
    provider: nonEmptyString(value.provider, 'provenance.provider'),
    model: nonEmptyString(value.model, 'provenance.model'),
    prompt: nonEmptyString(value.prompt, 'provenance.prompt'),
    selectionRunId: nonEmptyString(
      value.selectionRunId,
      'provenance.selectionRunId',
    ),
    presetId,
    presetVersion,
    engineRevision: nonEmptyString(
      value.engineRevision,
      'provenance.engineRevision',
    ),
  };
}

// Validate an untrusted selection response and derive the pause classes from
// the transcript using the recipe policy, so pause decisions are reproducible
// and never depend on provider formatting.
export function validateRecipeCandidate(
  value: unknown,
  sourceDurationMs: number,
): RecipeCandidate {
  if (!Number.isSafeInteger(sourceDurationMs) || sourceDurationMs <= 0)
    fail('sourceDurationMs');
  if (!isPlainObject(value)) fail('candidate');
  if (!isRecipeId(value.recipeId)) fail('recipeId');
  const definition = getRecipe(value.recipeId);
  const startMs = integerInRange(value.startMs, 'startMs', 0, sourceDurationMs);
  const endMs = integerInRange(value.endMs, 'endMs', 0, sourceDurationMs);
  if (endMs <= startMs) fail('endMs');
  const hookStartMs = integerInRange(
    value.hookStartMs,
    'hookStartMs',
    startMs,
    endMs,
  );
  const punchlineStartMs = integerInRange(
    value.punchlineStartMs,
    'punchlineStartMs',
    startMs,
    endMs,
  );
  const lastSentenceEndMs = integerInRange(
    value.lastSentenceEndMs,
    'lastSentenceEndMs',
    startMs,
    endMs,
  );
  if (
    !(hookStartMs < punchlineStartMs && punchlineStartMs <= lastSentenceEndMs)
  )
    fail('punchlineStartMs');
  if (!Number.isFinite(value.confidence)) fail('confidence');
  const confidence = value.confidence as number;
  if (confidence < 0 || confidence > 1) fail('confidence');
  const sentences = validateSentences(value.sentences, startMs, endMs);
  if (sentences[sentences.length - 1]?.endMs !== lastSentenceEndMs)
    fail('lastSentenceEndMs');
  const pauses = classifyPauses(sentences, definition.thresholds);
  return Object.freeze({
    id: nonEmptyString(value.id, 'id'),
    rank: integerInRange(value.rank, 'rank', 1, 10_000),
    recipeId: value.recipeId,
    startMs,
    endMs,
    hookStartMs,
    punchlineStartMs,
    lastSentenceEndMs,
    context: nonEmptyString(value.context, 'context'),
    reason: nonEmptyString(value.reason, 'reason'),
    confidence,
    sentences: Object.freeze(sentences),
    pauses: Object.freeze(pauses),
    provenance: Object.freeze(
      validateProvenance(
        value.provenance,
        definition.presetId,
        definition.presetVersion,
      ),
    ),
  });
}

// A stable fingerprint over the editorial content and provenance. It excludes
// the transient id so re-selection of the same range dedupes cleanly.
export function recipeCandidateFingerprint(candidate: RecipeCandidate): string {
  return fingerprintOf(
    {
      kind: 'recipe-candidate',
      recipeId: candidate.recipeId,
      startMs: candidate.startMs,
      endMs: candidate.endMs,
      hookStartMs: candidate.hookStartMs,
      punchlineStartMs: candidate.punchlineStartMs,
      lastSentenceEndMs: candidate.lastSentenceEndMs,
      sentences: candidate.sentences,
      confidence: candidate.confidence,
      provenance: candidate.provenance,
    },
    'recipeCandidate',
  );
}
