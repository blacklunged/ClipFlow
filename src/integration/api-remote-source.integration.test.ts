import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import postgres, { type Sql } from 'postgres';
import { S3ObjectClient } from '../infrastructure/storage/s3-object-client.js';

const base = process.env.TEST_API_URL;
const token = process.env.TEST_OPERATOR_TOKEN;
const databaseUrl = process.env.TEST_DATABASE_URL;
const fixturePath = process.env.TEST_A06_FIXTURE;
const certificateFile = process.env.TEST_A06_CERT_FILE;
const privateKeyFile = process.env.TEST_A06_KEY_FILE;
const artifactDir = process.env.TEST_A06_ARTIFACT_DIR;
const stagingDir = process.env.TEST_A06_STAGING_DIR;
const workerEntry =
  process.env.TEST_A06_WORKER_ENTRY ??
  join(process.cwd(), 'dist/integration/a06-test-worker.js');
const sourceUrlKey = process.env.CLIPFLOW_SOURCE_URL_KEY;
const s3Endpoint = process.env.TEST_S3_ENDPOINT;
const s3AccessKey = process.env.TEST_S3_ACCESS_KEY;
const s3SecretKey = process.env.TEST_S3_SECRET_KEY;

interface Session {
  actorId: string;
  csrfToken: string;
  cookie: string;
}

interface RawResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  text: string;
  socketClosed: boolean;
}

interface AcceptedRemoteRow {
  sourceStatus: string;
  importStatus: string;
  stepStatus: string;
  stagingKey: string | null;
  importArtifactId: string | null;
  sourceArtifactId: string | null;
  stepResultArtifactId: string | null;
  credentialRevokedAt: Date | null;
  origin: string;
  originRef: string | null;
  artifactId: string;
  sha256: string;
  sizeBytes: string | number;
  durationMs: string | null;
}

interface ArtifactSnapshot {
  id: string;
  storageKey: string;
  sha256: string;
  sizeBytes: string | number;
  validationStatus: string;
}

async function login(): Promise<Session> {
  if (!base || !token) throw new Error('API integration settings required');
  const response = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  assert.equal(response.status, 201);
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const session = (await response.json()) as {
    actorId: string;
    csrfToken: string;
  };
  return { ...session, cookie };
}

function mutationHeaders(session: Session): Record<string, string> {
  return {
    Cookie: session.cookie,
    'Content-Type': 'application/json',
    'X-CSRF-Token': session.csrfToken,
  };
}

async function createWork(session: Session): Promise<string> {
  const response = await fetch(`${base}/api/v1/works`, {
    method: 'POST',
    headers: mutationHeaders(session),
    body: JSON.stringify({ title: 'A06 isolated remote intake' }),
  });
  assert.equal(response.status, 201);
  return ((await response.json()) as { id: string }).id;
}

async function uploadFixture(
  session: Session,
  workId: string,
  bytes: Buffer,
): Promise<{
  artifactId: string;
  origin: string;
  originRef: string | null;
  sha256: string;
  sizeBytes: number;
}> {
  const headers = mutationHeaders(session);
  const created = await fetch(`${base}/api/v1/works/${workId}/uploads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      filename: 'a06-upload.mp4',
      role: 'video',
      sizeBytes: bytes.length,
    }),
  });
  assert.equal(created.status, 201);
  const upload = (await created.json()) as {
    id: string;
    chunkSizeBytes: number;
    missingChunks: number[];
  };
  for (const index of upload.missingChunks) {
    const start = index * upload.chunkSizeBytes;
    const end = Math.min(bytes.length, start + upload.chunkSizeBytes);
    const chunk = bytes.subarray(start, end);
    const response = await fetch(
      `${base}/api/v1/works/${workId}/uploads/${upload.id}/chunks/${index}`,
      {
        method: 'PUT',
        headers: {
          Cookie: session.cookie,
          'Content-Type': 'application/octet-stream',
          'X-CSRF-Token': session.csrfToken,
          'X-Chunk-Sha256': createHash('sha256').update(chunk).digest('hex'),
        },
        body: chunk,
      },
    );
    assert.equal(response.status, 200);
  }
  const completed = await fetch(
    `${base}/api/v1/works/${workId}/uploads/${upload.id}/complete`,
    { method: 'POST', headers, body: '{}' },
  );
  assert.equal(completed.status, 201);
  const body = (await completed.json()) as {
    media: {
      artifact: { id: string; sha256: string; sizeBytes: number };
      link: { origin: string; originRef: string | null };
    };
  };
  assert.equal(body.media.link.origin, 'upload');
  assert.equal(body.media.artifact.sha256, sha256(bytes));
  assert.equal(body.media.artifact.sizeBytes, bytes.length);
  return {
    artifactId: body.media.artifact.id,
    origin: body.media.link.origin,
    originRef: body.media.link.originRef,
    sha256: body.media.artifact.sha256,
    sizeBytes: body.media.artifact.sizeBytes,
  };
}

async function importS3Fixture(
  session: Session,
  workId: string,
  bytes: Buffer,
): Promise<{
  artifactId: string;
  origin: string;
  originRef: string | null;
  sha256: string;
  sizeBytes: number;
}> {
  if (!s3Endpoint || !s3AccessKey || !s3SecretKey)
    throw new Error('S3 integration settings required');
  const client = new S3ObjectClient({
    endpoint: s3Endpoint,
    region: process.env.TEST_S3_REGION ?? 'us-east-1',
    accessKeyId: s3AccessKey,
    secretAccessKey: s3SecretKey,
    forcePathStyle: true,
    timeoutMs: 15_000,
  });
  const bucket = `clipflow-a06-${randomUUID().replaceAll('-', '')}`;
  await client.createBucket(bucket);
  await client.enableVersioning(bucket);
  const stored = await client.putObject(
    { bucket, key: 'a06/fixture.mp4' },
    bytes,
    'video/mp4',
  );
  const response = await fetch(`${base}/api/v1/works/${workId}/imports/s3`, {
    method: 'POST',
    headers: mutationHeaders(session),
    body: JSON.stringify({
      bucket,
      key: 'a06/fixture.mp4',
      versionId: stored.versionId,
      expectedEtag: stored.etag,
      expectedSha256: sha256(bytes),
      role: 'video',
      filename: 'a06-s3.mp4',
    }),
  });
  assert.equal(response.status, 201);
  const body = (await response.json()) as {
    artifact: { id: string; sha256: string; sizeBytes: number };
    link: { origin: string; originRef: string | null };
  };
  assert.equal(body.link.origin, 's3');
  assert.equal(body.artifact.sha256, sha256(bytes));
  assert.equal(body.artifact.sizeBytes, bytes.length);
  return {
    artifactId: body.artifact.id,
    origin: body.link.origin,
    originRef: body.link.originRef,
    sha256: body.artifact.sha256,
    sizeBytes: body.artifact.sizeBytes,
  };
}

function postAndCloseSocket(
  url: string,
  headers: Record<string, string>,
  payload: unknown,
): Promise<RawResponse> {
  const target = new URL(url);
  const body = Buffer.from(JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    let socketClosed = false;
    const request = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        agent: false,
        headers: {
          ...headers,
          'Content-Length': String(body.length),
          Connection: 'close',
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const socket = response.socket;
          socket?.destroy();
          resolve({
            statusCode: response.statusCode ?? 0,
            headers: response.headers,
            text: Buffer.concat(chunks).toString('utf8'),
            socketClosed: socket === null || socket.destroyed || socketClosed,
          });
        });
      },
    );
    request.on('socket', (socket) => {
      socket.once('close', () => {
        socketClosed = true;
      });
    });
    request.setTimeout(10_000, () => {
      request.destroy(new Error('source API request timed out'));
    });
    request.on('error', reject);
    request.end(body);
  });
}

function normalizedDurationMs(value: unknown): number {
  assert.ok(
    typeof value === 'string' || typeof value === 'number',
    'durationMs must be present',
  );
  const parsed = Number(value);
  assert.ok(Number.isFinite(parsed) && parsed >= 0);
  return Math.round(parsed);
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function startWorker(
  remotePort: number,
  fixtureHost: string,
  fixtureBytes: number,
): Promise<ChildProcess> {
  if (!databaseUrl || !artifactDir || !stagingDir || !sourceUrlKey)
    throw new Error('A06 test worker settings required');
  const child = spawn(process.execPath, [workerEntry], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      CLIPFLOW_ARTIFACT_DIR: artifactDir,
      CLIPFLOW_STAGING_DIR: stagingDir,
      CLIPFLOW_SOURCE_URL_KEY: sourceUrlKey,
      CLIPFLOW_REMOTE_MAX_BYTES: String(Math.max(fixtureBytes * 2, 1_048_576)),
      CLIPFLOW_REMOTE_TIMEOUT_MS: '30000',
      CLIPFLOW_REMOTE_IDLE_TIMEOUT_MS: '10000',
      CLIPFLOW_WORKER_LEASE_MS: '5000',
      CLIPFLOW_WORKER_HEARTBEAT_MS: '1000',
      CLIPFLOW_WORKER_POLL_MS: '50',
      CLIPFLOW_WORKER_ID: `a06-verification-${randomUUID().slice(0, 8)}`,
      TEST_A06_REMOTE_HOST: fixtureHost,
      TEST_A06_REMOTE_PORT: String(remotePort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`A06 test worker did not start: ${stderr || stdout}`));
    }, 10_000);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      reject(
        new Error(
          `A06 test worker exited early (${code ?? signal}): ${stderr || stdout}`,
        ),
      );
    };
    const poll = setInterval(() => {
      if (stdout.includes('started')) {
        clearTimeout(timer);
        clearInterval(poll);
        child.off('exit', onExit);
        resolve();
      }
    }, 20);
    child.once('exit', onExit);
    child.once('error', (error) => {
      clearTimeout(timer);
      clearInterval(poll);
      reject(error);
    });
  });
  return child;
}

async function stopWorker(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 5_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function waitForRemoteAcceptance(
  db: Sql,
  sourceId: string,
): Promise<AcceptedRemoteRow> {
  const deadline = Date.now() + 30_000;
  let last: Partial<AcceptedRemoteRow> | undefined;
  while (Date.now() < deadline) {
    const rows = await db<AcceptedRemoteRow[]>`
      select s.status as "sourceStatus", i.status as "importStatus",
             ps.status as "stepStatus", i.staging_key as "stagingKey",
             i.artifact_id as "importArtifactId",
             s.artifact_id as "sourceArtifactId",
             ps.accepted_result_ref->>'id' as "stepResultArtifactId",
             c.revoked_at as "credentialRevokedAt",
             wa.origin, wa.origin_ref as "originRef",
             a.id as "artifactId", a.sha256,
             a.size_bytes as "sizeBytes",
             wa.metadata->'probe'->>'durationMs' as "durationMs"
      from sources s
      join remote_imports i on i.source_id = s.id
      join pipeline_steps ps on ps.id = i.step_id
      join source_url_credentials c on c.id = i.credential_id
      join work_artifacts wa
        on wa.work_id = i.work_id
       and wa.origin = 'remoteFile'
       and wa.origin_ref = 'remote-import:' || i.id
      join artifacts a on a.id = wa.artifact_id
      where s.id = ${sourceId}
      order by i.created_at desc, i.id desc
      limit 1`;
    const row = rows[0];
    if (!row) {
      last = { sourceStatus: 'missing' };
    } else {
      last = row;
      if (
        row.sourceStatus === 'accepted' &&
        row.importStatus === 'accepted' &&
        row.stepStatus === 'succeeded'
      )
        return row;
      if (row.sourceStatus === 'failed' || row.sourceStatus === 'expired')
        throw new Error(
          `remote source ended as ${row.sourceStatus} with ${row.origin}`,
        );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `remote source did not become accepted: ${JSON.stringify(last)}`,
  );
}

async function artifactSnapshot(
  db: Sql,
  artifactId: string,
): Promise<ArtifactSnapshot> {
  const rows = await db<ArtifactSnapshot[]>`
    select id, storage_key as "storageKey", sha256,
           size_bytes as "sizeBytes", validation_status as "validationStatus"
    from artifacts
    where id = ${artifactId}`;
  const row = rows[0];
  if (!row) throw new Error(`artifact ${artifactId} is missing`);
  return row;
}

async function closeServer(server: Server | undefined): Promise<void> {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test('A06 source survives client close and matches upload and S3 through one fixture', {
  skip:
    !base ||
    !token ||
    !databaseUrl ||
    !fixturePath ||
    !certificateFile ||
    !privateKeyFile ||
    !artifactDir ||
    !stagingDir ||
    !sourceUrlKey ||
    !s3Endpoint ||
    !s3AccessKey ||
    !s3SecretKey,
}, async () => {
  if (
    !base ||
    !token ||
    !databaseUrl ||
    !fixturePath ||
    !certificateFile ||
    !privateKeyFile ||
    !artifactDir ||
    !stagingDir ||
    !sourceUrlKey ||
    !s3Endpoint ||
    !s3AccessKey ||
    !s3SecretKey
  )
    throw new Error('A06 integration settings required');

  const db = postgres(databaseUrl);
  const fixtureBytes = await readFile(fixturePath);
  const expectedSha256 = sha256(fixtureBytes);
  const tempRoot = await mkdtemp(join(tmpdir(), 'clipflow-a06-decode-'));
  const fixtureToken = `a06-secret-${randomUUID()}`;
  const fixtureHost = 'fixture.test';
  const sourceIdempotencyKey = `a06-source-${randomUUID()}`;
  let server: Server | undefined;
  let worker: ChildProcess | undefined;
  try {
    const initialSession = await login();
    const workId = await createWork(initialSession);
    const upload = await uploadFixture(initialSession, workId, fixtureBytes);
    const uploadSnapshot = await artifactSnapshot(db, upload.artifactId);
    const s3Import = await importS3Fixture(
      initialSession,
      workId,
      fixtureBytes,
    );
    const s3Snapshot = await artifactSnapshot(db, s3Import.artifactId);

    server = createServer(
      {
        key: await readFile(privateKeyFile),
        cert: await readFile(certificateFile),
      },
      (request, response) => {
        const parsed = new URL(request.url ?? '/', `https://${fixtureHost}`);
        if (
          parsed.pathname !== '/a06.mp4' ||
          parsed.searchParams.get('token') !== fixtureToken
        ) {
          response.writeHead(403, {
            'Content-Type': 'text/html; charset=utf-8',
          });
          response.end('<html>expired fixture link</html>');
          return;
        }
        response.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': String(fixtureBytes.length),
          ETag: '"a06-fixture-v1"',
        });
        response.end(fixtureBytes);
      },
    );
    await new Promise<void>((resolve) =>
      server?.listen(0, '127.0.0.1', resolve),
    );
    const remotePort = (server.address() as AddressInfo).port;
    const remoteUrl = `https://${fixtureHost}/a06.mp4?token=${encodeURIComponent(
      fixtureToken,
    )}`;
    const sourcePayload = {
      kind: 'directFile',
      url: remoteUrl,
      role: 'video',
      filename: 'a06-remote.mp4',
      idempotencyKey: sourceIdempotencyKey,
    };
    const rawResponse = await postAndCloseSocket(
      `${base}/api/v1/works/${workId}/sources`,
      {
        ...mutationHeaders(initialSession),
        'Idempotency-Key': sourceIdempotencyKey,
      },
      sourcePayload,
    );
    assert.equal(rawResponse.statusCode, 202);
    assert.equal(rawResponse.socketClosed, true);
    assert.equal(rawResponse.text.includes(fixtureToken), false);
    const created = JSON.parse(rawResponse.text) as {
      sourceId: string;
      runId: string;
      status: string;
      statusUrl: string;
    };
    assert.equal(created.status, 'queued');
    assert.equal(created.statusUrl, `/api/v1/runs/${created.runId}`);

    worker = await startWorker(remotePort, fixtureHost, fixtureBytes.length);
    const accepted = await waitForRemoteAcceptance(db, created.sourceId);
    await stopWorker(worker);
    worker = undefined;

    assert.equal(accepted.sourceStatus, 'accepted');
    assert.equal(accepted.importStatus, 'accepted');
    assert.equal(accepted.stepStatus, 'succeeded');
    assert.equal(accepted.stagingKey, null);
    assert.equal(accepted.origin, 'remoteFile');
    assert.equal(accepted.originRef?.startsWith('remote-import:'), true);
    assert.equal(accepted.importArtifactId, accepted.artifactId);
    assert.equal(accepted.sourceArtifactId, accepted.artifactId);
    assert.equal(accepted.stepResultArtifactId, accepted.artifactId);
    assert.ok(accepted.credentialRevokedAt instanceof Date);
    assert.equal(accepted.sha256, expectedSha256);
    assert.equal(Number(accepted.sizeBytes), fixtureBytes.length);
    const stagingParts = (await readdir(stagingDir)).filter((name) =>
      name.endsWith('.part'),
    );
    assert.deepEqual(stagingParts, []);
    const remoteSnapshot = await artifactSnapshot(db, accepted.artifactId);

    const repeated = await fetch(`${base}/api/v1/works/${workId}/sources`, {
      method: 'POST',
      headers: {
        ...mutationHeaders(initialSession),
        'Idempotency-Key': sourceIdempotencyKey,
      },
      body: JSON.stringify(sourcePayload),
    });
    assert.equal(repeated.status, 202);
    const repeatedView = (await repeated.json()) as {
      sourceId: string;
      runId: string;
      statusUrl: string;
    };
    assert.equal(repeatedView.sourceId, created.sourceId);
    assert.equal(repeatedView.runId, created.runId);
    assert.equal(repeatedView.statusUrl, created.statusUrl);

    const counts = await db<
      {
        runs: number;
        imports: number;
        uploadLinks: number;
        s3Links: number;
        remoteLinks: number;
      }[]
    >`
      select
        (select count(*)::int from pipeline_runs
          where work_id = ${workId} and operation = 'remoteFetch') as runs,
        (select count(*)::int from remote_imports
          where work_id = ${workId}) as imports,
        (select count(*)::int from work_artifacts
          where work_id = ${workId} and origin = 'upload') as "uploadLinks",
        (select count(*)::int from work_artifacts
          where work_id = ${workId} and origin = 's3') as "s3Links",
        (select count(*)::int from work_artifacts
          where work_id = ${workId} and origin = 'remoteFile') as "remoteLinks"`;
    assert.deepEqual(counts[0], {
      runs: 1,
      imports: 1,
      uploadLinks: 1,
      s3Links: 1,
      remoteLinks: 1,
    });

    const links = await db<
      {
        origin: string;
        originRef: string | null;
        artifactId: string;
        sha256: string;
        sizeBytes: string | number;
        durationMs: string;
        storageKey: string;
        validationStatus: string;
      }[]
    >`
      select wa.origin, wa.origin_ref as "originRef",
             a.id as "artifactId", a.sha256, a.size_bytes as "sizeBytes",
             wa.metadata->'probe'->>'durationMs' as "durationMs",
             a.storage_key as "storageKey",
             a.validation_status as "validationStatus"
      from work_artifacts wa
      join artifacts a on a.id = wa.artifact_id
      where wa.work_id = ${workId} and wa.role = 'video'
      order by wa.created_at, wa.id`;
    assert.equal(links.length, 3);
    assert.deepEqual(links.map((link) => link.origin).sort(), [
      'remoteFile',
      's3',
      'upload',
    ]);
    const durations = links.map((link) =>
      normalizedDurationMs(link.durationMs),
    );
    assert.equal(new Set(durations).size, 1);
    for (const link of links) {
      assert.equal(link.sha256, expectedSha256);
      assert.equal(Number(link.sizeBytes), fixtureBytes.length);
      assert.equal(link.validationStatus, 'accepted');
      assert.ok(link.originRef);
    }
    assert.equal(new Set(links.map((link) => link.originRef)).size, 3);

    assert.deepEqual(
      await artifactSnapshot(db, upload.artifactId),
      uploadSnapshot,
    );
    assert.deepEqual(
      await artifactSnapshot(db, s3Import.artifactId),
      s3Snapshot,
    );
    assert.deepEqual(
      await artifactSnapshot(db, accepted.artifactId),
      remoteSnapshot,
    );

    const reopened = await login();
    const sourceResponse = await fetch(
      `${base}/api/v1/works/${workId}/sources/${created.sourceId}`,
      { headers: { Cookie: reopened.cookie } },
    );
    assert.equal(sourceResponse.status, 200);
    const sourceText = await sourceResponse.text();
    assert.equal(sourceText.includes(fixtureToken), false);
    const sourceView = JSON.parse(sourceText) as {
      status: string;
      media: {
        artifactId: string;
        sha256: string;
        sizeBytes: number;
        durationMs: number;
        origin: string;
      };
    };
    assert.equal(sourceView.status, 'accepted');
    assert.equal(sourceView.media.artifactId, accepted.artifactId);
    assert.equal(sourceView.media.sha256, expectedSha256);
    assert.equal(sourceView.media.sizeBytes, fixtureBytes.length);
    assert.equal(sourceView.media.origin, 'remoteFile');
    assert.equal(
      normalizedDurationMs(sourceView.media.durationMs),
      durations[0],
    );

    const artifactResponse = await fetch(
      `${base}/api/v1/artifacts/${accepted.artifactId}`,
      { headers: { Cookie: reopened.cookie } },
    );
    assert.equal(artifactResponse.status, 200);
    const artifactView = (await artifactResponse.json()) as {
      sha256: string;
      sizeBytes: number;
      link: { origin: string } | null;
    };
    assert.equal(artifactView.sha256, expectedSha256);
    assert.equal(artifactView.sizeBytes, fixtureBytes.length);

    const contentResponse = await fetch(
      `${base}/api/v1/artifacts/${accepted.artifactId}/content`,
      { headers: { Cookie: reopened.cookie } },
    );
    assert.equal(contentResponse.status, 200);
    const contentBytes = Buffer.from(await contentResponse.arrayBuffer());
    assert.deepEqual(contentBytes, fixtureBytes);
    const decodePath = join(tempRoot, 'decoded.mp4');
    await writeFile(decodePath, contentBytes);
    execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        decodePath,
        '-f',
        'null',
        '-',
      ],
      { stdio: 'pipe' },
    );
  } finally {
    await stopWorker(worker);
    await closeServer(server);
    await db.end();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
