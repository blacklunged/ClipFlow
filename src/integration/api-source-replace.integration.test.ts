import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import postgres, { type Sql } from 'postgres';
import {
  AesGcmSourceCredentialCodec,
  SqlSourceRepository,
} from '../infrastructure/storage/sql-source-repository.js';
import { GenericHttpsDirectAdapter } from '../modules/sources/adapters/generic-https-direct.js';
import {
  RemoteSourceError,
  RemoteSourceService,
  SourceAdapterRegistry,
  SourceRevisionConflict,
} from '../modules/sources/remote-source.js';

const apiUrl = process.env.TEST_API_URL;
const token = process.env.TEST_OPERATOR_TOKEN;
const databaseUrl = process.env.TEST_DATABASE_URL;

function sourceService(db: Sql, now = () => new Date()) {
  const codec = new AesGcmSourceCredentialCodec({
    key: Buffer.alloc(32, 17),
    keyId: 'source-replace-integration',
  });
  const sources = new SqlSourceRepository(db, codec);
  const service = new RemoteSourceService(
    { hasWork: async () => true },
    sources,
    new SourceAdapterRegistry([new GenericHttpsDirectAdapter()]),
    {
      normalize(value: string) {
        const parsed = new URL(value);
        return {
          url: parsed.href,
          host: parsed.hostname,
          port: 443,
          fingerprint: createHash('sha256').update(parsed.href).digest('hex'),
        };
      },
    },
    sources,
    now,
    60 * 60_000,
  );
  return { codec, sources, service };
}

async function login(): Promise<{ cookie: string; csrf: string }> {
  if (!apiUrl || !token) throw new Error('API integration settings required');
  const response = await fetch(`${apiUrl}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  assert.equal(response.status, 201);
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const session = (await response.json()) as { csrfToken: string };
  return { cookie, csrf: session.csrfToken };
}

interface SourceResponse {
  sourceId: string;
  workId: string;
  revision: number;
  status: string;
  runId: string | null;
  statusUrl: string | null;
  run?: { stepId: string } | null;
  currentRevision?: number;
  current?: SourceResponse;
}

describe('remote source replacement database integration', () => {
  it('replaces expired links atomically, preserves identity and keeps accepted artifacts', {
    skip: !databaseUrl,
  }, async () => {
    if (!databaseUrl)
      throw new Error('TEST_DATABASE_URL required for replacement integration');
    const db = postgres(databaseUrl);
    try {
      const actorId = 'operator-replace';
      const workId = `work-replace-${randomUUID()}`;
      await db`
        insert into works (id, owner_id, title)
        values (${workId}, ${actorId}, 'Source replacement fixture')`;
      const now = new Date('2026-12-26T12:00:00.000Z');
      const { service } = sourceService(db, () => now);
      const createKey = `create-${randomUUID()}`;
      const created = await service.create(workId, actorId, {
        kind: 'directFile',
        url: 'https://fixture.example/original.mp4?token=original-secret',
        role: 'video',
        idempotencyKey: createKey,
      });
      const sourceId = created.source.sourceId;
      assert.equal(created.source.revision, 1);
      assert.ok(created.source.run?.stepId);

      await db`
        update sources
        set status = 'expired', failure_code = 'SOURCE_URL_EXPIRED'
        where id = ${sourceId}`;
      await db`
        update remote_imports
        set status = 'expired', failure_code = 'SOURCE_URL_EXPIRED',
            staging_key = null, artifact_id = null
        where source_id = ${sourceId}`;
      await db`
        update pipeline_steps
        set status = 'failed', active_attempt_id = null
        where id = ${created.source.run.stepId}
          and status in ('queued', 'running')`;

      const replaceKey = `replace-${randomUUID()}`;
      const replacementUrl =
        'https://fixture.example/replacement.mp4?token=replacement-secret';
      const replaced = await service.replace(workId, sourceId, actorId, {
        url: replacementUrl,
        expectedRevision: 1,
        ifMatchRevision: 1,
        idempotencyKey: replaceKey,
      });
      assert.equal(replaced.statusCode, 202);
      assert.equal(replaced.source.sourceId, sourceId);
      assert.equal(replaced.source.workId, workId);
      assert.equal(replaced.source.revision, 2);
      assert.equal(replaced.source.status, 'queued');
      assert.notEqual(replaced.source.runId, created.source.runId);
      assert.equal(
        replaced.source.statusUrl,
        `/api/v1/runs/${replaced.source.runId as string}`,
      );
      assert.equal(
        JSON.stringify(replaced).includes('replacement-secret'),
        false,
      );

      const credentials = await db<
        {
          sourceRevision: number;
          ciphertext: Uint8Array;
          revokedAt: Date | null;
        }[]
      >`
        select source_revision as "sourceRevision", ciphertext,
               revoked_at as "revokedAt"
        from source_url_credentials
        where source_id = ${sourceId}
        order by source_revision`;
      assert.deepEqual(
        credentials.map((row) => row.sourceRevision),
        [1, 2],
      );
      assert.ok(credentials[0]?.revokedAt);
      assert.equal(credentials[1]?.revokedAt, null);
      for (const row of credentials) {
        assert.equal(
          Buffer.from(row.ciphertext)
            .toString('utf8')
            .includes('replacement-secret'),
          false,
        );
      }

      const counts = async () =>
        (
          await db<{ runs: number; imports: number; credentials: number }[]>`
            select
              (select count(*)::int from pipeline_runs
               where work_id = ${workId} and operation = 'remoteFetch') as runs,
              (select count(*)::int from remote_imports
               where work_id = ${workId}) as imports,
              (select count(*)::int from source_url_credentials
               where source_id = ${sourceId}) as credentials`
        )[0];
      assert.deepEqual(await counts(), { runs: 2, imports: 2, credentials: 2 });

      const replay = await service.replace(workId, sourceId, actorId, {
        url: replacementUrl,
        expectedRevision: 1,
        ifMatchRevision: 1,
        idempotencyKey: replaceKey,
      });
      assert.equal(replay.statusCode, 202);
      assert.equal(replay.source.sourceId, sourceId);
      assert.equal(replay.source.revision, 2);
      assert.equal(replay.source.runId, replaced.source.runId);
      assert.deepEqual(await counts(), { runs: 2, imports: 2, credentials: 2 });

      await assert.rejects(
        () =>
          service.replace(workId, sourceId, actorId, {
            url: 'https://fixture.example/other.mp4?token=other-secret',
            expectedRevision: 1,
            ifMatchRevision: 1,
            idempotencyKey: replaceKey,
          }),
        (error: unknown) =>
          error instanceof RemoteSourceError &&
          error.code === 'SOURCE_IDEMPOTENCY_CONFLICT',
      );
      await assert.rejects(
        () =>
          service.replace(workId, sourceId, actorId, {
            url: replacementUrl,
            expectedRevision: 1,
            ifMatchRevision: 1,
            idempotencyKey: `stale-${randomUUID()}`,
          }),
        (error: unknown) =>
          error instanceof SourceRevisionConflict &&
          error.currentRevision === 2 &&
          error.current.sourceId === sourceId,
      );
      await assert.rejects(
        () =>
          service.replace(workId, sourceId, actorId, {
            url: replacementUrl,
            expectedRevision: 2,
            ifMatchRevision: 1,
            idempotencyKey: `header-stale-${randomUUID()}`,
          }),
        (error: unknown) =>
          error instanceof SourceRevisionConflict &&
          error.currentRevision === 2,
      );
      assert.deepEqual(await counts(), { runs: 2, imports: 2, credentials: 2 });

      const artifactId = `artifact-${randomUUID()}`;
      const linkId = `link-${randomUUID()}`;
      const artifactSha = 'b'.repeat(64);
      await db`
        insert into artifacts
          (id, kind, schema_version, storage_key, sha256, size_bytes,
           media_type, validation_status)
        values
          (${artifactId}, 'video', 1, ${`objects/${artifactId}`}, ${artifactSha},
           123, 'video/mp4', 'accepted')`;
      await db`
        insert into work_artifacts
          (id, work_id, artifact_id, role, origin, origin_ref, filename,
           actor_id, metadata)
        values
          (${linkId}, ${workId}, ${artifactId}, 'video', 'remoteFile',
           ${`legacy:${artifactId}`}, 'legacy.mp4', ${actorId},
           ${JSON.stringify({ probe: { durationMs: 1000 } })}::jsonb)`;
      await db`
        update sources
        set status = 'accepted', artifact_id = ${artifactId}, failure_code = null
        where id = ${sourceId}`;

      const acceptedReplacement = await service.replace(
        workId,
        sourceId,
        actorId,
        {
          url: `https://fixture.example/next.mp4?token=next-secret-${randomUUID()}`,
          expectedRevision: 2,
          ifMatchRevision: 2,
          idempotencyKey: `next-${randomUUID()}`,
        },
      );
      assert.equal(acceptedReplacement.statusCode, 202);
      assert.equal(acceptedReplacement.source.sourceId, sourceId);
      assert.equal(acceptedReplacement.source.revision, 3);
      const replayAfterSecondReplacement = await service.replace(
        workId,
        sourceId,
        actorId,
        {
          url: replacementUrl,
          expectedRevision: 1,
          ifMatchRevision: 1,
          idempotencyKey: replaceKey,
        },
      );
      assert.deepEqual(replayAfterSecondReplacement, replaced);
      assert.deepEqual(await counts(), { runs: 3, imports: 3, credentials: 3 });

      const persistedArtifacts = await db<
        { artifacts: number; links: number }[]
      >`
        select
          (select count(*)::int from artifacts where id = ${artifactId}) as artifacts,
          (select count(*)::int from work_artifacts where id = ${linkId}) as links`;
      assert.deepEqual(persistedArtifacts[0], { artifacts: 1, links: 1 });
      const sourceRows = await db<
        { artifactId: string | null; requestKey: string; revision: number }[]
      >`
        select artifact_id as "artifactId", request_key as "requestKey", revision
        from sources where id = ${sourceId}`;
      assert.equal(sourceRows[0]?.artifactId, null);
      assert.equal(sourceRows[0]?.requestKey, createKey);
      assert.equal(sourceRows[0]?.revision, 3);
    } finally {
      await db.end();
    }
  });
});

describe('remote source replacement API integration', () => {
  it('returns 202, preserves sourceId, increments revision and enforces 412/idempotency', {
    skip: !apiUrl || !token || !databaseUrl,
  }, async () => {
    if (!apiUrl || !token || !databaseUrl)
      throw new Error('API integration settings required');
    const db = postgres(databaseUrl);
    try {
      const session = await login();
      const headers = {
        Cookie: session.cookie,
        'Content-Type': 'application/json',
        'X-CSRF-Token': session.csrf,
      };
      const workResponse = await fetch(`${apiUrl}/api/v1/works`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: 'Source replacement API' }),
      });
      assert.equal(workResponse.status, 201);
      const work = (await workResponse.json()) as { id: string };
      const createKey = `create-${randomUUID()}`;
      const createdResponse = await fetch(
        `${apiUrl}/api/v1/works/${work.id}/sources`,
        {
          method: 'POST',
          headers: { ...headers, 'Idempotency-Key': createKey },
          body: JSON.stringify({
            kind: 'directFile',
            url: 'https://fixture.example/expired.mp4?token=initial-secret',
            role: 'video',
            idempotencyKey: createKey,
          }),
        },
      );
      assert.equal(createdResponse.status, 202);
      const created = (await createdResponse.json()) as SourceResponse;
      assert.ok(created.run?.stepId);

      await db`
        update sources
        set status = 'expired', artifact_id = null,
            failure_code = 'SOURCE_URL_EXPIRED'
        where id = ${created.sourceId}`;
      await db`
        update remote_imports
        set status = 'expired', artifact_id = null, staging_key = null,
            failure_code = 'SOURCE_URL_EXPIRED'
        where source_id = ${created.sourceId}`;
      await db`
        update pipeline_steps
        set status = 'failed', active_attempt_id = null
        where id = ${created.run.stepId}
          and status in ('queued', 'running')`;

      const replaceKey = `replace-${randomUUID()}`;
      const replacementUrl =
        'https://fixture.example/replacement.mp4?token=replacement-secret';
      const replace = (input: {
        url?: string;
        expectedRevision?: number;
        idempotencyKey?: string;
        ifMatch?: string;
        omitCsrf?: boolean;
        includeSession?: boolean;
        includeExpectedRevision?: boolean;
      }) =>
        fetch(
          `${apiUrl}/api/v1/works/${work.id}/sources/${created.sourceId}/url`,
          {
            method: 'POST',
            headers: {
              ...(input.includeSession === false
                ? {}
                : { Cookie: session.cookie }),
              ...(input.omitCsrf ? {} : { 'X-CSRF-Token': session.csrf }),
              'Content-Type': 'application/json',
              ...(input.ifMatch === undefined
                ? {}
                : { 'If-Match': input.ifMatch }),
              ...(input.idempotencyKey
                ? { 'Idempotency-Key': input.idempotencyKey }
                : {}),
            },
            body: JSON.stringify({
              url: input.url ?? replacementUrl,
              ...(input.includeExpectedRevision === false
                ? {}
                : { expectedRevision: input.expectedRevision ?? 1 }),
              ...(input.idempotencyKey
                ? { idempotencyKey: input.idempotencyKey }
                : {}),
            }),
          },
        );

      const replacedResponse = await replace({
        idempotencyKey: replaceKey,
        ifMatch: '"1"',
      });
      assert.equal(replacedResponse.status, 202);
      const replacedText = await replacedResponse.text();
      const replaced = JSON.parse(replacedText) as SourceResponse;
      assert.equal(replaced.sourceId, created.sourceId);
      assert.equal(replaced.workId, work.id);
      assert.equal(replaced.revision, 2);
      assert.equal(replaced.runId !== created.runId, true);
      assert.equal(
        replaced.statusUrl,
        `/api/v1/runs/${replaced.runId as string}`,
      );
      assert.equal(
        replacedResponse.headers.get('location'),
        replaced.statusUrl,
      );
      assert.equal(replacedText.includes('replacement-secret'), false);

      const runCount = async () =>
        (
          await db<{ count: number }[]>`
            select count(*)::int as count
            from pipeline_runs
            where work_id = ${work.id} and operation = 'remoteFetch'`
        )[0]?.count;
      assert.equal(await runCount(), 2);
      const replayResponse = await replace({
        idempotencyKey: replaceKey,
        ifMatch: '"1"',
      });
      assert.equal(replayResponse.status, 202);
      const replay = (await replayResponse.json()) as SourceResponse;
      assert.equal(replay.sourceId, created.sourceId);
      assert.equal(replay.revision, 2);
      assert.equal(replay.runId, replaced.runId);
      assert.equal(await runCount(), 2);

      const conflictKeyResponse = await replace({
        url: `https://fixture.example/other.mp4?token=other-secret-${randomUUID()}`,
        idempotencyKey: replaceKey,
        ifMatch: '"1"',
      });
      assert.equal(conflictKeyResponse.status, 409);
      const conflictKeyText = await conflictKeyResponse.text();
      assert.equal(conflictKeyText.includes('other-secret'), false);
      assert.equal(
        conflictKeyText.includes('SOURCE_IDEMPOTENCY_CONFLICT'),
        true,
      );
      assert.equal(await runCount(), 2);

      const staleResponse = await replace({
        expectedRevision: 1,
        idempotencyKey: `stale-${randomUUID()}`,
        ifMatch: '"1"',
      });
      assert.equal(staleResponse.status, 412);
      const staleText = await staleResponse.text();
      const stale = JSON.parse(staleText) as SourceResponse;
      assert.equal(stale.currentRevision, 2);
      assert.equal(stale.current?.sourceId, created.sourceId);
      assert.equal(stale.current?.revision, 2);
      assert.equal(staleText.includes('replacement-secret'), false);

      const headerMismatch = await replace({
        expectedRevision: 2,
        idempotencyKey: `header-mismatch-${randomUUID()}`,
        ifMatch: '"1"',
      });
      assert.equal(headerMismatch.status, 412);
      assert.equal(
        ((await headerMismatch.json()) as SourceResponse).currentRevision,
        2,
      );

      const malformedHeader = await replace({
        expectedRevision: 2,
        idempotencyKey: `bad-header-${randomUUID()}`,
        ifMatch: '2',
      });
      assert.equal(malformedHeader.status, 400);
      assert.equal((await malformedHeader.text()).includes('secret'), false);

      const noCsrf = await replace({
        expectedRevision: 2,
        idempotencyKey: `no-csrf-${randomUUID()}`,
        omitCsrf: true,
        ifMatch: '"2"',
      });
      assert.equal(noCsrf.status, 403);
      assert.equal(
        (
          await replace({
            expectedRevision: 2,
            idempotencyKey: `no-session-${randomUUID()}`,
            includeSession: false,
            ifMatch: '"2"',
          })
        ).status,
        401,
      );

      const foreignWorkId = `work-foreign-${randomUUID()}`;
      await db`
        insert into works (id, owner_id, title)
        values (${foreignWorkId}, 'other-operator', 'Foreign work')`;
      const foreign = await fetch(
        `${apiUrl}/api/v1/works/${foreignWorkId}/sources/${created.sourceId}/url`,
        {
          method: 'POST',
          headers: { ...headers, 'If-Match': '"2"' },
          body: JSON.stringify({
            url: replacementUrl,
            expectedRevision: 2,
            idempotencyKey: `foreign-${randomUUID()}`,
          }),
        },
      );
      assert.equal(foreign.status, 404);

      const persisted = await db<
        {
          revision: number;
          requestKey: string;
          ciphertext: Uint8Array;
          payload: unknown;
        }[]
      >`
        select s.revision, s.request_key as "requestKey",
               c.ciphertext, r.request_payload as payload
        from sources s
        join source_url_credentials c
          on c.source_id = s.id and c.source_revision = s.revision
        join pipeline_runs r
          on r.work_id = s.work_id and r.request_key = ${replaceKey}
        where s.id = ${created.sourceId}`;
      assert.equal(persisted.length, 1);
      assert.equal(persisted[0]?.revision, 2);
      assert.equal(persisted[0]?.requestKey, createKey);
      assert.equal(
        Buffer.from(persisted[0]?.ciphertext as Uint8Array)
          .toString('utf8')
          .includes('replacement-secret'),
        false,
      );
      assert.equal(
        JSON.stringify(persisted[0]?.payload).includes('replacement-secret'),
        false,
      );
      assert.equal(await runCount(), 2);

      const replacementBUrl =
        'https://fixture.example/second.mp4?token=second-secret';
      const replaceBKey = `replace-b-${randomUUID()}`;
      const replacementB = await replace({
        url: replacementBUrl,
        idempotencyKey: replaceBKey,
        ifMatch: '"2"',
        includeExpectedRevision: false,
      });
      assert.equal(replacementB.status, 202);
      const replacementBView = (await replacementB.json()) as SourceResponse;
      assert.equal(replacementBView.revision, 3);
      assert.notEqual(replacementBView.runId, replaced.runId);
      assert.equal(await runCount(), 3);

      const replayAAfterB = await replace({
        url: replacementUrl,
        expectedRevision: 1,
        idempotencyKey: replaceKey,
      });
      assert.equal(replayAAfterB.status, 202);
      const replayAAfterBView = (await replayAAfterB.json()) as SourceResponse;
      assert.equal(replayAAfterBView.sourceId, created.sourceId);
      assert.equal(replayAAfterBView.revision, 2);
      assert.equal(replayAAfterBView.runId, replaced.runId);
      assert.equal(replayAAfterBView.statusUrl, replaced.statusUrl);
      assert.equal(await runCount(), 3);
      const currentSource = await db<{ revision: number }[]>`
        select revision from sources where id = ${created.sourceId}`;
      assert.equal(currentSource[0]?.revision, 3);

      const missingRevision = await replace({
        url: replacementUrl,
        idempotencyKey: `missing-revision-${randomUUID()}`,
        includeExpectedRevision: false,
      });
      assert.equal(missingRevision.status, 400);
      assert.equal((await missingRevision.text()).includes('secret'), false);
    } finally {
      await db.end();
    }
  });
});
