/// <reference types="node" />

import type { CaptionStyleSettings } from '../../src/modules/clips/captions/caption-fonts.js';
import type { BannerFrameInput } from '../../src/modules/clips/composition/banner-frame.js';
import type {
  BannerRect,
  BannerSettings,
} from '../../src/modules/clips/composition/banner-settings.js';
import type { FramingMap } from '../../src/modules/clips/composition/framing.js';
import type { InsertSettings } from '../../src/modules/clips/composition/insert-settings.js';
import type { CompositionLayout } from '../../src/modules/clips/composition/layout.js';
import type { RenderProfileName } from '../../src/modules/clips/render/clip-renderer.js';

export type {
  BannerFrameInput,
  BannerRect,
  BannerSettings,
  CaptionStyleSettings,
  CompositionLayout,
  FramingMap,
  InsertSettings,
  RenderProfileName,
};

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
  origin:
    | 'upload'
    | 's3'
    | 'clipyyy'
    | 'render'
    | 'remoteFile'
    | 'extractedAudio';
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

export interface ClipProvenance {
  kind: 'external' | 'render' | 'clipyyy';
  [key: string]: unknown;
}

export interface ClipReviewSnapshot {
  version: Record<string, unknown>;
  provenance: Record<string, unknown>;
  render: Record<string, unknown>;
  captions: { transcriptId: string; revision: number } | null;
}

export interface ClipReviewView {
  id: string;
  versionId: string;
  artifactId: string;
  revision: number;
  sha256: string;
  actorId: string;
  decision: 'approved' | 'rejected';
  reason: string | null;
  previewId: string | null;
  decidedAt: string;
  snapshot: ClipReviewSnapshot;
}

export interface ClipVersionView {
  id: string;
  workId: string;
  clipId: string;
  revision: number;
  linkId: string;
  artifactId: string;
  sha256: string;
  sizeBytes: number;
  filename: string;
  actorId: string;
  provenance: ClipProvenance;
  reportId: string;
  quality: Mp4QualityReport;
  createdAt: string;
  review: ClipReviewView | null;
}

export interface ClipReviewInput {
  decision: 'approved' | 'rejected';
  reason?: string | null;
  previewId?: string | null;
}

export interface ClipVersionPreviewInput {
  csrfToken: string;
  expectedSha256: string;
  positionMs?: number;
  signal?: AbortSignal;
}

export interface ClipVersionPreviewView {
  kind: 'video' | 'frame';
  versionId: string;
  sha256: string;
  previewId: string | null;
  frameTimeMs: number | null;
  mediaType: string;
  blob: Blob;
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

export interface EpisodeSelectionInput extends RenderCaptionReference {
  sourceArtifactId: string;
  genre: 'series' | 'standup';
  framing?: 'center' | 'face';
  count: number;
  minSeconds: number;
  maxSeconds: number;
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

export interface ClipCandidateSelectionInput {
  sourceArtifactId: string;
  model?: string;
  fallbackModel?: string;
  options?: ClipOptions;
}

export interface ClipCandidateMatchView {
  candidateId: string;
  matchedHighlightId: string;
  acceptedHighlightId?: string;
  textSimilarity: number;
  punchlineOverlap: number;
}

export interface ClipCandidateRejectionView {
  candidateId: string | null;
  field: string;
}

export interface ClipCandidateSelectionResultView {
  engine: { name: 'clipyyy'; version: string; revision: string };
  runId: string;
  requestedModel: string;
  model: string;
  provider: string;
  cost: { status: 'reported'; usd: number } | { status: 'unknown' };
  metadataSource: 'clipyyy-public' | 'clipflow-fallback';
  requestedCount: number;
  acceptedCount: number;
  accepted: HighlightSceneView[];
  rejected: ClipCandidateRejectionView[];
  duplicates: ClipCandidateMatchView[];
  boundaryMatches: ClipCandidateMatchView[];
}

export interface CaptionFontView {
  id: string;
  family: string;
  version: string;
  sha256: string;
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
  captionStyle?: CaptionStyleSettings;
  layout?: CompositionLayout;
  framing?: FramingMap;
  banner?: BannerSettings;
  insertion?: InsertSettings;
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
  hookStartMs: number | null;
  lastSentenceEndMs: number | null;
  sentences: TranscriptSegmentView[];
  framing: FramingMap | null;
  candidateId: string | null;
  selectionRunId: string | null;
  draft: boolean;
  origin: 'manual' | 'import' | 'clipyyy';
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

export type RecognitionScopeMode = 'full' | 'selection';

export interface RecognitionScopeSelectionInput {
  sourceArtifactId: string;
  mode: RecognitionScopeMode;
  trackIndex?: number;
  streamIndex?: number;
  startMs?: number;
  endMs?: number;
}

export type RecognitionExecuteInput = RecognitionScopeSelectionInput;

export interface RecognitionTrackView {
  trackIndex: number;
  streamIndex: number;
  codec: string | null;
  language: string | null;
  channels: number | null;
  sampleRate: number | null;
  label: string;
}

export type RecognitionPriceEstimate =
  | {
      status: 'estimated';
      currency: 'USD';
      amount: string;
      amountMicros: string;
      rateUsdPerMinute: string;
      rateMicrosPerMinute: string;
      basis: string;
      checkedAt: string;
      rounding: 'up-to-micro-unit';
    }
  | {
      status: 'unknown';
      currency: null;
      amount: null;
      amountMicros: null;
      rateUsdPerMinute: null;
      rateMicrosPerMinute: null;
      basis: string;
      checkedAt: string;
      rounding: null;
      reason: string;
    };

export interface RecognitionCoverageView {
  cacheKey: string;
  cacheHit: boolean;
  requestedIntervals: Array<{ startMs: number; endMs: number }>;
  coveredIntervals: Array<{ startMs: number; endMs: number }>;
  missingIntervals: Array<{ startMs: number; endMs: number }>;
  matchingRecordIds: string[];
}

export interface RecognitionScopePlanView {
  workId: string;
  source: {
    artifactId: string;
    filename: string;
    role: MediaRole;
    sha256: string;
    durationMs: number | null;
  };
  tracks: RecognitionTrackView[];
  selectedTrack: RecognitionTrackView;
  scope: {
    mode: RecognitionScopeMode;
    startMs: number | null;
    endMs: number | null;
    durationMs: number | null;
  } | null;
  provider: {
    name: 'clipyyy';
    model: 'small';
    language: 'ru';
    available: boolean;
    reason: string | null;
  };
  directCost: { currency: 'USD'; amountMicros: '0' };
  amortizedCost: 'unknown';
  manualImportAvailable: boolean;
  coverage: RecognitionCoverageView | null;
}

export interface RecognitionPlanView extends RecognitionCoverageView {
  estimate: { currency: string; amountMicros: string };
  providerConfigured: boolean;
  manualImportAvailable: boolean;
}

export interface RecognitionOperationView {
  id: string;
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
  resultRef: { transcriptId: string; revision: number } | null;
  error: { code: string } | null;
  resultState: 'complete' | 'partial' | 'empty' | null;
  conflictCount: number;
  resources: {
    wallMs: number;
    cpuMs: number;
    peakRssBytes: number;
    diskBytes: number;
    errorCount: number;
  } | null;
  directCost: { currency: 'USD'; amountMicros: '0' };
  amortizedCost: 'unknown';
  manualImportAvailable: boolean;
}

export interface RecognitionExecutionView {
  created: boolean;
  operation: RecognitionOperationView;
}

export interface HighlightCreateInput {
  sourceArtifactId?: string | null;
  sourceDurationMs?: number;
  startMs: number;
  punchlineMs?: number | null;
  endMs: number;
  leadMs?: number;
}

export type HighlightUpdateInput = Partial<HighlightCreateInput> & {
  hookStartMs?: number | null;
  lastSentenceEndMs?: number | null;
  framing?: FramingMap | null;
};

export type HighlightFrameDirection = 'previous' | 'next';

export interface HighlightFrameResult {
  timestampMs: number;
  frameIndex: number;
  totalFrames: number;
  cached: boolean;
  mediaType: string;
  blob: Blob;
}

export type RemoteSourceKind = 'auto' | 'directFile' | 'videoPage' | 'taskPage';

export type RemoteSourceInputKind =
  Exclude<RemoteSourceKind, 'auto'> | 'unknown';

export type RemoteSourceStatus =
  | 'needs_manual_upload'
  | 'queued'
  | 'fetching'
  | 'validating'
  | 'accepted'
  | 'failed'
  | 'expired';

export type RemoteSourceAction =
  'replace_url' | 'upload_local_file' | 'retry' | 'open_source';

export interface RemoteSourceRunView {
  runId: string;
  stepId: string;
  statusUrl: string;
}

export interface RemoteSourceProgressView {
  bytesReceived: number;
  totalBytes: number | null;
  attemptNo: number;
  runId?: string;
  stepId?: string;
  statusUrl?: string;
}

export interface RemoteSourceMediaView {
  artifactId: string;
  linkId: string;
  sha256: string;
  sizeBytes: number;
  mediaType: string;
  filename: string;
  durationMs: number | null;
  role: UploadRole;
  origin: 'remoteFile';
}

export interface RemoteSourceFailureView {
  code: string;
  message: string;
  retryable: boolean;
  actions: RemoteSourceAction[];
}

export interface RemoteSourceView {
  sourceId: string;
  workId: string;
  revision: number;
  inputKind: RemoteSourceInputKind;
  provider: string | null;
  adapterVersion: string | null;
  status: RemoteSourceStatus;
  role: UploadRole;
  urlFingerprint: string;
  credentialExpiresAt: string | null;
  run: RemoteSourceRunView | null;
  progress: RemoteSourceProgressView | null;
  media: RemoteSourceMediaView | null;
  failure: RemoteSourceFailureView | null;
  allowedActions: RemoteSourceAction[];
}

export interface RemoteSourceAcceptedView {
  sourceId: string;
  revision: number;
  status: RemoteSourceStatus;
  runId?: string | null;
  stepId?: string;
  statusUrl?: string;
  run?: RemoteSourceRunView | null;
}

export interface RemoteSourceCreateInput {
  kind: RemoteSourceKind;
  url: string;
  role: UploadRole;
  filename?: string;
  idempotencyKey?: string;
}

export interface RemoteSourceReplaceInput {
  url: string;
  idempotencyKey?: string;
}

export interface PreviewThumbnailInput {
  sourceArtifactId: string;
  positionsMs: number[];
  profile?: string;
}

export interface PreviewThumbnailView {
  previewId: string;
  positionMs: number;
  actualTimestampMs: number;
  sizeBytes: number;
  width: number;
  height: number;
  cached: boolean;
  mediaType: string;
  contentUrl: string;
}

export interface SourceWindowInput {
  sourceArtifactId: string;
  startMs: number;
  endMs: number;
  profile?: string;
}

export interface SourceWindowQuality {
  profile: string;
  width: number;
  height: number;
  videoBitrateKbps?: number | null;
  audioBitrateKbps?: number | null;
  hasAudio: boolean;
}

export interface SourceWindowPreviewView {
  previewId: string;
  requested?: { startMs: number; endMs: number };
  actual: { startMs: number; endMs: number };
  offsetMs: number;
  durationMs: number;
  sizeBytes: number;
  mediaType: string;
  quality: SourceWindowQuality;
  hasAudio?: boolean;
  cached: boolean;
  contentUrl: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly retryable: boolean;
  readonly payload: unknown;

  constructor(
    message: string,
    status: number,
    code: string | null,
    retryable: boolean,
    payload: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.payload = payload;
  }
}

export class SourceRevisionConflictError extends ApiError {
  readonly currentRevision: number | null;
  readonly current: RemoteSourceView | null;

  constructor(
    error: ApiError,
    currentRevision: number | null,
    current: RemoteSourceView | null,
  ) {
    super(
      error.message,
      error.status,
      error.code,
      error.retryable,
      error.payload,
    );
    this.name = 'SourceRevisionConflictError';
    this.currentRevision = currentRevision;
    this.current = current;
  }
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

function objectValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const API_CODE_MESSAGE = /^[A-Z][A-Z0-9_]{1,63}$/;

function rethrowClipLibraryError(error: unknown): never {
  if (
    error instanceof ApiError &&
    error.code === null &&
    API_CODE_MESSAGE.test(error.message)
  )
    throw new ApiError(
      error.message,
      error.status,
      error.message,
      error.retryable,
      error.payload,
    );
  throw error;
}

function sourceFromUnknown(value: unknown): RemoteSourceView | null {
  const source = objectValue(value);
  if (
    !source ||
    typeof source.sourceId !== 'string' ||
    typeof source.workId !== 'string' ||
    typeof source.revision !== 'number' ||
    typeof source.status !== 'string' ||
    !Array.isArray(source.allowedActions)
  )
    return null;
  return value as RemoteSourceView;
}

function sourceConflictDetails(value: unknown): {
  currentRevision: number | null;
  current: RemoteSourceView | null;
} {
  const payload = objectValue(value);
  if (!payload) return { currentRevision: null, current: null };
  const currentRevision =
    typeof payload.currentRevision === 'number'
      ? payload.currentRevision
      : typeof payload.revision === 'number'
        ? payload.revision
        : null;
  const current =
    sourceFromUnknown(payload.current) ??
    sourceFromUnknown(payload.source) ??
    sourceFromUnknown(payload);
  return { currentRevision, current };
}

export function previewContentPath(workId: string, contentUrl: string): string {
  const base = globalThis.location?.origin ?? 'https://clipflow.invalid';
  let parsed: URL;
  try {
    parsed = new URL(contentUrl, base);
  } catch {
    throw new Error('Сервер вернул некорректный preview URL.');
  }
  if (parsed.origin !== base || parsed.username || parsed.password)
    throw new Error('Preview content must stay on the ClipFlow API origin.');
  const decodedPath = decodeURIComponent(parsed.pathname);
  const prefix = `/api/v1/works/${encodeURIComponent(workId)}/previews/`;
  if (
    !parsed.pathname.startsWith(prefix) ||
    decodedPath.includes('..') ||
    parsed.hash
  )
    throw new Error('Preview content URL must address a preview resource.');
  return `${parsed.pathname.slice('/api/v1'.length)}${parsed.search}`;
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
      }
      const payload = objectValue(error);
      const code =
        payload && typeof payload.code === 'string' ? payload.code : null;
      const message =
        payload && typeof payload.message === 'string'
          ? payload.message
          : code || `API вернул HTTP ${response.status}`;
      const retryable =
        payload && typeof payload.retryable === 'boolean'
          ? payload.retryable
          : response.status === 429 || response.status >= 500;
      throw new ApiError(message, response.status, code, retryable, error);
    }
    return response;
  }
  async json<T>(
    path: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    body?: unknown,
    csrfToken?: string,
    signal?: AbortSignal,
    extraHeaders: Record<string, string> = {},
  ): Promise<T> {
    const response = await this.send(path, {
      method,
      signal,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
        ...extraHeaders,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return (await response.json()) as T;
  }
  currentSession(signal?: AbortSignal): Promise<SessionView> {
    return this.json('/session', 'GET', undefined, undefined, signal);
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
  async listClipVersions(
    workId: string,
    query?: string,
    signal?: AbortSignal,
  ): Promise<ClipVersionView[]> {
    const normalized = query?.trim();
    const suffix = normalized ? `?query=${encodeURIComponent(normalized)}` : '';
    try {
      return await this.json(
        `/works/${encodeURIComponent(workId)}/clip-versions${suffix}`,
        'GET',
        undefined,
        undefined,
        signal,
      );
    } catch (error) {
      return rethrowClipLibraryError(error);
    }
  }
  async getClipVersion(
    workId: string,
    versionId: string,
    signal?: AbortSignal,
  ): Promise<ClipVersionView> {
    try {
      return await this.json(
        `/works/${encodeURIComponent(workId)}/clip-versions/${encodeURIComponent(versionId)}`,
        'GET',
        undefined,
        undefined,
        signal,
      );
    } catch (error) {
      return rethrowClipLibraryError(error);
    }
  }
  async reviewClipVersion(
    workId: string,
    versionId: string,
    input: ClipReviewInput,
    csrfToken: string,
    signal?: AbortSignal,
  ): Promise<ClipReviewView> {
    try {
      return await this.json(
        `/works/${encodeURIComponent(workId)}/clip-versions/${encodeURIComponent(versionId)}/reviews`,
        'POST',
        {
          decision: input.decision,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          ...(input.previewId === undefined
            ? {}
            : { previewId: input.previewId }),
        },
        csrfToken,
        signal,
      );
    } catch (error) {
      return rethrowClipLibraryError(error);
    }
  }
  async previewClipVersion(
    workId: string,
    versionId: string,
    input: ClipVersionPreviewInput,
  ): Promise<ClipVersionPreviewView> {
    const expectedSha256 = input.expectedSha256.toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expectedSha256))
      throw new Error('Ожидаемый SHA-256 версии некорректен.');
    if (
      input.positionMs !== undefined &&
      (!Number.isSafeInteger(input.positionMs) || input.positionMs < 0)
    )
      throw new Error(
        'Позиция кадра должна быть неотрицательным целым числом.',
      );

    const kind = input.positionMs === undefined ? 'video' : 'frame';
    const query =
      input.positionMs === undefined ? '' : `?positionMs=${input.positionMs}`;
    let response: Response;
    try {
      response = await this.send(
        `/works/${encodeURIComponent(workId)}/clip-versions/${encodeURIComponent(versionId)}/preview${query}`,
        {
          method: 'POST',
          signal: input.signal,
          headers: { 'X-CSRF-Token': input.csrfToken },
        },
      );
    } catch (error) {
      return rethrowClipLibraryError(error);
    }
    const mediaType =
      response.headers
        .get('Content-Type')
        ?.split(';', 1)[0]
        ?.trim()
        .toLowerCase() ?? '';
    const responseVersion =
      response.headers.get('X-Clip-Version')?.trim() ?? '';
    const responseSha =
      response.headers.get('X-Clip-Sha256')?.trim().toLowerCase() ?? '';
    const responsePreview =
      response.headers.get('X-Review-Preview')?.trim().toLowerCase() ?? null;
    const frameHeader = response.headers.get('X-Frame-Time-Ms')?.trim() ?? null;
    const invalid = (message: string): never => {
      throw new ApiError(
        message,
        response.status,
        'INVALID_PREVIEW_RESPONSE',
        false,
        null,
      );
    };
    if (responseVersion !== versionId)
      return invalid('Сервер вернул просмотр другой версии.');
    if (!/^[0-9a-f]{64}$/.test(responseSha))
      return invalid('Сервер не подтвердил SHA-256 версии.');
    if (responseSha !== expectedSha256)
      return invalid('SHA-256 просмотра не совпадает с выбранной версией.');
    if (mediaType !== (kind === 'video' ? 'video/mp4' : 'image/jpeg'))
      return invalid(
        kind === 'video'
          ? 'Сервер вернул не MP4 для уменьшенного просмотра.'
          : 'Сервер вернул не JPEG для кадра.',
      );
    if (responsePreview !== null && !UUID_PATTERN.test(responsePreview))
      return invalid('Сервер вернул некорректный идентификатор просмотра.');
    let frameTimeMs: number | null = null;
    if (frameHeader !== null) {
      if (!/^\d+$/.test(frameHeader))
        return invalid('Сервер вернул некорректную метку кадра.');
      frameTimeMs = Number(frameHeader);
      if (!Number.isSafeInteger(frameTimeMs))
        return invalid('Метка кадра выходит за допустимый диапазон.');
    }
    if (kind === 'video' && responsePreview === null)
      return invalid('Сервер не вернул идентификатор просмотра.');
    if (kind === 'frame' && frameTimeMs === null)
      return invalid('Сервер не вернул фактическую метку кадра.');
    return {
      kind,
      versionId: responseVersion,
      sha256: responseSha,
      previewId: responsePreview,
      frameTimeMs,
      mediaType,
      blob: await response.blob(),
    };
  }
  listSources(
    workId: string,
    signal?: AbortSignal,
  ): Promise<RemoteSourceView[]> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/sources`,
      'GET',
      undefined,
      undefined,
      signal,
    );
  }
  getSource(
    workId: string,
    sourceId: string,
    signal?: AbortSignal,
  ): Promise<RemoteSourceView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/sources/${encodeURIComponent(sourceId)}`,
      'GET',
      undefined,
      undefined,
      signal,
    );
  }
  createSource(
    workId: string,
    input: RemoteSourceCreateInput,
    csrfToken: string,
    signal?: AbortSignal,
  ): Promise<RemoteSourceAcceptedView> {
    const idempotencyKey = input.idempotencyKey?.trim();
    return this.json(
      `/works/${encodeURIComponent(workId)}/sources`,
      'POST',
      {
        kind: input.kind,
        url: input.url,
        role: input.role,
        ...(input.filename?.trim() ? { filename: input.filename.trim() } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
      },
      csrfToken,
      signal,
      idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
    );
  }
  async replaceSourceUrl(
    workId: string,
    sourceId: string,
    expectedRevision: number,
    input: RemoteSourceReplaceInput,
    csrfToken: string,
    signal?: AbortSignal,
  ): Promise<RemoteSourceAcceptedView> {
    const idempotencyKey = input.idempotencyKey?.trim();
    try {
      return await this.json(
        `/works/${encodeURIComponent(workId)}/sources/${encodeURIComponent(sourceId)}/url`,
        'POST',
        {
          url: input.url,
          expectedRevision,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        },
        csrfToken,
        signal,
        {
          'If-Match': `"${expectedRevision}"`,
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 412) {
        const details = sourceConflictDetails(error.payload);
        throw new SourceRevisionConflictError(
          error,
          details.currentRevision ?? expectedRevision,
          details.current,
        );
      }
      throw error;
    }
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
  getRecognitionPlan(
    workId: string,
    input: RecognitionScopeSelectionInput,
    signal?: AbortSignal,
  ): Promise<RecognitionScopePlanView> {
    const query = new URLSearchParams({
      sourceArtifactId: input.sourceArtifactId,
      mode: input.mode,
    });
    if (input.trackIndex !== undefined)
      query.set('trackIndex', String(input.trackIndex));
    if (input.streamIndex !== undefined)
      query.set('streamIndex', String(input.streamIndex));
    if (input.startMs !== undefined)
      query.set('startMs', String(input.startMs));
    if (input.endMs !== undefined) query.set('endMs', String(input.endMs));
    return this.json(
      `/works/${encodeURIComponent(workId)}/recognition/plan?${query.toString()}`,
      'GET',
      undefined,
      undefined,
      signal,
    );
  }
  executeRecognition(
    workId: string,
    input: RecognitionExecuteInput,
    csrfToken: string,
    idempotencyKey: string,
  ): Promise<RecognitionExecutionView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/recognition/execute`,
      'POST',
      input,
      csrfToken,
      undefined,
      { 'Idempotency-Key': idempotencyKey },
    );
  }
  getRecognitionOperation(
    workId: string,
    operationId: string,
  ): Promise<RecognitionOperationView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/recognition/operations/${encodeURIComponent(operationId)}`,
      'GET',
    );
  }
  cancelRecognition(
    workId: string,
    operationId: string,
    csrfToken: string,
  ): Promise<RecognitionOperationView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/recognition/operations/${encodeURIComponent(operationId)}/cancel`,
      'POST',
      {},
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
    return this.getFrameResult(
      workId,
      sourceArtifactId,
      positionMs,
      direction,
      signal,
      'highlights',
    );
  }
  getPreviewFrame(
    workId: string,
    sourceArtifactId: string,
    positionMs: number,
    direction: HighlightFrameDirection,
    signal?: AbortSignal,
  ): Promise<HighlightFrameResult> {
    return this.getFrameResult(
      workId,
      sourceArtifactId,
      positionMs,
      direction,
      signal,
      'previews',
    );
  }
  private async getFrameResult(
    workId: string,
    sourceArtifactId: string,
    positionMs: number,
    direction: HighlightFrameDirection,
    signal: AbortSignal | undefined,
    resource: 'highlights' | 'previews',
  ): Promise<HighlightFrameResult> {
    const query = new URLSearchParams({
      sourceArtifactId,
      positionMs: String(positionMs),
      direction,
    });
    const response = await this.send(
      `/works/${encodeURIComponent(workId)}/${resource}/frames?${query.toString()}`,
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
  async createPreviewThumbnails(
    workId: string,
    input: PreviewThumbnailInput,
    csrfToken: string,
    signal?: AbortSignal,
  ): Promise<PreviewThumbnailView[]> {
    const response = await this.send(
      `/works/${encodeURIComponent(workId)}/previews/thumbnails`,
      {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify(input),
      },
    );
    const payload: unknown = await response.json();
    if (Array.isArray(payload)) return payload as PreviewThumbnailView[];
    const record = objectValue(payload);
    if (record && Array.isArray(record.items))
      return record.items as PreviewThumbnailView[];
    throw new Error('Сервер не вернул миниатюры.');
  }
  createSourceWindow(
    workId: string,
    input: SourceWindowInput,
    csrfToken: string,
    signal?: AbortSignal,
  ): Promise<SourceWindowPreviewView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/previews/source-windows`,
      'POST',
      input,
      csrfToken,
      signal,
    );
  }
  async getPreviewContent(
    workId: string,
    contentUrl: string,
    signal?: AbortSignal,
  ): Promise<Blob> {
    const response = await this.send(previewContentPath(workId, contentUrl), {
      method: 'GET',
      signal,
    });
    const mediaType = response.headers.get('content-type') ?? '';
    if (/^(?:text\/|application\/(?:json|xhtml\+xml|xml))\b/i.test(mediaType))
      throw new ApiError(
        'Ссылка вернула страницу, а не медиа.',
        response.status,
        'SOURCE_RESPONSE_NOT_MEDIA',
        false,
        null,
      );
    return response.blob();
  }
  getSourceWindowContent(
    workId: string,
    previewId: string,
    signal?: AbortSignal,
  ): Promise<Blob> {
    return this.getPreviewContent(
      workId,
      `/api/v1/works/${encodeURIComponent(workId)}/previews/source-windows/${encodeURIComponent(previewId)}/content`,
      signal,
    );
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
  queueEpisodeSelection(
    workId: string,
    input: EpisodeSelectionInput,
    csrfToken: string,
    key: string,
  ): Promise<BackgroundRenderAcceptedView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/episode-selections`,
      'POST',
      input,
      csrfToken,
      undefined,
      { 'Idempotency-Key': key },
    );
  }
  selectClipCandidates(
    workId: string,
    input: ClipCandidateSelectionInput,
    csrfToken: string,
    signal?: AbortSignal,
  ): Promise<ClipCandidateSelectionResultView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/clip-selections`,
      'POST',
      input,
      csrfToken,
      signal,
    );
  }
  listCaptionFonts(): Promise<CaptionFontView[]> {
    return this.json('/caption-fonts', 'GET');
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
  createBannerFrame(
    workId: string,
    input: BannerFrameInput,
    csrfToken: string,
    signal?: AbortSignal,
  ): Promise<AcceptedMediaView> {
    return this.json(
      `/works/${encodeURIComponent(workId)}/banner-frames`,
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
