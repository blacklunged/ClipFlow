import { createHash } from 'node:crypto';
import { RecipeValidationError } from './errors.js';
import { isRecipeId } from './recipes.js';

export const SELECTION_CACHE_KEY_VERSION = 'selection-cache-key-v1';

export interface SelectionRange {
  readonly startMs: number;
  readonly endMs: number;
}

// Identity of a single selection call. Everything that can change the returned
// candidates is part of the key, so a repeat reuses the cache instead of paying
// the provider again.
export interface SelectionCacheIdentity {
  readonly sourceArtifactId: string;
  readonly sourceSha256: string;
  readonly trackIndex: number;
  readonly streamIndex: number;
  readonly language: string;
  readonly provider: string;
  readonly model: string;
  readonly engineRevision: string;
  readonly recipeId: string;
  readonly presetVersion: number;
  readonly promptFingerprint: string;
  readonly range: SelectionRange;
}

export type SelectionResultState = 'complete' | 'partial' | 'empty';

export interface SelectionCacheRecord {
  readonly id: string;
  readonly cacheKey: string;
  readonly resultState: SelectionResultState;
  readonly candidateCount: number;
  readonly costUsd: number | null;
}

export interface SelectionCacheLookupInput {
  readonly identity: SelectionCacheIdentity;
  readonly records: readonly SelectionCacheRecord[];
}

export interface SelectionCacheLookupResult {
  readonly cacheKey: string;
  readonly hit: boolean;
  readonly record: SelectionCacheRecord | null;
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
  return value;
}

function sha256(value: unknown, field: string): string {
  const resolved = nonEmptyString(value, field);
  if (!/^[a-f0-9]{64}$/.test(resolved)) fail(field);
  return resolved;
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) fail(field);
  return value as number;
}

function validateIdentity(value: unknown): SelectionCacheIdentity {
  if (!isPlainObject(value)) fail('identity');
  if (!isRecipeId(value.recipeId)) fail('recipeId');
  const range = value.range;
  if (!isPlainObject(range)) fail('range');
  const startMs = nonNegativeInteger(range.startMs, 'range.startMs');
  const endMs = nonNegativeInteger(range.endMs, 'range.endMs');
  if (endMs <= startMs) fail('range.endMs');
  return {
    sourceArtifactId: nonEmptyString(
      value.sourceArtifactId,
      'sourceArtifactId',
    ),
    sourceSha256: sha256(value.sourceSha256, 'sourceSha256'),
    trackIndex: nonNegativeInteger(value.trackIndex, 'trackIndex'),
    streamIndex: nonNegativeInteger(value.streamIndex, 'streamIndex'),
    language: nonEmptyString(value.language, 'language'),
    provider: nonEmptyString(value.provider, 'provider'),
    model: nonEmptyString(value.model, 'model'),
    engineRevision: nonEmptyString(value.engineRevision, 'engineRevision'),
    recipeId: value.recipeId,
    presetVersion: nonNegativeInteger(value.presetVersion, 'presetVersion'),
    promptFingerprint: sha256(value.promptFingerprint, 'promptFingerprint'),
    range: { startMs, endMs },
  };
}

export function buildSelectionCacheKey(
  identity: SelectionCacheIdentity,
): string {
  const resolved = validateIdentity(identity);
  return createHash('sha256')
    .update(
      JSON.stringify({
        cacheKeyVersion: SELECTION_CACHE_KEY_VERSION,
        source: {
          artifactId: resolved.sourceArtifactId,
          sha256: resolved.sourceSha256,
        },
        track: {
          trackIndex: resolved.trackIndex,
          streamIndex: resolved.streamIndex,
        },
        language: resolved.language,
        selection: {
          provider: resolved.provider,
          model: resolved.model,
          engineRevision: resolved.engineRevision,
          recipeId: resolved.recipeId,
          presetVersion: resolved.presetVersion,
          promptFingerprint: resolved.promptFingerprint,
        },
        range: resolved.range,
      }),
      'utf8',
    )
    .digest('hex');
}

function validateRecord(value: unknown, field: string): SelectionCacheRecord {
  if (!isPlainObject(value)) fail(field);
  const state = value.resultState;
  if (state !== 'complete' && state !== 'partial' && state !== 'empty')
    fail(`${field}.resultState`);
  const costUsd = value.costUsd;
  if (
    costUsd !== null &&
    (typeof costUsd !== 'number' || !Number.isFinite(costUsd) || costUsd < 0)
  )
    fail(`${field}.costUsd`);
  return {
    id: nonEmptyString(value.id, `${field}.id`),
    cacheKey: nonEmptyString(value.cacheKey, `${field}.cacheKey`),
    resultState: state,
    candidateCount: nonNegativeInteger(
      value.candidateCount,
      `${field}.candidateCount`,
    ),
    costUsd: costUsd as number | null,
  };
}

// A cache hit means a prior run used exactly the same identity, so the paid
// selection is not repeated. Unknown spend is never treated as zero.
export function lookupSelectionCache(
  input: SelectionCacheLookupInput,
): SelectionCacheLookupResult {
  if (!isPlainObject(input)) fail('input');
  const cacheKey = buildSelectionCacheKey(input.identity);
  if (!Array.isArray(input.records)) fail('records');
  const record = input.records
    .map((item, index) => validateRecord(item, `records.${index}`))
    .filter((item) => item.cacheKey === cacheKey)
    .sort((left, right) =>
      left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
    )[0];
  return { cacheKey, hit: record !== undefined, record: record ?? null };
}
