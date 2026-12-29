import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import postgres from 'postgres';
import { AesGcmOAuthCredentialCipher } from '../infrastructure/storage/oauth-credential-codec.js';
import { SqlPublicationUploadRepository } from '../infrastructure/storage/sql-publication-upload-repository.js';
import type { Publication } from '../modules/publications/model.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const keyV1 = Buffer.alloc(32, 0x55);

async function seed(db: postgres.Sql): Promise<{ publication: Publication }> {
  const suffix = randomUUID();
  const workId = `it-work-${suffix}`;
  const artifactId = `it-artifact-${suffix}`;
  const linkId = `it-link-${suffix}`;
  const versionId = `it-version-${suffix}`;
  const accountId = `it-acc-${suffix}`;
  const publicationId = `it-pub-${suffix}`;
  await db`
    insert into works (id, owner_id, title)
    values (${workId}, 'operator-1', 'Upload integration')`;
  await db`
    insert into artifacts
      (id, storage_key, size_bytes, sha256, kind, schema_version, media_type,
       validation_status)
    values
      (${artifactId}, ${`/private/${artifactId}.mp4`}, 2048, repeat('a', 64),
       'video', 1, 'video/mp4', 'accepted')`;
  await db`
    insert into work_artifacts
      (id, work_id, artifact_id, role, origin, actor_id, filename, metadata)
    values
      (${linkId}, ${workId}, ${artifactId}, 'video', 'upload', 'operator-1',
       'integration.mp4', '{}'::jsonb)`;
  const snapshot = {
    version: {
      id: versionId,
      workId,
      clipId: `it-clip-${suffix}`,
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
  await db`
    insert into clip_versions
      (id, work_id, clip_id, revision, link_id, artifact_id, sha256, size_bytes,
       filename, actor_id, provenance, report_id, quality, snapshot_version,
       snapshot, input_fingerprint)
    values
      (${versionId}, ${workId}, ${`it-clip-${suffix}`}, 1, ${linkId},
       ${artifactId}, repeat('a', 64), 2048, 'integration.mp4', 'operator-1',
       ${db.json({ kind: 'external' })}, ${`it-report-${suffix}`},
       ${db.json(quality)}, 1, ${db.json(snapshot)}, repeat('b', 64))`;
  await db`
    insert into social_accounts
      (id, platform, external_channel_id, display_name, status)
    values (${accountId}, 'youtube', ${`UC_${suffix}`}, 'Integration', 'active')`;
  await db`
    insert into publications
      (id, account_id, clip_version_id, state, scheduled_at, timezone,
       privacy_status, self_declared_made_for_kids, contains_synthetic_media,
       title, tags, created_by)
    values
      (${publicationId}, ${accountId}, ${versionId}, 'uploading',
       now() + interval '1 hour', 'Europe/Moscow', 'private', false, true,
       'Integration clip', '["pilot"]'::jsonb, 'operator-1')`;
  return {
    publication: {
      id: publicationId,
      accountId,
      clipVersionId: versionId,
      overrideId: null,
      state: 'uploading',
      scheduledAtUtc: new Date().toISOString(),
      timezone: 'Europe/Moscow',
      externalVideoId: null,
      createRevision: 1,
      scheduleRevision: 1,
    },
  };
}

describe('SqlPublicationUploadRepository', { skip: !databaseUrl }, () => {
  it('encrypts the resumable session and folds state back into the row', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required');
    const db = postgres(databaseUrl);
    const cipher = new AesGcmOAuthCredentialCipher({
      keys: { v1: keyV1 },
      currentKeyId: 'v1',
    });
    const repository = new SqlPublicationUploadRepository(db, cipher);
    try {
      const { publication } = await seed(db);
      const attemptId = `it-att-${randomUUID()}`;
      await db`
        insert into publication_attempts
          (id, publication_id, attempt_no, state, worker_id, lease_until)
        values
          (${attemptId}, ${publication.id}, 1, 'started', 'worker-1',
           now() + interval '5 minutes')`;

      const sessionUri = `https://upload.example/secret-${randomUUID()}`;
      await repository.saveUploadSession({
        attemptId,
        publicationId: publication.id,
        session: { sessionUri, bytesUploaded: 1234 },
        nowUtc: new Date().toISOString(),
      });

      const blobRows = await db<{ blob: string }[]>`
        select (key_id || nonce::text || ciphertext::text) as blob
        from publication_upload_sessions
        where attempt_id = ${attemptId}`;
      assert.equal(blobRows[0]?.blob.includes('secret-'), false);

      const loaded = await repository.loadUploadSession(attemptId);
      assert.equal(loaded?.sessionUri, sessionUri);
      assert.equal(loaded?.bytesUploaded, 1234);

      await repository.saveAttemptFinished({
        attemptId,
        state: 'reconcile_required',
        externalVideoId: null,
        failureCode: 'YOUTUBE_RECONCILE_REQUIRED',
        finishedAtUtc: new Date().toISOString(),
      });
      await repository.savePublication(
        {
          ...publication,
          state: 'reconcile_required',
          externalVideoId: 'vid-9',
        },
        new Date().toISOString(),
      );
      await repository.appendEvent({
        id: `it-evt-${randomUUID()}`,
        publicationId: publication.id,
        attemptId,
        eventType: 'upload_reconcile_required',
        fromState: 'uploading',
        toState: 'reconcile_required',
        actorId: 'worker-1',
        payload: { bytesUploaded: 1234 },
        nowUtc: new Date().toISOString(),
      });

      const attempts = await repository.loadAttempts(publication.id);
      assert.equal(attempts[0]?.state, 'reconcile_required');
      const reloaded = await repository.load(publication.id);
      assert.equal(reloaded?.publication.state, 'reconcile_required');
      assert.equal(reloaded?.metadata.title, 'Integration clip');
      assert.deepEqual(reloaded?.metadata.tags, ['pilot']);

      await repository.clearUploadSession(attemptId);
      assert.equal(await repository.loadUploadSession(attemptId), undefined);
    } finally {
      await db.end();
    }
  });
});
