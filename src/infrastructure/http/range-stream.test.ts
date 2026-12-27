import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import {
  parseByteRange,
  type RangeByteResource,
  sendPreviewBytes,
} from './range-stream.js';

test('parses single, suffix and invalid byte ranges', () => {
  assert.deepEqual(parseByteRange(undefined, 10), { kind: 'none' });
  assert.deepEqual(parseByteRange('bytes=2-5', 10), {
    kind: 'satisfiable',
    start: 2,
    end: 5,
  });
  assert.deepEqual(parseByteRange('bytes=7-', 10), {
    kind: 'satisfiable',
    start: 7,
    end: 9,
  });
  assert.deepEqual(parseByteRange('bytes=-3', 10), {
    kind: 'satisfiable',
    start: 7,
    end: 9,
  });
  assert.deepEqual(parseByteRange('bytes=8-99', 10), {
    kind: 'satisfiable',
    start: 8,
    end: 9,
  });
  assert.deepEqual(parseByteRange('bytes=10-', 10), {
    kind: 'unsatisfiable',
  });
  assert.deepEqual(parseByteRange('bytes=5-2', 10), {
    kind: 'unsatisfiable',
  });
  assert.deepEqual(parseByteRange('bytes=0-1,3-4', 10), {
    kind: 'unsatisfiable',
  });
  assert.deepEqual(parseByteRange('bytes=-0', 10), {
    kind: 'unsatisfiable',
  });
});

test('serves derived preview bytes with 200, 206, HEAD and 416 responses', async () => {
  const content = Buffer.from('0123456789');
  const etag = '"preview-etag"';
  let opens = 0;
  const resource: RangeByteResource = {
    mediaType: 'video/mp4',
    sizeBytes: content.byteLength,
    etag,
    async openRange(start, end) {
      opens += 1;
      return Readable.from([content.subarray(start, end + 1)]);
    },
  };
  const server = createServer((request, response) => {
    void sendPreviewBytes(request, response, resource).catch(
      (error: unknown) => {
        if (!response.headersSent) {
          response.statusCode = 500;
          response.end(error instanceof Error ? error.message : 'failed');
        } else {
          response.destroy(error instanceof Error ? error : undefined);
        }
      },
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('no server port');
  const url = `http://127.0.0.1:${address.port}/preview`;
  try {
    const full = await fetch(url);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.equal(full.headers.get('content-length'), '10');
    assert.equal(full.headers.get('etag'), etag);
    assert.equal(
      full.headers.get('cache-control'),
      'private, max-age=3600, immutable',
    );
    assert.equal(await full.text(), '0123456789');

    const partial = await fetch(url, { headers: { Range: 'bytes=2-5' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), 'bytes 2-5/10');
    assert.equal(partial.headers.get('content-length'), '4');
    assert.equal(await partial.text(), '2345');

    const suffix = await fetch(url, { headers: { Range: 'bytes=-3' } });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers.get('content-range'), 'bytes 7-9/10');
    assert.equal(await suffix.text(), '789');

    const matchingIfRange = await fetch(url, {
      headers: { Range: 'bytes=0-3', 'If-Range': etag },
    });
    assert.equal(matchingIfRange.status, 206);
    assert.equal(await matchingIfRange.text(), '0123');

    const staleIfRange = await fetch(url, {
      headers: { Range: 'bytes=0-3', 'If-Range': '"stale"' },
    });
    assert.equal(staleIfRange.status, 200);
    assert.equal(await staleIfRange.text(), '0123456789');

    const head = await fetch(url, {
      method: 'HEAD',
      headers: { Range: 'bytes=0-3' },
    });
    assert.equal(head.status, 206);
    assert.equal(head.headers.get('content-length'), '4');
    assert.equal(await head.text(), '');

    const unsatisfied = await fetch(url, { headers: { Range: 'bytes=99-' } });
    assert.equal(unsatisfied.status, 416);
    assert.equal(unsatisfied.headers.get('content-range'), 'bytes */10');
    assert.equal(unsatisfied.headers.get('content-length'), '0');
    assert.equal(await unsatisfied.text(), '');
    assert.equal(opens, 5);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
