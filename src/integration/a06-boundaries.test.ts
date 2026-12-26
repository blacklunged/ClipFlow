import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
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
import { SourceHttpClient } from '../infrastructure/http/source-http-client.js';
import { SourceNetworkPolicy } from '../infrastructure/http/source-network-policy.js';
import { HttpsSourceUrlNormalizer } from '../infrastructure/http/source-url.js';
import { ResumableObjectStager } from '../modules/sources/resumable-object-stager.js';
import {
  encodeVersionIdentity,
  type RemoteHttpRequest,
  type RemoteHttpResponse,
  RemoteSourceError,
} from '../modules/sources/remote-source.js';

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
}): RemoteHttpResponse {
  const etag = input.etag ?? null;
  return {
    statusCode: input.statusCode,
    contentType: input.contentType ?? 'video/mp4',
    contentLength: input.contentLength ?? null,
    contentRange: input.contentRange ?? null,
    etag,
    lastModified: null,
    versionIdentity: encodeVersionIdentity({ etag, lastModified: null }),
    body: {
      async *[Symbol.asyncIterator]() {
        for (const chunk of input.chunks) yield chunk;
      },
    },
    dispose() {},
  };
}

async function withStaging(
  run: (staging: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-a06-boundary-'));
  try {
    await run(join(root, 'staging'));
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

describe('A06 isolated safety boundaries', () => {
  it('blocks 169.254.169.254 before any transport connection', async () => {
    let transportCalls = 0;
    const http = new SourceHttpClient(
      new HttpsSourceUrlNormalizer(),
      new SourceNetworkPolicy(),
      {
        timeoutMs: 1_000,
        idleTimeoutMs: 1_000,
        maxRedirects: 2,
        maxHeaderBytes: 4_096,
        transport: {
          request() {
            transportCalls += 1;
            throw new Error('transport must not connect');
          },
        },
      },
    );
    await assert.rejects(
      () =>
        http.open({
          url: 'https://169.254.169.254/latest/meta-data/',
          maxBodyBytes: 16,
        }),
      (error: unknown) =>
        error instanceof RemoteSourceError &&
        error.code === 'SOURCE_HOST_BLOCKED',
    );
    assert.equal(transportCalls, 0);
  });

  it('starts a new temp on a changed 206 version and on 416', async () => {
    await withStaging(async (staging) => {
      await mkdir(staging, { recursive: true, mode: 0o700 });
      const prefix = Buffer.from('old-prefix');
      const replacement = Buffer.from('replacement-file');

      const changed = new ResumableObjectStager(
        staging,
        keySequence('changed'),
      );
      await writeFile(changed.pathFor('old-changed'), prefix, { mode: 0o600 });
      const changedRequests: Omit<RemoteHttpRequest, 'url'>[] = [];
      const changedResult = await changed.stage(
        async (request) => {
          changedRequests.push(request);
          if (request.range)
            return response({
              statusCode: 206,
              chunks: [replacement.subarray(prefix.length)],
              contentLength: replacement.length - prefix.length,
              contentRange: {
                start: prefix.length,
                end: replacement.length - 1,
                total: replacement.length,
              },
              etag: '"v2"',
            });
          return response({
            statusCode: 200,
            chunks: [replacement],
            contentLength: replacement.length,
            etag: '"v2"',
          });
        },
        {
          checkpoint: {
            stagingKey: 'old-changed',
            bytesCommitted: prefix.length,
            bytesConsumed: prefix.length,
            totalBytes: replacement.length,
            versionIdentity: 'etag:"v1"',
            sha256: sha256(prefix),
          },
          maxBytes: 1_024,
          onCheckpoint: async () => undefined,
        },
      );
      assert.equal(changedRequests.length, 2);
      assert.equal(changedRequests[0]?.range?.offsetBytes, prefix.length);
      assert.equal(changedRequests[1]?.range, undefined);
      assert.equal(changedResult.sha256, sha256(replacement));
      assert.deepEqual(await readFile(changedResult.tempPath), replacement);
      await assert.rejects(() => stat(changed.pathFor('old-changed')));

      const rangeRestart = new ResumableObjectStager(
        staging,
        keySequence('restart'),
      );
      await writeFile(rangeRestart.pathFor('old-restart'), prefix, {
        mode: 0o600,
      });
      const restartRequests: Omit<RemoteHttpRequest, 'url'>[] = [];
      const restarted = await rangeRestart.stage(
        async (request) => {
          restartRequests.push(request);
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
            stagingKey: 'old-restart',
            bytesCommitted: prefix.length,
            bytesConsumed: prefix.length,
            totalBytes: replacement.length,
            versionIdentity: 'etag:"v1"',
            sha256: sha256(prefix),
          },
          maxBytes: 1_024,
          onCheckpoint: async () => undefined,
        },
      );
      assert.equal(restartRequests.length, 2);
      assert.ok(restartRequests[0]?.range);
      assert.equal(restartRequests[1]?.range, undefined);
      assert.deepEqual(await readFile(restarted.tempPath), replacement);
      await assert.rejects(() => stat(rangeRestart.pathFor('old-restart')));
    });
  });

  it('distinguishes expired HTTP errors from an HTML page returned as media', async () => {
    await withStaging(async (staging) => {
      const statusCases = [
        [403, 'SOURCE_URL_EXPIRED'],
        [404, 'SOURCE_NOT_FOUND'],
        [410, 'SOURCE_URL_EXPIRED'],
        [429, 'SOURCE_UPSTREAM_UNAVAILABLE'],
        [503, 'SOURCE_UPSTREAM_UNAVAILABLE'],
      ] as const;
      for (const [statusCode, expectedCode] of statusCases) {
        const stager = new ResumableObjectStager(
          staging,
          () => `status-${statusCode}`,
        );
        await assert.rejects(
          () =>
            stager.stage(
              async () =>
                response({
                  statusCode,
                  contentType: 'text/html; charset=utf-8',
                  chunks: [Buffer.from('<html>upstream error</html>')],
                }),
              { maxBytes: 1_024, onCheckpoint: async () => undefined },
            ),
          (error: unknown) =>
            error instanceof RemoteSourceError && error.code === expectedCode,
        );
      }

      const html = new ResumableObjectStager(staging, () => 'html-page');
      await assert.rejects(
        () =>
          html.stage(
            async () =>
              response({
                statusCode: 200,
                contentType: 'text/html; charset=utf-8',
                chunks: [Buffer.from('<!doctype html><html>login</html>')],
              }),
            { maxBytes: 1_024, onCheckpoint: async () => undefined },
          ),
        (error: unknown) =>
          error instanceof RemoteSourceError &&
          error.code === 'SOURCE_RESPONSE_NOT_MEDIA',
      );
    });
  });
});
