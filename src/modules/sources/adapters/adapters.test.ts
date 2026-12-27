import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  type CreateManualSourceRecord,
  type NormalizedSourceUrl,
  type RemoteImportEnqueuer,
  RemoteSourceService,
  type SourceAdapter,
  SourceAdapterRegistry,
  type SourceRepository,
  type SourceView,
  sourceFailureView,
} from '../remote-source.js';
import { GenericHttpsDirectAdapter } from './generic-https-direct.js';
import {
  UnknownServiceAdapter,
  UnsupportedPageAdapter,
} from './unsupported-page.js';

const normalizer = {
  normalize(value: string): NormalizedSourceUrl {
    const parsed = new URL(value);
    return {
      url: parsed.href,
      host: parsed.hostname,
      port: 443,
      fingerprint: createHash('sha256').update(parsed.href).digest('hex'),
    };
  },
};

function pageAdapter(provider: string, host: string): SourceAdapter {
  return {
    provider,
    adapterVersion: 'fixture-1',
    supports: (input) =>
      input.url.host === host &&
      (input.requestedKind === 'videoPage' ||
        input.requestedKind === 'taskPage'),
    resolve: (input) => ({
      inputKind: input.requestedKind === 'taskPage' ? 'taskPage' : 'videoPage',
      provider,
      adapterVersion: 'fixture-1',
      outcome: 'fetch',
      fetchUrl: input.url.url,
    }),
  };
}

function emptyView(record: CreateManualSourceRecord): SourceView {
  return {
    sourceId: record.id,
    workId: record.workId,
    revision: 1,
    inputKind: record.inputKind,
    provider: null,
    adapterVersion: null,
    status: 'needs_manual_upload',
    role: record.role,
    host: record.host,
    urlFingerprint: record.urlFingerprint,
    filename: record.filename,
    credentialExpiresAt: null,
    run: null,
    progress: null,
    media: null,
    failure: null,
    allowedActions: ['upload_local_file', 'replace_url'],
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
  };
}

describe('source adapter registry', () => {
  it('distinguishes direct files, video pages and task pages without URL suffix guessing', () => {
    const registry = new SourceAdapterRegistry([
      new GenericHttpsDirectAdapter(),
      pageAdapter('fixture-video', 'video.example'),
      pageAdapter('fixture-task', 'task.example'),
      new UnsupportedPageAdapter(),
      new UnknownServiceAdapter(),
    ]);
    const url = normalizer.normalize('https://video.example/watch/fixtures');
    assert.deepEqual(registry.resolve({ requestedKind: 'directFile', url }), {
      inputKind: 'directFile',
      provider: 'https-direct',
      adapterVersion: '1',
      outcome: 'fetch',
      fetchUrl: url.url,
      filename: 'fixtures',
    });
    assert.equal(
      registry.resolve({ requestedKind: 'videoPage', url }).inputKind,
      'videoPage',
    );
    assert.equal(
      registry.resolve({
        requestedKind: 'taskPage',
        url: normalizer.normalize('https://task.example/job'),
      }).inputKind,
      'taskPage',
    );
    assert.deepEqual(registry.resolve({ requestedKind: 'auto', url }), {
      inputKind: 'unknown',
      provider: null,
      adapterVersion: null,
      outcome: 'manual',
    });
  });

  it('turns unsupported video and task pages into manual outcomes', () => {
    const registry = new SourceAdapterRegistry([new UnsupportedPageAdapter()]);
    const url = normalizer.normalize('https://unknown.example/page');
    assert.equal(
      registry.resolve({ requestedKind: 'videoPage', url }).outcome,
      'manual',
    );
    assert.equal(
      registry.resolve({ requestedKind: 'taskPage', url }).inputKind,
      'taskPage',
    );
  });
});

describe('source failure actions', () => {
  it('allows retry for retryable DNS and abort failures', () => {
    for (const code of ['SOURCE_DNS_FAILED', 'SOURCE_ABORTED']) {
      assert.equal(sourceFailureView('failed', code)?.retryable, true);
      assert.deepEqual(sourceFailureView('failed', code)?.actions, [
        'retry',
        'replace_url',
        'upload_local_file',
      ]);
    }
  });
});

describe('RemoteSourceService unknown services', () => {
  it('creates a manual card without enqueueing a run or artifact', async () => {
    let enqueued = 0;
    let manual: CreateManualSourceRecord | undefined;
    const sources: SourceRepository = {
      async createManual(record) {
        manual = record;
        return { source: emptyView(record), created: true };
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
    };
    const enqueuer: RemoteImportEnqueuer = {
      async enqueue() {
        enqueued += 1;
        throw new Error('must not enqueue');
      },
    };
    const service = new RemoteSourceService(
      { hasWork: async () => true },
      sources,
      new SourceAdapterRegistry([new UnknownServiceAdapter()]),
      normalizer,
      enqueuer,
    );
    const result = await service.create('work-1', 'operator-1', {
      kind: 'auto',
      url: 'https://unregistered.example/path?token=secret',
      role: 'video',
    });
    assert.equal(result.statusCode, 201);
    assert.equal(result.source.status, 'needs_manual_upload');
    assert.equal(result.source.runId, null);
    assert.equal(result.source.media, null);
    assert.equal(enqueued, 0);
    assert.equal(manual?.inputKind, 'unknown');
    assert.equal(JSON.stringify(result.source).includes('secret'), false);
  });
});
