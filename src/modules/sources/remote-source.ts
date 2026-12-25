import { createHash, randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type {
  CreateRemoteSourceRequest,
  ReplaceRemoteSourceRequest,
  SourceAllowedAction,
  SourceCreateResponse,
  SourceFailureView,
  SourceInputKind,
  SourceMediaView,
  SourceProgressView,
  SourceRequestKind,
  SourceRole,
  SourceRunView,
  SourceStatus,
  SourceView,
} from '../../contracts/source.js';
import type { ArtifactRegistry } from './accepted-object.js';
import type { AcceptedMedia } from './media-intake.js';
import type { WorkArtifactRepository } from './work-artifacts.js';

export type {
  SourceAllowedAction,
  SourceCreateResponse,
  SourceInputKind,
  SourceRole,
  SourceStatus,
  SourceView,
} from '../../contracts/source.js';

export type RemoteSourceErrorCode =
  | 'SOURCE_INVALID_URL'
  | 'SOURCE_HOST_BLOCKED'
  | 'SOURCE_REDIRECT_LIMIT'
  | 'SOURCE_REDIRECT_INVALID'
  | 'SOURCE_TIMEOUT'
  | 'SOURCE_LIMIT_EXCEEDED'
  | 'SOURCE_UNSUPPORTED_ENCODING'
  | 'SOURCE_ABORTED'
  | 'SOURCE_TRANSPORT_ERROR'
  | 'SOURCE_DNS_FAILED'
  | 'SOURCE_URL_EXPIRED'
  | 'SOURCE_NOT_FOUND'
  | 'SOURCE_RESPONSE_NOT_MEDIA'
  | 'CORRUPT_MEDIA'
  | 'SOURCE_RANGE_CONFLICT'
  | 'SOURCE_UPSTREAM_REJECTED'
  | 'SOURCE_UPSTREAM_UNAVAILABLE'
  | 'SOURCE_INCOMPLETE'
  | 'SOURCE_NOT_CONFIGURED'
  | 'SOURCE_CREDENTIAL_INVALID'
  | 'SOURCE_IMPORT_NOT_FOUND'
  | 'SOURCE_IDEMPOTENCY_CONFLICT'
  | 'SOURCE_INVALID_REQUEST';

const transientCodes = new Set<RemoteSourceErrorCode>([
  'SOURCE_TIMEOUT',
  'SOURCE_ABORTED',
  'SOURCE_TRANSPORT_ERROR',
  'SOURCE_DNS_FAILED',
  'SOURCE_UPSTREAM_UNAVAILABLE',
  'SOURCE_INCOMPLETE',
]);

export class RemoteSourceError extends Error {
  readonly retryable: boolean;

  constructor(
    readonly code: RemoteSourceErrorCode,
    options: { retryable?: boolean } = {},
  ) {
    super(code);
    this.retryable = options.retryable ?? transientCodes.has(code);
  }
}

export class SourceRevisionConflict extends Error {
  readonly code = 'SOURCE_REVISION_CONFLICT';

  constructor(
    readonly currentRevision: number,
    readonly current: SourceView,
  ) {
    super('SOURCE_REVISION_CONFLICT');
  }
}

export type RemoteImportAttemptInactiveReason = 'cancelled' | 'stale';

export class RemoteImportAttemptInactiveError extends Error {
  constructor(readonly reason: RemoteImportAttemptInactiveReason = 'stale') {
    super('REMOTE_IMPORT_ATTEMPT_INACTIVE');
  }
}

export interface NormalizedSourceUrl {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly fingerprint: string;
}

export interface SourceUrlNormalizer {
  normalize(value: string): NormalizedSourceUrl;
}

export interface RemoteHttpRange {
  readonly offsetBytes: number;
  readonly ifRange: string;
}

export interface RemoteHttpRequest {
  readonly url: string;
  readonly range?: RemoteHttpRange;
  readonly maxBodyBytes: number;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface RemoteContentRange {
  readonly start: number;
  readonly end: number;
  readonly total: number | null;
}

export interface RemoteHttpResponse {
  readonly statusCode: number;
  readonly contentType: string | null;
  readonly contentLength: number | null;
  readonly contentRange: RemoteContentRange | null;
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly versionIdentity: string | null;
  readonly body: AsyncIterable<Uint8Array>;
  dispose(): void;
}

export interface RemoteSourceHttpClient {
  open(input: RemoteHttpRequest): Promise<RemoteHttpResponse>;
}

export interface SourceAdapterInput {
  readonly requestedKind: SourceRequestKind;
  readonly url: NormalizedSourceUrl;
}

export interface SourceAdapterResolution {
  readonly inputKind: SourceInputKind;
  readonly provider: string | null;
  readonly adapterVersion: string | null;
  readonly outcome: 'fetch' | 'manual';
  readonly fetchUrl?: string;
  readonly filename?: string;
}

export interface SourceAdapter {
  readonly provider: string;
  readonly adapterVersion: string;
  supports(input: SourceAdapterInput): boolean;
  resolve(input: SourceAdapterInput): SourceAdapterResolution;
}

export interface SourceCredentialMaterial {
  readonly keyId: string;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
}

export interface SourceCredentialRecord extends SourceCredentialMaterial {
  readonly id: string;
  readonly sourceId: string;
  readonly sourceRevision: number;
  readonly urlFingerprint: string;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
}

export interface SourceCredentialCodec {
  encrypt(input: {
    plaintext: string;
    sourceId: string;
    sourceRevision: number;
    urlFingerprint: string;
  }): SourceCredentialMaterial;
  decrypt(
    record: SourceCredentialRecord,
    expected: {
      sourceId: string;
      sourceRevision: number;
      urlFingerprint: string;
    },
  ): string;
}

export interface SourceWorkAccess {
  hasWork(workId: string, actorId: string): Promise<boolean>;
}

export interface CreateManualSourceRecord {
  readonly id: string;
  readonly workId: string;
  readonly actorId: string;
  readonly inputKind: SourceInputKind;
  readonly role: SourceRole;
  readonly host: string;
  readonly urlFingerprint: string;
  readonly filename: string | null;
  readonly requestKey: string | null;
  readonly requestFingerprint: string;
}

export interface ReplaceSourceUrlRecord {
  readonly sourceId: string;
  readonly workId: string;
  readonly actorId: string;
  readonly expectedRevision: number;
  readonly ifMatchRevision: number | null;
  readonly inputKind: SourceInputKind;
  readonly provider: string;
  readonly adapterVersion: string;
  readonly host: string;
  readonly urlFingerprint: string;
  readonly filename: string;
  readonly requestKey: string | null;
  readonly requestFingerprint: string;
  readonly fetchUrl: string;
  readonly credentialExpiresAt: Date;
}

export interface SourceRepository {
  createManual(input: CreateManualSourceRecord): Promise<{
    source: SourceView;
    created: boolean;
  }>;
  get(
    workId: string,
    sourceId: string,
    actorId: string,
  ): Promise<SourceView | undefined>;
  list(workId: string, actorId: string): Promise<SourceView[]>;
  getCredential(id: string): Promise<SourceCredentialRecord | undefined>;
  revokeCredential(id: string): Promise<void>;
  replaceUrl?(input: ReplaceSourceUrlRecord): Promise<SourceView>;
}

export interface RemoteImportJob {
  readonly id: string;
  readonly sourceId: string;
  readonly sourceRevision: number;
  readonly workId: string;
  readonly actorId: string;
  readonly credentialId: string;
  readonly role: SourceRole;
  readonly status: SourceStatus;
  readonly stagingKey: string | null;
  readonly bytesReceived: number;
  readonly bytesConsumed: number;
  readonly totalBytes: number | null;
  readonly versionIdentity: string | null;
  readonly sha256: string | null;
  readonly attemptNo: number;
  readonly artifactId: string | null;
  readonly failureCode: string | null;
  readonly runId: string;
  readonly stepId: string;
  readonly firstStartedAt: Date | null;
  readonly host: string;
  readonly urlFingerprint: string;
  readonly provider: string | null;
  readonly adapterVersion: string | null;
  readonly filename: string;
}

export interface RemoteImportCheckpoint {
  readonly stagingKey: string;
  readonly bytesCommitted: number;
  readonly bytesConsumed: number;
  readonly totalBytes: number | null;
  readonly versionIdentity: string | null;
  readonly sha256: string;
}

export interface RemoteIntakeRepositories {
  readonly artifacts: ArtifactRegistry;
  readonly links: WorkArtifactRepository;
}

export interface FinalizeRemoteImportInput {
  readonly importId: string;
  readonly sourceRevision: number;
  readonly stepId: string;
  readonly attemptId: string;
  readonly workerId: string;
  readonly acceptedAt: Date;
  readonly signal?: AbortSignal;
  readonly accept: (
    repositories: RemoteIntakeRepositories,
  ) => Promise<AcceptedMedia>;
}

export interface FinalizedRemoteImport {
  readonly media: AcceptedMedia;
  readonly sha256: string;
}

export interface RemoteImportRepository {
  findByStepId(stepId: string): Promise<RemoteImportJob | undefined>;
  beginAttempt(importId: string, now: Date): Promise<RemoteImportJob>;
  updateCheckpoint(
    importId: string,
    checkpoint: RemoteImportCheckpoint,
    expectedAttemptNo?: number,
  ): Promise<void>;
  finalizeAccepted(
    input: FinalizeRemoteImportInput,
  ): Promise<FinalizedRemoteImport>;
  markRetryableFailure(
    importId: string,
    failureCode: string,
    expectedAttemptNo?: number,
  ): Promise<void>;
  markTerminalFailure(
    importId: string,
    status: 'failed' | 'expired',
    failureCode: string,
    expectedAttemptNo?: number,
  ): Promise<void>;
}

export interface RemoteImportEnqueuer {
  enqueue(input: {
    sourceId: string;
    workId: string;
    actorId: string;
    inputKind: SourceInputKind;
    provider: string;
    adapterVersion: string;
    role: SourceRole;
    host: string;
    urlFingerprint: string;
    filename: string;
    requestKey: string | null;
    requestFingerprint: string;
    fetchUrl: string;
    credentialExpiresAt: Date;
  }): Promise<SourceView>;
}

export class SourceAdapterRegistry {
  constructor(private readonly adapters: readonly SourceAdapter[]) {}

  resolve(input: SourceAdapterInput): SourceAdapterResolution {
    for (const adapter of this.adapters) {
      if (!adapter.supports(input)) continue;
      const resolution = adapter.resolve(input);
      if (
        resolution.outcome === 'fetch' &&
        (typeof resolution.fetchUrl !== 'string' ||
          resolution.fetchUrl.length === 0 ||
          resolution.provider === null ||
          resolution.adapterVersion === null)
      )
        throw new RemoteSourceError('SOURCE_INVALID_URL');
      return resolution;
    }
    return {
      inputKind:
        input.requestedKind === 'auto' ? 'unknown' : input.requestedKind,
      provider: null,
      adapterVersion: null,
      outcome: 'manual',
    };
  }
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeFilename(value: string): string {
  const name = basename(value.replaceAll('\\', '/')).trim();
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name.length > 255 ||
    hasControlCharacters(name)
  )
    throw new RemoteSourceError('SOURCE_INVALID_REQUEST');
  return name;
}

function requestFingerprint(input: {
  requestedKind: SourceRequestKind;
  inputKind: SourceInputKind;
  urlFingerprint: string;
  fetchUrlFingerprint: string;
  role: SourceRole;
  filename: string | null;
  provider: string | null;
  adapterVersion: string | null;
}): string {
  return createHash('sha256')
    .update(JSON.stringify({ version: 1, ...input }))
    .digest('hex');
}

function replaceRequestFingerprint(input: {
  sourceId: string;
  expectedRevision: number;
  ifMatchRevision: number | null;
  inputKind: SourceInputKind;
  urlFingerprint: string;
  fetchUrlFingerprint: string;
  filename: string;
  provider: string | null;
  adapterVersion: string | null;
}): string {
  return createHash('sha256')
    .update(JSON.stringify({ version: 1, operation: 'replaceUrl', ...input }))
    .digest('hex');
}

export interface CreateSourceResult {
  readonly statusCode: 201 | 202;
  readonly source: SourceCreateResponse;
}

export class RemoteSourceService {
  constructor(
    private readonly works: SourceWorkAccess,
    private readonly sources: SourceRepository,
    private readonly adapters: SourceAdapterRegistry,
    private readonly urls: SourceUrlNormalizer,
    private readonly remoteImports: RemoteImportEnqueuer,
    private readonly now: () => Date = () => new Date(),
    private readonly credentialTtlMs: number = 60 * 60_000,
  ) {}

  async create(
    workId: string,
    actorId: string,
    request: CreateRemoteSourceRequest,
  ): Promise<CreateSourceResult> {
    if (!(await this.works.hasWork(workId, actorId)))
      throw new RemoteSourceError('SOURCE_NOT_FOUND');
    const sourceId = `source-${
      request.idempotencyKey
        ? createHash('sha256')
            .update(`${workId}\0${actorId}\0${request.idempotencyKey}`)
            .digest('hex')
            .slice(0, 32)
        : randomUUID()
    }`;
    const normalized = this.urls.normalize(request.url);
    const resolution = this.adapters.resolve({
      requestedKind: request.kind,
      url: normalized,
    });
    const providedFilename = request.filename
      ? normalizeFilename(request.filename)
      : null;
    if (resolution.outcome === 'manual') {
      const filename = providedFilename ?? resolution.filename ?? null;
      const fingerprint = requestFingerprint({
        requestedKind: request.kind,
        inputKind: resolution.inputKind,
        urlFingerprint: normalized.fingerprint,
        fetchUrlFingerprint: normalized.fingerprint,
        role: request.role,
        filename,
        provider: resolution.provider,
        adapterVersion: resolution.adapterVersion,
      });
      const created = await this.sources.createManual({
        id: sourceId,
        workId,
        actorId,
        inputKind: resolution.inputKind,
        role: request.role,
        host: normalized.host,
        urlFingerprint: normalized.fingerprint,
        filename,
        requestKey: request.idempotencyKey ?? null,
        requestFingerprint: fingerprint,
      });
      return {
        statusCode: 201,
        source: sourceCreateResponse(created.source),
      };
    }

    const effective = this.urls.normalize(
      resolution.fetchUrl ?? normalized.url,
    );
    const filename =
      providedFilename ??
      (resolution.filename ? normalizeFilename(resolution.filename) : null) ??
      'remote-source.bin';
    const fingerprint = requestFingerprint({
      requestedKind: request.kind,
      inputKind: resolution.inputKind,
      urlFingerprint: normalized.fingerprint,
      fetchUrlFingerprint: effective.fingerprint,
      role: request.role,
      filename,
      provider: resolution.provider,
      adapterVersion: resolution.adapterVersion,
    });
    const source = await this.remoteImports.enqueue({
      sourceId,
      workId,
      actorId,
      inputKind: resolution.inputKind,
      provider: resolution.provider as string,
      adapterVersion: resolution.adapterVersion as string,
      role: request.role,
      host: normalized.host,
      urlFingerprint: normalized.fingerprint,
      filename,
      requestKey: request.idempotencyKey ?? null,
      requestFingerprint: fingerprint,
      fetchUrl: effective.url,
      credentialExpiresAt: new Date(
        this.now().getTime() + this.credentialTtlMs,
      ),
    });
    return { statusCode: 202, source: sourceCreateResponse(source) };
  }

  async get(workId: string, sourceId: string, actorId: string) {
    const source = await this.sources.get(workId, sourceId, actorId);
    if (!source) throw new RemoteSourceError('SOURCE_NOT_FOUND');
    return source;
  }

  async replace(
    workId: string,
    sourceId: string,
    actorId: string,
    request: ReplaceRemoteSourceRequest,
  ): Promise<{ statusCode: 202; source: SourceCreateResponse }> {
    if (!(await this.works.hasWork(workId, actorId)))
      throw new RemoteSourceError('SOURCE_NOT_FOUND');
    if (!this.sources.replaceUrl)
      throw new RemoteSourceError('SOURCE_NOT_CONFIGURED');
    const normalized = this.urls.normalize(request.url);
    const resolution = this.adapters.resolve({
      requestedKind: 'directFile',
      url: normalized,
    });
    if (
      resolution.outcome !== 'fetch' ||
      resolution.provider === null ||
      resolution.adapterVersion === null
    )
      throw new RemoteSourceError('SOURCE_NOT_CONFIGURED');
    const effective = this.urls.normalize(
      resolution.fetchUrl ?? normalized.url,
    );
    const filename =
      (resolution.filename ? normalizeFilename(resolution.filename) : null) ??
      'remote-source.bin';
    const fingerprint = replaceRequestFingerprint({
      sourceId,
      expectedRevision: request.expectedRevision,
      ifMatchRevision: request.ifMatchRevision ?? null,
      inputKind: resolution.inputKind,
      urlFingerprint: normalized.fingerprint,
      fetchUrlFingerprint: effective.fingerprint,
      filename,
      provider: resolution.provider,
      adapterVersion: resolution.adapterVersion,
    });
    const source = await this.sources.replaceUrl({
      sourceId,
      workId,
      actorId,
      expectedRevision: request.expectedRevision,
      ifMatchRevision: request.ifMatchRevision ?? null,
      inputKind: resolution.inputKind,
      provider: resolution.provider,
      adapterVersion: resolution.adapterVersion,
      host: normalized.host,
      urlFingerprint: normalized.fingerprint,
      filename,
      requestKey: request.idempotencyKey ?? null,
      requestFingerprint: fingerprint,
      fetchUrl: effective.url,
      credentialExpiresAt: new Date(
        this.now().getTime() + this.credentialTtlMs,
      ),
    });
    return { statusCode: 202, source: sourceCreateResponse(source) };
  }

  async list(workId: string, actorId: string): Promise<SourceView[]> {
    if (!(await this.works.hasWork(workId, actorId)))
      throw new RemoteSourceError('SOURCE_NOT_FOUND');
    return this.sources.list(workId, actorId);
  }
}

export function sourceCreateResponse(source: SourceView): SourceCreateResponse {
  return {
    ...source,
    runId: source.run?.runId ?? null,
    statusUrl: source.run?.statusUrl ?? null,
  };
}

const failureMessages: Readonly<Record<string, string>> = {
  SOURCE_HOST_BLOCKED: 'Адрес источника запрещён сетевой политикой.',
  SOURCE_RESPONSE_NOT_MEDIA: 'По ссылке получена страница или не медиафайл.',
  SOURCE_URL_EXPIRED: 'Срок действия ссылки истёк. Укажите новый адрес.',
  SOURCE_NOT_FOUND: 'Файл по ссылке не найден.',
  SOURCE_TIMEOUT: 'Передача источника превысила ограничение времени.',
  SOURCE_LIMIT_EXCEEDED: 'Источник превысил допустимый размер или лимит диска.',
  SOURCE_REDIRECT_LIMIT: 'Слишком много перенаправлений источника.',
  SOURCE_UNSUPPORTED_ENCODING: 'Сжатая передача источника не поддерживается.',
  CORRUPT_MEDIA: 'Полученный файл повреждён или не декодируется.',
  SOURCE_RANGE_CONFLICT: 'Сервер не подтвердил совместимый диапазон загрузки.',
};

export function sourceAllowedActions(
  status: SourceStatus,
  failureCode: string | null,
): SourceAllowedAction[] {
  if (status === 'needs_manual_upload')
    return ['upload_local_file', 'replace_url'];
  if (status === 'accepted') return ['open_source'];
  if (status === 'expired') return ['replace_url'];
  if (status !== 'failed') return [];
  if (failureCode === 'SOURCE_RESPONSE_NOT_MEDIA')
    return ['open_source', 'upload_local_file'];
  if (failureCode === 'SOURCE_URL_EXPIRED') return ['replace_url'];
  if (
    failureCode === 'SOURCE_TIMEOUT' ||
    failureCode === 'SOURCE_DNS_FAILED' ||
    failureCode === 'SOURCE_ABORTED' ||
    failureCode === 'SOURCE_UPSTREAM_UNAVAILABLE' ||
    failureCode === 'SOURCE_TRANSPORT_ERROR' ||
    failureCode === 'SOURCE_INCOMPLETE'
  )
    return ['retry', 'replace_url', 'upload_local_file'];
  return ['upload_local_file', 'replace_url'];
}

export function sourceFailureView(
  status: SourceStatus,
  failureCode: string | null,
): SourceFailureView | null {
  if (!failureCode || status === 'accepted' || status === 'needs_manual_upload')
    return null;
  return {
    code: failureCode,
    message: failureMessages[failureCode] ?? 'Не удалось получить источник.',
    retryable: transientCodes.has(failureCode as RemoteSourceErrorCode),
    actions: sourceAllowedActions(status, failureCode),
  };
}

export function encodeVersionIdentity(input: {
  etag: string | null;
  lastModified: string | null;
}): string | null {
  const etag = input.etag?.trim();
  if (etag && !/^W\//i.test(etag)) return `etag:${etag}`;
  const lastModified = input.lastModified?.trim();
  if (lastModified && Number.isFinite(Date.parse(lastModified)))
    return `last-modified:${lastModified}`;
  return null;
}

export function ifRangeForVersion(identity: string): string | null {
  if (identity.startsWith('etag:')) return identity.slice(5);
  if (identity.startsWith('last-modified:')) return identity.slice(14);
  return null;
}

export type { SourceMediaView, SourceProgressView, SourceRunView };
