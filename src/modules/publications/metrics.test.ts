import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Publication } from './model.js';
import {
  dueMetricWindows,
  MetricSnapshotService,
  type MetricSnapshot,
  type MetricSnapshotRepository,
} from './metrics.js';

class MemoryMetricRepository implements MetricSnapshotRepository {
  readonly values = new Map<string, MetricSnapshot>();
  async get(publicationId: string, window: MetricSnapshot['window']) {
    return this.values.get(`${publicationId}:${window}`);
  }
  async insert(snapshot: MetricSnapshot): Promise<boolean> {
    const key = `${snapshot.publicationId}:${snapshot.window}`;
    if (this.values.has(key)) return false;
    this.values.set(key, snapshot);
    return true;
  }
}

const publication: Publication = {
  id: 'publication-1',
  accountId: 'account-1',
  clipVersionId: 'clip-1',
  overrideId: null,
  state: 'published',
  scheduledAtUtc: '2026-12-01T00:00:00.000Z',
  publishedAtUtc: '2026-12-02T00:05:00.000Z',
  timezone: 'Europe/Moscow',
  externalVideoId: 'video-1',
  createRevision: 1,
  scheduleRevision: 1,
};

const values = {
  views: 1500,
  estimatedMinutesWatched: 900,
  averageViewDurationSeconds: 36,
  averageViewPercentage: 80,
  likes: 50,
  comments: 8,
  shares: 3,
};

describe('metric snapshot policy', () => {
  it('computes due horizons from publication time and does not overwrite history', async () => {
    assert.deepEqual(
      dueMetricWindows(publication, '2026-12-03T01:00:00.000Z'),
      ['24h'],
    );
    const repository = new MemoryMetricRepository();
    let calls = 0;
    const service = new MetricSnapshotService(
      repository,
      {
        query: async () => {
          calls += 1;
          return { status: 'available', values: { ...values, views: calls } };
        },
      },
      () => new Date('2026-12-03T01:00:00.000Z'),
    );
    const first = await service.capture({ publication, window: '24h' });
    assert.equal(first.status, 'captured');
    if (first.status !== 'captured') throw new Error('expected capture');
    assert.equal(first.snapshot.metrics.views, 1);
    const second = await service.capture({ publication, window: '24h' });
    assert.equal(second.status, 'reused');
    if (second.status !== 'reused') throw new Error('expected reuse');
    assert.equal(second.snapshot.capturedAtUtc, first.snapshot.capturedAtUtc);
    assert.equal(calls, 1);
  });

  it('does not turn unavailable or expired authorization into zero metrics', async () => {
    const repository = new MemoryMetricRepository();
    const unavailable = new MetricSnapshotService(
      repository,
      { query: async () => ({ status: 'unavailable', reason: 'DELAYED' }) },
      () => new Date('2026-12-03T01:00:00.000Z'),
    );
    assert.deepEqual(
      await unavailable.capture({ publication, window: '24h' }),
      { status: 'unavailable', reason: 'DELAYED' },
    );
    assert.equal(repository.values.size, 0);
    const auth = new MetricSnapshotService(
      repository,
      {
        query: async () => ({
          status: 'unavailable',
          reason: 'AUTHORIZATION_REQUIRED',
        }),
      },
      () => new Date('2026-12-03T01:00:00.000Z'),
    );
    assert.deepEqual(await auth.capture({ publication, window: '24h' }), {
      status: 'authorization_required',
    });
    assert.equal(repository.values.size, 0);
  });
});
