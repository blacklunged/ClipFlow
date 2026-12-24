import type { RenderProfileName } from '../../src/modules/clips/render/clip-renderer.js';

export type { RenderProfileName };

export interface SessionView {
  actorId: string;
  csrfToken: string;
}
export interface WorkView {
  id: string;
  title: string;
  ownerId: string;
  revision: number;
  results: unknown[];
}

export type MediaRole = 'video' | 'audio' | 'image' | 'clip';
export type UploadRole = Exclude<MediaRole, 'clip'>;

export interface ArtifactView {
  id: string;
  sha256: string;
  sizeBytes: number;
  kind: string | null;
  mediaType: string | null;
}

export interface WorkArtifactLink {
  id: string;
  workId: string;
  artifactId: string;
  role: MediaRole;
  origin: 'upload' | 's3' | 'clipyyy' | 'render';
  originRef: string | null;
  filename: string;
  actorId: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface WorkArtifactView {
  artifact: ArtifactView;
  link: WorkArtifactLink;
}

export interface UploadSessionView {
  id: string;
  workId: string;
  direction: 'upload';
  filename: string;
  role: UploadRole;
  sizeBytes: number;
  chunkSizeBytes: number;
  totalChunks: number;
  receivedBytes: number;
  missingChunks: number[];
  status: 'uploading' | 'completed';
  artifactId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AcceptedMediaView {
  artifact: ArtifactView;
  link: WorkArtifactLink;
  reused: boolean;
  metadata: Record<string, unknown>;
}

export interface UploadCompleteView {
  session: UploadSessionView;
  media: AcceptedMediaView;
}

export interface S3ImportInput {
  bucket: string;
  key: string;
  versionId?: string;
  expectedEtag?: string;
  expectedSha256?: string;
  role: UploadRole;
  filename?: string;
}

export interface S3ImportView extends AcceptedMediaView {
  source: {
    bucket: string;
    key: string;
    versionId: string | null;
    etag: string;
    sizeBytes: number;
    lastModified: string | null;
  };
}

export interface ClipOptions {
  count?: number;
  minSeconds?: number;
  maxSeconds?: number;
  aspect?: '9:16' | '4:5' | '1:1';
  language?: string;
  whisperModel?: string;
}

export interface ClipInput {
  sourceArtifactId: string;
  model?: string;
  fallbackModel?: string;
  idempotencyKey?: string;
  options?: ClipOptions;
}

export interface ClipResultView extends AcceptedMediaView {
  engine: { name: 'clipyyy'; version: string; revision: string };
  runId: string | null;
  requestedModel: string;
  model: string;
  provider: string;
  cost: { status: 'reported'; usd: number } | { status: 'unknown' };
}

export interface RenderInput {
  sourceArtifactId: string;
  startMs: number;
  endMs: number;
  profile?: RenderProfileName;
  idempotencyKey?: string;
}

export interface Mp4QualityReport {
  passed: boolean;
  observed: {
    durationMs: number | null;
    videoCodec: string | null;
  };
  findings: { code: string; severity: 'warning' | 'error'; message: string }[];
}

export interface RenderResultView extends AcceptedMediaView {
  profile: RenderProfileName;
  quality: Mp4QualityReport;
}

export class RenderQualityError extends Error {
  readonly quality: Mp4QualityReport;

  constructor(quality: Mp4QualityReport) {
    super('Экспорт не прошёл техническую проверку.');
    this.quality = quality;
  }
}

export interface UploadFileLike {
  name: string;
  size: number;
  slice(start: number, end: number): Blob;
}

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0 Б';
  if (value < 1024) return `${value} Б`;
  const units = ['КБ', 'МБ', 'ГБ', 'ТБ'];
  let current = value / 1024;
  let index = 0;
  while (current >= 1024 && index < units.length - 1) {
    current /= 1024;
    index += 1;
  }
  const precision = current >= 100 ? 0 : current >= 10 ? 1 : 2;
  return `${current.toFixed(precision)} ${units[index]}`;
}

export function uploadPercent(session: UploadSessionView): number {
  if (session.status === 'completed' || session.sizeBytes <= 0) return 100;
  return Math.min(
    100,
    Math.max(0, Math.round((session.receivedBytes / session.sizeBytes) * 100)),
  );
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string | undefined> {
  if (!globalThis.crypto?.subtle) return undefined;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (value) =>
    value.toString(16).padStart(2, '0'),
  ).join('');
}
export interface ManualResult {
  id: string;
  revision: number;
  kind: 'pipelineStep';
  schemaVersion: 1;
  actorId: string;
  inputRefs: [];
  validationStatus: 'candidate';
  payload: {
    schemaVersion: 1;
    kind: 'pipelineStep';
    id: string;
    workId: string;
    operation: string;
    mode: 'manual';
    status: 'waiting';
    inputRefs: [];
  };
}

export function manualStep(
  workId: string,
  actorId: string,
  operation: string,
  id: string,
): ManualResult {
  if (!operation.trim()) throw new Error('Укажите название операции.');
  return {
    id,
    revision: 1,
    kind: 'pipelineStep',
    schemaVersion: 1,
    actorId,
    inputRefs: [],
    validationStatus: 'candidate',
    payload: {
      schemaVersion: 1,
      kind: 'pipelineStep',
      id,
      workId,
      operation: operation.trim(),
      mode: 'manual',
      status: 'waiting',
      inputRefs: [],
    },
  };
}

export class ClipFlowApi {
  private readonly request: typeof fetch;
  constructor(request: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.request = request;
  }
  private async send(path: string, init: RequestInit): Promise<Response> {
    const response = await this.request(`/api/v1${path}`, {
      credentials: 'include',
      ...init,
    });
    if (!response.ok) {
      let detail = '';
      const error: unknown = await response.json().catch(() => undefined);
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'QUALITY_CHECK_FAILED' &&
        'quality' in error
      )
        throw new RenderQualityError(error.quality as Mp4QualityReport);
      if (error && typeof error === 'object') {
        if ('message' in error && typeof error.message === 'string')
          detail = error.message;
        else if ('code' in error && typeof error.code === 'string')
          detail = error.code;
      }
      throw new Error(detail || `API вернул HTTP ${response.status}`);
    }
    return response;
  }
  private async json<T>(
    path: string,
    method: 'GET' | 'POST',
    body?: unknown,
    csrfToken?: string,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.send(path, {
      method,
      signal,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return (await response.json()) as T;
  }
  session(token: string): Promise<SessionView> {
    return this.json('/session', 'POST', { token });
  }
  createWork(title: string, csrfToken: string): Promise<WorkView> {
    return this.json('/works', 'POST', { title }, csrfToken);
  }
  getWork(id: string): Promise<WorkView> {
    return this.json(`/works/${encodeURIComponent(id)}`, 'GET');
  }
  importResult(
    id: string,
    expectedRevision: number,
    result: ManualResult,
    csrfToken: string,
  ): Promise<WorkView> {
    return this.json(
      `/works/${encodeURIComponent(id)}/imports`,
      'POST',
      { expectedRevision, result },
      csrfToken,
    );
  }
  exportWork(id: string, csrfToken: string): Promise<unknown> {
    return this.json(
      `/works/${encodeURIComponent(id)}/exports`,
      'POST',
      {},
      csrfToken,
    );
  }
  listArtifacts(workId: string): Promise<WorkArtifactView[]> {
    return this.json(`/works/${encodeURIComponent(workId)}/artifacts`, 'GET');
  }
  createUpload(
    workId: string,
    input: { filename: string; role: UploadRole; sizeBytes: number },
    csrfToken: string,
  ): Promise<UploadSessionView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/uploads`,
      'POST',
      input,
      csrfToken,
    );
  }
  getUpload(workId: string, sessionId: string): Promise<UploadSessionView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/uploads/${encodeURIComponent(sessionId)}`,
      'GET',
    );
  }
  async putUploadChunk(
    workId: string,
    sessionId: string,
    index: number,
    bytes: Blob,
    options: { csrfToken: string; expectedSha256?: string },
  ): Promise<UploadSessionView> {
    const response = await this.send(
      `/works/${encodeURIComponent(workId)}/uploads/${encodeURIComponent(sessionId)}/chunks/${index}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-CSRF-Token': options.csrfToken,
          ...(options.expectedSha256
            ? { 'X-Chunk-Sha256': options.expectedSha256 }
            : {}),
        },
        body: bytes,
      },
    );
    return (await response.json()) as UploadSessionView;
  }
  completeUpload(
    workId: string,
    sessionId: string,
    csrfToken: string,
  ): Promise<UploadCompleteView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/uploads/${encodeURIComponent(sessionId)}/complete`,
      'POST',
      {},
      csrfToken,
    );
  }
  async uploadFile(
    workId: string,
    file: UploadFileLike,
    role: UploadRole,
    csrfToken: string,
    options: {
      session?: UploadSessionView;
      onProgress?: (session: UploadSessionView) => void;
      onSession?: (session: UploadSessionView) => void;
    } = {},
  ): Promise<UploadCompleteView> {
    let session = options.session;
    if (
      !session ||
      session.workId !== workId ||
      session.filename !== file.name ||
      session.role !== role ||
      session.sizeBytes !== file.size
    ) {
      session = await this.createUpload(
        workId,
        { filename: file.name, role, sizeBytes: file.size },
        csrfToken,
      );
      options.onSession?.(session);
    }
    options.onProgress?.(session);
    for (const index of session.missingChunks) {
      if (session.status === 'completed') break;
      const start = index * session.chunkSizeBytes;
      const end = Math.min(session.sizeBytes, start + session.chunkSizeBytes);
      const chunk = file.slice(start, end);
      const expectedSha256 = await sha256Hex(await chunk.arrayBuffer());
      session = await this.putUploadChunk(workId, session.id, index, chunk, {
        csrfToken,
        expectedSha256,
      });
      options.onSession?.(session);
      options.onProgress?.(session);
    }
    return this.completeUpload(workId, session.id, csrfToken);
  }
  importS3(
    workId: string,
    input: S3ImportInput,
    csrfToken: string,
  ): Promise<S3ImportView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/imports/s3`,
      'POST',
      input,
      csrfToken,
    );
  }
  runClip(
    workId: string,
    input: ClipInput,
    csrfToken: string,
  ): Promise<ClipResultView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/clips`,
      'POST',
      input,
      csrfToken,
    );
  }
  renderClip(
    workId: string,
    input: RenderInput,
    csrfToken: string,
    signal?: AbortSignal,
  ): Promise<RenderResultView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/renders`,
      'POST',
      input,
      csrfToken,
      signal,
    );
  }
  artifactContentUrl(artifactId: string, download = false): string {
    return `/api/v1/artifacts/${encodeURIComponent(artifactId)}/content${download ? '?download=1' : ''}`;
  }
}
