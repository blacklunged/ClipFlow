export const sourceInputKinds = [
  'directFile',
  'videoPage',
  'taskPage',
  'unknown',
] as const;

export type SourceInputKind = (typeof sourceInputKinds)[number];
export type SourceRequestKind =
  'auto' | 'directFile' | 'videoPage' | 'taskPage';

export const sourceStatuses = [
  'needs_manual_upload',
  'queued',
  'fetching',
  'validating',
  'accepted',
  'failed',
  'expired',
] as const;

export type SourceStatus = (typeof sourceStatuses)[number];
export type SourceRole = 'video' | 'audio' | 'image';
export type SourceAllowedAction =
  'replace_url' | 'upload_local_file' | 'retry' | 'open_source';

export interface SourceProgressView {
  readonly bytesReceived: number;
  readonly totalBytes: number | null;
  readonly attemptNo: number;
}

export interface SourceRunView extends SourceProgressView {
  readonly runId: string;
  readonly stepId: string;
  readonly status: string;
  readonly statusUrl: string;
}

export interface SourceMediaView {
  readonly artifactId: string;
  readonly linkId: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly mediaType: string;
  readonly filename: string;
  readonly durationMs: number | null;
  readonly role: SourceRole;
  readonly origin: 'remoteFile';
}

export interface SourceFailureView {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly actions: readonly SourceAllowedAction[];
}

export interface SourceView {
  readonly sourceId: string;
  readonly workId: string;
  readonly revision: number;
  readonly inputKind: SourceInputKind;
  readonly provider: string | null;
  readonly adapterVersion: string | null;
  readonly status: SourceStatus;
  readonly role: SourceRole;
  readonly host: string;
  readonly urlFingerprint: string;
  readonly filename: string | null;
  readonly credentialExpiresAt: string | null;
  readonly run: SourceRunView | null;
  readonly progress: SourceProgressView | null;
  readonly media: SourceMediaView | null;
  readonly failure: SourceFailureView | null;
  readonly allowedActions: readonly SourceAllowedAction[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SourceCreateResponse extends SourceView {
  readonly runId: string | null;
  readonly statusUrl: string | null;
}

export interface CreateRemoteSourceRequest {
  readonly kind: SourceRequestKind;
  readonly url: string;
  readonly role: SourceRole;
  readonly filename?: string;
  readonly idempotencyKey?: string;
}

export class SourceRequestError extends Error {
  constructor(
    readonly code: 'INVALID_SOURCE_REQUEST',
    readonly field: string,
  ) {
    super(`${code}: ${field}`);
  }
}

const requestKeys = new Set([
  'kind',
  'url',
  'role',
  'filename',
  'idempotencyKey',
]);

function invalid(field: string): never {
  throw new SourceRequestError('INVALID_SOURCE_REQUEST', field);
}

export function parseCreateRemoteSourceRequest(
  value: unknown,
  headerIdempotencyKey?: string,
): CreateRemoteSourceRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid('body');
  const input = value as Record<string, unknown>;
  for (const key of Object.keys(input)) if (!requestKeys.has(key)) invalid(key);
  if (
    input.kind !== 'auto' &&
    input.kind !== 'directFile' &&
    input.kind !== 'videoPage' &&
    input.kind !== 'taskPage'
  )
    invalid('kind');
  if (typeof input.url !== 'string' || input.url.length === 0) invalid('url');
  if (
    input.role !== 'video' &&
    input.role !== 'audio' &&
    input.role !== 'image'
  )
    invalid('role');
  if (
    input.filename !== undefined &&
    (typeof input.filename !== 'string' ||
      input.filename.length === 0 ||
      input.filename.length > 255)
  )
    invalid('filename');
  if (
    input.idempotencyKey !== undefined &&
    (typeof input.idempotencyKey !== 'string' ||
      !input.idempotencyKey.trim() ||
      input.idempotencyKey.length > 128)
  )
    invalid('idempotencyKey');
  const bodyKey =
    typeof input.idempotencyKey === 'string'
      ? input.idempotencyKey.trim()
      : undefined;
  const headerKey = headerIdempotencyKey?.trim() || undefined;
  if (headerIdempotencyKey !== undefined && headerIdempotencyKey.length > 128)
    invalid('idempotencyKey');
  if (headerKey && bodyKey && headerKey !== bodyKey) invalid('idempotencyKey');
  return {
    kind: input.kind,
    url: input.url,
    role: input.role,
    ...(input.filename === undefined
      ? {}
      : { filename: input.filename as string }),
    ...(bodyKey || headerKey
      ? { idempotencyKey: (bodyKey ?? headerKey) as string }
      : {}),
  };
}
