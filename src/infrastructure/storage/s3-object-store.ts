import { createHash, type Hash } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type ByteRange,
  type MaterializeOptions,
  type MaterializedObject,
  type ObjectHead,
  type ObjectRef,
  type ObjectStorage,
  type PutObjectRequest,
  ObjectStorageError,
  normalizeByteRange,
  objectKeyFor,
  validateObjectRef,
} from '../../contracts/object-storage.js';
import {
  S3HttpError,
  S3Requester,
  type S3RequesterOptions,
} from './s3-requester.js';

export const DEFAULT_PART_SIZE_BYTES = 8 * 1024 * 1024;

export interface S3ObjectStoreOptions extends S3RequesterOptions {
  bucket: string;
  prefix?: string;
  partSizeBytes?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  /** Test seam; in production the real timer is used. */
  sleep?: (ms: number) => Promise<void>;
}

interface PartDescriptor {
  readonly partNumber: number;
  readonly etag: string;
}

function abortIf(signal: AbortSignal | undefined, error: S3HttpError): void {
  if (signal?.aborted) throw new ObjectStorageError('ABORTED');
  throw error;
}

function mapError(error: unknown): never {
  if (error instanceof ObjectStorageError) throw error;
  if (error instanceof S3HttpError) {
    if (error.status === 404) throw new ObjectStorageError('NOT_FOUND');
    if (error.status === 0 && !error.retryable)
      throw new ObjectStorageError('ABORTED', error.message);
    throw new ObjectStorageError('UNAVAILABLE', error.message);
  }
  throw error;
}

function extractUploadId(xml: string): string {
  const match = /<UploadId>([^<]+)<\/UploadId>/.exec(xml);
  if (!match) throw new ObjectStorageError('UNAVAILABLE', 'missing UploadId');
  return match[1];
}

function completeXml(parts: readonly PartDescriptor[]): Uint8Array {
  const body = parts
    .map(
      (part) =>
        `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${part.etag}</ETag></Part>`,
    )
    .join('');
  return new TextEncoder().encode(
    `<CompleteMultipartUpload>${body}</CompleteMultipartUpload>`,
  );
}

/**
 * Reads an object body into fixed-size parts. It never buffers more than one part
 * plus one upstream chunk, so multi-gigabyte sources stay bounded in memory.
 */
class PartReader {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private readonly hash: Hash = createHash('sha256');
  private pending: Uint8Array | null = null;
  private pendingOffset = 0;
  private chunks: Uint8Array[] = [];
  private bufferedBytes = 0;
  private finished = false;
  totalBytes = 0;

  constructor(
    body: AsyncIterable<Uint8Array>,
    private readonly partSizeBytes: number,
    private readonly signal: AbortSignal | undefined,
  ) {
    this.iterator = body[Symbol.asyncIterator]();
  }

  async next(): Promise<Buffer | null> {
    while (this.bufferedBytes < this.partSizeBytes && !this.finished) {
      if (!this.pending) {
        const item = await this.iterator.next();
        if (this.signal?.aborted) throw new ObjectStorageError('ABORTED');
        if (item.done) {
          this.finished = true;
          break;
        }
        if (!(item.value instanceof Uint8Array))
          throw new ObjectStorageError('INVALID_REQUEST', 'non-byte chunk');
        this.pending = item.value;
        this.pendingOffset = 0;
        if (this.pending.byteLength === 0) {
          this.pending = null;
          continue;
        }
      }
      const need = this.partSizeBytes - this.bufferedBytes;
      const available = this.pending.byteLength - this.pendingOffset;
      const take = Math.min(need, available);
      this.chunks.push(
        this.pending.subarray(this.pendingOffset, this.pendingOffset + take),
      );
      this.bufferedBytes += take;
      this.pendingOffset += take;
      if (this.pendingOffset >= this.pending.byteLength) this.pending = null;
    }
    if (this.bufferedBytes === 0) return null;
    const part = Buffer.concat(this.chunks, this.bufferedBytes);
    this.chunks = [];
    this.bufferedBytes = 0;
    this.hash.update(part);
    this.totalBytes += part.byteLength;
    return part;
  }

  sha256(): string {
    return this.hash.copy().digest('hex');
  }

  async dispose(): Promise<void> {
    await this.iterator.return?.(undefined);
  }
}

/**
 * S3-compatible implementation of the object storage port. Accepted keys are
 * written once; a retry of the same key reuses the existing object rather than
 * overwriting pinned bytes.
 */
export class S3ObjectStore implements ObjectStorage {
  private readonly requester: S3Requester;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly partSizeBytes: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: S3ObjectStoreOptions) {
    this.requester = new S3Requester(options);
    if (!options.bucket || /[/\\\s]/.test(options.bucket))
      throw new TypeError('invalid S3 bucket');
    const partSizeBytes = options.partSizeBytes ?? DEFAULT_PART_SIZE_BYTES;
    if (!Number.isSafeInteger(partSizeBytes) || partSizeBytes < 5 * 1024 * 1024)
      throw new TypeError('partSizeBytes must be at least 5 MiB');
    const maxRetries = options.maxRetries ?? 3;
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0)
      throw new TypeError('maxRetries must be a nonnegative integer');
    this.bucket = options.bucket;
    this.prefix = options.prefix ?? 'objects';
    this.partSizeBytes = partSizeBytes;
    this.maxRetries = maxRetries;
    this.retryDelayMs = options.retryDelayMs ?? 200;
    this.sleep =
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async put(request: PutObjectRequest): Promise<ObjectRef> {
    const key = request.key ?? objectKeyFor(this.prefix, request.id);
    if (request.mediaType.length === 0)
      throw new ObjectStorageError('INVALID_REQUEST', 'mediaType');
    const reader = new PartReader(
      request.body,
      this.partSizeBytes,
      request.signal,
    );
    try {
      const first = await reader.next();
      const second = await reader.next();
      let ref: ObjectRef;
      if (!first) {
        this.verify(reader, request);
        ref = await this.putSingle(key, Buffer.alloc(0), request);
      } else if (!second) {
        this.verify(reader, request);
        ref = await this.putSingle(key, first, request);
      } else {
        ref = await this.putMultipart(key, first, second, reader, request);
      }
      const sha256 = reader.sha256();
      const sizeBytes = reader.totalBytes;
      return { ...ref, sha256, sizeBytes };
    } catch (error) {
      mapError(error);
    } finally {
      await reader.dispose().catch(() => undefined);
    }
  }

  async head(ref: ObjectRef, signal?: AbortSignal): Promise<ObjectHead> {
    validateObjectRef(ref);
    try {
      const response = await this.requester.request({
        method: 'HEAD',
        bucket: this.bucket,
        key: ref.key,
        query: ref.versionId ? { versionId: ref.versionId } : {},
        ...(signal ? { signal } : {}),
      });
      await response.body?.cancel().catch(() => undefined);
      const sizeBytes = Number(response.headers.get('content-length'));
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
        throw new ObjectStorageError('UNAVAILABLE', 'invalid content-length');
      const etag = response.headers.get('etag');
      const versionId = response.headers.get('x-amz-version-id');
      return {
        ref: {
          ...ref,
          versionId: versionId && versionId !== 'null' ? versionId : null,
          etag: etag ?? null,
          sizeBytes,
        },
        mediaType: response.headers.get('content-type'),
        lastModified: response.headers.get('last-modified'),
      };
    } catch (error) {
      mapError(error);
    }
  }

  async *openRange(
    ref: ObjectRef,
    range: ByteRange,
    signal?: AbortSignal,
  ): AsyncIterable<Uint8Array> {
    validateObjectRef(ref);
    const normalized = normalizeByteRange(range, ref.sizeBytes);
    let response: Response;
    try {
      response = await this.requester.request({
        method: 'GET',
        bucket: this.bucket,
        key: ref.key,
        query: ref.versionId ? { versionId: ref.versionId } : {},
        extraHeaders: {
          range: `bytes=${normalized.startBytes}-${normalized.endBytes}`,
        },
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      mapError(error);
    }
    if (response.status !== 206) {
      await response.body?.cancel().catch(() => undefined);
      throw new ObjectStorageError(
        'RANGE_INVALID',
        'object does not support range',
      );
    }
    if (!response.body)
      throw new ObjectStorageError('UNAVAILABLE', 'empty response body');
    const reader = response.body.getReader();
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

  async materialize(
    ref: ObjectRef,
    options: MaterializeOptions,
  ): Promise<MaterializedObject> {
    validateObjectRef(ref);
    const filename =
      options.filename && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(options.filename)
        ? options.filename
        : ref.id;
    await mkdir(options.directory, { recursive: true, mode: 0o700 });
    const target = join(options.directory, filename);
    const temp = `${target}.part`;
    const hash = createHash('sha256');
    let sizeBytes = 0;
    const file = await open(temp, 'wx', 0o600);
    try {
      if (ref.sizeBytes > 0) {
        for await (const chunk of this.openRange(
          ref,
          { startBytes: 0, endBytes: ref.sizeBytes - 1 },
          options.signal,
        )) {
          hash.update(chunk);
          sizeBytes += chunk.byteLength;
          await file.write(chunk);
        }
      }
      await file.sync();
      await file.close();
      if (sizeBytes !== ref.sizeBytes)
        throw new ObjectStorageError('SIZE_MISMATCH');
      if (hash.digest('hex') !== ref.sha256)
        throw new ObjectStorageError('CHECKSUM_MISMATCH');
      await rename(temp, target);
    } catch (error) {
      await file.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
      mapError(error);
    }
    return {
      ref,
      path: target,
      cleanup: async () => {
        await unlink(target).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
      },
    };
  }

  async remove(ref: ObjectRef): Promise<void> {
    validateObjectRef(ref);
    try {
      const response = await this.requester.request({
        method: 'DELETE',
        bucket: this.bucket,
        key: ref.key,
        query: ref.versionId ? { versionId: ref.versionId } : {},
      });
      await response.body?.cancel().catch(() => undefined);
    } catch (error) {
      mapError(error);
    }
  }

  private async putSingle(
    key: string,
    bytes: Buffer,
    request: PutObjectRequest,
  ): Promise<ObjectRef> {
    const response = await this.withRetry(() =>
      this.requester.request({
        method: 'PUT',
        bucket: this.bucket,
        key,
        body: bytes,
        contentType: request.mediaType,
        ...(request.signal ? { signal: request.signal } : {}),
      }),
    );
    await response.body?.cancel().catch(() => undefined);
    return this.refFromResponse(key, bytes.byteLength, response);
  }

  private async putMultipart(
    key: string,
    first: Buffer,
    second: Buffer,
    reader: PartReader,
    request: PutObjectRequest,
  ): Promise<ObjectRef> {
    const created = await this.withRetry(() =>
      this.requester.request({
        method: 'POST',
        bucket: this.bucket,
        key,
        query: { uploads: '' },
        ...(request.signal ? { signal: request.signal } : {}),
      }),
    );
    const uploadId = extractUploadId(await created.text());
    const parts: PartDescriptor[] = [];
    try {
      let partNumber = 1;
      let current: Buffer | null = first;
      while (current) {
        const etag = await this.uploadPart(
          key,
          uploadId,
          partNumber,
          current,
          request,
        );
        parts.push({ partNumber, etag });
        partNumber += 1;
        if (current === first) current = second;
        else current = await reader.next();
      }
      this.verify(reader, request);
      const completed = await this.withRetry(() =>
        this.requester.request({
          method: 'POST',
          bucket: this.bucket,
          key,
          query: { uploadId },
          body: completeXml(parts),
          contentType: 'application/xml',
          ...(request.signal ? { signal: request.signal } : {}),
        }),
      );
      await completed.body?.cancel().catch(() => undefined);
      return this.refFromResponse(key, reader.totalBytes, completed);
    } catch (error) {
      await this.abortMultipart(key, uploadId, request.signal).catch(
        () => undefined,
      );
      throw error;
    }
  }

  private async uploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    bytes: Buffer,
    request: PutObjectRequest,
  ): Promise<string> {
    const response = await this.withRetry(() =>
      this.requester.request({
        method: 'PUT',
        bucket: this.bucket,
        key,
        query: {
          partNumber: String(partNumber),
          uploadId,
        },
        body: bytes,
        ...(request.signal ? { signal: request.signal } : {}),
      }),
    );
    await response.body?.cancel().catch(() => undefined);
    const etag = response.headers.get('etag');
    if (!etag)
      throw new ObjectStorageError('UNAVAILABLE', 'part response missing ETag');
    return etag;
  }

  private async abortMultipart(
    key: string,
    uploadId: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const response = await this.requester.request({
      method: 'DELETE',
      bucket: this.bucket,
      key,
      query: { uploadId },
      ...(signal ? { signal } : {}),
    });
    await response.body?.cancel().catch(() => undefined);
  }

  private refFromResponse(
    key: string,
    sizeBytes: number,
    response: Response,
  ): ObjectRef {
    const versionId = response.headers.get('x-amz-version-id');
    return {
      id: key.slice(key.lastIndexOf('/') + 1),
      backend: 's3',
      key,
      versionId: versionId && versionId !== 'null' ? versionId : null,
      etag: response.headers.get('etag'),
      sizeBytes,
      sha256: '0'.repeat(64),
    };
  }

  private verify(reader: PartReader, request: PutObjectRequest): void {
    if (
      request.sizeBytes !== undefined &&
      request.sizeBytes !== reader.totalBytes
    )
      throw new ObjectStorageError('SIZE_MISMATCH');
    if (request.sha256 !== undefined && request.sha256 !== reader.sha256())
      throw new ObjectStorageError('CHECKSUM_MISMATCH');
  }

  private async withRetry<T>(operation: () => Promise<T>): Promise<T> {
    let attempt = 0;
    for (;;) {
      try {
        return await operation();
      } catch (error) {
        if (
          error instanceof S3HttpError &&
          error.retryable &&
          attempt < this.maxRetries
        ) {
          attempt += 1;
          await this.sleep(this.retryDelayMs * attempt);
          continue;
        }
        throw error;
      }
    }
  }
}
