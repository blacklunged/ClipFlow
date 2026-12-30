import type { ClipFlowApi, ClipReviewView, ClipVersionView } from './api.js';

export type ReviewState = 'pending' | 'rejected' | 'approved' | 'all';

export interface WorkspaceClipVersion {
  workId: string;
  sourceTitle?: string;
  version: ClipVersionView & {
    snapshot?: {
      render?: Record<string, unknown>;
      captions?: unknown;
    };
  };
  scene?: {
    runId: string;
    sceneId: string;
    presetTitle: string;
    presetVersion: number;
  } | null;
  mediaRemoved: boolean;
  removalStatus: 'detached' | 'pending' | 'deleted' | null;
}

export interface WorkspaceChannel {
  id: string;
  platform: string;
  displayName: string;
  status: string;
  channelUrl: string;
  currentCampaign: string | null;
  publicationCount: number;
  metrics: null;
  metricsUpdatedAt: null;
}

export interface ManualPublication {
  id: string;
  versionId: string;
  accountId: string;
  channelName: string;
  channelUrl: string;
  publishedUrl: string;
  publishedAt: string;
  title: string;
  campaign: string | null;
  mediaRemoved: boolean;
  origin: 'manual' | 'platform';
}

export interface WorkspaceChannelInput {
  externalChannelId: string;
  displayName: string;
  channelUrl: string | null;
}

export interface ManualPublicationInput {
  versionId: string;
  accountId: string;
  publishedUrl: string;
  publishedAt: string;
}

async function request<T>(
  path: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  options: { csrfToken?: string; body?: unknown } = {},
): Promise<T> {
  const response = await fetch(`/api/v1/publishing${path}`, {
    method,
    credentials: 'include',
    headers: {
      ...(options.body === undefined
        ? {}
        : { 'Content-Type': 'application/json' }),
      ...(options.csrfToken ? { 'X-CSRF-Token': options.csrfToken } : {}),
    },
    ...(options.body === undefined
      ? {}
      : { body: JSON.stringify(options.body) }),
  });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => undefined);
    const message =
      body &&
      typeof body === 'object' &&
      'message' in body &&
      typeof body.message === 'string'
        ? body.message
        : `API вернул HTTP ${response.status}`;
    const error = new Error(message) as Error & {
      status?: number;
      code?: string;
    };
    error.status = response.status;
    if (
      body &&
      typeof body === 'object' &&
      'code' in body &&
      typeof body.code === 'string'
    )
      error.code = body.code;
    throw error;
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function listReviewQueue(
  _api: ClipFlowApi,
  state: ReviewState,
  query = '',
  runId?: string,
): Promise<WorkspaceClipVersion[]> {
  const params = new URLSearchParams({ state });
  if (query.trim()) params.set('query', query.trim());
  if (runId) params.set('runId', runId);
  return request(`/review?${params.toString()}`, 'GET');
}

export async function getWorkspaceClipVersion(
  api: ClipFlowApi,
  id: string,
  signal?: AbortSignal,
): Promise<WorkspaceClipVersion> {
  const response = await fetch(
    `/api/v1/publishing/clip-versions/${encodeURIComponent(id)}`,
    { credentials: 'include', signal },
  );
  if (!response.ok) throw new Error(`API вернул HTTP ${response.status}`);
  const value = (await response.json()) as WorkspaceClipVersion;
  const version = await api.getClipVersion(value.workId, id, signal);
  return { ...value, version };
}

export function decideClipReview(
  api: ClipFlowApi,
  item: WorkspaceClipVersion,
  decision: 'approved' | 'rejected',
  csrfToken: string,
  reason?: string,
  previewId?: string | null,
): Promise<ClipReviewView> {
  return api.reviewClipVersion(
    item.workId,
    item.version.id,
    { decision, reason: reason ?? null, previewId: previewId ?? null },
    csrfToken,
  );
}

export function listVersionHistory(
  id: string,
  signal?: AbortSignal,
): Promise<WorkspaceClipVersion[]> {
  return fetch(
    `/api/v1/publishing/clip-versions/${encodeURIComponent(id)}/history`,
    {
      credentials: 'include',
      signal,
    },
  ).then(async (response) => {
    if (!response.ok) throw new Error(`API вернул HTTP ${response.status}`);
    return (await response.json()) as WorkspaceClipVersion[];
  });
}

export function listChannels(): Promise<WorkspaceChannel[]> {
  return request('/channels', 'GET');
}

export function createChannel(
  input: WorkspaceChannelInput,
  csrfToken: string,
): Promise<WorkspaceChannel> {
  return request('/channels', 'POST', { csrfToken, body: input });
}

export function updateChannel(
  id: string,
  input: { channelUrl: string | null; currentCampaign: string | null },
  csrfToken: string,
): Promise<WorkspaceChannel> {
  return request(`/channels/${encodeURIComponent(id)}`, 'PATCH', {
    csrfToken,
    body: input,
  });
}

export function listManualPublications(
  filter: { accountId?: string; versionId?: string } = {},
): Promise<ManualPublication[]> {
  const params = new URLSearchParams();
  if (filter.accountId) params.set('accountId', filter.accountId);
  if (filter.versionId) params.set('versionId', filter.versionId);
  const suffix = params.size ? `?${params.toString()}` : '';
  return request(`/publications${suffix}`, 'GET');
}

export function createManualPublication(
  input: ManualPublicationInput,
  csrfToken: string,
): Promise<ManualPublication> {
  return request('/publications', 'POST', { csrfToken, body: input });
}

export function removeClipMedia(
  versionId: string,
  csrfToken: string,
): Promise<{
  versionId: string;
  artifactId: string;
  removedAt: string;
  sharedObjectRetained: boolean;
  status: 'detached' | 'deleted';
}> {
  return request(
    `/clip-versions/${encodeURIComponent(versionId)}/media`,
    'DELETE',
    {
      csrfToken,
    },
  );
}

export function clipVersionContentUrl(versionId: string): string {
  return `/api/v1/publishing/clip-versions/${encodeURIComponent(versionId)}/content`;
}

export function clipVersionDownloadUrl(versionId: string): string {
  return `${clipVersionContentUrl(versionId)}?download=1`;
}

export function clipVersionThumbnailUrl(versionId: string): string {
  return `/api/v1/publishing/clip-versions/${encodeURIComponent(versionId)}/thumbnail`;
}
