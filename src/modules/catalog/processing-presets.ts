import { deepFreeze, fingerprintOf } from './canonical.js';
import {
  CatalogValidationError,
  UnknownProcessingPresetError,
} from './errors.js';

// Processing preset answers "how do we extract or assemble a result from a
// source". It is a code registry: definitions are immutable and versioned, and
// a run keeps the exact version and snapshot it started with.
export type ProcessingPresetId =
  | 'funny-direct-v1'
  | 'standup-highlights-v1'
  | 'reality-highlights-v1'
  | 'series-story-scene-v1';

export type ArtifactRole =
  'source' | 'background' | 'banner' | 'insert' | 'music';

export const ARTIFACT_ROLES: readonly ArtifactRole[] = [
  'source',
  'background',
  'banner',
  'insert',
  'music',
];

export type ProcessingMode = 'direct' | 'highlight' | 'story-scene';

// Pause policy distinguishes comedic timing, long service pauses and natural
// scene pacing so genres never share one blanket rule.
export type PausePolicy =
  'preserve-comedic' | 'trim-service-pauses' | 'preserve-natural';

export interface CandidateRange {
  readonly minDurationMs: number;
  readonly maxDurationMs: number;
}

export interface ProcessingPresetVersion {
  readonly presetId: ProcessingPresetId;
  readonly version: number;
  readonly mode: ProcessingMode;
  readonly description: string;
  readonly pausePolicy: PausePolicy | null;
  readonly requiredInputRoles: readonly ArtifactRole[];
  readonly candidateRange: CandidateRange | null;
  readonly qualityControl: readonly string[];
  readonly requiresManualApproval: boolean;
  readonly supportsDirectPassThrough: boolean;
  readonly maxCostMicros: bigint | null;
}

function fail(field: string): never {
  throw new CatalogValidationError(field);
}

// Provisional versions of the four recipes. Exact durations and thresholds are
// calibrated against B04 fixtures; the registry and its interface do not depend
// on these numbers, so a new version can replace them without code changes.
const DEFINITIONS: readonly ProcessingPresetVersion[] = [
  {
    presetId: 'funny-direct-v1',
    version: 1,
    mode: 'direct',
    description:
      'Ready funny videos published as an immutable pass-through Artifact.',
    pausePolicy: null,
    requiredInputRoles: ['source'],
    candidateRange: null,
    qualityControl: ['pass-through-profile'],
    requiresManualApproval: true,
    supportsDirectPassThrough: true,
    maxCostMicros: null,
  },
  {
    presetId: 'standup-highlights-v1',
    version: 1,
    mode: 'highlight',
    description: 'Stand-up and comedy: setup, punchline and a short reaction.',
    pausePolicy: 'preserve-comedic',
    requiredInputRoles: ['source'],
    candidateRange: { minDurationMs: 15_000, maxDurationMs: 90_000 },
    qualityControl: ['mp4-decodable', 'speech-audible'],
    requiresManualApproval: true,
    supportsDirectPassThrough: false,
    maxCostMicros: null,
  },
  {
    presetId: 'reality-highlights-v1',
    version: 1,
    mode: 'highlight',
    description:
      'Reality and shows: long service pauses trimmed, setup and reaction kept.',
    pausePolicy: 'trim-service-pauses',
    requiredInputRoles: ['source'],
    candidateRange: { minDurationMs: 15_000, maxDurationMs: 90_000 },
    qualityControl: ['mp4-decodable', 'speech-audible'],
    requiresManualApproval: true,
    supportsDirectPassThrough: false,
    maxCostMicros: null,
  },
  {
    presetId: 'series-story-scene-v1',
    version: 1,
    mode: 'story-scene',
    description: 'Series: pick a coherent scene and preserve natural pauses.',
    pausePolicy: 'preserve-natural',
    requiredInputRoles: ['source'],
    candidateRange: { minDurationMs: 20_000, maxDurationMs: 120_000 },
    qualityControl: ['mp4-decodable', 'speech-audible'],
    requiresManualApproval: true,
    supportsDirectPassThrough: false,
    maxCostMicros: null,
  },
];

export const PROCESSING_PRESET_REGISTRY: readonly ProcessingPresetVersion[] =
  deepFreeze(DEFINITIONS);

export function isProcessingPresetId(
  value: unknown,
): value is ProcessingPresetId {
  return (
    typeof value === 'string' &&
    PROCESSING_PRESET_REGISTRY.some((preset) => preset.presetId === value)
  );
}

export function listProcessingPresets(
  presetId?: ProcessingPresetId,
): readonly ProcessingPresetVersion[] {
  if (presetId === undefined) return PROCESSING_PRESET_REGISTRY;
  return PROCESSING_PRESET_REGISTRY.filter(
    (preset) => preset.presetId === presetId,
  );
}

export function resolveProcessingPresetVersion(version: unknown): number {
  if (!Number.isSafeInteger(version) || (version as number) < 1)
    return fail('version');
  return version as number;
}

export function getProcessingPreset(
  presetId: unknown,
  version: unknown,
): ProcessingPresetVersion {
  const resolvedId = typeof presetId === 'string' ? presetId : fail('presetId');
  const resolvedVersion = resolveProcessingPresetVersion(version);
  const preset = PROCESSING_PRESET_REGISTRY.find(
    (item) => item.presetId === resolvedId && item.version === resolvedVersion,
  );
  if (!preset)
    throw new UnknownProcessingPresetError(resolvedId, resolvedVersion);
  return preset;
}

export interface ProcessingPresetSnapshot {
  readonly presetId: ProcessingPresetId;
  readonly version: number;
  readonly mode: ProcessingMode;
  readonly fingerprint: string;
  readonly definition: ProcessingPresetVersion;
}

export function createProcessingPresetSnapshot(
  presetId: unknown,
  version: unknown,
): ProcessingPresetSnapshot {
  const preset = getProcessingPreset(presetId, version);
  const fingerprint = fingerprintOf(
    {
      kind: 'processing-preset-snapshot',
      presetId: preset.presetId,
      version: preset.version,
      mode: preset.mode,
      pausePolicy: preset.pausePolicy,
      requiredInputRoles: preset.requiredInputRoles,
      candidateRange: preset.candidateRange,
      qualityControl: preset.qualityControl,
      requiresManualApproval: preset.requiresManualApproval,
      supportsDirectPassThrough: preset.supportsDirectPassThrough,
      maxCostMicros:
        preset.maxCostMicros === null ? null : preset.maxCostMicros.toString(),
    },
    'processingPreset',
  );
  return deepFreeze({
    presetId: preset.presetId,
    version: preset.version,
    mode: preset.mode,
    fingerprint,
    definition: preset,
  });
}
