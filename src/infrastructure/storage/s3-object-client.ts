import {
  S3HttpError,
  S3Requester,
  type S3RequesterOptions,
} from './s3-requester.js';
import {
  S3SourceError,
  type S3ObjectInfo,
  type S3ObjectLocation,
  type S3ObjectRead,
  type S3ObjectSource,
} from '../../modules/sources/s3-import.js';

export type S3ObjectClientOptions = S3RequesterOptions;

async function* readBody(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) return;
      if (item.value) yield item.value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function mapError(error: unknown): never {
  if (error instanceof S3HttpError) {
    if (error.status === 404) throw new S3SourceError('NOT_FOUND');
    if (error.status === 403) throw new S3SourceError('ACCESS_DENIED');
    if (error.status === 0 && !error.retryable)
      throw new S3SourceError('ABORTED', error.message);
    throw new S3SourceError('UNAVAILABLE', error.message);
  }
  throw error;
}

/** Small AWS Signature V4 client for the read-only operations used by source import. */
export class S3ObjectClient implements S3ObjectSource {
  private readonly requester: S3Requester;

  constructor(options: S3ObjectClientOptions) {
    this.requester = new S3Requester(options);
  }

  async head(
    location: S3ObjectLocation,
    signal?: AbortSignal,
  ): Promise<S3ObjectInfo> {
    try {
      const response = await this.requester.request({
        method: 'HEAD',
        bucket: location.bucket,
        key: location.key,
        query: location.versionId ? { versionId: location.versionId } : {},
        ...(signal ? { signal } : {}),
      });
      await response.body?.cancel().catch(() => undefined);
      return this.objectInfo(response, location);
    } catch (error) {
      mapError(error);
    }
  }

  async open(
    location: S3ObjectLocation,
    signal?: AbortSignal,
  ): Promise<S3ObjectRead> {
    try {
      const response = await this.requester.request({
        method: 'GET',
        bucket: location.bucket,
        key: location.key,
        query: location.versionId ? { versionId: location.versionId } : {},
        ...(signal ? { signal } : {}),
      });
      const info = this.objectInfo(response, location);
      if (!response.body)
        throw new S3SourceError('INVALID_RESPONSE', 'empty response body');
      return { ...info, body: readBody(response.body) };
    } catch (error) {
      mapError(error);
    }
  }

  async putObject(
    location: S3ObjectLocation,
    body: Uint8Array,
    contentType = 'application/octet-stream',
    signal?: AbortSignal,
  ): Promise<S3ObjectInfo> {
    try {
      const response = await this.requester.request({
        method: 'PUT',
        bucket: location.bucket,
        key: location.key,
        query: location.versionId ? { versionId: location.versionId } : {},
        body,
        contentType,
        ...(signal ? { signal } : {}),
      });
      const info = {
        ...this.objectInfo(response, location),
        sizeBytes: body.byteLength,
      };
      await response.body?.cancel().catch(() => undefined);
      return info;
    } catch (error) {
      mapError(error);
    }
  }

  async createBucket(bucket: string, signal?: AbortSignal): Promise<void> {
    try {
      const response = await this.requester.request({
        method: 'PUT',
        bucket,
        body: new Uint8Array(),
        allowBucketPath: true,
        allowedStatuses: [409],
        ...(signal ? { signal } : {}),
      });
      await response.body?.cancel().catch(() => undefined);
    } catch (error) {
      mapError(error);
    }
  }

  async enableVersioning(bucket: string, signal?: AbortSignal): Promise<void> {
    const xml = new TextEncoder().encode(
      '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>',
    );
    try {
      const response = await this.requester.request({
        method: 'PUT',
        bucket,
        query: { versioning: '' },
        body: xml,
        contentType: 'application/xml',
        allowBucketPath: true,
        ...(signal ? { signal } : {}),
      });
      await response.body?.cancel().catch(() => undefined);
    } catch (error) {
      mapError(error);
    }
  }

  private objectInfo(
    response: Response,
    location: S3ObjectLocation,
  ): S3ObjectInfo {
    const length = response.headers.get('content-length');
    const sizeBytes = length === null ? Number.NaN : Number(length);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
      throw new S3SourceError(
        'INVALID_RESPONSE',
        'content-length is missing or invalid',
      );
    const etag = response.headers.get('etag');
    if (!etag) throw new S3SourceError('INVALID_RESPONSE', 'ETag is missing');
    const rawVersion = response.headers.get('x-amz-version-id');
    return {
      bucket: location.bucket,
      key: location.key,
      versionId: rawVersion && rawVersion !== 'null' ? rawVersion : null,
      etag,
      sizeBytes,
      lastModified: response.headers.get('last-modified'),
    };
  }
}
