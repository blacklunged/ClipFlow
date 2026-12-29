import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import postgres from 'postgres';
import { SqlPublicationSchedulerRepository } from '../infrastructure/storage/sql-publication-scheduler-repository.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

async function seedVersion(db: postgres.Sql, suffix: string): Promise<string> {
  const workId = `it-sched-work-${suffix}`;
  const artifactId = `it-sched-artifact-${suffix}`;
  const linkId = `it-sched-link-${suffix}`;
  const versionId = `it-sched-version-${suffix}`;
  await db`insert into works (id, owner_id, title)
    values (${workId}, 'operator-1', 'Scheduler integration')`;
  await db`insert into artifacts
      (id, storage_key, size_bytes, sha256, kind, schema_version, media_type,
       validation_status)
    values
      (${artifactId}, ${`/private/${artifactId}.mp4`}, 2048, repeat('a', 64),
       'video', 1, 'video/mp4', 'accepted')`;
  await db`insert into work_artifacts
      (id, work_id, artifact_id, role, origin, actor_id, filename, metadata)
    values
      (${linkId}, ${workId}, ${artifactId}, 'video', 'upload', 'operator-1',
       'integration.mp4', '{}'::jsonb)`;
  const snapshot = {
    version: {
      id: versionId,
      workId,
      clipId: `it-sched-clip-${suffix}`,
      revision: 1,
      linkId,
      artifactId,
      sha256: 'a'.repeat(64),
      sizeBytes: 2048,
      filename: 'integration.mp4',
      profile: null,
    },
    provenance: { kind: 'external' },
    render: {},
    inputs: [],
    captions: null,
  };
  const quality = { passed: true, observed: {}, findings: [] };
  await db`insert into clip_versions
      (id, work_id, clip_id, revision, link_id, artifact_id, sha256, size_bytes,
       filename, actor_id, provenance, report_id, quality, snapshot_version,
       snapshot, input_fingerprint)
    values
      (${versionId}, ${workId}, ${`it-sched-clip-${suffix}`}, 1, ${linkId},
       ${artifactId}, repeat('a', 64), 2048, 'integration.mp4', 'operator-1',
       ${db.json({ kind: 'external' })}, ${`it-sched-report-${suffix}`},
       ${db.json(quality)}, 1, ${db.json(snapshot)}, repeat('b', 64))`;
  return versionId;
}

async function seedAccount(db: postgres.Sql, suffix: string): Promise<string> {
  const accountId = `it-sched-acc-${suffix}`;
  await db`insert into social_accounts
      (id, platform, external_channel_id, display_name, status)
    values (${accountId}, 'youtube', ${`UC_${suffix}`}, 'Integration', 'active')`;
  return accountId;
}

async function seedPublication(
  db: postgres.Sql,
  input: {
    readonly accountId: string;
    readonly clipVersionId: string;
    readonly state?: string;
    readonly scheduledAtUtc?: string;
  },
): Promise<string> {
  const publicationId = `it-sched-pub-${randomUUID()}`;
  await db`insert into publications
      (id, account_id, clip_version_id, state, scheduled_at, timezone,
       privacy_status, self_declared_made_for_kids, contains_synthetic_media,
       title, created_by)
    values
      (${publicationId}, ${input.accountId}, ${input.clipVersionId},
       ${input.state ?? 'scheduled'},
       ${input.scheduledAtUtc ?? '2026-12-29T09:00:00.000Z'}, 'Europe/Moscow',
       'private', false, true, 'Integration clip', 'operator-1')`;
  return publicationId;
}

const limits = {
  projectDailyLimit: 100,
  projectPerMinuteLimit: 100,
  channelDailyLimit: 100,
};

// Clears scheduler-owned state so local reruns stay deterministic. The
// integration harness uses a fresh database; this only guards repeated runs
// against the same container.
async function resetSchedulerState(db: postgres.Sql): Promise<void> {
  await db`delete from publication_schedule_claims`;
  await db`delete from publication_quota_reservations`;
  await db`delete from publication_quota_counters`;
  await db`delete from publications where state = 'scheduled'`;
}

describe('SqlPublicationSchedulerRepository', { skip: !databaseUrl }, () => {
  it('reserves project and channel quota atomically and idempotently', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');
    const db = postgres(databaseUrl);
    const repository = new SqlPublicationSchedulerRepository(db);
    const suffix = randomUUID();
    try {
      await resetSchedulerState(db);
      const versionA = await seedVersion(db, `qa1-${suffix}`);
      const versionB = await seedVersion(db, `qa2-${suffix}`);
      const versionC = await seedVersion(db, `qa3-${suffix}`);
      const accountA = await seedAccount(db, `a-${suffix}`);
      const accountB = await seedAccount(db, `b-${suffix}`);
      const pubA = await seedPublication(db, {
        accountId: accountA,
        clipVersionId: versionA,
      });
      const pubB = await seedPublication(db, {
        accountId: accountA,
        clipVersionId: versionB,
      });
      const pubC = await seedPublication(db, {
        accountId: accountB,
        clipVersionId: versionC,
      });

      const now = '2026-12-29T18:05:00.000Z';
      const channelOne = {
        ...limits,
        projectDailyLimit: 100,
        channelDailyLimit: 1,
      };
      const first = await repository.reserveQuota({
        publicationId: pubA,
        accountId: accountA,
        nowUtc: now,
        limits: channelOne,
      });
      assert.deepEqual(first, { reserved: true, alreadyReserved: false });
      const duplicate = await repository.reserveQuota({
        publicationId: pubA,
        accountId: accountA,
        nowUtc: now,
        limits: channelOne,
      });
      assert.deepEqual(duplicate, { reserved: true, alreadyReserved: true });
      const channelBlocked = await repository.reserveQuota({
        publicationId: pubB,
        accountId: accountA,
        nowUtc: now,
        limits: channelOne,
      });
      assert.deepEqual(channelBlocked, {
        reserved: false,
        reason: 'CHANNEL_DAILY_LIMIT',
      });

      // Releasing the first slot frees the channel for the second publication.
      await repository.releaseQuota({ publicationId: pubA, nowUtc: now });
      const retry = await repository.reserveQuota({
        publicationId: pubB,
        accountId: accountA,
        nowUtc: now,
        limits: channelOne,
      });
      assert.equal(retry.reserved, true);

      // The project daily cap applies across channels.
      const projectOne = { ...limits, projectDailyLimit: 1 };
      const projectBlocked = await repository.reserveQuota({
        publicationId: pubC,
        accountId: accountB,
        nowUtc: now,
        limits: projectOne,
      });
      assert.deepEqual(projectBlocked, {
        reserved: false,
        reason: 'PROJECT_DAILY_LIMIT',
      });
    } finally {
      await db.end();
    }
  });

  it('claims only due publications and reuses a live lease', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');
    const db = postgres(databaseUrl);
    const repository = new SqlPublicationSchedulerRepository(db);
    const suffix = randomUUID();
    try {
      await resetSchedulerState(db);
      const dueVersion = await seedVersion(db, `du-${suffix}`);
      const futureVersion = await seedVersion(db, `fu-${suffix}`);
      const accountId = await seedAccount(db, suffix);
      const due = await seedPublication(db, {
        accountId,
        clipVersionId: dueVersion,
        scheduledAtUtc: '2026-12-29T09:00:00.000Z',
      });
      const futurePublic = await seedPublication(db, {
        accountId,
        clipVersionId: futureVersion,
        scheduledAtUtc: '2026-12-30T09:00:00.000Z',
      });
      const now = '2026-12-29T10:00:00.000Z';
      const claimed = await repository.claimDue({
        nowUtc: now,
        workerId: 'worker-1',
        leaseUntilUtc: '2026-12-29T10:10:00.000Z',
        limit: 10,
      });
      const claimedIds = claimed.map((item) => item.publicationId);
      assert.ok(claimedIds.includes(due));
      assert.ok(!claimedIds.includes(futurePublic));
      const second = await repository.claimDue({
        nowUtc: now,
        workerId: 'worker-2',
        leaseUntilUtc: '2026-12-29T10:10:00.000Z',
        limit: 10,
      });
      assert.ok(!second.map((item) => item.publicationId).includes(due));
      // A different worker may take over once the lease expires.
      const takeover = await repository.claimDue({
        nowUtc: '2026-12-29T10:11:00.000Z',
        workerId: 'worker-2',
        leaseUntilUtc: '2026-12-29T10:21:00.000Z',
        limit: 10,
      });
      assert.ok(takeover.map((item) => item.publicationId).includes(due));
    } finally {
      await db.end();
    }
  });

  it('reschedules a scheduled row and rejects a locked one', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');
    const db = postgres(databaseUrl);
    const repository = new SqlPublicationSchedulerRepository(db);
    const suffix = randomUUID();
    try {
      await resetSchedulerState(db);
      const versionId = await seedVersion(db, suffix);
      const accountId = await seedAccount(db, suffix);
      const publicationId = await seedPublication(db, {
        accountId,
        clipVersionId: versionId,
      });
      const loaded = await repository.load(publicationId);
      assert.equal(loaded?.state, 'scheduled');
      await repository.saveReschedule({
        publicationId,
        scheduledAtUtc: '2026-12-30T09:00:00.000Z',
        timezone: 'Europe/Moscow',
        actorId: 'operator-1',
        reason: 'prime time',
        nowUtc: '2026-12-29T10:00:00.000Z',
      });
      const rows = await db<{ scheduled_at: Date; revision: number }[]>`
        select scheduled_at, revision
        from publication_schedule_revisions
        where publication_id = ${publicationId}`;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.revision, 1);

      const updating = await repository.load(publicationId);
      assert.equal(updating?.scheduleRevision, 1);
      await db`
        update publications set state = 'uploading'
        where id = ${publicationId}`;
      await assert.rejects(
        repository.saveReschedule({
          publicationId,
          scheduledAtUtc: '2026-12-31T09:00:00.000Z',
          timezone: 'Europe/Moscow',
          actorId: 'operator-1',
          reason: null,
          nowUtc: '2026-12-29T10:05:00.000Z',
        }),
      );
    } finally {
      await db.end();
    }
  });

  it('cancels only a scheduled row and frees its quota', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');
    const db = postgres(databaseUrl);
    const repository = new SqlPublicationSchedulerRepository(db);
    const suffix = randomUUID();
    try {
      const versionId = await seedVersion(db, suffix);
      const accountId = await seedAccount(db, suffix);
      const publicationId = await seedPublication(db, {
        accountId,
        clipVersionId: versionId,
      });
      await repository.reserveQuota({
        publicationId,
        accountId,
        nowUtc: '2026-12-29T10:00:00.000Z',
        limits: { ...limits, projectDailyLimit: 5, channelDailyLimit: 5 },
      });
      const before = await db<{ used: number }[]>`
        select used from publication_quota_counters
        where scope = 'project_day' and scope_key = '' and bucket = '2026-12-29'`;
      const cancelled = await repository.cancelScheduled({
        publicationId,
        actorId: 'operator-1',
        nowUtc: '2026-12-29T10:02:00.000Z',
      });
      assert.equal(cancelled, true);
      const remaining = await db<{ count: string }[]>`
        select count(*)::text as count from publications
        where id = ${publicationId}`;
      assert.equal(remaining[0]?.count, '0');
      const after = await db<{ used: number }[]>`
        select used from publication_quota_counters
        where scope = 'project_day' and scope_key = '' and bucket = '2026-12-29'`;
      assert.equal((before[0]?.used ?? 0) - (after[0]?.used ?? 0), 1);
      const locked = await repository.cancelScheduled({
        publicationId,
        actorId: 'operator-1',
        nowUtc: '2026-12-29T10:03:00.000Z',
      });
      assert.equal(locked, false);
    } finally {
      await db.end();
    }
  });
});
