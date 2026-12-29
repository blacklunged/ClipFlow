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

export interface WorkspaceRunSummary {
  id: string;
  sourceWorkId: string;
  sourceAssetId: string;
  sourceTitle?: string;
  title: string;
  presetWorkId: string;
  presetId: string;
  presetVersion: number;
  presetSnapshot: RenderPresetSnapshot;
  status: WorkspaceRunStatus;
  createdAt: string;
  settings?: WorkspacePresetSettings;
  overrides?: WorkspaceRunOverrides;
  errorCode?: string | null;
  totalScenes?: number;
  completedScenes?: number;
}

export interface WorkspaceRunScene {
  id: string;
  ordinal: number;
  startMs: number;
  endMs: number;
  title: string | null;
  selectionReason?: string | null;
  selected: boolean;
  overrides?: WorkspaceRunOverrides;
  status: WorkspaceSceneStatus;
  artifactId?: string | null;
  clipVersionId?: string | null;
  errorCode?: string | null;
}

export interface WorkspaceRunOperation {
  id: string;
  kind: string;
  status: string;
  sceneId?: string | null;
  errorCode?: string | null;
}

export interface WorkspaceRunDetail {
  run: WorkspaceRunSummary;
  scenes: WorkspaceRunScene[];
  operations: WorkspaceRunOperation[];
}

export interface WorkspaceRunInput extends WorkspaceRunOverrides {
  sourceWorkId: string;
  sourceAssetId: string;
  presetWorkId: string;
  presetId: string;
  presetVersion: number;
  mode: 'episode' | 'whole';
  title?: string;
  sceneSelectionPolicy: 'manual' | 'auto';
}

const pathFor = (id: string, suffix = '') =>
  `/workspace/runs/${encodeURIComponent(id)}${suffix}`;

export function listWorkspaceRuns(api: ClipFlowApi, signal?: AbortSignal) {
  return api.json<{ items: WorkspaceRunSummary[]; nextCursor: string | null }>(
    '/workspace/runs?limit=100',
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
  return api.json(pathFor(id, '/renders'), 'POST', { sceneIds }, csrfToken);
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

export async function previewWorkspaceScene(
  api: ClipFlowApi,
  csrfToken: string,
  id: string,
  sceneId: string,
) {
  const response = await api.json<BackgroundRenderAcceptedView>(
    pathFor(id, '/previews'),
    'POST',
    { sceneId },
    csrfToken,
  );
  const run = await api.waitForRun(response.runId, { pollIntervalMs: 1000 });
  const step = run.steps.find(({ id }) => id === response.stepId);
  if (run.status !== 'succeeded' || !step?.acceptedResultRef)
    throw new Error(
      `Предпросмотр не собран. ${step?.latestAttempt?.failureCode ?? ''}`,
    );
  return api.artifactContentUrl(step.acceptedResultRef.id);
}
