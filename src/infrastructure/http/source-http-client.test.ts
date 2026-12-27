import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingHttpHeaders } from 'node:http';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import type { RequestOptions } from 'node:https';
import { inspect } from 'node:util';
import {
  SourceHttpClient,
  type SourceHttpsTransport,
} from './source-http-client.js';
import {
  SourceNetworkPolicy,
  type ResolvedSourceAddress,
  type SourceNetworkPolicyPort,
} from './source-network-policy.js';
import { HttpsSourceUrlNormalizer } from './source-url.js';

type FakeResponse = PassThrough & {
  statusCode: number;
  headers: IncomingHttpHeaders;
  rawHeaders: string[];
};

function response(
  statusCode: number,
  headers: IncomingHttpHeaders,
  chunks: Uint8Array[],
  options: { end?: boolean } = {},
): FakeResponse {
  const message = new PassThrough() as FakeResponse;
  message.statusCode = statusCode;
  message.headers = headers;
  message.rawHeaders = Object.entries(headers).flatMap(([name, value]) =>
    value === undefined
      ? []
      : Array.isArray(value)
        ? value.flatMap((item) => [name, item])
        : [name, value],
  );
  for (const chunk of chunks) message.write(chunk);
  if (options.end !== false) message.end();
  return message;
}

class FakeRequest extends EventEmitter {
  destroyed = false;
  constructor(private readonly handler: () => void) {
    super();
  }
  end(): void {
    queueMicrotask(() => {
      if (!this.destroyed) this.handler();
    });
  }
  destroy(error?: Error): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (error) queueMicrotask(() => this.emit('error', error));
  }
}

class FakeTransport implements SourceHttpsTransport {
  readonly requests: RequestOptions[] = [];
  constructor(
    private readonly handle: (
      request: FakeRequest,
      options: RequestOptions,
    ) => void,
  ) {}
  request(options: RequestOptions): ClientRequest {
    this.requests.push(options);
    const request = new FakeRequest(() => this.handle(request, options));
    return request as unknown as ClientRequest;
  }
}

function publicPolicy(): SourceNetworkPolicyPort {
  return {
    resolveAllowed: async () => ({
      address: '93.184.216.34',
      family: 4,
    }),
  };
}

function client(
  transport: SourceHttpsTransport,
  policy: SourceNetworkPolicyPort = publicPolicy(),
  overrides: Partial<{
    timeoutMs: number;
    idleTimeoutMs: number;
    maxRedirects: number;
    maxHeaderBytes: number;
  }> = {},
): SourceHttpClient {
  return new SourceHttpClient(new HttpsSourceUrlNormalizer(), policy, {
    timeoutMs: overrides.timeoutMs ?? 1_000,
    idleTimeoutMs: overrides.idleTimeoutMs ?? 1_000,
    maxRedirects: overrides.maxRedirects ?? 2,
    maxHeaderBytes: overrides.maxHeaderBytes ?? 4_096,
    transport,
  });
}

async function collect(body: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe('SSRF-safe source HTTP client', () => {
  it('blocks a private IP before asking the transport to connect', async () => {
    const transport = new FakeTransport(() => {
      throw new Error('must not connect');
    });
    const policy = new SourceNetworkPolicy({
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    const http = client(transport, policy);
    await assert.rejects(
      () =>
        http.open({
          url: 'https://blocked.example/file.mp4?token=do-not-log',
          maxBodyBytes: 100,
        }),
      (error: unknown) =>
        error instanceof Error &&
        error.message === 'SOURCE_HOST_BLOCKED' &&
        !inspect(error).includes('do-not-log'),
    );
    assert.equal(transport.requests.length, 0);
  });

  it('pins the resolved IP while keeping Host and TLS SNI', async () => {
    let lookups = 0;
    const policy: SourceNetworkPolicyPort = {
      resolveAllowed: async (hostname): Promise<ResolvedSourceAddress> => {
        lookups += 1;
        assert.equal(hostname, 'files.example');
        return { address: '93.184.216.34', family: 4 };
      },
    };
    const transport = new FakeTransport((request) => {
      request.emit(
        'response',
        response(
          200,
          {
            'content-type': 'video/mp4',
            'content-length': '4',
            etag: '"v1"',
          },
          [Buffer.from('data')],
        ),
      );
    });
    const http = client(transport, policy);
    const opened = await http.open({
      url: 'https://files.example/path/file.mp4?token=secret#fragment',
      maxBodyBytes: 100,
    });
    assert.deepEqual(await collect(opened.body), Buffer.from('data'));
    opened.dispose();
    assert.equal(lookups, 1);
    const options = transport.requests[0];
    assert.equal(options.hostname, '93.184.216.34');
    assert.equal(options.servername, 'files.example');
    assert.equal(
      (options.headers as Record<string, string>).Host,
      'files.example',
    );
    assert.equal((options.headers as Record<string, string>).Range, undefined);
    assert.equal(opened.versionIdentity, 'etag:"v1"');
  });

  it('rechecks redirects and blocks a redirect to a private address', async () => {
    let lookups = 0;
    const policy = new SourceNetworkPolicy({
      lookup: async (hostname) => {
        lookups += 1;
        return hostname === 'private.example'
          ? [{ address: '127.0.0.1', family: 4 }]
          : [{ address: '93.184.216.34', family: 4 }];
      },
    });
    const transport = new FakeTransport((request) => {
      request.emit(
        'response',
        response(302, { location: 'https://private.example/secret' }, []),
      );
    });
    await assert.rejects(
      () =>
        client(transport, policy).open({
          url: 'https://public.example/start',
          maxBodyBytes: 100,
        }),
      (error: unknown) =>
        error instanceof Error && error.message === 'SOURCE_HOST_BLOCKED',
    );
    assert.equal(lookups, 2);
    assert.equal(transport.requests.length, 1);
  });

  it('enforces the redirect limit', async () => {
    const transport = new FakeTransport((request) => {
      request.emit(
        'response',
        response(307, { location: 'https://public.example/next' }, []),
      );
    });
    await assert.rejects(
      () =>
        client(transport, publicPolicy(), { maxRedirects: 1 }).open({
          url: 'https://public.example/start',
          maxBodyBytes: 100,
        }),
      (error: unknown) =>
        error instanceof Error && error.message === 'SOURCE_REDIRECT_LIMIT',
    );
    assert.equal(transport.requests.length, 2);
  });

  it('times out a slow response without Content-Length', async () => {
    const transport = new FakeTransport((request) => {
      request.emit(
        'response',
        response(
          200,
          { 'content-type': 'application/octet-stream' },
          [Buffer.from('partial')],
          { end: false },
        ),
      );
    });
    const opened = await client(transport, publicPolicy(), {
      timeoutMs: 500,
      idleTimeoutMs: 25,
    }).open({
      url: 'https://slow.example/file',
      maxBodyBytes: 100,
    });
    await assert.rejects(
      () => collect(opened.body),
      (error: unknown) =>
        error instanceof Error && error.message === 'SOURCE_TIMEOUT',
    );
    opened.dispose();
  });

  it('enforces the overall timeout while waiting for headers', async () => {
    const transport = new FakeTransport(() => undefined);
    await assert.rejects(
      () =>
        client(transport, publicPolicy(), {
          timeoutMs: 25,
          idleTimeoutMs: 200,
        }).open({
          url: 'https://slow.example/file',
          maxBodyBytes: 100,
        }),
      (error: unknown) =>
        error instanceof Error && error.message === 'SOURCE_TIMEOUT',
    );
  });

  it('limits actual bytes even when Content-Length is absent', async () => {
    const transport = new FakeTransport((request) => {
      request.emit(
        'response',
        response(200, { 'content-type': 'video/mp4' }, [
          Buffer.alloc(6),
          Buffer.alloc(6),
        ]),
      );
    });
    const opened = await client(transport).open({
      url: 'https://files.example/large.mp4',
      maxBodyBytes: 10,
    });
    await assert.rejects(
      () => collect(opened.body),
      (error: unknown) =>
        error instanceof Error && error.message === 'SOURCE_LIMIT_EXCEEDED',
    );
    opened.dispose();
  });

  it('rejects compressed transfer encodings and oversized headers', async () => {
    const encoded = new FakeTransport((request) => {
      request.emit(
        'response',
        response(200, { 'content-encoding': 'gzip' }, [Buffer.from('x')]),
      );
    });
    await assert.rejects(
      () =>
        client(encoded).open({
          url: 'https://files.example/archive.gz',
          maxBodyBytes: 100,
        }),
      (error: unknown) =>
        error instanceof Error &&
        error.message === 'SOURCE_UNSUPPORTED_ENCODING',
    );

    const oversized = new FakeTransport((request) => {
      request.emit(
        'response',
        response(200, { 'x-large': 'a'.repeat(200) }, [Buffer.from('x')]),
      );
    });
    await assert.rejects(
      () =>
        client(oversized, publicPolicy(), { maxHeaderBytes: 64 }).open({
          url: 'https://files.example/file',
          maxBodyBytes: 100,
        }),
      (error: unknown) =>
        error instanceof Error && error.message === 'SOURCE_LIMIT_EXCEEDED',
    );
  });
});
