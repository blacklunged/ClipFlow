export const OBJECT_BACKENDS = ['local', 's3'] as const;

export type ObjectBackend = (typeof OBJECT_BACKENDS)[number];

/**
 * Durable identity of accepted bytes. The storage key, bucket and provider URL stay
 * inside the infrastructure adapter and never reach the HTTP layer.
 */
export interface ObjectRef {
  readonly id: string;
  readonly backend: ObjectBackend;
  readonly key: string;
  readonly versionId: string | null;
  readonly etag: string | null;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface ObjectHead {
  readonly ref: ObjectRef;
  readonly mediaType: string | null;
  readonly lastModified: string | null;
}

/** Inclusive byte range. `endBytes` is the offset of the last byte. */
export interface ByteRange {
  readonly startBytes: number;
  readonly endBytes: number;
}

export interface PutObjectRequest {
  readonly id: string;
  readonly body: AsyncIterable<Uint8Array>;
  readonly mediaType: string;
  readonly sizeBytes?: number;
  readonly sha256?: string;
  readonly key?: string;
  readonly signal?: AbortSignal;
}

export interface MaterializeOptions {
  readonly directory: string;
  readonly filename?: string;
  readonly signal?: AbortSignal;
}

export interface MaterializedObject {
  readonly ref: ObjectRef;
  readonly path: string;
  cleanup(): Promise<void>;
}

export type ObjectStorageErrorCode =
  | 'INVALID_REQUEST'
  | 'NOT_FOUND'
  | 'CHECKSUM_MISMATCH'
  | 'SIZE_MISMATCH'
  | 'VERSION_MISMATCH'
  | 'RANGE_INVALID'
  | 'UNAVAILABLE'
  | 'ABORTED';

export class ObjectStorageError extends Error {
  constructor(
    readonly code: ObjectStorageErrorCode,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

/**
 * Port that owns accepted bytes. Writes are streaming and never load a whole
 * object into memory; accepted keys are immutable, so a retry cannot overwrite
 * bytes that are already referenced by history.
 */
export interface ObjectStorage {
  put(request: PutObjectRequest): Promise<ObjectRef>;
  head(ref: ObjectRef, signal?: AbortSignal): Promise<ObjectHead>;
  openRange(
    ref: ObjectRef,
    range: ByteRange,
    signal?: AbortSignal,
  ): AsyncIterable<Uint8Array>;
  materialize(
    ref: ObjectRef,
    options: MaterializeOptions,
  ): Promise<MaterializedObject>;
  remove(ref: ObjectRef): Promise<void>;
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,1023}$/;

export function isSha256(value: string): boolean {
  return SHA256_PATTERN.test(value);
}

export function isValidObjectKey(key: string): boolean {
  if (!KEY_PATTERN.test(key)) return false;
  if (key.includes('//') || key.endsWith('/')) return false;
  return !key.split('/').some((segment) => segment === '.' || segment === '..');
}

/** Deterministic key under a fixed prefix. The artifact id is already unique. */
export function objectKeyFor(prefix: string, id: string): string {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
  if (!cleanPrefix || !isValidObjectKey(cleanPrefix))
    throw new ObjectStorageError('INVALID_REQUEST', 'invalid key prefix');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id))
    throw new ObjectStorageError('INVALID_REQUEST', 'invalid object id');
  return `${cleanPrefix}/${id}`;
}

function requireNonNegativeInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new ObjectStorageError('INVALID_REQUEST', field);
  return value;
}

export function validateObjectRef(ref: ObjectRef): ObjectRef {
  if (typeof ref.id !== 'string' || ref.id.length === 0)
    throw new ObjectStorageError('INVALID_REQUEST', 'id');
  if (!OBJECT_BACKENDS.includes(ref.backend))
    throw new ObjectStorageError('INVALID_REQUEST', 'backend');
  if (typeof ref.key !== 'string' || !isValidObjectKey(ref.key))
    throw new ObjectStorageError('INVALID_REQUEST', 'key');
  if (!isSha256(ref.sha256))
    throw new ObjectStorageError('INVALID_REQUEST', 'sha256');
  requireNonNegativeInteger(ref.sizeBytes, 'sizeBytes');
  if (ref.versionId !== null && typeof ref.versionId !== 'string')
    throw new ObjectStorageError('INVALID_REQUEST', 'versionId');
  if (ref.etag !== null && typeof ref.etag !== 'string')
    throw new ObjectStorageError('INVALID_REQUEST', 'etag');
  return ref;
}

export function normalizeByteRange(
  range: ByteRange,
  sizeBytes: number,
): ByteRange {
  requireNonNegativeInteger(range.startBytes, 'startBytes');
  requireNonNegativeInteger(range.endBytes, 'endBytes');
  requireNonNegativeInteger(sizeBytes, 'sizeBytes');
  if (
    range.startBytes > range.endBytes ||
    range.endBytes >= sizeBytes ||
    sizeBytes === 0
  )
    throw new ObjectStorageError('RANGE_INVALID', 'byte range');
  return { startBytes: range.startBytes, endBytes: range.endBytes };
}

/** Compare a head response against the pinned reference and reject silent changes. */
export function assertSameObject(head: ObjectHead, ref: ObjectRef): void {
  if (head.ref.sizeBytes !== ref.sizeBytes)
    throw new ObjectStorageError('VERSION_MISMATCH', 'size differs');
  if (head.ref.sha256 !== ref.sha256)
    throw new ObjectStorageError('VERSION_MISMATCH', 'checksum differs');
  if (ref.versionId !== null && head.ref.versionId !== ref.versionId)
    throw new ObjectStorageError('VERSION_MISMATCH', 'version differs');
  if (ref.etag !== null && head.ref.etag !== ref.etag)
    throw new ObjectStorageError('VERSION_MISMATCH', 'etag differs');
}
