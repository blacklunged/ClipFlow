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

export interface BackgroundUploadAcceptedView {
  runId: string;
  stepId: string;
  status: string;
  statusUrl: string;
}

export interface BackgroundRenderAcceptedView {
  runId: string;
  stepId: string;
  status: string;
  statusUrl: string;
}

export interface PipelineRunView {
  id: string;
  workId: string;
  operation: string;
  status:
    | 'pending'
    | 'queued'
    | 'running'
    | 'waiting_manual'
    | 'waiting_review'
    | 'succeeded'
    | 'failed'
    | 'skipped'
    | 'cancelled';
  statusUrl: string;
  steps: Array<{
    id: string;
    status: string;
    acceptedResultRef: { id: string; revision: number } | null;
    latestAttempt: { failureCode: string | null } | null;
  }>;
}

export interface BackgroundUploadResult {
  accepted: BackgroundUploadAcceptedView;
  run: PipelineRunView;
}

export interface BackgroundRenderResult {
  accepted: BackgroundRenderAcceptedView;
  run: PipelineRunView;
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
  captions?: RenderCaptionReference | null;
  idempotencyKey?: string;
}

export interface RenderCaptionReference {
  transcriptId: string;
  revision: number;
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

export interface HighlightSceneView {
  id: string;
  workId: string;
  revision: number;
  sourceArtifactId: string | null;
  timeBase: 'source';
  unit: 'ms';
  sourceDurationMs: number;
  startMs: number;
  punchlineMs: number | null;
  endMs: number;
  leadMs: number;
  draft: boolean;
  origin: 'manual' | 'import';
  actorId: string;
  createdAt: string;
}

export interface HighlightSelectionInput {
  id?: string;
  startMs: number;
  endMs: number;
  punchlineMs?: number | null;
  leadMs?: number;
  sourceArtifactId?: string | null;
  durationMs?: number;
}

export interface HighlightCollectionView {
  schemaVersion: 1;
  kind: 'highlights';
  timeBase: 'source';
  mediaRef: string | null;
  durationMs: number;
  selections: HighlightSelectionInput[];
}

export interface TranscriptSegmentView {
  startMs: number;
  endMs: number;
  text: string;
}

export interface TranscriptView {
  id: string;
  revision: number;
  audioArtifactId: string;
  timeBase: 'source';
  segments: TranscriptSegmentView[];
}

export interface TranscriptImportInput {
  format: 'srt' | 'vtt' | 'json';
  content: string;
  timeBase: 'source' | 'fragment';
  fragmentStartMs?: number;
  audioArtifactId: string;
}

export interface TranscriptUpdateInput {
  expectedRevision: number;
  segments: TranscriptSegmentView[];
}

export interface TranscriptExportView {
  format: 'srt' | 'ass';
  content: string;
  filename: string;
}

export interface HighlightCreateInput {
  sourceArtifactId?: string | null;
  sourceDurationMs?: number;
  startMs: number;
  punchlineMs?: number | null;
  endMs: number;
  leadMs?: number;
}

export type HighlightUpdateInput = Partial<HighlightCreateInput>;

export type HighlightFrameDirection = 'previous' | 'next';

export interface HighlightFrameResult {
  timestampMs: number;
  frameIndex: number;
  totalFrames: number;
  cached: boolean;
  mediaType: string;
  blob: Blob;
}

export class HighlightConflictError extends Error {
  readonly currentRevision: number;
  readonly current: HighlightSceneView;

  constructor(currentRevision: number, current: HighlightSceneView) {
    super('Сцена уже изменена. Локальная версия будет сохранена копией.');
    this.name = 'HighlightConflictError';
    this.currentRevision = currentRevision;
    this.current = current;
  }
}

export class TranscriptConflictError extends Error {
  readonly currentRevision: number;
  readonly current: TranscriptView;

  constructor(currentRevision: number, current: TranscriptView) {
    super('Реплики уже изменены. Получите актуальную редакцию и повторите.');
    this.name = 'TranscriptConflictError';
    this.currentRevision = currentRevision;
    this.current = current;
  }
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
        if (
          'code' in error &&
          error.code === 'TRANSCRIPT_REVISION_CONFLICT' &&
          'currentRevision' in error &&
          typeof error.currentRevision === 'number' &&
          'current' in error &&
          error.current !== null &&
          typeof error.current === 'object'
        )
          throw new TranscriptConflictError(
            error.currentRevision,
            error.current as TranscriptView,
          );
        if (
          'code' in error &&
          error.code === 'HIGHLIGHT_REVISION_CONFLICT' &&
          'currentRevision' in error &&
          typeof error.currentRevision === 'number' &&
          'current' in error &&
          error.current !== null &&
          typeof error.current === 'object'
        )
          throw new HighlightConflictError(
            error.currentRevision,
            error.current as HighlightSceneView,
          );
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
    method: 'GET' | 'POST' | 'PATCH',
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
  listHighlights(workId: string): Promise<HighlightSceneView[]> {
    return this.json(`/works/${encodeURIComponent(workId)}/highlights`, 'GET');
  }
  createHighlight(
    workId: string,
    input: HighlightCreateInput,
    csrfToken: string,
  ): Promise<HighlightSceneView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/highlights`,
      'POST',
      input,
      csrfToken,
    );
  }
  updateHighlight(
    workId: string,
    highlightId: string,
    expectedRevision: number,
    input: HighlightUpdateInput,
    csrfToken: string,
  ): Promise<HighlightSceneView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/highlights/${encodeURIComponent(highlightId)}`,
      'PATCH',
      { ...input, expectedRevision },
      csrfToken,
    );
  }
  exportHighlights(workId: string): Promise<HighlightCollectionView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/highlights/export`,
      'GET',
    );
  }
  importHighlights(
    workId: string,
    manifest: unknown,
    csrfToken: string,
    sourceArtifactId?: string | null,
  ): Promise<HighlightSceneView[]> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/highlights/import`,
      'POST',
      sourceArtifactId === undefined
        ? manifest
        : { highlights: manifest, sourceArtifactId },
      csrfToken,
    );
  }
  listTranscripts(workId: string): Promise<TranscriptView[]> {
    return this.json(`/works/${encodeURIComponent(workId)}/transcripts`, 'GET');
  }
  getTranscript(
    workId: string,
    transcriptId: string,
    revision?: number,
  ): Promise<TranscriptView> {
    const query = revision === undefined ? '' : `?revision=${revision}`;
    return this.json(
      `/works/${encodeURIComponent(workId)}/transcripts/${encodeURIComponent(transcriptId)}${query}`,
      'GET',
    );
  }
  importTranscript(
    workId: string,
    input: TranscriptImportInput,
    csrfToken: string,
  ): Promise<TranscriptView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/transcripts/import`,
      'POST',
      input,
      csrfToken,
    );
  }
  updateTranscript(
    workId: string,
    transcriptId: string,
    input: TranscriptUpdateInput,
    csrfToken: string,
  ): Promise<TranscriptView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/transcripts/${encodeURIComponent(transcriptId)}`,
      'PATCH',
      input,
      csrfToken,
    );
  }
  async exportTranscript(
    workId: string,
    transcriptId: string,
    format: 'srt' | 'ass',
    options: { revision?: number; startMs?: number; endMs?: number } = {},
  ): Promise<TranscriptExportView> {
    const query = new URLSearchParams({ format });
    if (options.revision !== undefined)
      query.set('revision', String(options.revision));
    if (options.startMs !== undefined)
      query.set('startMs', String(options.startMs));
    if (options.endMs !== undefined) query.set('endMs', String(options.endMs));
    const response = await this.send(
      `/works/${encodeURIComponent(workId)}/transcripts/${encodeURIComponent(transcriptId)}/export?${query.toString()}`,
      { method: 'GET' },
    );
    const disposition = response.headers.get('Content-Disposition') ?? '';
    const encodedName = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
    let filename = `transcript-${transcriptId}.${format}`;
    if (encodedName) {
      try {
        filename = decodeURIComponent(encodedName);
      } catch {
        // Keep the fallback name when an upstream header is malformed.
      }
    }
    return { format, content: await response.text(), filename };
  }
  async getHighlightFrame(
    workId: string,
    sourceArtifactId: string,
    positionMs: number,
    direction: HighlightFrameDirection,
    signal?: AbortSignal,
  ): Promise<HighlightFrameResult> {
    const query = new URLSearchParams({
      sourceArtifactId,
      positionMs: String(positionMs),
      direction,
    });
    const response = await this.send(
      `/works/${encodeURIComponent(workId)}/highlights/frames?${query.toString()}`,
      { method: 'GET', signal },
    );
    const timestampMs = Number(
      response.headers.get('X-ClipFlow-Frame-Timestamp-Ms'),
    );
    const frameIndex = Number(response.headers.get('X-ClipFlow-Frame-Index'));
    const totalFrames = Number(response.headers.get('X-ClipFlow-Frame-Total'));
    if (
      !Number.isSafeInteger(timestampMs) ||
      !Number.isSafeInteger(frameIndex) ||
      !Number.isSafeInteger(totalFrames)
    )
      throw new Error('Сервер не вернул точную метку кадра.');
    return {
      timestampMs,
      frameIndex,
      totalFrames,
      cached:
        response.headers.get('X-ClipFlow-Frame-Cached')?.toLowerCase() ===
        'true',
      mediaType: response.headers.get('Content-Type') ?? 'image/jpeg',
      blob: await response.blob(),
    };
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
  async completeUploadBackground(
    workId: string,
    sessionId: string,
    csrfToken: string,
  ): Promise<BackgroundUploadAcceptedView> {
    const response = await this.send(
      `/works/${encodeURIComponent(workId)}/uploads/${encodeURIComponent(sessionId)}/complete`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Prefer: 'respond-async',
          'X-CSRF-Token': csrfToken,
        },
        body: '{}',
      },
    );
    return (await response.json()) as BackgroundUploadAcceptedView;
  }
  getRun(runId: string, signal?: AbortSignal): Promise<PipelineRunView> {
    return this.json(
      `/runs/${encodeURIComponent(runId)}`,
      'GET',
      undefined,
      undefined,
      signal,
    );
  }
  async waitForRun(
    runId: string,
    options: {
      signal?: AbortSignal;
      pollIntervalMs?: number;
      timeoutMs?: number;
    } = {},
  ): Promise<PipelineRunView> {
    const pollIntervalMs = options.pollIntervalMs ?? 250;
    const timeoutMs = options.timeoutMs ?? 300_000;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const run = await this.getRun(runId, options.signal);
      if (
        !['pending', 'queued', 'running'].includes(run.status) ||
        run.status === 'waiting_manual' ||
        run.status === 'waiting_review'
      )
        return run;
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        throw new Error('Фоновая задача не завершилась вовремя.');
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(done, Math.min(pollIntervalMs, remaining));
        function done(): void {
          options.signal?.removeEventListener('abort', onAbort);
          resolve();
        }
        function onAbort(): void {
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);
          reject(new Error('Ожидание фоновой задачи отменено.'));
        }
        if (options.signal?.aborted) onAbort();
        else options.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
  private async uploadChunks(
    workId: string,
    file: UploadFileLike,
    role: UploadRole,
    csrfToken: string,
    options: {
      session?: UploadSessionView;
      onProgress?: (session: UploadSessionView) => void;
      onSession?: (session: UploadSessionView) => void;
    } = {},
  ): Promise<UploadSessionView> {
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
    return session;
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
    const session = await this.uploadChunks(
      workId,
      file,
      role,
      csrfToken,
      options,
    );
    return this.completeUpload(workId, session.id, csrfToken);
  }
  async uploadFileBackground(
    workId: string,
    file: UploadFileLike,
    role: UploadRole,
    csrfToken: string,
    options: {
      session?: UploadSessionView;
      onProgress?: (session: UploadSessionView) => void;
      onSession?: (session: UploadSessionView) => void;
      onAccepted?: (accepted: BackgroundUploadAcceptedView) => void;
      signal?: AbortSignal;
      pollIntervalMs?: number;
      timeoutMs?: number;
    } = {},
  ): Promise<BackgroundUploadResult> {
    const session = await this.uploadChunks(
      workId,
      file,
      role,
      csrfToken,
      options,
    );
    const accepted = await this.completeUploadBackground(
      workId,
      session.id,
      csrfToken,
    );
    options.onAccepted?.(accepted);
    const run = await this.waitForRun(accepted.runId, {
      signal: options.signal,
      pollIntervalMs: options.pollIntervalMs,
      timeoutMs: options.timeoutMs,
    });
    return { accepted, run };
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
  async renderClipBackground(
    workId: string,
    input: RenderInput,
    csrfToken: string,
    options: {
      signal?: AbortSignal;
      pollIntervalMs?: number;
      timeoutMs?: number;
      onAccepted?: (accepted: BackgroundRenderAcceptedView) => void;
    } = {},
  ): Promise<BackgroundRenderResult> {
    const response = await this.send(
      `/works/${encodeURIComponent(workId)}/renders`,
      {
        method: 'POST',
        signal: options.signal,
        headers: {
          'Content-Type': 'application/json',
          Prefer: 'respond-async',
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify(input),
      },
    );
    const accepted = (await response.json()) as BackgroundRenderAcceptedView;
    options.onAccepted?.(accepted);
    const run = await this.waitForRun(accepted.runId, {
      signal: options.signal,
      pollIntervalMs: options.pollIntervalMs,
      timeoutMs: options.timeoutMs,
    });
    return { accepted, run };
  }
  artifactContentUrl(artifactId: string, download = false): string {
    return `/api/v1/artifacts/${encodeURIComponent(artifactId)}/content${download ? '?download=1' : ''}`;
  }
}
