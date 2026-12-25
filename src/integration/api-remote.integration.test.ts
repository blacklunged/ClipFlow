import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import postgres, { type Sql } from 'postgres';
import { SqlRemoteImportRepository } from '../infrastructure/storage/sql-remote-import-repository.js';
import {
  AesGcmSourceCredentialCodec,
  SqlSourceRepository,
} from '../infrastructure/storage/sql-source-repository.js';
import { PipelineAttemptLeaseService } from '../modules/pipeline/attempt-lease.js';
import { BackgroundRemoteImportHandler } from '../modules/pipeline/background-remote-import.js';
import { PipelineStepStateService } from '../modules/pipeline/step-state.js';
import { PipelineWorkerRunner } from '../modules/pipeline/worker-runner.js';
import { LocalAcceptedObjects } from '../modules/sources/accepted-object.js';
import { GenericHttpsDirectAdapter } from '../modules/sources/adapters/generic-https-direct.js';
import {
  UnknownServiceAdapter,
  UnsupportedPageAdapter,
} from '../modules/sources/adapters/unsupported-page.js';
import {
  type MediaDescriptor,
  MediaIntake,
} from '../modules/sources/media-intake.js';
import { RemoteFileImporter } from '../modules/sources/remote-file-import.js';
import {
  encodeVersionIdentity,
  type RemoteHttpResponse,
  RemoteImportAttemptInactiveError,
  RemoteSourceError,
  RemoteSourceService,
  SourceAdapterRegistry,
} from '../modules/sources/remote-source.js';
import { ResumableObjectStager } from '../modules/sources/resumable-object-stager.js';

const apiUrl = process.env.TEST_API_URL;
const token = process.env.TEST_OPERATOR_TOKEN;
const databaseUrl = process.env.TEST_DATABASE_URL;

async function login(): Promise<{
  cookie: string;
  csrf: string;
}> {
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

async function createQueuedRemote(db: Sql, suffix: string) {
  const actorId = 'operator-1';
  const workId = `work-${suffix}-${randomUUID()}`;
  await db`
    insert into works (id, owner_id, title)
    values (${workId}, ${actorId}, 'Remote integration fixture')`;
  const secretUrl = `https://fixture.example/${suffix}.mp4?token=${suffix}-secret`;
  const codec = new AesGcmSourceCredentialCodec({
    key: Buffer.alloc(32, 11),
    keyId: 'integration',
  });
  const sources = new SqlSourceRepository(db, codec);
  const imports = new SqlRemoteImportRepository(db);
  const service = new RemoteSourceService(
    { hasWork: async (id, actor) => id === workId && actor === actorId },
    sources,
    new SourceAdapterRegistry([
      new GenericHttpsDirectAdapter(),
      new UnsupportedPageAdapter(),
      new UnknownServiceAdapter(),
    ]),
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
  );
  const created = await service.create(workId, actorId, {
    kind: 'directFile',
    url: secretUrl,
    role: 'video',
    filename: `${suffix}.mp4`,
    idempotencyKey: `source-${randomUUID()}`,
  });
  const stepId = created.source.run?.stepId;
  assert.ok(stepId);
  const job = await imports.findByStepId(stepId);
  assert.ok(job);
  return { actorId, workId, secretUrl, codec, sources, imports, created, job };
}

async function cancelOtherClaimableRemoteSteps(
  db: Sql,
  keepStepId: string,
): Promise<void> {
  const steps = await db<{ id: string }[]>`
    select ps.id
    from pipeline_steps ps
    join pipeline_runs pr on pr.id = ps.run_id
    where pr.operation = 'remoteFetch'
      and ps.status in ('queued', 'running')
      and ps.id <> ${keepStepId}`;
  const state = new PipelineStepStateService(db);
  for (const step of steps) await state.cancel(step.id);
}

describe('remote source API', () => {
  it('creates idempotent manual cards, enforces ownership/CSRF and redacts tokens', {
    skip: !apiUrl || !token || !databaseUrl,
  }, async () => {
    if (!apiUrl || !token || !databaseUrl)
      throw new Error('remote API integration settings required');
    const db = postgres(databaseUrl);
    try {
      const session = await login();
      const jsonHeaders = {
        Cookie: session.cookie,
        'Content-Type': 'application/json',
        'X-CSRF-Token': session.csrf,
      };
      const workResponse = await fetch(`${apiUrl}/api/v1/works`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ title: 'Remote source API' }),
      });
      assert.equal(workResponse.status, 201);
      const work = (await workResponse.json()) as { id: string };
      const sourceUrl =
        'https://unregistered.example/watch?token=api-secret-token';

      const noCsrf = await fetch(`${apiUrl}/api/v1/works/${work.id}/sources`, {
        method: 'POST',
        headers: {
          Cookie: session.cookie,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          kind: 'auto',
          url: sourceUrl,
          role: 'video',
        }),
      });
      assert.equal(noCsrf.status, 403);
      assert.equal(
        (await fetch(`${apiUrl}/api/v1/works/${work.id}/sources`)).status,
        401,
      );

      const idempotencyKey = `source-${randomUUID()}`;
      const create = () =>
        fetch(`${apiUrl}/api/v1/works/${work.id}/sources`, {
          method: 'POST',
          headers: {
            ...jsonHeaders,
            'Idempotency-Key': idempotencyKey,
          },
          body: JSON.stringify({
            kind: 'auto',
            url: sourceUrl,
            role: 'video',
          }),
        });
      const firstResponse = await create();
      assert.equal(firstResponse.status, 201);
      const firstText = await firstResponse.text();
      assert.equal(firstText.includes('api-secret-token'), false);
      const first = JSON.parse(firstText) as {
        sourceId: string;
        status: string;
        runId: string | null;
        media: unknown;
      };
      assert.equal(first.status, 'needs_manual_upload');
      assert.equal(first.runId, null);
      assert.equal(first.media, null);

      const repeatedResponse = await create();
      assert.equal(repeatedResponse.status, 201);
      const repeated = (await repeatedResponse.json()) as {
        sourceId: string;
        runId: string | null;
      };
      assert.equal(repeated.sourceId, first.sourceId);
      assert.equal(repeated.runId, null);

      const conflict = await fetch(
        `${apiUrl}/api/v1/works/${work.id}/sources`,
        {
          method: 'POST',
          headers: {
            ...jsonHeaders,
            'Idempotency-Key': idempotencyKey,
          },
          body: JSON.stringify({
            kind: 'auto',
            url: 'https://unregistered.example/other?token=other-secret',
            role: 'video',
          }),
        },
      );
      assert.equal(conflict.status, 409);
      assert.equal((await conflict.text()).includes('other-secret'), false);

      const listResponse = await fetch(
        `${apiUrl}/api/v1/works/${work.id}/sources`,
        { headers: { Cookie: session.cookie } },
      );
      assert.equal(listResponse.status, 200);
      const listText = await listResponse.text();
      assert.equal(listText.includes('api-secret-token'), false);
      const listed = JSON.parse(listText) as Array<{ sourceId: string }>;
      assert.deepEqual(
        listed.map((item) => item.sourceId),
        [first.sourceId],
      );

      const getResponse = await fetch(
        `${apiUrl}/api/v1/works/${work.id}/sources/${first.sourceId}`,
        { headers: { Cookie: session.cookie } },
      );
      assert.equal(getResponse.status, 200);
      assert.equal(
        (await getResponse.text()).includes('api-secret-token'),
        false,
      );

      const foreignWorkId = `work-foreign-${randomUUID()}`;
      await db`
          insert into works (id, owner_id, title)
          values (${foreignWorkId}, 'other-operator', 'Foreign work')`;
      const foreign = await fetch(
        `${apiUrl}/api/v1/works/${foreignWorkId}/sources`,
        { headers: { Cookie: session.cookie } },
      );
      assert.equal(foreign.status, 404);

      const sourceRows = await db`
          select * from sources where id = ${first.sourceId}`;
      const runRows = await db`
          select * from pipeline_runs
          where work_id = ${work.id} and operation = 'remoteFetch'`;
      const credentialRows = await db`
          select * from source_url_credentials
          where source_id = ${first.sourceId}`;
      assert.equal(sourceRows.length, 1);
      assert.equal(runRows.length, 0);
      assert.equal(credentialRows.length, 0);
      assert.equal(
        JSON.stringify(sourceRows).includes('api-secret-token'),
        false,
      );

      const directUrl =
        'https://fixture.example/media/api-direct.mp4?token=api-direct-secret';
      const directKey = `direct-api-${randomUUID()}`;
      const createDirect = () =>
        fetch(`${apiUrl}/api/v1/works/${work.id}/sources`, {
          method: 'POST',
          headers: {
            ...jsonHeaders,
            'Idempotency-Key': directKey,
          },
          body: JSON.stringify({
            kind: 'directFile',
            url: directUrl,
            role: 'video',
            filename: 'api-direct.mp4',
          }),
        });
      const directResponse = await createDirect();
      assert.equal(directResponse.status, 202);
      const directText = await directResponse.text();
      assert.equal(directText.includes('api-direct-secret'), false);
      const direct = JSON.parse(directText) as {
        sourceId: string;
        status: string;
        runId: string | null;
        statusUrl: string | null;
      };
      assert.equal(direct.status, 'queued');
      assert.ok(direct.runId);
      assert.equal(direct.statusUrl, `/api/v1/runs/${direct.runId}`);
      assert.equal(directResponse.headers.get('location'), direct.statusUrl);

      const repeatedDirectResponse = await createDirect();
      assert.equal(repeatedDirectResponse.status, 202);
      const repeatedDirectText = await repeatedDirectResponse.text();
      assert.equal(repeatedDirectText.includes('api-direct-secret'), false);
      const repeatedDirect = JSON.parse(repeatedDirectText) as {
        sourceId: string;
        runId: string | null;
        statusUrl: string | null;
      };
      assert.equal(repeatedDirect.sourceId, direct.sourceId);
      assert.equal(repeatedDirect.runId, direct.runId);
      assert.equal(repeatedDirect.statusUrl, direct.statusUrl);

      const directRows = await db`
          select s.url_fingerprint, s.host, s.request_fingerprint,
                 r.request_payload, c.nonce, c.ciphertext
          from sources s
          join remote_imports i on i.source_id = s.id
          join source_url_credentials c on c.id = i.credential_id
          join pipeline_runs r on r.id = i.run_id
          where s.id = ${direct.sourceId}`;
      assert.equal(directRows.length, 1);
      assert.equal(
        JSON.stringify(directRows).includes('api-direct-secret'),
        false,
      );
      assert.equal(
        Buffer.from(directRows[0]?.ciphertext as Uint8Array)
          .toString('utf8')
          .includes('api-direct-secret'),
        false,
      );
    } finally {
      await db.end();
    }
  });

  it('stores a direct source, runs remoteFetch through MediaIntake and never persists its URL', {
    skip: !databaseUrl,
  }, async () => {
    if (!databaseUrl)
      throw new Error('TEST_DATABASE_URL required for remote import test');
    const db = postgres(databaseUrl);
    const root = await mkdtemp(join(tmpdir(), 'clipflow-api-remote-'));
    try {
      const actorId = 'operator-1';
      const workId = `work-${randomUUID()}`;
      await db`
          insert into works (id, owner_id, title)
          values (${workId}, ${actorId}, 'Remote direct source')`;
      const secretUrl =
        'https://fixture.example/media/file.mp4?token=database-secret-token';
      const codec = new AesGcmSourceCredentialCodec({
        key: Buffer.alloc(32, 11),
        keyId: 'integration',
      });
      const sources = new SqlSourceRepository(db, codec);
      const imports = new SqlRemoteImportRepository(db);
      const validator = {
        async validate(): Promise<MediaDescriptor> {
          return {
            kind: 'video',
            mediaType: 'video/mp4',
            metadata: { probeVersion: 1, durationMs: 1000 },
          };
        },
      };
      const service = new RemoteSourceService(
        { hasWork: async (id, actor) => id === workId && actor === actorId },
        sources,
        new SourceAdapterRegistry([
          new GenericHttpsDirectAdapter(),
          new UnsupportedPageAdapter(),
          new UnknownServiceAdapter(),
        ]),
        {
          normalize(value: string) {
            const parsed = new URL(value);
            return {
              url: parsed.href,
              host: parsed.hostname,
              port: 443,
              fingerprint: createHash('sha256')
                .update(parsed.href)
                .digest('hex'),
            };
          },
        },
        sources,
      );
      const idempotencyKey = `direct-${randomUUID()}`;
      const created = await service.create(workId, actorId, {
        kind: 'directFile',
        url: secretUrl,
        role: 'video',
        filename: 'fixture.mp4',
        idempotencyKey,
      });
      assert.equal(created.statusCode, 202);
      assert.equal(created.source.status, 'queued');
      assert.ok(created.source.runId);
      assert.ok(created.source.run?.stepId);
      assert.equal(JSON.stringify(created.source).includes('secret'), false);

      const repeated = await service.create(workId, actorId, {
        kind: 'directFile',
        url: secretUrl,
        role: 'video',
        filename: 'fixture.mp4',
        idempotencyKey,
      });
      assert.equal(repeated.source.sourceId, created.source.sourceId);
      assert.equal(repeated.source.runId, created.source.runId);
      const runCount = await db<{ count: number }[]>`
          select count(*)::int as count from pipeline_runs
          where work_id = ${workId} and operation = 'remoteFetch'`;
      assert.equal(runCount[0]?.count, 1);

      const job = await imports.findByStepId(
        created.source.run?.stepId as string,
      );
      assert.ok(job);
      let networkCalls = 0;
      const mediaBytes = Buffer.from('remote-fixture-media');
      const http = {
        async open(request: { url: string }): Promise<RemoteHttpResponse> {
          networkCalls += 1;
          assert.equal(request.url, secretUrl);
          return {
            statusCode: 200,
            contentType: 'video/mp4',
            contentLength: mediaBytes.length,
            contentRange: null,
            etag: '"fixture-v1"',
            lastModified: null,
            versionIdentity: encodeVersionIdentity({
              etag: '"fixture-v1"',
              lastModified: null,
            }),
            body: {
              async *[Symbol.asyncIterator]() {
                yield mediaBytes;
              },
            },
            dispose() {},
          };
        },
      };
      const remoteImporter = new RemoteFileImporter(
        (repositories) =>
          new MediaIntake(
            validator,
            new LocalAcceptedObjects(
              join(root, 'objects'),
              repositories.artifacts,
            ),
            repositories.links,
          ),
        imports,
        sources,
        codec,
        http,
        {
          normalize(value: string) {
            const parsed = new URL(value);
            return {
              url: parsed.href,
              host: parsed.hostname,
              port: 443,
              fingerprint: createHash('sha256')
                .update(parsed.href)
                .digest('hex'),
            };
          },
        },
        new ResumableObjectStager(join(root, 'staging')),
        { maxBytes: 1024, timeoutMs: 60_000, idleTimeoutMs: 10_000 },
      );
      const handler = new BackgroundRemoteImportHandler(
        imports,
        remoteImporter,
      );
      await cancelOtherClaimableRemoteSteps(db, job.stepId);
      const runner = new PipelineWorkerRunner(db, {
        workerId: 'worker-integration',
        handlers: {
          remoteFetch: (context) => handler.execute(context),
        },
        leaseDurationMs: 60_000,
        heartbeatIntervalMs: 30_000,
        pollIntervalMs: 50,
        retryPolicy: () => ({
          maxAttempts: 4,
          maxDelayMs: 30_000,
          backoff: { kind: 'fixed', delayMs: 1_000 },
        }),
      });
      const executed = await runner.runOnce();
      assert.equal(executed.processed, true);
      if (!executed.processed) throw new Error('expected a processed step');
      assert.equal(executed.stepId, job.stepId);
      assert.equal(executed.outcome, 'succeeded');
      assert.equal(networkCalls, 1);
      const firstResult = await handler.execute({
        stepId: executed.stepId,
        attemptId: executed.attemptId,
        attemptNo: 1,
        workerId: 'worker-integration',
        signal: new AbortController().signal,
      });
      const replay = await handler.execute({
        stepId: executed.stepId,
        attemptId: executed.attemptId,
        attemptNo: 1,
        workerId: 'worker-integration',
        signal: new AbortController().signal,
      });
      assert.deepEqual(replay, firstResult);
      assert.equal(networkCalls, 1);

      const accepted = await service.get(
        workId,
        created.source.sourceId,
        actorId,
      );
      assert.equal(accepted.status, 'accepted');
      assert.equal(accepted.media?.origin, 'remoteFile');
      assert.equal(accepted.media?.artifactId, firstResult.id);
      assert.equal(JSON.stringify(accepted).includes('secret'), false);

      const atomic = await db`
          select s.status as "sourceStatus", i.status as "importStatus",
                 i.artifact_id as "importArtifactId",
                 wa.id as "linkId", ps.status as "stepStatus",
                 ps.accepted_result_ref as "acceptedResultRef",
                 pa.status as "attemptStatus", c.revoked_at as "revokedAt"
          from sources s
          join remote_imports i on i.source_id = s.id
          join pipeline_steps ps on ps.id = i.step_id
          join pipeline_attempts pa on pa.id = ${executed.attemptId}
          join source_url_credentials c on c.id = i.credential_id
          left join work_artifacts wa on wa.artifact_id = i.artifact_id
          where s.id = ${created.source.sourceId}`;
      assert.equal(atomic.length, 1);
      assert.equal(atomic[0]?.sourceStatus, 'accepted');
      assert.equal(atomic[0]?.importStatus, 'accepted');
      assert.equal(atomic[0]?.importArtifactId, firstResult.id);
      assert.ok(atomic[0]?.linkId);
      assert.equal(atomic[0]?.stepStatus, 'succeeded');
      assert.deepEqual(atomic[0]?.acceptedResultRef, {
        id: firstResult.id,
        revision: 1,
      });
      assert.equal(atomic[0]?.attemptStatus, 'succeeded');
      assert.ok(atomic[0]?.revokedAt);

      const persisted = await db`
          select r.request_payload, s.url_fingerprint, s.host,
                 c.nonce, c.ciphertext, wa.origin_ref, wa.metadata
          from pipeline_runs r
          join sources s on s.id = ${created.source.sourceId}
          join source_url_credentials c on c.source_id = s.id
          join work_artifacts wa on wa.work_id = r.work_id
          where r.id = ${created.source.runId as string}`;
      assert.equal(persisted.length, 1);
      assert.equal(
        JSON.stringify(persisted).includes('database-secret-token'),
        false,
      );
      assert.equal(
        Buffer.from(persisted[0]?.ciphertext as Uint8Array)
          .toString('utf8')
          .includes('database-secret-token'),
        false,
      );
      assert.equal(persisted[0]?.origin_ref, `remote-import:${job.id}`);
    } finally {
      await db.end();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rolls back Source, RemoteImport, Artifact link and step result when finalization is interrupted', {
    skip: !databaseUrl,
  }, async () => {
    if (!databaseUrl)
      throw new Error('TEST_DATABASE_URL required for remote import test');
    const db = postgres(databaseUrl);
    const root = await mkdtemp(join(tmpdir(), 'clipflow-api-remote-atomic-'));
    try {
      const fixture = await createQueuedRemote(db, 'atomic-rollback');
      const stepId = fixture.job.stepId;
      const lease = await new PipelineAttemptLeaseService(db).claim(stepId, {
        workerId: 'worker-atomic',
        leaseDurationMs: 60_000,
      });
      assert.ok(lease);
      await fixture.imports.beginAttempt(fixture.job.id, new Date());

      const staging = join(root, 'staging');
      await mkdir(staging, { recursive: true });
      const mediaBytes = Buffer.from('rollback-media');
      const artifactId = `artifact-${randomUUID()}`;
      const tempPath = join(staging, 'rollback.part');
      await writeFile(tempPath, mediaBytes, { mode: 0o600 });
      const controller = new AbortController();

      await assert.rejects(
        () =>
          fixture.imports.finalizeAccepted({
            importId: fixture.job.id,
            sourceRevision: fixture.job.sourceRevision,
            stepId,
            attemptId: lease.attemptId,
            workerId: 'worker-atomic',
            acceptedAt: new Date(),
            signal: controller.signal,
            accept: (repositories) =>
              new MediaIntake(
                {
                  async validate(): Promise<MediaDescriptor> {
                    controller.abort();
                    return {
                      kind: 'video',
                      mediaType: 'video/mp4',
                      metadata: { probeVersion: 1, durationMs: 1000 },
                    };
                  },
                },
                new LocalAcceptedObjects(
                  join(root, 'objects'),
                  repositories.artifacts,
                ),
                repositories.links,
              ).accept({
                workId: fixture.workId,
                actorId: fixture.actorId,
                role: 'video',
                origin: 'remoteFile',
                originRef: `remote-import:${fixture.job.id}`,
                filename: fixture.job.filename,
                staged: {
                  id: artifactId,
                  status: 'staged',
                  tempPath,
                  sizeBytes: mediaBytes.length,
                  sha256: createHash('sha256').update(mediaBytes).digest('hex'),
                },
              }),
          }),
        { message: 'SOURCE_ABORTED' },
      );

      const artifacts = await db`
        select id from artifacts where id = ${artifactId}`;
      const links = await db`
        select id from work_artifacts where artifact_id = ${artifactId}`;
      const state = await db`
        select s.status as "sourceStatus", i.status as "importStatus",
               i.staging_key as "stagingKey", i.artifact_id as "artifactId",
               ps.status as "stepStatus",
               ps.accepted_result_ref as "acceptedResultRef",
               pa.status as "attemptStatus", c.revoked_at as "revokedAt"
        from sources s
        join remote_imports i on i.source_id = s.id
        join pipeline_steps ps on ps.id = i.step_id
        join pipeline_attempts pa on pa.id = ${lease.attemptId}
        join source_url_credentials c on c.id = i.credential_id
        where i.id = ${fixture.job.id}`;
      assert.equal(artifacts.length, 0);
      assert.equal(links.length, 0);
      assert.equal(state[0]?.sourceStatus, 'fetching');
      assert.equal(state[0]?.importStatus, 'fetching');
      assert.equal(state[0]?.stagingKey, null);
      assert.equal(state[0]?.artifactId, null);
      assert.equal(state[0]?.stepStatus, 'running');
      assert.equal(state[0]?.acceptedResultRef, null);
      assert.equal(state[0]?.attemptStatus, 'running');
      assert.equal(state[0]?.revokedAt, null);
    } finally {
      await db.end();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects finalization after cancellation or lease expiry without calling MediaIntake', {
    skip: !databaseUrl,
  }, async () => {
    if (!databaseUrl)
      throw new Error('TEST_DATABASE_URL required for remote import test');
    const db = postgres(databaseUrl);
    try {
      const leases = new PipelineAttemptLeaseService(db);
      const cancelledFixture = await createQueuedRemote(db, 'cancelled');
      const cancelledLease = await leases.claim(cancelledFixture.job.stepId, {
        workerId: 'worker-cancelled',
        leaseDurationMs: 60_000,
      });
      assert.ok(cancelledLease);
      await new PipelineStepStateService(db).cancel(
        cancelledFixture.job.stepId,
      );
      let cancelledAcceptCalls = 0;
      await assert.rejects(
        () =>
          cancelledFixture.imports.finalizeAccepted({
            importId: cancelledFixture.job.id,
            sourceRevision: cancelledFixture.job.sourceRevision,
            stepId: cancelledFixture.job.stepId,
            attemptId: cancelledLease.attemptId,
            workerId: 'worker-cancelled',
            acceptedAt: new Date(),
            accept: async () => {
              cancelledAcceptCalls += 1;
              throw new Error('must not accept a cancelled step');
            },
          }),
        (error: unknown) =>
          error instanceof RemoteImportAttemptInactiveError &&
          error.reason === 'cancelled',
      );
      assert.equal(cancelledAcceptCalls, 0);

      const expiredFixture = await createQueuedRemote(db, 'expired-lease');
      const claimedAt = new Date();
      const expiredLease = await leases.claim(
        expiredFixture.job.stepId,
        { workerId: 'worker-expired', leaseDurationMs: 1_000 },
        claimedAt,
      );
      assert.ok(expiredLease);
      let expiredAcceptCalls = 0;
      await assert.rejects(
        () =>
          expiredFixture.imports.finalizeAccepted({
            importId: expiredFixture.job.id,
            sourceRevision: expiredFixture.job.sourceRevision,
            stepId: expiredFixture.job.stepId,
            attemptId: expiredLease.attemptId,
            workerId: 'worker-expired',
            acceptedAt: new Date(claimedAt.getTime() + 1_001),
            accept: async () => {
              expiredAcceptCalls += 1;
              throw new Error('must not accept an expired lease');
            },
          }),
        (error: unknown) =>
          error instanceof RemoteImportAttemptInactiveError &&
          error.reason === 'stale',
      );
      assert.equal(expiredAcceptCalls, 0);
      const artifactCount = await db`
        select count(*)::int as count from artifacts
        where id in (${`artifact-${cancelledFixture.job.id}`}, ${`artifact-${expiredFixture.job.id}`})`;
      assert.equal(artifactCount[0]?.count, 0);
    } finally {
      await db.end();
    }
  });

  it('terminalizes exhausted temporary retries, removes the part file and revokes the credential', {
    skip: !databaseUrl,
  }, async () => {
    if (!databaseUrl)
      throw new Error('TEST_DATABASE_URL required for remote import test');
    const db = postgres(databaseUrl);
    const root = await mkdtemp(join(tmpdir(), 'clipflow-api-remote-retry-'));
    try {
      const fixture = await createQueuedRemote(db, 'retry-exhausted');
      const staging = join(root, 'staging');
      const mediaBytes = Buffer.from('0123456789abcdef');
      const validator = {
        async validate(): Promise<MediaDescriptor> {
          return {
            kind: 'video',
            mediaType: 'video/mp4',
            metadata: { probeVersion: 1, durationMs: 1000 },
          };
        },
      };
      const http = {
        async open(): Promise<RemoteHttpResponse> {
          return {
            statusCode: 200,
            contentType: 'video/mp4',
            contentLength: mediaBytes.length,
            contentRange: null,
            etag: '"retry-v1"',
            lastModified: null,
            versionIdentity: encodeVersionIdentity({
              etag: '"retry-v1"',
              lastModified: null,
            }),
            body: {
              async *[Symbol.asyncIterator]() {
                yield mediaBytes.subarray(0, 6);
                throw new RemoteSourceError('SOURCE_INCOMPLETE');
              },
            },
            dispose() {},
          };
        },
      };
      const remoteImporter = new RemoteFileImporter(
        (repositories) =>
          new MediaIntake(
            validator,
            new LocalAcceptedObjects(
              join(root, 'objects'),
              repositories.artifacts,
            ),
            repositories.links,
          ),
        fixture.imports,
        fixture.sources,
        fixture.codec,
        http,
        {
          normalize(value: string) {
            const parsed = new URL(value);
            return {
              url: parsed.href,
              host: parsed.hostname,
              port: 443,
              fingerprint: createHash('sha256')
                .update(parsed.href)
                .digest('hex'),
            };
          },
        },
        new ResumableObjectStager(staging),
        { maxBytes: 1024, timeoutMs: 60_000, idleTimeoutMs: 10_000 },
      );

      for (let attempt = 1; attempt <= 4; attempt += 1) {
        const job = await fixture.imports.findByStepId(fixture.job.stepId);
        assert.ok(job);
        await assert.rejects(
          () =>
            remoteImporter.run(job, {
              stepId: fixture.job.stepId,
              attemptId: `attempt-${attempt}`,
              attemptNo: attempt,
              workerId: 'worker-retry',
              maxAttempts: 4,
            }),
          { message: 'SOURCE_INCOMPLETE' },
        );
        const after = await fixture.imports.findByStepId(fixture.job.stepId);
        assert.ok(after);
        if (attempt < 4) {
          assert.equal(after.status, 'queued');
          assert.ok(after.stagingKey);
          await stat(
            new ResumableObjectStager(staging).pathFor(after.stagingKey),
          );
        } else {
          assert.equal(after.status, 'failed');
          assert.equal(after.failureCode, 'SOURCE_INCOMPLETE');
          assert.equal(after.stagingKey, null);
          assert.equal(after.artifactId, null);
        }
      }

      const persisted = await db`
        select s.status as "sourceStatus", i.status as "importStatus",
               i.staging_key as "stagingKey", c.revoked_at as "revokedAt"
        from sources s
        join remote_imports i on i.source_id = s.id
        join source_url_credentials c on c.id = i.credential_id
        where i.id = ${fixture.job.id}`;
      const artifacts = await db`
        select count(*)::int as count from artifacts a
        join work_artifacts wa on wa.artifact_id = a.id
        where wa.work_id = ${fixture.workId}`;
      assert.equal(persisted[0]?.sourceStatus, 'failed');
      assert.equal(persisted[0]?.importStatus, 'failed');
      assert.equal(persisted[0]?.stagingKey, null);
      assert.ok(persisted[0]?.revokedAt);
      assert.equal(artifacts[0]?.count, 0);
      assert.deepEqual(await readdir(staging), []);
    } finally {
      await db.end();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('uses the pipeline attempt number when terminalizing remote retry exhaustion', {
    skip: !databaseUrl,
  }, async () => {
    if (!databaseUrl)
      throw new Error('TEST_DATABASE_URL required for remote import test');
    const db = postgres(databaseUrl);
    const root = await mkdtemp(
      join(tmpdir(), 'clipflow-api-remote-pipeline-attempt-'),
    );
    try {
      const fixture = await createQueuedRemote(
        db,
        'pipeline-attempt-exhausted',
      );
      for (let attemptNo = 1; attemptNo <= 3; attemptNo += 1) {
        await db`
          insert into pipeline_attempts
            (id, step_id, attempt_no, status, failure_code)
          values
            (${`attempt-${fixture.job.stepId}-${attemptNo}`},
             ${fixture.job.stepId}, ${attemptNo}, 'failed',
             'SOURCE_INCOMPLETE')`;
      }
      const before = await fixture.imports.findByStepId(fixture.job.stepId);
      assert.equal(before?.attemptNo, 0);
      await cancelOtherClaimableRemoteSteps(db, fixture.job.stepId);

      const staging = join(root, 'staging');
      const mediaBytes = Buffer.from('0123456789abcdef');
      const http = {
        async open(): Promise<RemoteHttpResponse> {
          return {
            statusCode: 200,
            contentType: 'video/mp4',
            contentLength: mediaBytes.length,
            contentRange: null,
            etag: '"pipeline-attempt-v1"',
            lastModified: null,
            versionIdentity: encodeVersionIdentity({
              etag: '"pipeline-attempt-v1"',
              lastModified: null,
            }),
            body: {
              async *[Symbol.asyncIterator]() {
                yield mediaBytes.subarray(0, 6);
                throw new RemoteSourceError('SOURCE_INCOMPLETE');
              },
            },
            dispose() {},
          };
        },
      };
      const remoteImporter = new RemoteFileImporter(
        (repositories) =>
          new MediaIntake(
            {
              async validate(): Promise<MediaDescriptor> {
                return {
                  kind: 'video',
                  mediaType: 'video/mp4',
                  metadata: { probeVersion: 1, durationMs: 1000 },
                };
              },
            },
            new LocalAcceptedObjects(
              join(root, 'objects'),
              repositories.artifacts,
            ),
            repositories.links,
          ),
        fixture.imports,
        fixture.sources,
        fixture.codec,
        http,
        {
          normalize(value: string) {
            const parsed = new URL(value);
            return {
              url: parsed.href,
              host: parsed.hostname,
              port: 443,
              fingerprint: createHash('sha256')
                .update(parsed.href)
                .digest('hex'),
            };
          },
        },
        new ResumableObjectStager(staging),
        { maxBytes: 1024, timeoutMs: 60_000, idleTimeoutMs: 10_000 },
      );
      const handler = new BackgroundRemoteImportHandler(
        fixture.imports,
        remoteImporter,
        4,
      );
      const runner = new PipelineWorkerRunner(db, {
        workerId: 'worker-pipeline-attempt',
        handlers: {
          remoteFetch: (context) => handler.execute(context),
        },
        leaseDurationMs: 60_000,
        heartbeatIntervalMs: 30_000,
        pollIntervalMs: 50,
        retryPolicy: () => ({
          maxAttempts: 4,
          maxDelayMs: 30_000,
          backoff: { kind: 'fixed', delayMs: 1_000 },
        }),
      });

      const executed = await runner.runOnce();
      assert.equal(executed.processed, true);
      if (!executed.processed) throw new Error('expected a processed step');
      assert.equal(executed.outcome, 'failed');

      const persisted = await db<
        {
          sourceStatus: string;
          importStatus: string;
          importAttemptNo: number;
          stagingKey: string | null;
          stepStatus: string;
          attemptNo: number;
          attemptStatus: string;
          failureCode: string | null;
          revokedAt: Date | null;
        }[]
      >`
        select s.status as "sourceStatus", i.status as "importStatus",
               i.attempt_no as "importAttemptNo",
               i.staging_key as "stagingKey", ps.status as "stepStatus",
               pa.attempt_no as "attemptNo", pa.status as "attemptStatus",
               pa.failure_code as "failureCode", c.revoked_at as "revokedAt"
        from sources s
        join remote_imports i on i.source_id = s.id
        join pipeline_steps ps on ps.id = i.step_id
        join pipeline_attempts pa on pa.id = ${executed.attemptId}
        join source_url_credentials c on c.id = i.credential_id
        where i.id = ${fixture.job.id}`;
      assert.equal(persisted.length, 1);
      assert.equal(persisted[0]?.sourceStatus, 'failed');
      assert.equal(persisted[0]?.importStatus, 'failed');
      assert.equal(persisted[0]?.importAttemptNo, 1);
      assert.equal(persisted[0]?.stagingKey, null);
      assert.equal(persisted[0]?.stepStatus, 'failed');
      assert.equal(persisted[0]?.attemptNo, 4);
      assert.equal(persisted[0]?.attemptStatus, 'failed');
      assert.equal(persisted[0]?.failureCode, 'SOURCE_INCOMPLETE');
      assert.ok(persisted[0]?.revokedAt);

      const attempts = await db<{ attemptNo: number; status: string }[]>`
        select attempt_no as "attemptNo", status
        from pipeline_attempts
        where step_id = ${fixture.job.stepId}
        order by attempt_no`;
      assert.deepEqual(
        attempts.map((attempt) => [attempt.attemptNo, attempt.status]),
        [
          [1, 'failed'],
          [2, 'failed'],
          [3, 'failed'],
          [4, 'failed'],
        ],
      );
      const artifacts = await db<{ count: number }[]>`
        select count(*)::int as count
        from work_artifacts
        where work_id = ${fixture.workId}`;
      assert.equal(artifacts[0]?.count, 0);
      assert.deepEqual(await readdir(staging), []);
    } finally {
      await db.end();
      await rm(root, { recursive: true, force: true });
    }
  });
});
