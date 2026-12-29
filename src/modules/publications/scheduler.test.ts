import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PublicationDomainError, type Publication } from './model.js';
import { PublicationUploadError } from './publication-upload-repository.js';
import {
  type PublicationUploadRunner,
  PublicationScheduler,
} from './scheduler.js';
import type {
  ClaimedPublication,
  PublicationSchedulerRepository,
  QuotaBlockReason,
  QuotaReservation,
  RescheduleInput,
} from './scheduler-repository.js';

const fixedNow = new Date('2026-12-29T10:00:00.000Z');

function publication(overrides: Partial<Publication> = {}): Publication {
  return {
    id: 'pub-1',
    accountId: 'acc-1',
    clipVersionId: 'clip-1',
    overrideId: null,
    state: 'scheduled',
    scheduledAtUtc: '2026-12-29T09:59:00.000Z',
    timezone: 'Europe/Moscow',
    externalVideoId: null,
    createRevision: 1,
    scheduleRevision: 1,
    ...overrides,
  };
}

class FakeRepository implements PublicationSchedulerRepository {
  readonly due: ClaimedPublication[] = [];
  readonly releasedClaims: string[] = [];
  readonly releasedQuota: string[] = [];
  reservation: QuotaReservation = { reserved: true, alreadyReserved: false };
  stored: Publication | undefined;
  rescheduleCalls: RescheduleInput[] = [];
  cancelResult = true;
  cancelCalls = 0;

  async claimDue(): Promise<readonly ClaimedPublication[]> {
    return this.due;
  }

  async releaseClaim(input: {
    readonly publicationId: string;
    readonly workerId: string;
  }): Promise<void> {
    this.releasedClaims.push(`${input.workerId}:${input.publicationId}`);
  }

  async reserveQuota(): Promise<QuotaReservation> {
    return this.reservation;
  }

  async releaseQuota(input: { readonly publicationId: string }): Promise<void> {
    this.releasedQuota.push(input.publicationId);
  }

  async load(): Promise<Publication | undefined> {
    return this.stored;
  }

  async saveReschedule(input: RescheduleInput): Promise<void> {
    this.rescheduleCalls.push(input);
  }

  async cancelScheduled(): Promise<boolean> {
    this.cancelCalls += 1;
    return this.cancelResult;
  }
}

class RecordingUploads implements PublicationUploadRunner {
  readonly calls: string[] = [];
  status = 'published';

  async runUpload(publicationId: string): Promise<{ readonly status: string }> {
    this.calls.push(publicationId);
    return { status: this.status };
  }
}

function scheduler(
  repository: FakeRepository,
  uploads: RecordingUploads,
): PublicationScheduler {
  return new PublicationScheduler({
    repository,
    uploads,
    limits: {
      projectDailyLimit: 100,
      projectPerMinuteLimit: 100,
      channelDailyLimit: 100,
    },
    now: () => fixedNow,
  });
}

describe('PublicationScheduler', () => {
  it('runs a claimed publication and releases the claim', async () => {
    const repository = new FakeRepository();
    const uploads = new RecordingUploads();
    repository.due.push({
      publicationId: 'pub-1',
      accountId: 'acc-1',
      scheduledAtUtc: '2026-12-29T09:00:00.000Z',
    });
    const result = await scheduler(repository, uploads).runOnce({
      workerId: 'worker-1',
    });
    assert.equal(result.claimed, 1);
    assert.deepEqual(uploads.calls, ['pub-1']);
    assert.deepEqual(result.outcomes, [
      { publicationId: 'pub-1', status: 'published' },
    ]);
    assert.deepEqual(repository.releasedClaims, ['worker-1:pub-1']);
  });

  it('does not start an upload when the quota is exhausted', async () => {
    const repository = new FakeRepository();
    const uploads = new RecordingUploads();
    repository.reservation = {
      reserved: false,
      reason: 'PROJECT_DAILY_LIMIT' satisfies QuotaBlockReason,
    };
    repository.due.push({
      publicationId: 'pub-1',
      accountId: 'acc-1',
      scheduledAtUtc: '2026-12-29T09:00:00.000Z',
    });
    const result = await scheduler(repository, uploads).runOnce({
      workerId: 'worker-1',
    });
    assert.deepEqual(uploads.calls, []);
    assert.deepEqual(result.outcomes, [
      {
        publicationId: 'pub-1',
        status: 'quota_blocked',
        reason: 'PROJECT_DAILY_LIMIT',
      },
    ]);
    assert.deepEqual(repository.releasedClaims, ['worker-1:pub-1']);
  });

  it('releases a reserved slot when the upload was skipped', async () => {
    const repository = new FakeRepository();
    const uploads = new RecordingUploads();
    uploads.status = 'skipped';
    repository.due.push({
      publicationId: 'pub-1',
      accountId: 'acc-1',
      scheduledAtUtc: '2026-12-29T09:00:00.000Z',
    });
    await scheduler(repository, uploads).runOnce({ workerId: 'worker-1' });
    assert.deepEqual(repository.releasedQuota, ['pub-1']);
  });

  it('cancels a scheduled publication without touching the provider', async () => {
    const repository = new FakeRepository();
    const uploads = new RecordingUploads();
    repository.stored = publication();
    await scheduler(repository, uploads).cancel({
      publicationId: 'pub-1',
      actorId: 'operator-1',
    });
    assert.equal(repository.cancelCalls, 1);
    assert.deepEqual(uploads.calls, []);
  });

  it('rejects a cancel once the upload started', async () => {
    const repository = new FakeRepository();
    const uploads = new RecordingUploads();
    repository.stored = publication({ state: 'uploading' });
    await assert.rejects(
      scheduler(repository, uploads).cancel({
        publicationId: 'pub-1',
        actorId: 'operator-1',
      }),
      (error) =>
        error instanceof PublicationDomainError &&
        error.code === 'SCHEDULE_LOCKED',
    );
    assert.equal(repository.cancelCalls, 0);
    assert.deepEqual(uploads.calls, []);
  });

  it('reschedules a future publication and bumps the revision', async () => {
    const repository = new FakeRepository();
    const uploads = new RecordingUploads();
    repository.stored = publication({ scheduleRevision: 2 });
    const revised = await scheduler(repository, uploads).reschedule({
      publicationId: 'pub-1',
      scheduledAtUtc: '2026-12-30T09:00:00.000Z',
      timezone: 'Europe/Moscow',
      actorId: 'operator-1',
      reason: 'move to prime time',
    });
    assert.equal(revised.scheduleRevision, 3);
    assert.equal(repository.rescheduleCalls.length, 1);
    assert.equal(
      repository.rescheduleCalls[0]?.scheduledAtUtc,
      '2026-12-30T09:00:00.000Z',
    );
  });

  it('rejects a reschedule after the upload started', async () => {
    const repository = new FakeRepository();
    const uploads = new RecordingUploads();
    repository.stored = publication({ state: 'uploading' });
    await assert.rejects(
      scheduler(repository, uploads).reschedule({
        publicationId: 'pub-1',
        scheduledAtUtc: '2026-12-30T09:00:00.000Z',
        timezone: 'Europe/Moscow',
        actorId: 'operator-1',
      }),
      (error) =>
        error instanceof PublicationDomainError &&
        error.code === 'SCHEDULE_LOCKED',
    );
    assert.equal(repository.rescheduleCalls.length, 0);
  });

  it('reports a missing publication for cancel and reschedule', async () => {
    const repository = new FakeRepository();
    const uploads = new RecordingUploads();
    await assert.rejects(
      scheduler(repository, uploads).cancel({
        publicationId: 'missing',
        actorId: 'operator-1',
      }),
      (error) =>
        error instanceof PublicationUploadError &&
        error.code === 'PUBLICATION_NOT_FOUND',
    );
  });
});
