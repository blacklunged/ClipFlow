import {
  deepFreeze,
  fingerprintOf,
  isPlainObject,
  isSha256,
} from './canonical.js';
import { CatalogValidationError } from './errors.js';
import {
  type ArtifactRole,
  ARTIFACT_ROLES,
  getProcessingPreset,
} from './processing-presets.js';
import type { RenderPresetSnapshot } from './render-preset.js';

// RenderBatch holds one shared snapshot and a list of inputs. Every input becomes
// an independent PipelineRun, so a failure of one source never changes the
// result of a neighbour. Idempotency is derived from the snapshot and inputs.
export interface RenderBatchInput {
  readonly artifactId: string;
  readonly sha256: string;
  readonly role: ArtifactRole;
}

export interface RenderBatchItem extends RenderBatchInput {
  readonly requestKey: string;
}

export interface RenderBatch {
  readonly id: string;
  readonly presetFingerprint: string;
  readonly fingerprint: string;
  readonly costLimitMicros: bigint | null;
  readonly items: readonly RenderBatchItem[];
}

export interface RenderBatchRun {
  readonly requestKey: string;
  readonly artifactId: string;
  readonly sha256: string;
  readonly role: ArtifactRole;
  readonly presetFingerprint: string;
}

const inputKeys = ['artifactId', 'sha256', 'role'] as const;

function fail(field: string): never {
  throw new CatalogValidationError(field);
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) return fail(field);
  return value;
}

function parseInput(value: unknown, index: number): RenderBatchInput {
  const field = `inputs.${index}`;
  if (!isPlainObject(value)) return fail(field);
  const unexpected = Object.keys(value).find(
    (key) => !(inputKeys as readonly string[]).includes(key),
  );
  if (unexpected) fail(`${field}.${unexpected}`);
  const role = value.role;
  if (
    typeof role !== 'string' ||
    !ARTIFACT_ROLES.includes(role as ArtifactRole)
  )
    return fail(`${field}.role`);
  if (!isSha256(value.sha256)) return fail(`${field}.sha256`);
  return Object.freeze({
    artifactId: text(value.artifactId, `${field}.artifactId`),
    sha256: value.sha256,
    role: role as ArtifactRole,
  });
}

function costLimitFor(
  presetSnapshot: RenderPresetSnapshot,
  count: number,
): bigint | null {
  const preset = getProcessingPreset(
    presetSnapshot.preset.processingPresetId,
    presetSnapshot.preset.processingPresetVersion,
  );
  if (preset.maxCostMicros === null) return null;
  return preset.maxCostMicros * BigInt(count);
}

export function buildRenderBatch(
  batchId: unknown,
  presetSnapshot: RenderPresetSnapshot,
  input: unknown,
): RenderBatch {
  const id = text(batchId, 'batchId');
  if (!Array.isArray(input) || input.length === 0) return fail('inputs');
  const parsed = input.map((item, index) => parseInput(item, index));
  const seen = new Set<string>();
  for (const item of parsed) {
    const key = `${item.role}:${item.artifactId}`;
    if (seen.has(key)) return fail(`inputs.${key}`);
    seen.add(key);
  }
  // Sort before hashing so the same logical batch has one fingerprint regardless
  // of the order in which the client listed its inputs.
  const normalized = [...parsed].sort((a, b) =>
    a.artifactId === b.artifactId
      ? a.role.localeCompare(b.role)
      : a.artifactId.localeCompare(b.artifactId),
  );
  const presetFingerprint = presetSnapshot.fingerprint;
  const fingerprint = fingerprintOf(
    { kind: 'render-batch', presetFingerprint, inputs: normalized },
    'renderBatch',
  );
  const items = normalized.map((item) =>
    Object.freeze({
      ...item,
      requestKey: fingerprintOf(
        {
          kind: 'render-batch-item',
          batchFingerprint: fingerprint,
          artifactId: item.artifactId,
          role: item.role,
        },
        'renderBatchItem',
      ),
    }),
  );
  return deepFreeze({
    id,
    presetFingerprint,
    fingerprint,
    costLimitMicros: costLimitFor(presetSnapshot, items.length),
    items,
  });
}

export function renderBatchRuns(batch: RenderBatch): readonly RenderBatchRun[] {
  return batch.items.map((item) =>
    Object.freeze({
      requestKey: item.requestKey,
      artifactId: item.artifactId,
      sha256: item.sha256,
      role: item.role,
      presetFingerprint: batch.presetFingerprint,
    }),
  );
}
