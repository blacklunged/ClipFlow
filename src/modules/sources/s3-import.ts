import { basename } from 'node:path';
import { safeFilename } from './chunked-upload.js';
import { stageObject } from './stage-object.js';
import type { AcceptedMedia, MediaIntake } from './media-intake.js';
import type { MediaRole, WorkArtifactRepository } from './work-artifacts.js';

export interface S3ObjectLocation {
  bucket: string;
  key: string;
  versionId?: string;
}

export interface S3ObjectInfo {
  bucket: string;
  key: string;
  versionId: string | null;
  etag: string;
  sizeBytes: number;
  lastModified: string | null;
}

export interface S3ObjectRead extends S3ObjectInfo {
  body: AsyncIterable<Uint8Array>;
}

export interface S3ObjectSource {
  head(location: S3ObjectLocation, signal?: AbortSignal): Promise<S3ObjectInfo>;
  open(location: S3ObjectLocation, signal?: AbortSignal): Promise<S3ObjectRead>;
}

export type S3SourceErrorCode =
  | 'NOT_FOUND'
  | 'ACCESS_DENIED'
  | 'UNAVAILABLE'
  | 'INVALID_RESPONSE'
  | 'ABORTED';

export class S3SourceError extends Error {
  constructor(
    readonly code: S3SourceErrorCode,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

export type S3ImportErrorCode =
  'NOT_FOUND' | 'INVALID_LOCATION' | 'VERSION_MISMATCH' | 'LIMIT_EXCEEDED';

export class S3ImportError extends Error {
  constructor(
    readonly code: S3ImportErrorCode,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

export interface S3ImportInput {
  workId: string;
  actorId: string;
  bucket: string;
  key: string;
  versionId?: string;
  expectedEtag?: string;
  expectedSha256?: string;
  role: MediaRole;
  filename?: string;
  signal?: AbortSignal;
}

export interface S3ImportResult extends AcceptedMedia {
  source: S3ObjectInfo;
}

export interface S3WorkAccess {
  hasWork(workId: string, actorId: string): Promise<boolean>;
}

export function normalizeEtag(value: string): string {
  return value.trim().replace(/^W\//i, '').replace(/^"|"$/g, '');
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function validateLocation(bucket: string, key: string): void {
  if (
    !bucket ||
    bucket.length > 255 ||
    hasControlCharacters(bucket) ||
    /[/\\]/.test(bucket)
  )
    throw new S3ImportError('INVALID_LOCATION', 'invalid bucket');
  if (
    !key ||
    key.length > 1024 ||
    hasControlCharacters(key) ||
    key.startsWith('/')
  )
    throw new S3ImportError('INVALID_LOCATION', 'invalid key');
}

function validRole(role: MediaRole): boolean {
  return role === 'video' || role === 'audio' || role === 'image';
}

/** Imports an existing S3 object through the same validation and provenance path. */
export class S3MediaImporter {
  constructor(
    private readonly source: S3ObjectSource,
    private readonly workAccess: S3WorkAccess,
    private readonly links: WorkArtifactRepository,
    private readonly intake: MediaIntake,
    private readonly stagingDirectory: string,
    private readonly maxBytes: number,
  ) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)
      throw new RangeError('maxBytes must be a positive safe integer');
  }

  async import(input: S3ImportInput): Promise<S3ImportResult> {
    validateLocation(input.bucket, input.key);
    if (!validRole(input.role))
      throw new S3ImportError('INVALID_LOCATION', 'invalid media role');
    if (
      input.expectedSha256 !== undefined &&
      !/^[a-f0-9]{64}$/.test(input.expectedSha256)
    )
      throw new S3ImportError('INVALID_LOCATION', 'invalid sha256');
    if (!(await this.workAccess.hasWork(input.workId, input.actorId)))
      throw new S3ImportError('NOT_FOUND', 'work not found');

    const requested: S3ObjectLocation = {
      bucket: input.bucket,
      key: input.key,
      ...(input.versionId ? { versionId: input.versionId } : {}),
    };
    const head = await this.source.head(requested, input.signal);
    if (input.versionId !== undefined && head.versionId !== input.versionId)
      throw new S3ImportError(
        'VERSION_MISMATCH',
        `expected version ${input.versionId}, got ${head.versionId ?? 'none'}`,
      );
    if (
      input.expectedEtag !== undefined &&
      normalizeEtag(head.etag) !== normalizeEtag(input.expectedEtag)
    )
      throw new S3ImportError('VERSION_MISMATCH', 'object ETag differs');
    if (!Number.isSafeInteger(head.sizeBytes) || head.sizeBytes < 0)
      throw new S3ImportError('VERSION_MISMATCH', 'invalid object size');
    if (head.sizeBytes > this.maxBytes)
      throw new S3ImportError('LIMIT_EXCEEDED', 'S3 object exceeds size limit');

    const identity = head.versionId
      ? `versionId=${encodeURIComponent(head.versionId)}`
      : `etag=${encodeURIComponent(normalizeEtag(head.etag))}`;
    const originRef = `s3://${input.bucket}/${input.key}#${identity}`;
    const prior = await this.links.findByOrigin(input.workId, 's3', originRef);
    if (prior) {
      if (
        input.expectedSha256 &&
        prior.artifact.sha256 !== input.expectedSha256
      )
        throw new S3ImportError('VERSION_MISMATCH', 'checksum differs');
      if (prior.artifact.sizeBytes !== head.sizeBytes)
        throw new S3ImportError('VERSION_MISMATCH', 'size differs');
      return {
        ...prior,
        reused: true,
        metadata: prior.link.metadata,
        source: head,
      };
    }

    const opened = await this.source.open(
      {
        bucket: input.bucket,
        key: input.key,
        ...(head.versionId ? { versionId: head.versionId } : {}),
      },
      input.signal,
    );
    if (
      (head.versionId !== null && opened.versionId !== head.versionId) ||
      normalizeEtag(opened.etag) !== normalizeEtag(head.etag)
    ) {
      await opened.body[Symbol.asyncIterator]().return?.(undefined);
      throw new S3ImportError(
        'VERSION_MISMATCH',
        'object changed during import',
      );
    }
    const staged = await stageObject(opened.body, this.stagingDirectory, {
      expectedSizeBytes: head.sizeBytes,
      maxSizeBytes: this.maxBytes,
      expectedSha256: input.expectedSha256,
      signal: input.signal,
    });
    const filename = input.filename
      ? safeFilename(input.filename)
      : safeFilename(basename(input.key) || 'object.bin');
    const media = await this.intake.accept({
      workId: input.workId,
      actorId: input.actorId,
      role: input.role,
      origin: 's3',
      originRef,
      filename,
      staged,
      metadata: {
        s3: {
          bucket: head.bucket,
          key: head.key,
          versionId: head.versionId,
          etag: head.etag,
          lastModified: head.lastModified,
        },
      },
      signal: input.signal,
    });
    return { ...media, source: head };
  }
}
