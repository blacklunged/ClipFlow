import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  decideDuplicate,
  PublicationDomainError,
  type Publication,
  reviseSchedule,
  transitionPublication,
  validateOverride,
} from './model.js';

const publication: Publication = {
  id: 'publication-1',
  accountId: 'account-a',
  clipVersionId: 'clip-1',
  overrideId: null,
  state: 'scheduled',
  scheduledAtUtc: '2026-12-30T10:00:00.000Z',
  timezone: 'Europe/Moscow',
  externalVideoId: null,
  createRevision: 1,
  scheduleRevision: 1,
};

const override = validateOverride({
  id: 'override-1',
  clipVersionId: 'clip-1',
  accountIds: ['account-b'],
  actorId: 'operator-1',
  reason: 'Explicit pilot exception',
  confirmedRisk: true,
  createdAtUtc: '2026-12-29T10:00:00.000Z',
});

describe('publication domain', () => {
  it('allows the first publication and blocks duplicate pair or unapproved second channel', () => {
    assert.deepEqual(
      decideDuplicate({
        clipVersionId: 'clip-1',
        accountId: 'account-a',
        existing: [],
      }),
      { allowed: true, overrideId: null },
    );
    assert.deepEqual(
      decideDuplicate({
        clipVersionId: 'clip-1',
        accountId: 'account-a',
        existing: [publication],
      }),
      { allowed: false, code: 'DUPLICATE_PUBLICATION' },
    );
    assert.deepEqual(
      decideDuplicate({
        clipVersionId: 'clip-1',
        accountId: 'account-b',
        existing: [publication],
      }),
      { allowed: false, code: 'OVERRIDE_REQUIRED' },
    );
  });

  it('unlocks only the account listed by a confirmed override', () => {
    assert.deepEqual(
      decideDuplicate({
        clipVersionId: 'clip-1',
        accountId: 'account-b',
        existing: [publication],
        override,
      }),
      { allowed: true, overrideId: 'override-1' },
    );
    assert.deepEqual(
      decideDuplicate({
        clipVersionId: 'clip-1',
        accountId: 'account-c',
        existing: [publication],
        override,
      }),
      { allowed: false, code: 'OVERRIDE_REQUIRED' },
    );
    assert.throws(
      () =>
        validateOverride({
          ...override,
          confirmedRisk: false,
        } as never),
      (error: unknown) =>
        error instanceof PublicationDomainError &&
        error.code === 'INVALID_OVERRIDE',
    );
  });

  it('revises a schedule only before upload starts', () => {
    const revised = reviseSchedule({
      publication,
      scheduledAtUtc: '2026-12-31T10:00:00.000Z',
      timezone: 'Europe/Moscow',
      actorId: 'operator-1',
    });
    assert.equal(revised.scheduleRevision, 2);
    assert.throws(
      () =>
        reviseSchedule({
          publication: { ...publication, state: 'uploading' },
          scheduledAtUtc: '2026-12-31T10:00:00.000Z',
          timezone: 'Europe/Moscow',
          actorId: 'operator-1',
        }),
      (error: unknown) =>
        error instanceof PublicationDomainError &&
        error.code === 'SCHEDULE_LOCKED',
    );
  });

  it('requires reconciliation and an external ID before success', () => {
    const uncertain = transitionPublication(publication, 'uploading');
    assert.equal(uncertain.state, 'uploading');
    const reconcile = transitionPublication(uncertain, 'reconcile_required');
    assert.throws(
      () => transitionPublication(reconcile, 'processing'),
      (error: unknown) =>
        error instanceof PublicationDomainError &&
        error.code === 'RECONCILIATION_REQUIRED',
    );
    assert.throws(
      () =>
        transitionPublication(reconcile, 'published', {
          reconciliationConfirmed: true,
        }),
      (error: unknown) =>
        error instanceof PublicationDomainError &&
        error.code === 'INVALID_PUBLICATION',
    );
    const published = transitionPublication(reconcile, 'published', {
      externalVideoId: 'youtube-video-1',
      reconciliationConfirmed: true,
    });
    assert.equal(published.externalVideoId, 'youtube-video-1');
  });
});
