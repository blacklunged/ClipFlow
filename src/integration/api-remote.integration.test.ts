import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import postgres from 'postgres';
import {
  encodeVersionIdentity,
  RemoteSourceService,
  SourceAdapterRegistry,
  type RemoteHttpResponse,
} from '../modules/sources/remote-source.js';
import { GenericHttpsDirectAdapter } from '../modules/sources/adapters/generic-https-direct.js';
import {
  UnknownServiceAdapter,
  UnsupportedPageAdapter,
} from '../modules/sources/adapters/unsupported-page.js';
import {
  MediaIntake,
  type MediaDescriptor,
} from '../modules/sources/media-intake.js';
import { LocalAcceptedObjects } from '../modules/sources/accepted-object.js';
import { RemoteFileImporter } from '../modules/sources/remote-file-import.js';
import { ResumableObjectStager } from '../modules/sources/resumable-object-stager.js';
import { BackgroundRemoteImportHandler } from '../modules/pipeline/background-remote-import.js';
import {
  AesGcmSourceCredentialCodec,
  SqlSourceRepository,
} from '../infrastructure/storage/sql-source-repository.js';
import { SqlRemoteImportRepository } from '../infrastructure/storage/sql-remote-import-repository.js';
import { SqlArtifactRegistry } from '../infrastructure/storage/sql-artifact-registry.js';
import { SqlWorkArtifactRepository } from '../infrastructure/storage/sql-work-artifact-repository.js';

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
      const artifacts = new SqlArtifactRegistry(db, 'video', 'video/mp4');
      const links = new SqlWorkArtifactRepository(db);
      const objects = new LocalAcceptedObjects(
        join(root, 'objects'),
        artifacts,
      );
      const intake = new MediaIntake(
        {
          async validate(): Promise<MediaDescriptor> {
            return {
              kind: 'video',
              mediaType: 'video/mp4',
              metadata: { probeVersion: 1, durationMs: 1000 },
            };
          },
        },
        objects,
        links,
      );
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
        intake,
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
      const context = {
        stepId: job.stepId,
        attemptId: 'attempt-integration',
        workerId: 'worker-integration',
        signal: new AbortController().signal,
      };
      const firstResult = await handler.execute(context);
      assert.equal(networkCalls, 1);
      const replay = await handler.execute(context);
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
});
