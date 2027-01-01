import type { ProcessingPresetVersion } from '../../src/modules/catalog/processing-presets.js';
import type {
  RenderPreset,
  RenderPresetSnapshot,
} from '../../src/modules/catalog/render-preset.js';
import type { BackgroundRenderAcceptedView, ClipFlowApi } from './api.js';

export interface WorkspacePresetRecord {
  workId: string;
  snapshot: RenderPresetSnapshot;
  createdAt: string;
}

export type WorkspacePresetDraft = Omit<RenderPreset, 'version'>;
export type WorkspaceRecipe = Omit<ProcessingPresetVersion, 'maxCostMicros'>;

export interface WorkspacePresetCatalog {
  presets: WorkspacePresetRecord[];
  recipes: WorkspaceRecipe[];
}

export const recipeLabels: Record<RenderPreset['processingPresetId'], string> =
  {
    'funny-direct-v1': 'Смешные видео целиком',
    'standup-highlights-v1': 'Стендап',
    'reality-highlights-v1': 'Реалити и шоу',
    'series-story-scene-v1': 'Сериалы',
  };

export const presetKey = (record: WorkspacePresetRecord) =>
  `${record.workId}/${record.snapshot.id}`;

export function presetUrl(record: WorkspacePresetRecord, version = false) {
  const path = `/presets/${encodeURIComponent(record.workId)}/${encodeURIComponent(record.snapshot.id)}`;
  return version ? `${path}?version=${record.snapshot.version}` : path;
}

export function listWorkspacePresets(api: ClipFlowApi, signal?: AbortSignal) {
  return api.json<WorkspacePresetCatalog>(
    '/workspace/presets',
    'GET',
    undefined,
    undefined,
    signal,
  );
}

export function saveWorkspacePreset(
  api: ClipFlowApi,
  csrfToken: string,
  preset: WorkspacePresetDraft,
  workId?: string,
) {
  return api.json<{
    workId: string;
    snapshot: RenderPresetSnapshot;
    reused: boolean;
  }>('/workspace/presets', 'POST', { workId, preset }, csrfToken);
}

export async function previewWorkspacePreset(
  api: ClipFlowApi,
  csrfToken: string,
  draft: WorkspacePresetDraft,
  source: {
    workId: string;
    artifactId: string;
    startMs: number;
    endMs: number;
  },
) {
  const accepted = await api.json<
    BackgroundRenderAcceptedView & { untimedCaptionCues?: boolean }
  >(
    '/workspace/presets/preview',
    'POST',
    { preset: draft, ...source },
    csrfToken,
  );
  const run = await api.waitForRun(accepted.runId, { pollIntervalMs: 1000 });
  const step = run.steps.find(({ id }) => id === accepted.stepId);
  if (run.status !== 'succeeded' || !step?.acceptedResultRef)
    throw new Error(
      `Предпросмотр не собран. ${step?.latestAttempt?.failureCode ?? ''}`,
    );
  return {
    url: api.artifactContentUrl(step.acceptedResultRef.id),
    untimedCaptionCues: accepted.untimedCaptionCues,
  };
}
