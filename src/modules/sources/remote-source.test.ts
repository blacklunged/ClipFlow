import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  parseReplaceRemoteSourceRequest,
  SourceRequestError,
} from '../../contracts/source.js';
import { GenericHttpsDirectAdapter } from './adapters/generic-https-direct.js';
import {
  type ReplaceSourceUrlRecord,
  RemoteSourceService,
  SourceAdapterRegistry,
  type SourceRepository,
  type SourceView,
} from './remote-source.js';

const normalizer = {
  normalize(value: string) {
    const parsed = new URL(value);
    return {
      url: parsed.href,
      host: parsed.hostname,
      port: 443,
      fingerprint: createHash('sha256').update(parsed.href).digest('hex'),
    };
  },
};

function sourceView(record: ReplaceSourceUrlRecord): SourceView {
  return {
    sourceId: record.sourceId,
    workId: record.workId,
    revision: record.expectedRevision + 1,
    inputKind: record.inputKind,
    provider: record.provider,
    adapterVersion: record.adapterVersion,
    status: 'queued',
    role: 'video',
    host: record.host,
    urlFingerprint: record.urlFingerprint,
    filename: record.filename,
    credentialExpiresAt: record.credentialExpiresAt.toISOString(),
    run: {
      runId: 'run-replaced',
      stepId: 'step-replaced',
      status: 'queued',
      statusUrl: '/api/v1/runs/run-replaced',
      bytesReceived: 0,
      totalBytes: null,
      attemptNo: 0,
    },
    progress: { bytesReceived: 0, totalBytes: null, attemptNo: 0 },
    media: null,
    failure: null,
    allowedActions: [],
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:01.000Z',
  };
}

describe('replace remote source request', () => {
  it('parses strict body and If-Match headers without accepting unrelated fields', () => {
    const parsed = parseReplaceRemoteSourceRequest(
      {
        url: 'https://fixture.example/new.mp4?token=secret',
        expectedRevision: 2,
        idempotencyKey: 'replace-1',
      },
      'replace-1',
      '"2"',
    );
    assert.deepEqual(parsed, {
      url: 'https://fixture.example/new.mp4?token=secret',
      expectedRevision: 2,
      ifMatchRevision: 2,
      idempotencyKey: 'replace-1',
    });
    assert.throws(
      () =>
        parseReplaceRemoteSourceRequest({
          url: 'https://fixture.example/new.mp4',
          expectedRevision: 2,
          role: 'video',
        }),
      SourceRequestError,
    );
    assert.throws(
      () =>
        parseReplaceRemoteSourceRequest({
          url: 'https://fixture.example/new.mp4',
          expectedRevision: 0,
        }),
      SourceRequestError,
    );
    assert.throws(
      () =>
        parseReplaceRemoteSourceRequest(
          {
            url: 'https://fixture.example/new.mp4',
            expectedRevision: 2,
          },
          undefined,
          '2',
        ),
      SourceRequestError,
    );
    assert.throws(
      () =>
        parseReplaceRemoteSourceRequest(
          {
            url: 'https://fixture.example/new.mp4',
            expectedRevision: 2,
            idempotencyKey: 'body-key',
          },
          'header-key',
        ),
      SourceRequestError,
    );
  });

  it('keeps valid body and header revisions separate so the domain can return 412', () => {
    assert.deepEqual(
      parseReplaceRemoteSourceRequest(
        {
          url: 'https://fixture.example/new.mp4',
          expectedRevision: 2,
        },
        undefined,
        '"1"',
      ),
      {
        url: 'https://fixture.example/new.mp4',
        expectedRevision: 2,
        ifMatchRevision: 1,
      },
    );
  });

  it('accepts If-Match as the sole revision source and rejects requests without either', () => {
    assert.deepEqual(
      parseReplaceRemoteSourceRequest({
        url: 'https://fixture.example/new.mp4',
        expectedRevision: 2,
      }),
      {
        url: 'https://fixture.example/new.mp4',
        expectedRevision: 2,
      },
    );
    assert.deepEqual(
      parseReplaceRemoteSourceRequest(
        { url: 'https://fixture.example/new.mp4' },
        undefined,
        '"2"',
      ),
      {
        url: 'https://fixture.example/new.mp4',
        expectedRevision: 2,
        ifMatchRevision: 2,
      },
    );
    assert.throws(
      () =>
        parseReplaceRemoteSourceRequest({
          url: 'https://fixture.example/new.mp4',
        }),
      SourceRequestError,
    );
  });
});

describe('RemoteSourceService replacement', () => {
  it('preserves the card identity and submits a new encrypted-import request', async () => {
    let submitted: ReplaceSourceUrlRecord | undefined;
    const sources: SourceRepository = {
      async createManual() {
        throw new Error('not used');
      },
      async get() {
        return undefined;
      },
      async list() {
        return [];
      },
      async getCredential() {
        return undefined;
      },
      async revokeCredential() {},
      async replaceUrl(record) {
        submitted = record;
        return sourceView(record);
      },
    };
    const now = new Date('2026-12-26T10:00:00.000Z');
    const service = new RemoteSourceService(
      { hasWork: async () => true },
      sources,
      new SourceAdapterRegistry([new GenericHttpsDirectAdapter()]),
      normalizer,
      {
        async enqueue() {
          throw new Error('not used');
        },
      },
      () => now,
      60_000,
    );
    const secret = 'https://fixture.example/new.mp4?token=replacement-secret';
    const result = await service.replace(
      'work-existing',
      'source-existing',
      'operator-1',
      {
        url: secret,
        expectedRevision: 1,
        ifMatchRevision: 1,
        idempotencyKey: 'replace-1',
      },
    );
    assert.equal(result.statusCode, 202);
    assert.equal(result.source.sourceId, 'source-existing');
    assert.equal(result.source.revision, 2);
    assert.equal(result.source.runId, 'run-replaced');
    assert.equal(result.source.statusUrl, '/api/v1/runs/run-replaced');
    assert.equal(JSON.stringify(result).includes('replacement-secret'), false);
    assert.ok(submitted);
    assert.equal(submitted.sourceId, 'source-existing');
    assert.equal(submitted.requestKey, 'replace-1');
    assert.match(submitted.requestFingerprint, /^[a-f0-9]{64}$/);
    assert.equal(submitted.fetchUrl, secret);
    assert.equal(
      submitted.credentialExpiresAt.toISOString(),
      '2026-12-26T10:01:00.000Z',
    );
  });
});
