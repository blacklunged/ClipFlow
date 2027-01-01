import type { ClipFlowApi, UploadRole, UploadSessionView } from './api.js';

export type CatalogKind = 'source' | 'material';
export type MaterialRole =
  'background' | 'banner' | 'midroll' | 'audio' | 'other';

export interface MediaCatalogEntry {
  artifact: {
    id: string;
    sha256: string;
    sizeBytes: number;
    kind: string | null;
    mediaType: string | null;
  };
  link: {
    id: string;
    workId: string;
    artifactId: string;
    role: 'video' | 'audio' | 'image' | 'clip';
    filename: string;
    createdAt: string;
  };
  catalogKind: CatalogKind;
  thumbnailUrl: string;
  removalPending: boolean;
  materialRole: MaterialRole | null;
  tags: string[];
  durationMs: number | null;
  width: number | null;
  height: number | null;
  chromaKeyColor?: string | null;
}

export interface MediaCatalogQuery {
  kind: CatalogKind;
  q?: string;
  tag?: string;
  role?: MaterialRole;
  sort?: 'recent' | 'oldest';
}

export interface WorkspaceRunSummary {
  id: string;
  sourceArtifactId: string;
  sourceWorkId: string;
  presetName: string;
  status: string;
  createdAt: string;
  sceneCount: number | null;
}

export interface LinkMediaInput {
  role?: 'video' | 'audio' | 'image' | 'clip';
  filename?: string;
  catalogKind?: CatalogKind;
  materialRole?: MaterialRole;
}

export interface PersistedUploadDraft {
  workId: string;
  filename: string;
  sizeBytes: number;
  lastModified: number;
  role: UploadRole;
  catalogKind: CatalogKind;
  materialRole: MaterialRole;
  session?: UploadSessionView;
}

const UPLOAD_DRAFTS_KEY = 'clipflow.media.upload-drafts.v1';

export function readUploadDrafts(): PersistedUploadDraft[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(UPLOAD_DRAFTS_KEY) ?? '[]',
    );
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is PersistedUploadDraft =>
        item !== null &&
        typeof item === 'object' &&
        typeof item.workId === 'string' &&
        typeof item.filename === 'string' &&
        Number.isSafeInteger(item.sizeBytes) &&
        Number.isSafeInteger(item.lastModified) &&
        (item.catalogKind === 'source' || item.catalogKind === 'material') &&
        (item.role === 'video' ||
          item.role === 'audio' ||
          item.role === 'image') &&
        (item.materialRole === 'background' ||
          item.materialRole === 'banner' ||
          item.materialRole === 'midroll' ||
          item.materialRole === 'audio' ||
          item.materialRole === 'other'),
    );
  } catch {
    return [];
  }
}

export function saveUploadDraft(draft: PersistedUploadDraft): void {
  if (typeof localStorage === 'undefined') return;
  const drafts = readUploadDrafts();
  const index = drafts.findIndex(
    (item) =>
      item.workId === draft.workId &&
      item.filename === draft.filename &&
      item.sizeBytes === draft.sizeBytes &&
      item.lastModified === draft.lastModified,
  );
  if (index < 0) drafts.push(draft);
  else drafts[index] = draft;
  localStorage.setItem(UPLOAD_DRAFTS_KEY, JSON.stringify(drafts));
}

export function removeUploadDraft(
  workId: string,
  filename: string,
  sizeBytes: number,
  lastModified?: number,
): void {
  if (typeof localStorage === 'undefined') return;
  localStorage.setItem(
    UPLOAD_DRAFTS_KEY,
    JSON.stringify(
      readUploadDrafts().filter(
        (draft) =>
          !(
            draft.workId === workId &&
            draft.filename === filename &&
            draft.sizeBytes === sizeBytes &&
            (lastModified === undefined || draft.lastModified === lastModified)
          ),
      ),
    ),
  );
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/v1${path}`, {
    credentials: 'include',
    ...init,
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => undefined)) as
      | { message?: unknown; code?: unknown }
      | undefined;
    const message =
      typeof payload?.message === 'string'
        ? payload.message
        : typeof payload?.code === 'string'
          ? payload.code
          : `API вернул HTTP ${response.status}`;
    throw new Error(message);
  }
  return (await response.json()) as T;
}

export async function listMediaCatalog(
  query: MediaCatalogQuery,
  signal?: AbortSignal,
): Promise<MediaCatalogEntry[]> {
  const params = new URLSearchParams({
    kind: query.kind,
    sort: query.sort ?? 'recent',
  });
  if (query.q?.trim()) params.set('q', query.q.trim());
  if (query.tag?.trim()) params.set('tag', query.tag.trim());
  if (query.role) params.set('role', query.role);
  const value = await requestJson<unknown>(`/media?${params}`, { signal });
  if (!Array.isArray(value)) throw new Error('Сервер не вернул медиатеку.');
  return value as MediaCatalogEntry[];
}

export function getMediaCatalogEntry(
  artifactId: string,
  signal?: AbortSignal,
): Promise<MediaCatalogEntry> {
  return requestJson(`/media/${encodeURIComponent(artifactId)}`, { signal });
}

export function detectMediaChromaKey(
  artifactId: string,
  csrfToken: string,
): Promise<MediaCatalogEntry> {
  return requestJson(`/media/${encodeURIComponent(artifactId)}/chroma-key`, {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrfToken },
  });
}

export async function listWorkspaceRuns(
  signal?: AbortSignal,
  sourceArtifactId?: string,
): Promise<WorkspaceRunSummary[]> {
  const query = sourceArtifactId
    ? `?sourceArtifactId=${encodeURIComponent(sourceArtifactId)}`
    : '';
  const value = await requestJson<{ items?: unknown }>(
    `/workspace/runs${query}`,
    {
      signal,
    },
  );
  if (!Array.isArray(value.items))
    throw new Error('Сервер не вернул историю запусков.');
  return value.items.filter(
    (item): item is WorkspaceRunSummary =>
      item !== null &&
      typeof item === 'object' &&
      typeof item.id === 'string' &&
      typeof item.sourceArtifactId === 'string' &&
      typeof item.sourceWorkId === 'string' &&
      typeof item.presetName === 'string' &&
      typeof item.status === 'string' &&
      typeof item.createdAt === 'string' &&
      (item.sceneCount === null || Number.isSafeInteger(item.sceneCount)),
  );
}

export function linkMediaToWork(
  workId: string,
  artifactId: string,
  input: LinkMediaInput,
  csrfToken: string,
): Promise<unknown> {
  return requestJson(
    `/works/${encodeURIComponent(workId)}/media/${encodeURIComponent(artifactId)}/link`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify(input),
    },
  );
}

export async function loadMediaThumbnail(
  entry: MediaCatalogEntry,
  signal?: AbortSignal,
): Promise<string> {
  const response = await fetch(entry.thumbnailUrl, {
    credentials: 'include',
    signal,
  });
  if (!response.ok) throw new Error('Миниатюра недоступна.');
  return URL.createObjectURL(await response.blob());
}

export async function uploadCatalogMedia(
  api: ClipFlowApi,
  workId: string,
  file: File,
  kind: CatalogKind,
  materialRole: MaterialRole,
  csrfToken: string,
  onProgress?: (percent: number) => void,
  options: {
    session?: UploadSessionView;
    onSession?: (session: UploadSessionView) => void;
  } = {},
): Promise<MediaCatalogEntry> {
  const role: UploadRole = file.type.startsWith('audio/')
    ? 'audio'
    : file.type.startsWith('image/')
      ? 'image'
      : 'video';
  const completed = await api.uploadFile(workId, file, role, csrfToken, {
    ...(options.session ? { session: options.session } : {}),
    onSession: options.onSession,
    onProgress: (session) => {
      if (session.sizeBytes > 0)
        onProgress?.(
          Math.round((session.receivedBytes / session.sizeBytes) * 100),
        );
    },
  });
  await linkMediaToWork(
    workId,
    completed.media.artifact.id,
    {
      catalogKind: kind,
      ...(kind === 'material' ? { materialRole } : {}),
    },
    csrfToken,
  );
  return getMediaCatalogEntry(completed.media.artifact.id);
}
