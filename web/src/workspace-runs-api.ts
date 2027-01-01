import type { EpisodeSelectionOptions } from '../../src/contracts/episode-selection.js';
import type {
  RenderLayerRef,
  RenderPresetSnapshot,
} from '../../src/modules/catalog/render-preset.js';
import type { WorkspacePresetSettings } from '../../src/modules/catalog/workspace-preset-settings.js';
import type { BackgroundRenderAcceptedView, ClipFlowApi } from './api.js';

export type WorkspaceRunStatus =
  | 'recognizing'
  | 'selecting'
  | 'ready'
  | 'rendering'
  | 'completed'
  | 'failed'
  | 'stopped';
export type WorkspaceSceneStatus =
  'selected' | 'queued' | 'rendering' | 'completed' | 'failed' | 'stopped';

export interface WorkspaceRunOverrides {
  settings?: Partial<WorkspacePresetSettings>;
  captions?: RenderPresetSnapshot['preset']['captions'];
  layers?: readonly RenderLayerRef[];
}

export interface WorkspaceSceneOverrides extends WorkspaceRunOverrides {
  audioMix?: RenderPresetSnapshot['preset']['audioMix'];
  renderProfile?: RenderPresetSnapshot['preset']['renderProfile'];
}

export interface WorkspaceRunSummary {
  id: string;
  sourceWorkId: string;
  sourceArtifactId: string;
  sourceTitle: string;
  title: string;
  presetWorkId: string;
  presetId: string;
  presetVersion: number;
  presetName: string;
  status: WorkspaceRunStatus;
  createdAt: string;
  sceneCount: number;
  completedSceneCount: number;
  failedSceneCount: number;
  progress?: { elapsedMs: number; remainingMs: number | null } | null;
}

export interface WorkspaceRunScene {
  id: string;
  ordinal: number;
  startMs: number;
  endMs: number;
  title: string | null;
  selectionReason?: string | null;
  selected: boolean;
  overrides?: WorkspaceSceneOverrides;
  status: WorkspaceSceneStatus;
  artifactId?: string | null;
  versionId?: string | null;
  errorCode?: string | null;
}

export interface WorkspaceRunOperation {
  operationId: string;
  kind?: string;
  status: string;
  sceneId?: string | null;
  errorCode?: string | null;
}

export interface WorkspaceRunDetail {
  run: WorkspaceRunSummary;
  presetSnapshot: RenderPresetSnapshot;
  settings: {
    workspace: WorkspacePresetSettings;
    layers: RenderPresetSnapshot['preset']['layers'];
    captions: RenderPresetSnapshot['preset']['captions'];
  };
  errorCode?: string | null;
  selectionOptions?: EpisodeSelectionOptions;
  canReselect?: boolean;
  scenes: WorkspaceRunScene[];
  operations: WorkspaceRunOperation[];
}

export interface WorkspaceRunInput extends WorkspaceRunOverrides {
  sourceWorkId: string;
  sourceArtifactId: string;
  presetWorkId: string;
  presetId: string;
  presetVersion: number;
  transcript?: { transcriptId: string; revision: number };
  selectionOptions?: EpisodeSelectionOptions;
}

const pathFor = (id: string, suffix = '') =>
  `/workspace/runs/${encodeURIComponent(id)}${suffix}`;

export function listWorkspaceRuns(
  api: ClipFlowApi,
  signal?: AbortSignal,
  sourceArtifactId?: string | null,
) {
  const query = new URLSearchParams({ limit: '100' });
  if (sourceArtifactId) query.set('sourceArtifactId', sourceArtifactId);
  return api.json<{ items: WorkspaceRunSummary[] }>(
    `/workspace/runs?${query}`,
    'GET',
    undefined,
    undefined,
    signal,
  );
}

export function createWorkspaceRun(
  api: ClipFlowApi,
  csrfToken: string,
  input: WorkspaceRunInput,
) {
  return api.json<{ run: WorkspaceRunSummary }>(
    '/workspace/runs',
    'POST',
    input,
    csrfToken,
  );
}

export function getWorkspaceRun(
  api: ClipFlowApi,
  id: string,
  signal?: AbortSignal,
) {
  return api.json<WorkspaceRunDetail>(
    pathFor(id),
    'GET',
    undefined,
    undefined,
    signal,
  );
}

export function reselectWorkspaceScenes(
  api: ClipFlowApi,
  csrfToken: string,
  id: string,
  input: {
    sceneCount: number;
    minDurationMs: number;
    maxDurationMs: number;
    selectionOptions: EpisodeSelectionOptions;
  },
) {
  return api.json<WorkspaceRunDetail>(
    pathFor(id, '/reselect-scenes'),
    'POST',
    input,
    csrfToken,
  );
}

export function applyWorkspaceRunPreset(
  api: ClipFlowApi,
  csrfToken: string,
  id: string,
  preset: Pick<
    WorkspaceRunInput,
    'presetWorkId' | 'presetId' | 'presetVersion'
  >,
) {
  return api.json<WorkspaceRunDetail>(
    pathFor(id, '/apply-preset'),
    'POST',
    preset,
    csrfToken,
  );
}

export function saveWorkspaceScenes(
  api: ClipFlowApi,
  csrfToken: string,
  id: string,
  scenes: Array<
    Pick<WorkspaceRunScene, 'id'> &
      Partial<
        Pick<WorkspaceRunScene, 'selected' | 'startMs' | 'endMs' | 'overrides'>
      >
  >,
  batch?: WorkspaceRunOverrides,
) {
  return api.json<WorkspaceRunDetail>(
    pathFor(id, '/scenes'),
    'PATCH',
    { scenes, ...batch },
    csrfToken,
  );
}

export function renderWorkspaceScenes(
  api: ClipFlowApi,
  csrfToken: string,
  id: string,
  sceneIds: string[],
) {
  return api.json<{
    items: { sceneId: string; status: string; errorCode?: string | null }[];
  }>(pathFor(id, '/renders'), 'POST', { sceneIds }, csrfToken);
}

export function retryWorkspaceOperation(
  api: ClipFlowApi,
  csrfToken: string,
  id: string,
  operationId: string,
) {
  return api.json(
    pathFor(id, `/operations/${encodeURIComponent(operationId)}/retry`),
    'POST',
    {},
    csrfToken,
  );
}

export function cancelWorkspaceRender(
  api: ClipFlowApi,
  csrfToken: string,
  id: string,
  sceneId: string,
) {
  return api.json(
    pathFor(id, `/scenes/${encodeURIComponent(sceneId)}/cancel-render`),
    'POST',
    {},
    csrfToken,
  );
}

export function stopWorkspaceRun(
  api: ClipFlowApi,
  csrfToken: string,
  id: string,
) {
  return api.json(pathFor(id, '/stop'), 'POST', {}, csrfToken);
}

export async function previewWorkspaceScene(
  api: ClipFlowApi,
  csrfToken: string,
  id: string,
  sceneId: string,
  draft?: Pick<WorkspaceRunScene, 'startMs' | 'endMs' | 'overrides'>,
  signal?: AbortSignal,
) {
  const response = await api.json<
    BackgroundRenderAcceptedView & { untimedCaptionCues?: boolean }
  >(pathFor(id, '/previews'), 'POST', { sceneId, ...draft }, csrfToken, signal);
  const run = await api.waitForRun(response.runId, {
    pollIntervalMs: 1000,
    timeoutMs: 600_000,
    signal,
  });
  const step = run.steps.find(({ id }) => id === response.stepId);
  if (run.status !== 'succeeded' || !step?.acceptedResultRef)
    throw new Error(
      step?.latestAttempt?.failureCode ?? 'Предпросмотр не собран.',
    );
  return {
    url: api.artifactContentUrl(step.acceptedResultRef.id),
    untimedCaptionCues: response.untimedCaptionCues,
  };
}
