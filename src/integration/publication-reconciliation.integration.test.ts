import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import postgres from 'postgres';
import { AesGcmOAuthCredentialCipher } from '../infrastructure/storage/oauth-credential-codec.js';
import { SqlPublicationSchedulerRepository } from '../infrastructure/storage/sql-publication-scheduler-repository.js';
import { SqlPublicationUploadRepository } from '../infrastructure/storage/sql-publication-upload-repository.js';
import { FakeVideoUploadProvider } from '../modules/publications/fake-video-upload-provider.js';
import type { ClipUploadSourceResolver } from '../modules/publications/publication-upload-repository.js';
import { PublicationReconciliationService } from '../modules/publications/reconciliation-service.js';
import type { UploadAccessTokenProvider } from '../modules/publications/upload-service.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const keyV1 = Buffer.alloc(32, 0x33);

async function seedVersion(db: postgres.Sql, suffix: string): Promise<string> {
  const workId = `it-rec-work-${suffix}`;
  const artifactId = `it-rec-artifact-${suffix}`;
  const linkId = `it-rec-link-${suffix}`;
  const versionId = `it-rec-version-${suffix}`;
  await db`insert into works (id, owner_id, title)
    values (${workId}, 'operator-1', 'Reconciliation integration')`;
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
      clipId: `it-rec-clip-${suffix}`,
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
      (${versionId}, ${workId}, ${`it-rec-clip-${suffix}`}, 1, ${linkId},
       ${artifactId}, repeat('a', 64), 2048, 'integration.mp4', 'operator-1',
       ${db.json({ kind: 'external' })}, ${`it-rec-report-${suffix}`},
       ${db.json(quality)}, 1, ${db.json(snapshot)}, repeat('b', 64))`;
  return versionId;
}

async function seedAccount(
  db: postgres.Sql,
  suffix: string,
  status = 'active',
): Promise<string> {
  const accountId = `it-rec-acc-${suffix}`;
  await db`insert into social_accounts
      (id, platform, external_channel_id, display_name, status)
    values (${accountId}, 'youtube', ${`UC_${suffix}`}, 'Integration', ${status})`;
  return accountId;
}

async function seedPublication(
  db: postgres.Sql,
  input: {
    readonly accountId: string;
    readonly clipVersionId: string;
    readonly state: string;
    readonly externalVideoId?: string | null;
  },
): Promise<string> {
  const publicationId = `it-rec-pub-${randomUUID()}`;
  await db`insert into publications
      (id, account_id, clip_version_id, state, scheduled_at, timezone,
       privacy_status, self_declared_made_for_kids, contains_synthetic_media,
       title, created_by, external_video_id)
    values
      (${publicationId}, ${input.accountId}, ${input.clipVersionId},
       ${input.state}, '2026-12-29T09:00:00.000Z', 'Europe/Moscow',
       'private', false, true, 'Integration clip', 'operator-1',
       ${input.externalVideoId ?? null})`;
  return publicationId;
}

const noSources: ClipUploadSourceResolver = {
  async resolve() {
    return undefined;
  },
};
const noTokens: UploadAccessTokenProvider = {
  async ensureAccessToken() {
    throw new Error('not used');
  },
};

describe('publication reconciliation (SQL)', { skip: !databaseUrl }, () => {
  it('links a known external id without a new upload and records an event', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');
    const db = postgres(databaseUrl);
    const cipher = new AesGcmOAuthCredentialCipher({
      keys: { v1: keyV1 },
      currentKeyId: 'v1',
    });
    const repository = new SqlPublicationUploadRepository(db, cipher);
    const service = new PublicationReconciliationService({
      repository,
      provider: new FakeVideoUploadProvider(),
      sources: noSources,
      accessTokens: noTokens,
      now: () => new Date('2026-12-29T09:00:00.000Z'),
    });
    const suffix = randomUUID();
    try {
      const versionId = await seedVersion(db, suffix);
      const accountId = await seedAccount(db, suffix);
      const publicationId = await seedPublication(db, {
        accountId,
        clipVersionId: versionId,
        state: 'reconcile_required',
      });

      const result = await service.linkKnownVideo({
        publicationId,
        videoId: 'known-video-7',
        actorId: 'operator-1',
        reason: 'found in channel list',
      });
      assert.equal(result.status, 'processing');

      const reloaded = await repository.load(publicationId);
      assert.equal(reloaded?.publication.state, 'processing');
      assert.equal(reloaded?.publication.externalVideoId, 'known-video-7');

      const events = await db<{ event_type: string; to_state: string }[]>`
        select event_type, to_state from publication_events
        where publication_id = ${publicationId}
        order by created_at`;
      assert.deepEqual(
        events.map((event) => event.event_type),
        ['reconciliation_confirmed'],
      );
      assert.equal(events[0]?.to_state, 'processing');
    } finally {
      await db.end();
    }
  });

  it('does not claim due publications for a stopped account', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');
    const db = postgres(databaseUrl);
    const repository = new SqlPublicationSchedulerRepository(db);
    const suffix = randomUUID();
    try {
      await db`delete from publication_schedule_claims`;
      const versionId = await seedVersion(db, suffix);
      const accountId = await seedAccount(db, suffix, 'restricted');
      const publicationId = await seedPublication(db, {
        accountId,
        clipVersionId: versionId,
        state: 'scheduled',
      });
      const claimed = await repository.claimDue({
        nowUtc: '2026-12-29T10:00:00.000Z',
        workerId: 'worker-1',
        leaseUntilUtc: '2026-12-29T10:10:00.000Z',
        limit: 10,
      });
      assert.equal(
        claimed.some((item) => item.publicationId === publicationId),
        false,
      );
    } finally {
      await db.end();
    }
  });
});
