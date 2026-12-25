import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  encodeVersionIdentity,
  type RemoteHttpRequest,
  type RemoteHttpResponse,
  type RemoteImportCheckpoint,
  RemoteSourceError,
} from './remote-source.js';
import { ResumableObjectStager } from './resumable-object-stager.js';

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function response(input: {
  statusCode: number;
  chunks: readonly Uint8Array[];
  contentType?: string | null;
  contentLength?: number | null;
  contentRange?: RemoteHttpResponse['contentRange'];
  etag?: string | null;
  lastModified?: string | null;
  failAfterChunks?: boolean;
}): RemoteHttpResponse {
  const etag = input.etag ?? null;
  const lastModified = input.lastModified ?? null;
  const body: AsyncIterable<Uint8Array> = {
    async *[Symbol.asyncIterator]() {
      for (const chunk of input.chunks) yield chunk;
      if (input.failAfterChunks)
        throw new RemoteSourceError('SOURCE_INCOMPLETE');
    },
  };
  return {
    statusCode: input.statusCode,
    contentType: input.contentType ?? 'video/mp4',
    contentLength: input.contentLength ?? null,
    contentRange: input.contentRange ?? null,
    etag,
    lastModified,
    versionIdentity: encodeVersionIdentity({ etag, lastModified }),
    body,
    dispose() {},
  };
}

async function withRoot(
  run: (root: string, staging: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-resumable-'));
  try {
    await run(root, join(root, 'staging'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function keySequence(prefix: string): () => string {
  let sequence = 0;
  return () => {
    sequence += 1;
    return `${prefix}-${sequence}`;
  };
}

describe('resumable object stager', () => {
  it('continues an interrupted download with Range and repairs an uncheckpointed tail', async () => {
    await withRoot(async (_root, staging) => {
      const bytes = Buffer.from('0123456789abcdef');
      const first = Buffer.from('012345');
      const stager = new ResumableObjectStager(staging, () => 'stage-first');
      const updates: RemoteImportCheckpoint[] = [];
      await assert.rejects(
        () =>
          stager.stage(
            async () =>
              response({
                statusCode: 200,
                chunks: [first],
                contentLength: bytes.length,
                etag: '"v1"',
                failAfterChunks: true,
              }),
            {
              maxBytes: 100,
              onCheckpoint: async (checkpoint) => {
                updates.push(checkpoint);
              },
            },
          ),
        { message: 'SOURCE_INCOMPLETE' },
      );
      assert.equal(updates.at(-1)?.bytesCommitted, first.length);
      const checkpoint = updates.at(-1);
      assert.ok(checkpoint);
      await appendFile(
        stager.pathFor(checkpoint.stagingKey),
        Buffer.from('tail'),
      );
      assert.equal(
        (await stat(stager.pathFor(checkpoint.stagingKey))).size,
        10,
      );

      const requests: Omit<RemoteHttpRequest, 'url'>[] = [];
      const resumed = await stager.stage(
        async (request) => {
          requests.push(request);
          return response({
            statusCode: 206,
            chunks: [bytes.subarray(first.length)],
            contentLength: bytes.length - first.length,
            contentRange: {
              start: first.length,
              end: bytes.length - 1,
              total: bytes.length,
            },
            etag: '"v1"',
          });
        },
        {
          checkpoint,
          maxBytes: 100,
          onCheckpoint: async () => undefined,
        },
      );
      assert.equal(requests[0]?.range?.offsetBytes, first.length);
      assert.equal(requests[0]?.range?.ifRange, '"v1"');
      assert.equal(resumed.sizeBytes, bytes.length);
      assert.equal(resumed.sha256, sha256(bytes));
      assert.equal(resumed.bytesConsumed, bytes.length);
      assert.deepEqual(await readFile(resumed.tempPath), bytes);
      await stager.discard(resumed.id);
      await assert.rejects(() => stat(stager.pathFor(resumed.id)));
    });
  });

  it('starts a new temp when a resumed response reports a changed version', async () => {
    await withRoot(async (_root, staging) => {
      const oldBytes = Buffer.from('old-old-old-old!');
      const newBytes = Buffer.from('new-new-new-new!');
      const first = Buffer.from('old-old');
      const stager = new ResumableObjectStager(
        staging,
        keySequence('stage-new'),
      );
      const updates: RemoteImportCheckpoint[] = [];
      await assert.rejects(() =>
        stager.stage(
          async () =>
            response({
              statusCode: 200,
              chunks: [first],
              contentLength: oldBytes.length,
              etag: '"v1"',
              failAfterChunks: true,
            }),
          {
            maxBytes: 100,
            onCheckpoint: async (checkpoint) => {
              updates.push(checkpoint);
            },
          },
        ),
      );
      const checkpoint = updates.at(-1);
      assert.ok(checkpoint);
      const requests: Omit<RemoteHttpRequest, 'url'>[] = [];
      const staged = await stager.stage(
        async (request) => {
          requests.push(request);
          if (request.range)
            return response({
              statusCode: 206,
              chunks: [oldBytes.subarray(first.length)],
              contentRange: {
                start: first.length,
                end: oldBytes.length - 1,
                total: oldBytes.length,
              },
              etag: '"v2"',
            });
          return response({
            statusCode: 200,
            chunks: [newBytes],
            contentLength: newBytes.length,
            etag: '"v2"',
          });
        },
        {
          checkpoint,
          maxBytes: 100,
          onCheckpoint: async (value) => {
            updates.push(value);
          },
        },
      );
      assert.equal(requests.length, 2);
      assert.ok(requests[0]?.range);
      assert.equal(requests[1]?.range, undefined);
      assert.notEqual(staged.id, checkpoint.stagingKey);
      assert.deepEqual(await readFile(staged.tempPath), newBytes);
      assert.equal(staged.sha256, sha256(newBytes));
      assert.equal(staged.bytesConsumed, first.length + newBytes.length);
      await assert.rejects(() => stat(stager.pathFor(checkpoint.stagingKey)));
      await stager.discard(staged.id);
    });
  });

  it('does not append a full 200 response or a wrong Content-Range to an old temp', async () => {
    await withRoot(async (_root, staging) => {
      const old = Buffer.from('1111111111111111');
      const replacement = Buffer.from('2222222222222222');
      const prefix = old.subarray(0, 6);
      const stager = new ResumableObjectStager(
        staging,
        keySequence('stage-replacement'),
      );
      const updates: RemoteImportCheckpoint[] = [];
      await assert.rejects(() =>
        stager.stage(
          async () =>
            response({
              statusCode: 200,
              chunks: [prefix],
              contentLength: old.length,
              etag: '"old"',
              failAfterChunks: true,
            }),
          {
            maxBytes: 100,
            onCheckpoint: async (value) => {
              updates.push(value);
            },
          },
        ),
      );
      const checkpoint = updates.at(-1);
      assert.ok(checkpoint);
      let calls = 0;
      const staged = await stager.stage(
        async () => {
          calls += 1;
          if (calls === 1)
            return response({
              statusCode: 206,
              contentType: 'text/html; charset=utf-8',
              chunks: [Buffer.from('<html>wrong range</html>')],
              contentRange: {
                start: 5,
                end: old.length - 1,
                total: old.length,
              },
              etag: '"old"',
            });
          return response({
            statusCode: 200,
            chunks: [replacement],
            contentLength: replacement.length,
            etag: '"old"',
          });
        },
        {
          checkpoint,
          maxBytes: 100,
          onCheckpoint: async () => undefined,
        },
      );
      assert.equal(calls, 2);
      assert.notEqual(staged.id, checkpoint.stagingKey);
      assert.deepEqual(await readFile(staged.tempPath), replacement);
      await stager.discard(staged.id);

      const fullStager = new ResumableObjectStager(
        staging,
        keySequence('stage-full'),
      );
      const fullUpdates: RemoteImportCheckpoint[] = [];
      await assert.rejects(() =>
        fullStager.stage(
          async () =>
            response({
              statusCode: 200,
              chunks: [prefix],
              contentLength: old.length,
              etag: '"old"',
              failAfterChunks: true,
            }),
          {
            maxBytes: 100,
            onCheckpoint: async (value) => {
              fullUpdates.push(value);
            },
          },
        ),
      );
      const fullCheckpoint = fullUpdates.at(-1);
      assert.ok(fullCheckpoint);
      let fullCalls = 0;
      const noRange = await fullStager.stage(
        async () => {
          fullCalls += 1;
          return response({
            statusCode: 200,
            chunks: [replacement],
            contentLength: replacement.length,
            etag: '"old"',
          });
        },
        {
          checkpoint: fullCheckpoint,
          maxBytes: 100,
          onCheckpoint: async () => undefined,
        },
      );
      assert.equal(fullCalls, 1);
      assert.notEqual(noRange.id, fullCheckpoint.stagingKey);
      assert.deepEqual(await readFile(noRange.tempPath), replacement);
      await fullStager.discard(noRange.id);
    });
  });

  it('starts a new temp before classifying HTML from a resumed 200 response', async () => {
    await withRoot(async (_root, staging) => {
      const prefix = Buffer.from('prefix');
      const stager = new ResumableObjectStager(
        staging,
        keySequence('html-200'),
      );
      await mkdir(staging, { recursive: true, mode: 0o700 });
      await writeFile(stager.pathFor('old-html-key'), prefix, { mode: 0o600 });
      const updates: RemoteImportCheckpoint[] = [];
      await assert.rejects(
        () =>
          stager.stage(
            async () =>
              response({
                statusCode: 200,
                contentType: 'text/html; charset=utf-8',
                chunks: [Buffer.from('<html>login</html>')],
              }),
            {
              checkpoint: {
                stagingKey: 'old-html-key',
                bytesCommitted: prefix.length,
                bytesConsumed: prefix.length,
                totalBytes: 100,
                versionIdentity: 'etag:"v1"',
                sha256: sha256(prefix),
              },
              maxBytes: 100,
              onCheckpoint: async (value) => {
                updates.push(value);
              },
            },
          ),
        { message: 'SOURCE_RESPONSE_NOT_MEDIA' },
      );
      const replacement = updates.at(-1);
      assert.ok(replacement);
      assert.notEqual(replacement.stagingKey, 'old-html-key');
      assert.equal(replacement.bytesCommitted, 0);
      await assert.rejects(() => stat(stager.pathFor('old-html-key')));
    });
  });

  it('starts a new temp when a resumed request receives 416', async () => {
    await withRoot(async (_root, staging) => {
      const prefix = Buffer.from('prefix');
      const replacement = Buffer.from('0123456789');
      const stager = new ResumableObjectStager(
        staging,
        keySequence('range-clean'),
      );
      await mkdir(staging, { recursive: true, mode: 0o700 });
      await writeFile(stager.pathFor('old-key'), prefix, { mode: 0o600 });
      const requests: Omit<RemoteHttpRequest, 'url'>[] = [];
      const staged = await stager.stage(
        async (request) => {
          requests.push(request);
          if (request.range)
            return response({
              statusCode: 416,
              contentType: 'text/html; charset=utf-8',
              chunks: [Buffer.from('<html>range expired</html>')],
            });
          return response({
            statusCode: 200,
            chunks: [replacement],
            contentLength: replacement.length,
            etag: '"v1"',
          });
        },
        {
          checkpoint: {
            stagingKey: 'old-key',
            bytesCommitted: prefix.length,
            bytesConsumed: prefix.length,
            totalBytes: replacement.length,
            versionIdentity: 'etag:"v1"',
            sha256: sha256(prefix),
          },
          maxBytes: 100,
          onCheckpoint: async () => undefined,
        },
      );
      assert.equal(requests.length, 2);
      assert.equal(requests[0]?.range?.offsetBytes, prefix.length);
      assert.equal(requests[1]?.range, undefined);
      assert.notEqual(staged.id, 'old-key');
      assert.deepEqual(await readFile(staged.tempPath), replacement);
      await assert.rejects(() => stat(stager.pathFor('old-key')));
      await stager.discard(staged.id);
    });
  });

  it('classifies error status before treating an HTML body as non-media', async () => {
    await withRoot(async (_root, staging) => {
      const cases = [
        [403, 'SOURCE_URL_EXPIRED'],
        [404, 'SOURCE_NOT_FOUND'],
        [410, 'SOURCE_URL_EXPIRED'],
        [429, 'SOURCE_UPSTREAM_UNAVAILABLE'],
        [503, 'SOURCE_UPSTREAM_UNAVAILABLE'],
      ] as const;
      for (const [statusCode, expectedCode] of cases) {
        const stager = new ResumableObjectStager(
          staging,
          () => `stage-status-${statusCode}`,
        );
        await assert.rejects(
          () =>
            stager.stage(
              async () =>
                response({
                  statusCode,
                  contentType: 'text/html; charset=utf-8',
                  chunks: [Buffer.from('<!doctype html><html>error</html>')],
                }),
              { maxBytes: 100, onCheckpoint: async () => undefined },
            ),
          { message: expectedCode },
        );
      }
    });
  });

  it('rejects HTML pages and enforces cumulative byte limits', async () => {
    await withRoot(async (_root, staging) => {
      const stager = new ResumableObjectStager(staging, () => 'stage-html');
      await assert.rejects(
        () =>
          stager.stage(
            async () =>
              response({
                statusCode: 200,
                contentType: 'text/html; charset=utf-8',
                chunks: [Buffer.from('<html>login</html>')],
              }),
            { maxBytes: 100, onCheckpoint: async () => undefined },
          ),
        { message: 'SOURCE_RESPONSE_NOT_MEDIA' },
      );
      const sniffed = new ResumableObjectStager(
        staging,
        keySequence('stage-sniff'),
      );
      await assert.rejects(
        () =>
          sniffed.stage(
            async () =>
              response({
                statusCode: 200,
                contentType: 'application/octet-stream',
                chunks: [Buffer.from('  <!doctype html><html></html>')],
              }),
            { maxBytes: 100, onCheckpoint: async () => undefined },
          ),
        { message: 'SOURCE_RESPONSE_NOT_MEDIA' },
      );

      const limited = new ResumableObjectStager(staging, () => 'stage-limited');
      const requestBodies: number[] = [];
      await assert.rejects(
        () =>
          limited.stage(
            async (request) => {
              requestBodies.push(request.maxBodyBytes);
              return response({
                statusCode: 200,
                chunks: [Buffer.alloc(3)],
                contentLength: 3,
              });
            },
            {
              bytesConsumed: 10,
              maxBytes: 11,
              onCheckpoint: async () => undefined,
            },
          ),
        { message: 'SOURCE_LIMIT_EXCEEDED' },
      );
      assert.deepEqual(requestBodies, [1]);
    });
  });

  it('preserves the disk reserve before and during download growth', async () => {
    await withRoot(async (_root, staging) => {
      const blocked = new ResumableObjectStager(
        staging,
        () => 'stage-blocked',
        {
          minFreeDiskBytes: 100,
          freeBytes: async () => 99,
        },
      );
      await assert.rejects(
        () =>
          blocked.stage(async () => response({ statusCode: 200, chunks: [] }), {
            maxBytes: 100,
            onCheckpoint: async () => undefined,
          }),
        { message: 'SOURCE_LIMIT_EXCEEDED' },
      );
      await assert.rejects(() => stat(blocked.pathFor('stage-blocked')));

      const updates: RemoteImportCheckpoint[] = [];
      let measurements = 0;
      const growing = new ResumableObjectStager(
        staging,
        () => 'stage-growing',
        {
          minFreeDiskBytes: 100,
          freeBytes: async () => {
            measurements += 1;
            return measurements <= 2 ? 1_000 : 50;
          },
        },
      );
      await assert.rejects(
        () =>
          growing.stage(
            async () =>
              response({
                statusCode: 200,
                chunks: [Buffer.from('abc'), Buffer.from('def')],
                contentLength: 6,
              }),
            {
              maxBytes: 100,
              onCheckpoint: async (value) => {
                updates.push(value);
              },
            },
          ),
        { message: 'SOURCE_LIMIT_EXCEEDED' },
      );
      assert.equal(updates.at(-1)?.bytesCommitted, 3);
      assert.equal((await stat(growing.pathFor('stage-growing'))).size, 3);
      await growing.discard('stage-growing');
    });
  });
});
