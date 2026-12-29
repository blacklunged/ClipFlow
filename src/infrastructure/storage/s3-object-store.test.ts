import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  ObjectStorageError,
  type ObjectRef,
  type ObjectStorage,
} from '../../contracts/object-storage.js';
import { S3ObjectStore } from './s3-object-store.js';

interface StoredObject {
  body: Buffer;
  versionId: string;
  etag: string;
  mediaType: string;
}

interface UploadState {
  parts: Map<number, Buffer>;
}

class FakeS3 {
  private readonly server: Server;
  private readonly objects = new Map<string, StoredObject>();
  private readonly uploads = new Map<string, UploadState>();
  readonly requests: string[] = [];
  failures = 0;
  port = 0;

  constructor() {
    this.server = createServer((request, response) => {
      this.handle(request, response).catch((error) => {
        response.statusCode = 500;
        response.end(String(error));
      });
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, resolve));
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    this.port = address.port;
    return `http://127.0.0.1:${this.port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(
    request: IncomingMessage,
    response: import('node:http').ServerResponse,
  ): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    this.requests.push(`${request.method} ${url.pathname}${url.search}`);
    if (this.failures > 0) {
      this.failures -= 1;
      response.statusCode = 503;
      response.end('retry');
      return;
    }
    const segments = url.pathname.replace(/^\//, '').split('/');
    const bucket = segments.shift() ?? '';
    const key = decodeURIComponent(segments.join('/'));
    if (!bucket || !key) {
      response.statusCode = 404;
      response.end();
      return;
    }
    const uploadId = url.searchParams.get('uploadId');
    const partNumber = url.searchParams.get('partNumber');
    if (request.method === 'POST' && url.searchParams.has('uploads')) {
      const id = randomUUID();
      this.uploads.set(id, { parts: new Map() });
      response.statusCode = 200;
      response.setHeader('content-type', 'application/xml');
      response.end(
        `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
      );
      return;
    }
    if (request.method === 'PUT' && uploadId && partNumber) {
      const upload = this.uploads.get(uploadId);
      if (!upload) {
        response.statusCode = 404;
        response.end();
        return;
      }
      const body = await readRequest(request);
      upload.parts.set(Number(partNumber), body);
      response.statusCode = 200;
      response.setHeader('etag', `"part-${partNumber}"`);
      response.end();
      return;
    }
    if (request.method === 'POST' && uploadId) {
      const upload = this.uploads.get(uploadId);
      const body = await readRequest(request);
      if (!upload) {
        response.statusCode = 404;
        response.end();
        return;
      }
      const order = [...upload.parts.keys()].sort((a, b) => a - b);
      const assembled = Buffer.concat(
        order.map((n) => upload.parts.get(n) ?? Buffer.alloc(0)),
      );
      const etag = `"multi-${assembled.length}"`;
      this.objects.set(key, {
        body: assembled,
        versionId: 'v1',
        etag,
        mediaType:
          request.headers['content-type'] ?? 'application/octet-stream',
      });
      response.statusCode = 200;
      response.setHeader('etag', etag);
      response.setHeader('x-amz-version-id', 'v1');
      response.setHeader('content-type', 'application/xml');
      response.end(
        `<CompleteMultipartUploadResult><ETag>${etag}</ETag></CompleteMultipartUploadResult>${body.length}`,
      );
      return;
    }
    if (request.method === 'PUT') {
      const body = await readRequest(request);
      const etag = `"${createHash('md5').update(body).digest('hex')}"`;
      this.objects.set(key, {
        body,
        versionId: 'v1',
        etag,
        mediaType:
          request.headers['content-type'] ?? 'application/octet-stream',
      });
      response.statusCode = 200;
      response.setHeader('etag', etag);
      response.setHeader('x-amz-version-id', 'v1');
      response.end();
      return;
    }
    if (request.method === 'HEAD') {
      const object = this.objects.get(key);
      if (!object) {
        response.statusCode = 404;
        response.end();
        return;
      }
      response.statusCode = 200;
      response.setHeader('content-length', object.body.byteLength);
      response.setHeader('etag', object.etag);
      response.setHeader('x-amz-version-id', object.versionId);
      response.setHeader('content-type', object.mediaType);
      response.end();
      return;
    }
    if (request.method === 'GET') {
      const object = this.objects.get(key);
      if (!object) {
        response.statusCode = 404;
        response.end();
        return;
      }
      const range = request.headers.range;
      if (range) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (!match) {
          response.statusCode = 416;
          response.end();
          return;
        }
        const start = Number(match[1]);
        const end = Number(match[2]);
        const slice = object.body.subarray(start, end + 1);
        response.statusCode = 206;
        response.setHeader('content-length', slice.byteLength);
        response.setHeader(
          'content-range',
          `bytes ${start}-${end}/${object.body.byteLength}`,
        );
        response.end(slice);
        return;
      }
      response.statusCode = 200;
      response.setHeader('content-length', object.body.byteLength);
      response.end(object.body);
      return;
    }
    if (request.method === 'DELETE') {
      this.objects.delete(key);
      response.statusCode = 204;
      response.end();
      return;
    }
    response.statusCode = 405;
    response.end();
  }
}

async function readRequest(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function storeFor(endpoint: string): Promise<S3ObjectStore> {
  const store = new S3ObjectStore({
    endpoint,
    region: 'us-east-1',
    accessKeyId: 'test',
    secretAccessKey: 'test',
    bucket: 'clipflow',
    forcePathStyle: true,
    partSizeBytes: 5 * 1024 * 1024,
    retryDelayMs: 1,
  });
  return store;
}

async function* chunks(...parts: Uint8Array[]): AsyncIterable<Uint8Array> {
  for (const part of parts) yield part;
}

const cleanupDirs: string[] = [];

describe('S3 object store', () => {
  const fake = new FakeS3();
  let endpoint = '';

  before(async () => {
    endpoint = await fake.start();
  });

  after(async () => {
    await fake.stop();
    for (const dir of cleanupDirs)
      await rm(dir, { recursive: true, force: true });
  });

  it('streams, verifies checksum and reads versioned bytes after restart', async () => {
    const store = await storeFor(endpoint);
    const payload = Buffer.from('streamed object payload');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const ref = await store.put({
      id: randomUUID(),
      mediaType: 'video/mp4',
      body: chunks(payload),
      sha256,
      sizeBytes: payload.byteLength,
    });
    assert.equal(ref.backend, 's3');
    assert.equal(ref.versionId, 'v1');
    assert.equal(ref.sha256, sha256);
    assert.equal(ref.sizeBytes, payload.byteLength);

    const restarted = await storeFor(endpoint);
    const head = await restarted.head(ref);
    assert.equal(head.ref.sizeBytes, payload.byteLength);
    assert.equal(head.ref.etag, ref.etag);

    const dir = await mkdtemp(join(tmpdir(), 'clipflow-objects-'));
    cleanupDirs.push(dir);
    const materialized = await restarted.materialize(ref, { directory: dir });
    assert.deepEqual(await readFile(materialized.path), payload);
    await materialized.cleanup();
    await assert.rejects(() => stat(materialized.path));
  });

  it('uses multipart upload for large objects and reads a range', async () => {
    const store = await storeFor(endpoint);
    const first = Buffer.alloc(3 * 1024 * 1024, 1);
    const second = Buffer.alloc(4 * 1024 * 1024, 2);
    const payload = Buffer.concat([first, second]);
    const ref = await store.put({
      id: randomUUID(),
      mediaType: 'video/mp4',
      body: chunks(first, second),
      sha256: createHash('sha256').update(payload).digest('hex'),
      sizeBytes: payload.byteLength,
    });
    assert.ok(fake.requests.some((entry) => entry.includes('uploads')));
    assert.ok(fake.requests.some((entry) => entry.includes('partNumber=1')));
    assert.ok(fake.requests.some((entry) => entry.includes('partNumber=2')));

    const collected: Buffer[] = [];
    for await (const chunk of store.openRange(ref, {
      startBytes: 1024,
      endBytes: 2047,
    }))
      collected.push(Buffer.from(chunk));
    assert.deepEqual(Buffer.concat(collected), payload.subarray(1024, 2048));
  });

  it('rejects a checksum mismatch before accepting the object', async () => {
    const store = await storeFor(endpoint);
    await assert.rejects(
      () =>
        store.put({
          id: randomUUID(),
          mediaType: 'video/mp4',
          body: chunks(Buffer.from('abc')),
          sha256: 'f'.repeat(64),
          sizeBytes: 3,
        }),
      (error: unknown) =>
        error instanceof ObjectStorageError &&
        error.code === 'CHECKSUM_MISMATCH',
    );
  });

  it('retries a transient failure and rejects an invalid range', async () => {
    fake.failures = 1;
    const store = await storeFor(endpoint);
    const payload = Buffer.from('retry payload');
    const ref = await store.put({
      id: randomUUID(),
      mediaType: 'video/mp4',
      body: chunks(payload),
      sha256: createHash('sha256').update(payload).digest('hex'),
    });
    await assert.rejects(
      async () => {
        for await (const _ of store.openRange(ref, {
          startBytes: 0,
          endBytes: ref.sizeBytes,
        }))
          void _;
      },
      (error: unknown) =>
        error instanceof ObjectStorageError && error.code === 'RANGE_INVALID',
    );
  });

  it('removes a temporary object', async () => {
    const store: ObjectStorage = await storeFor(endpoint);
    const payload = Buffer.from('temp');
    const ref: ObjectRef = await store.put({
      id: randomUUID(),
      mediaType: 'application/octet-stream',
      body: chunks(payload),
      sha256: createHash('sha256').update(payload).digest('hex'),
    });
    await store.remove(ref);
    await assert.rejects(
      () => store.head(ref),
      (error: unknown) =>
        error instanceof ObjectStorageError && error.code === 'NOT_FOUND',
    );
  });
});
