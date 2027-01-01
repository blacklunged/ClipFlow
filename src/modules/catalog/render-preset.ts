import {
  type AudioMixSpec,
  audioMixRequiresRender,
  validateAudioMixSpec,
} from './audio-mix.js';
import {
  deepFreeze,
  fingerprintOf,
  isPlainObject,
  isSha256,
} from './canonical.js';
import { CatalogValidationError } from './errors.js';
import {
  type ArtifactRole,
  getProcessingPreset,
  type ProcessingPresetId,
} from './processing-presets.js';
import {
  parseWorkspacePresetSettings,
  type WorkspacePresetSettings,
} from './workspace-preset-settings.js';

// RenderPreset answers "how do we style a chosen result". It references reusable
// materials by immutable Artifact ID and SHA-256; concrete per-run sources live
// in RenderBatch, never in the preset.
export type RenderMaterialRole = Extract<
  ArtifactRole,
  'background' | 'banner' | 'insert'
>;

export const RENDER_MATERIAL_ROLES: readonly RenderMaterialRole[] = [
  'background',
  'banner',
  'insert',
];

export const PASS_THROUGH_RENDER_PROFILE = 'youtube-shorts-pass-through-v1';

export interface ArtifactMaterialRef {
  readonly artifactId: string;
  readonly sha256: string;
}

export interface RenderLayerRef extends ArtifactMaterialRef {
  readonly role: RenderMaterialRole;
  readonly startMs: number | null;
  readonly endMs: number | null;
}

export interface CaptionsConfig {
  readonly enabled: boolean;
  readonly styleId: string | null;
}

export interface RenderPreset {
  readonly id: string;
  readonly version: number;
  readonly processingPresetId: ProcessingPresetId;
  readonly processingPresetVersion: number;
  readonly renderProfile: string;
  readonly layers: readonly RenderLayerRef[];
  readonly captions: CaptionsConfig;
  readonly audioMix: AudioMixSpec | null;
  readonly workspace?: WorkspacePresetSettings;
}

export interface RenderPresetSnapshot {
  readonly id: string;
  readonly version: number;
  readonly fingerprint: string;
  readonly preset: RenderPreset;
}

const presetKeys = [
  'id',
  'version',
  'processingPresetId',
  'processingPresetVersion',
  'renderProfile',
  'layers',
  'captions',
  'audioMix',
  'workspace',
] as const;
const layerKeys = ['role', 'artifactId', 'sha256', 'startMs', 'endMs'] as const;
const captionKeys = ['enabled', 'styleId'] as const;

function fail(field: string): never {
  throw new CatalogValidationError(field);
}

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  field: string,
): void {
  const unexpected = Object.keys(value).find((key) => !keys.includes(key));
  if (unexpected) fail(`${field}.${unexpected}`);
  for (const key of keys)
    if (key !== 'workspace' && !Object.hasOwn(value, key))
      fail(`${field}.${key}`);
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) return fail(field);
  return value;
}

function positiveVersion(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) return fail(field);
  return value as number;
}

function parseLayer(value: unknown, index: number): RenderLayerRef {
  const field = `layers.${index}`;
  if (!isPlainObject(value)) return fail(field);
  exactKeys(value, layerKeys, field);
  const role = value.role;
  if (
    typeof role !== 'string' ||
    !RENDER_MATERIAL_ROLES.includes(role as RenderMaterialRole)
  )
    return fail(`${field}.role`);
  if (!isSha256(value.sha256)) return fail(`${field}.sha256`);
  const startMs = value.startMs;
  const endMs = value.endMs;
  if ((startMs === null) !== (endMs === null)) return fail(field);
  if (startMs === null || endMs === null) {
    return Object.freeze({
      role: role as RenderMaterialRole,
      artifactId: text(value.artifactId, `${field}.artifactId`),
      sha256: value.sha256,
      startMs: null,
      endMs: null,
    });
  }
  if (!Number.isSafeInteger(startMs) || (startMs as number) < 0)
    return fail(`${field}.startMs`);
  if (!Number.isSafeInteger(endMs) || (endMs as number) <= (startMs as number))
    return fail(`${field}.endMs`);
  return Object.freeze({
    role: role as RenderMaterialRole,
    artifactId: text(value.artifactId, `${field}.artifactId`),
    sha256: value.sha256,
    startMs: startMs as number,
    endMs: endMs as number,
  });
}

function parseCaptions(value: unknown): CaptionsConfig {
  if (!isPlainObject(value)) return fail('captions');
  exactKeys(value, captionKeys, 'captions');
  if (typeof value.enabled !== 'boolean') return fail('captions.enabled');
  if (value.styleId === null)
    return Object.freeze({ enabled: value.enabled, styleId: null });
  return Object.freeze({
    enabled: value.enabled,
    styleId: text(value.styleId, 'captions.styleId'),
  });
}

export function parseRenderPreset(input: unknown): RenderPreset {
  if (!isPlainObject(input)) return fail('renderPreset');
  exactKeys(input, presetKeys, 'renderPreset');
  const processingPresetId = text(
    input.processingPresetId,
    'processingPresetId',
  );
  const processingPresetVersion = positiveVersion(
    input.processingPresetVersion,
    'processingPresetVersion',
  );
  // Unknown preset id/version and unsupported combinations are rejected here.
  getProcessingPreset(processingPresetId, processingPresetVersion);
  if (!Array.isArray(input.layers)) return fail('layers');
  const layers = input.layers.map((layer, index) => parseLayer(layer, index));
  const seenRoles = new Set<string>();
  for (const layer of layers) {
    if (seenRoles.has(layer.role)) return fail(`layers.${layer.role}`);
    seenRoles.add(layer.role);
  }
  const audioMix =
    input.audioMix === null || input.audioMix === undefined
      ? null
      : validateAudioMixSpec(input.audioMix);
  return deepFreeze({
    id: text(input.id, 'id'),
    version: positiveVersion(input.version, 'version'),
    processingPresetId: processingPresetId as ProcessingPresetId,
    processingPresetVersion,
    renderProfile: text(input.renderProfile, 'renderProfile'),
    layers,
    captions: parseCaptions(input.captions),
    audioMix,
    ...(input.workspace === undefined
      ? {}
      : { workspace: parseWorkspacePresetSettings(input.workspace) }),
  });
}

export function collectRenderPresetMaterials(
  preset: RenderPreset,
): readonly ArtifactMaterialRef[] {
  const refs: ArtifactMaterialRef[] = preset.layers.map((layer) => ({
    artifactId: layer.artifactId,
    sha256: layer.sha256,
  }));
  if (preset.audioMix?.music)
    refs.push({
      artifactId: preset.audioMix.music.artifactId,
      sha256: preset.audioMix.music.sha256,
    });
  return refs;
}

// Missing or foreign material is rejected before any run starts. The check is by
// Artifact ID and SHA-256 so a rotated object cannot silently change a preset.
export function validateRenderPresetMaterials(
  preset: RenderPreset,
  available: readonly ArtifactMaterialRef[],
): void {
  const digestById = new Map(
    available.map((item) => [item.artifactId, item.sha256]),
  );
  for (const ref of collectRenderPresetMaterials(preset)) {
    const digest = digestById.get(ref.artifactId);
    if (digest === undefined) fail(`materials.${ref.artifactId}`);
    if (digest !== ref.sha256) fail(`materials.${ref.artifactId}.sha256`);
  }
}

export function renderPresetFingerprint(preset: RenderPreset): string {
  return fingerprintOf(
    {
      kind: 'render-preset',
      id: preset.id,
      version: preset.version,
      processingPresetId: preset.processingPresetId,
      processingPresetVersion: preset.processingPresetVersion,
      renderProfile: preset.renderProfile,
      layers: preset.layers,
      captions: preset.captions,
      audioMix: preset.audioMix,
      ...(preset.workspace === undefined
        ? {}
        : { workspace: preset.workspace }),
    },
    'renderPreset',
  );
}

export function createRenderPresetSnapshot(
  preset: RenderPreset,
): RenderPresetSnapshot {
  return deepFreeze({
    id: preset.id,
    version: preset.version,
    fingerprint: renderPresetFingerprint(preset),
    preset,
  });
}

// Any visible styling or source-track edit leaves the direct pass-through path.
export function renderPresetForcesRender(preset: RenderPreset): boolean {
  return !(
    preset.renderProfile === PASS_THROUGH_RENDER_PROFILE &&
    preset.layers.length === 0 &&
    (!preset.workspace ||
      (!preset.workspace.varyVideo &&
        (preset.workspace.playback?.speed ?? 1) === 1 &&
        (preset.workspace.playback?.pitchSemitones ?? 0) === 0 &&
        !preset.workspace.playback?.audioProfile &&
        preset.workspace.layout.zoom === 1 &&
        preset.workspace.layout.focusX === 0.5 &&
        preset.workspace.layout.focusY === 0.5 &&
        preset.workspace.layout.kind === 'cover')) &&
    !preset.captions.enabled &&
    !audioMixRequiresRender(preset.audioMix)
  );
}
