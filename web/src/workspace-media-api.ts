import type { ClipFlowApi, UploadRole } from './api.js';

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
    actorId: string;
    metadata: Record<string, unknown>;
    createdAt: string;
  };
  catalogKind: CatalogKind;
  thumbnailUrl: string;
  materialRole: MaterialRole | null;
  tags: string[];
  durationMs: number | null;
  width: number | null;
  height: number | null;
}

export interface MediaCatalogQuery {
  kind: CatalogKind;
  q?: string;
  tag?: string;
  role?: MaterialRole;
  sort?: 'recent' | 'oldest';
}

export interface LinkMediaInput {
  role?: 'video' | 'audio' | 'image' | 'clip';
  filename?: string;
  catalogKind?: CatalogKind;
  materialRole?: MaterialRole;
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
  api: ClipFlowApi,
  entry: MediaCatalogEntry,
  csrfToken: string,
): Promise<string> {
  if (entry.catalogKind === 'source') {
    const [thumbnail] = await api.createPreviewThumbnails(
      entry.link.workId,
      {
        sourceArtifactId: entry.artifact.id,
        positionsMs: [0],
      },
      csrfToken,
    );
    if (!thumbnail) throw new Error('Миниатюра недоступна.');
    const preview = await api.getPreviewContent(
      entry.link.workId,
      thumbnail.contentUrl,
    );
    return URL.createObjectURL(preview);
  }
  const response = await fetch(entry.thumbnailUrl, { credentials: 'include' });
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
): Promise<MediaCatalogEntry> {
  const role: UploadRole = file.type.startsWith('audio/')
    ? 'audio'
    : file.type.startsWith('image/')
      ? 'image'
      : 'video';
  const completed = await api.uploadFile(workId, file, role, csrfToken, {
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
