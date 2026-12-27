import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import postgres, { type Sql } from 'postgres';
import { FfprobeMediaProbe } from '../infrastructure/media/ffprobe-media-probe.js';
import { SqlWorkArtifactRepository } from '../infrastructure/storage/sql-work-artifact-repository.js';
import {
  type ClipReview,
  type ClipVersion,
  ClipLibrary,
  type RegisterAcceptedClipVersionInput,
  LibraryError,
} from '../modules/clips/library/library.js';
import type { Mp4QualityChecker } from '../modules/clips/quality/mp4-quality.js';

const base = `${process.env.TEST_API_URL}/api/v1`;
const fixture = process.env.TEST_VERTICAL_FIXTURE;
const horizontal = process.env.TEST_MEDIA_FIXTURE;
const correction = process.env.TEST_BANNER_BASE_FIXTURE;

const unusedChecker: Pick<Mp4QualityChecker, 'inspect'> = {
  async inspect() {
    throw new Error('Unexpected media inspection during registration test');
  },
};

const noMediaRun = async <T>(
  task: () => Promise<T>,
  _request: { path: string; signal?: AbortSignal },
): Promise<T> => task();

async function withLibraryDatabase<T>(
  run: (
    db: Sql,
    links: SqlWorkArtifactRepository,
    library: ClipLibrary,
  ) => Promise<T>,
  checker: Pick<Mp4QualityChecker, 'inspect'> = unusedChecker,
): Promise<T> {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  assert.ok(databaseUrl);
  const db = postgres(databaseUrl, { max: 1 });
  const links = new SqlWorkArtifactRepository(db);
  const library = new ClipLibrary(db, links, checker, noMediaRun);
  try {
    return await run(db, links, library);
  } finally {
    await db.end();
  }
}

function isRegistrationConflict(error: unknown): boolean {
  return (
    error instanceof LibraryError && error.code === 'REGISTRATION_CONFLICT'
  );
}

interface LoginResult {
  actorId: string;
  cookie: string;
  csrfToken: string;
  headers: Record<string, string>;
}

async function loginAt(apiBase: string, token: string): Promise<LoginResult> {
  const login = await fetch(`${apiBase}/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  assert.equal(login.status, 201);
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const { csrfToken, actorId } = (await login.json()) as {
    csrfToken: string;
    actorId: string;
  };
  return {
    actorId,
    cookie,
    csrfToken,
    headers: {
      Cookie: cookie,
      'X-CSRF-Token': csrfToken,
      'Content-Type': 'application/json',
    },
  };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close((error) => {
        if (error) reject(error);
        else if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('Failed to reserve API port'));
      });
    });
  });
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    }, timeoutMs);
    child.once('exit', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(true);
      }
    });
  });
}

async function stopApi(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  if (await waitForExit(child, 3000)) return;
  child.kill('SIGKILL');
  await waitForExit(child, 3000);
}

async function withTemporaryApi(
  actorId: string,
  token: string,
  run: (apiBase: string) => Promise<void>,
): Promise<void> {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  assert.ok(databaseUrl);
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-library-api-'));
  const port = await freePort();
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    CLIPFLOW_OPERATOR_ID: actorId,
    CLIPFLOW_OPERATOR_TOKEN: token,
    CLIPFLOW_ARTIFACT_DIR: join(directory, 'artifacts'),
    CLIPFLOW_STAGING_DIR: join(directory, 'staging'),
    CLIPFLOW_UPLOAD_DIR: join(directory, 'uploads'),
    CLIPFLOW_JOB_DIR: join(directory, 'jobs'),
    CLIPFLOW_MODEL_CACHE_DIR: join(directory, 'models'),
    CLIPFLOW_PREVIEW_DIR: join(directory, 'previews'),
    CLIPFLOW_ASR_PYTHON: join(directory, 'unavailable-asr'),
    CLIPFLOW_CLIPYYY_BIN: join(directory, 'unavailable-clipyyy'),
    CLIPFLOW_SOURCE_URL_KEY: '5a'.repeat(32),
    CLIPFLOW_SOURCE_URL_KEY_ID: 'integration-v1',
    PORT: String(port),
  };
  delete childEnv.OPENROUTER_API_KEY;
  const logs: Buffer[] = [];
  const child = spawn(process.execPath, ['dist/main.js'], {
    cwd: process.cwd(),
    env: childEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr?.on('data', (chunk) => logs.push(Buffer.from(chunk)));
  try {
    let healthy = false;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (child.exitCode !== null) break;
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`);
        if (response.ok) {
          healthy = true;
          break;
        }
      } catch {
        // The replacement API is still starting.
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!healthy)
      throw new Error(
        `Replacement API did not start: ${Buffer.concat(logs).toString('utf8').slice(-2000)}`,
      );
    await run(`http://127.0.0.1:${port}/api/v1`);
  } finally {
    await stopApi(child);
    await rm(directory, { recursive: true, force: true });
  }
}

test('clip versions preserve review decisions, search and restart recovery', async () => {
  assert.ok(
    fixture &&
      horizontal &&
      correction &&
      process.env.TEST_DATABASE_URL &&
      process.env.TEST_OPERATOR_TOKEN,
  );
  const operatorToken = process.env.TEST_OPERATOR_TOKEN;
  assert.ok(operatorToken);
  const primary = await loginAt(base, operatorToken);
  const { headers, cookie, actorId, csrfToken } = primary;
  const create = async () => {
    const res = await fetch(`${base}/works`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Библиотека' }),
    });
    assert.equal(res.status, 201);
    return `${base}/works/${((await res.json()) as { id: string }).id}`;
  };
  const work = await create();
  const workPath = work.slice(base.length);
  const workId = work.slice(work.lastIndexOf('/') + 1);
  assert.ok(workId);
  const post = async <T>(
    path: string,
    input: unknown,
    expected = 201,
    extra: Record<string, string> = {},
  ): Promise<T> => {
    const res = await fetch(work + path, {
      method: 'POST',
      headers: { ...headers, ...extra },
      body: JSON.stringify(input),
    });
    const body = await res.text();
    assert.equal(res.status, expected, `${path} ${body.slice(0, 400)}`);
    return JSON.parse(body);
  };
  const upload = async (path: string, filename: string) => {
    const bytes = await readFile(path);
    const session = await post<{
      id: string;
      chunkSizeBytes: number;
      missingChunks: number[];
    }>('/uploads', {
      role: 'video',
      filename,
      sizeBytes: bytes.length,
    });
    for (const i of session.missingChunks) {
      const offset = i * session.chunkSizeBytes;
      const res = await fetch(`${work}/uploads/${session.id}/chunks/${i}`, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/octet-stream' },
        body: bytes.subarray(offset, offset + session.chunkSizeBytes),
      });
      assert.equal(res.status, 200);
    }
    const result = await post<{
      media: {
        link: { id: string };
        artifact: { id: string; sha256: string; sizeBytes: number };
      };
    }>(`/uploads/${session.id}/complete`, {});
    return result.media;
  };
  const getList = async (query?: string, expected = 200) => {
    const suffix =
      query === undefined ? '' : `?query=${encodeURIComponent(query)}`;
    const response = await fetch(`${work}/clip-versions${suffix}`, { headers });
    const body = await response.text();
    assert.equal(response.status, expected, body.slice(0, 400));
    return JSON.parse(body) as ClipVersion[];
  };
  const getHistory = async (versionId: string, expected = 200) => {
    const response = await fetch(`${work}/clip-versions/${versionId}/history`, {
      headers,
    });
    const body = await response.text();
    assert.equal(response.status, expected, body.slice(0, 400));
    return JSON.parse(body) as ClipVersion[];
  };

  const media = await upload(fixture, 'первый-рендер.mp4');
  const path = '/imports/external-clip';
  const firstInput = {
    linkId: media.link.id,
    author: 'Первый автор',
    source: 'Alpha source',
  };
  await post(path, { ...firstInput, actorId: 'fake' }, 400);
  const first = await post<ClipVersion>(path, firstInput);
  assert.equal(first.actorId, actorId);
  assert.equal(first.artifactId, media.artifact.id);
  assert.equal(first.sha256, media.artifact.sha256);
  assert.deepEqual(first.provenance, {
    kind: 'external',
    author: firstInput.author,
    source: firstInput.source,
    changes: null,
  });
  assert.equal(first.quality.passed, true);
  assert.equal(first.quality.observed.videoCodec, 'h264');
  assert.equal(first.quality.observed.hasAudio, true);
  assert.equal(first.review, null);
  assert.equal(first.snapshotVersion, 1);
  assert.match(first.inputFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(first.producerStepId, null);
  assert.deepEqual(first.snapshot, {
    version: {
      id: first.id,
      workId: first.workId,
      clipId: first.clipId,
      revision: first.revision,
      linkId: first.linkId,
      artifactId: first.artifactId,
      sha256: first.sha256,
      sizeBytes: first.sizeBytes,
      filename: first.filename,
      profile: null,
      actorId: first.actorId,
      reportId: first.reportId,
      quality: first.quality,
      createdAt: first.createdAt,
    },
    provenance: first.provenance,
    render: {},
    inputs: [],
    captions: null,
  });
  assert.equal((await post<ClipVersion>(path, firstInput)).id, first.id);
  await post(path, { ...firstInput, author: 'Подмена' }, 409);

  const secondMedia = await upload(fixture, 'второй-рендер.mp4');
  const second = await post<ClipVersion>(path, {
    linkId: secondMedia.link.id,
    author: 'Третий автор',
    source: 'Gamma source',
  });
  const failed = await post<ClipVersion>(path, {
    ...firstInput,
    linkId: (await upload(horizontal, 'провал-горизонтальный.mp4')).link.id,
    author: 'Второй автор',
    source: 'Beta source',
  });
  assert.equal(failed.quality.passed, false);
  assert.ok(failed.quality.findings.some((f) => f.severity === 'error'));

  const versionPath = `/clip-versions/${first.id}`;
  const get = await fetch(work + versionPath, { headers });
  assert.equal(get.status, 200);
  assert.deepEqual(await get.json(), first);
  assert.equal(
    (await fetch((await create()) + versionPath, { headers })).status,
    404,
  );
  assert.equal((await fetch(work + versionPath)).status, 401);
  assert.equal(
    (await fetch(`${work}/clip-versions/${first.id}/history`)).status,
    401,
  );

  const preview = async (version: ClipVersion, query = '', status = 200) => {
    const res = await fetch(
      `${work}/clip-versions/${version.id}/preview${query}`,
      { method: 'POST', headers, body: '{}' },
    );
    assert.equal(res.status, status);
    if (status === 200) {
      assert.equal(res.headers.get('x-clip-version'), version.id);
      assert.equal(res.headers.get('x-clip-sha256'), version.sha256);
    }
    return res;
  };
  const streams = async (res: Response) => {
    const input = Buffer.from(await res.arrayBuffer());
    return JSON.parse(
      execFileSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-show_entries',
          'stream=codec_name,width,height',
          '-of',
          'json',
          'pipe:0',
        ],
        { input, encoding: 'utf8' },
      ),
    ).streams;
  };

  const movie = await preview(first);
  const previewId = movie.headers.get('x-review-preview');
  assert.ok(previewId);
  const movieStreams = await streams(movie);
  assert.equal(movieStreams[0].codec_name, 'h264');
  assert.ok(movieStreams[0].height < 640);
  assert.equal(movieStreams[1].codec_name, 'aac');
  const frame = await preview(first, '?positionMs=200');
  assert.equal(frame.headers.get('x-frame-time-ms'), '200');
  assert.deepEqual(await streams(frame), [
    { codec_name: 'mjpeg', width: 360, height: 640 },
  ]);
  await preview(first, '?positionMs=2000', 422);
  await preview(failed, '', 422);
  const otherMovie = await preview(second);
  const otherPreviewId = otherMovie.headers.get('x-review-preview');
  assert.ok(otherPreviewId);
  await otherMovie.arrayBuffer();

  const reviewPath = `${versionPath}/reviews`;
  const validApproval = {
    decision: 'approved',
    previewId,
  };
  const missingCsrf = await fetch(work + reviewPath, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(validApproval),
  });
  assert.equal(missingCsrf.status, 403);
  const missingSession = await fetch(work + reviewPath, {
    method: 'POST',
    headers: {
      'X-CSRF-Token': csrfToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(validApproval),
  });
  assert.equal(missingSession.status, 401);
  await post(reviewPath, { ...validApproval, previewId: otherPreviewId }, 404);

  const review = await post<ClipReview>(reviewPath, validApproval);
  assert.equal(review.versionId, first.id);
  assert.equal(review.artifactId, first.artifactId);
  assert.equal(review.revision, first.revision);
  assert.equal(review.sha256, first.sha256);
  assert.equal(review.actorId, actorId);
  assert.equal(review.decision, 'approved');
  assert.equal(review.reason, null);
  assert.equal(review.previewId, previewId);
  assert.ok(Number.isFinite(Date.parse(String(review.decidedAt))));
  assert.deepEqual(review.snapshot, {
    version: {
      id: first.id,
      workId: first.workId,
      clipId: first.clipId,
      revision: first.revision,
      linkId: first.linkId,
      artifactId: first.artifactId,
      sha256: first.sha256,
      sizeBytes: first.sizeBytes,
      filename: first.filename,
      profile: null,
      actorId: first.actorId,
      reportId: first.reportId,
      quality: first.quality,
      createdAt: first.createdAt,
    },
    provenance: first.provenance,
    render: {},
    inputs: [],
    captions: null,
  });
  assert.equal(JSON.stringify(review).includes('storageKey'), false);
  assert.equal(JSON.stringify(review).includes('/private'), false);
  await post(reviewPath, { decision: 'rejected', reason: 'Повтор' }, 409);

  const reviewedGet = await fetch(work + versionPath, { headers });
  assert.equal(reviewedGet.status, 200);
  assert.deepEqual(await reviewedGet.json(), { ...first, review });

  await post(
    `/clip-versions/${failed.id}/reviews`,
    { decision: 'approved' },
    422,
  );
  await post(
    `/clip-versions/${failed.id}/reviews`,
    { decision: 'rejected' },
    400,
  );
  const rejectionReason = '  Слишком мелкий кадр — вернуть в монтаж  ';
  const rejected = await post<ClipReview>(
    `/clip-versions/${failed.id}/reviews`,
    { decision: 'rejected', reason: rejectionReason },
  );
  assert.equal(rejected.decision, 'rejected');
  assert.equal(rejected.reason, rejectionReason);
  await post(
    `/clip-versions/${failed.id}/reviews`,
    { decision: 'rejected', reason: 'another reason' },
    409,
  );

  const all = await getList();
  assert.equal(all.length, 3);
  for (let index = 1; index < all.length; index += 1) {
    const previous = all[index - 1];
    const current = all[index];
    assert.ok(
      previous.createdAt > current.createdAt ||
        (previous.createdAt === current.createdAt && previous.id > current.id),
    );
  }
  assert.equal(all[0].id, failed.id);
  assert.equal(all[1].id, second.id);
  assert.equal(
    all.find((item) => item.id === failed.id)?.review?.reason,
    rejectionReason,
  );
  assert.deepEqual(
    (await getList('ПЕРВЫЙ-РЕНДЕР')).map((item) => item.id),
    [first.id],
  );
  assert.deepEqual(
    (await getList('второй автор')).map((item) => item.id),
    [failed.id],
  );
  assert.deepEqual(
    (await getList('gamma')).map((item) => item.id),
    [second.id],
  );
  assert.equal((await getList('1')).length, 3);
  assert.deepEqual(await getList('%'), []);
  assert.deepEqual(await getList("' OR 1=1 --"), []);
  assert.equal(JSON.stringify(all).includes('storageKey'), false);

  const changedMedia = await upload(correction, 'измененный-рендер.mp4');
  const secondLinkId = randomUUID();
  const secondProducerStepId = `step-${randomUUID()}`;
  const captions = {
    transcriptId: 'transcript-a13-history',
    revision: 2,
  };
  const registrationInput: RegisterAcceptedClipVersionInput = {
    workId,
    actorId,
    linkId: secondLinkId,
    artifactId: changedMedia.artifact.id,
    sha256: changedMedia.artifact.sha256,
    sizeBytes: changedMedia.artifact.sizeBytes,
    clipId: first.clipId,
    producerStepId: secondProducerStepId,
    provenance: { kind: 'render' },
    quality: first.quality,
    snapshot: {
      profile: 'vertical-1080-v1',
      render: {
        sourceArtifactId: media.artifact.id,
        sourceSha256: media.artifact.sha256,
        startMs: 0,
        endMs: 1000,
        profile: 'vertical-1080-v1',
        captions,
        banner: {
          material: { kind: 'png', artifactId: 'banner-asset' },
          rect: { x: 0, y: 0, width: 100, height: 100 },
          timing: { mode: 'all' },
        },
        editSpec: {
          schemaVersion: 1,
          kind: 'editSpec',
          sourceArtifactId: media.artifact.id,
          outputDurationMs: 1000,
          profileRef: 'vertical-1080-v1',
          inputFiles: [
            {
              id: media.artifact.id,
              sha256: media.artifact.sha256,
              sizeBytes: media.artifact.sizeBytes,
              storageKey: '/private/render-input.mp4',
            },
          ],
          timeMap: [
            {
              inputFileId: media.artifact.id,
              sourceStartMs: 0,
              sourceEndMs: 1000,
              outputStartMs: 0,
              outputEndMs: 1000,
            },
          ],
          effects: [],
          arbitraryMetadata: 'must-not-leak',
        },
        engine: {
          name: 'clipyyy',
          version: '1.0.0',
          revision: 'pinned-revision',
          storageKey: '/private/engine.mp4',
        },
        runId: 'run-a13-history',
        runToken: 'must-not-leak',
        arbitraryMetadata: 'must-not-leak',
        storageKey: '/private/video.mp4',
      },
      inputs: [
        {
          artifactId: media.artifact.id,
          sha256: media.artifact.sha256,
          sizeBytes: media.artifact.sizeBytes,
          storageKey: '/private/source.mp4',
        },
      ],
      captions,
    },
  };
  const secondRevision = await withLibraryDatabase(
    async (db, links, library) => {
      await links.create({
        id: secondLinkId,
        workId,
        artifactId: changedMedia.artifact.id,
        role: 'clip',
        origin: 'render',
        originRef: `a13-history-v2:${randomUUID()}`,
        filename: 'render-v2.mp4',
        actorId,
        metadata: {},
      });
      const created = await library.registerAccepted(registrationInput);
      assert.equal(created.reused, false);
      await db`
      update work_artifacts
      set metadata=${db.json({
        captions: { transcriptId: 'changed-transcript', revision: 99 },
        banner: { storageKey: '/private/changed-banner.png' },
        storageKey: '/private/changed-video.mp4',
      })}
      where id=${secondLinkId}`;
      const repeated = await library.registerAccepted(registrationInput);
      assert.equal(repeated.reused, true);
      assert.equal(repeated.version.id, created.version.id);
      await assert.rejects(
        () =>
          library.registerAccepted({
            ...registrationInput,
            snapshot: {
              ...registrationInput.snapshot,
              render: {
                ...registrationInput.snapshot.render,
                startMs: 100,
              },
            },
          }),
        isRegistrationConflict,
      );
      const collisionLink = await links.create({
        id: randomUUID(),
        workId,
        artifactId: changedMedia.artifact.id,
        role: 'clip',
        origin: 'render',
        originRef: `a13-history-collision:${randomUUID()}`,
        filename: 'render-collision.mp4',
        actorId,
        metadata: {},
      });
      await assert.rejects(
        () =>
          library.registerAccepted({
            ...registrationInput,
            linkId: collisionLink.link.id,
          }),
        isRegistrationConflict,
      );
      return created.version;
    },
  );

  assert.equal(secondRevision.clipId, first.clipId);
  assert.equal(secondRevision.revision, 2);
  assert.equal(secondRevision.review, null);
  assert.equal(secondRevision.producerStepId, secondProducerStepId);
  assert.notEqual(secondRevision.sha256, first.sha256);
  assert.notEqual(secondRevision.artifactId, first.artifactId);
  assert.notEqual(secondRevision.inputFingerprint, first.inputFingerprint);
  assert.match(secondRevision.inputFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(secondRevision.snapshot.version.profile, 'vertical-1080-v1');
  assert.deepEqual(secondRevision.snapshot.captions, captions);
  assert.deepEqual(secondRevision.snapshot.inputs, [
    {
      artifactId: media.artifact.id,
      sha256: media.artifact.sha256,
      sizeBytes: media.artifact.sizeBytes,
    },
  ]);
  assert.deepEqual(secondRevision.snapshot.render.banner, {
    material: { kind: 'png', artifactId: 'banner-asset' },
    rect: { x: 0, y: 0, width: 100, height: 100 },
    timing: { mode: 'all' },
  });
  assert.deepEqual(secondRevision.snapshot.render.engine, {
    name: 'clipyyy',
    version: '1.0.0',
    revision: 'pinned-revision',
  });
  assert.deepEqual(secondRevision.snapshot.render.editSpec, {
    schemaVersion: 1,
    kind: 'editSpec',
    sourceArtifactId: media.artifact.id,
    outputDurationMs: 1000,
    profileRef: 'vertical-1080-v1',
    inputFiles: [
      {
        id: media.artifact.id,
        sha256: media.artifact.sha256,
        sizeBytes: media.artifact.sizeBytes,
      },
    ],
    timeMap: [
      {
        inputFileId: media.artifact.id,
        sourceStartMs: 0,
        sourceEndMs: 1000,
        outputStartMs: 0,
        outputEndMs: 1000,
      },
    ],
    effects: [],
  });
  assert.equal('captions' in secondRevision.snapshot.render, false);
  const secondSerialized = JSON.stringify(secondRevision);
  for (const forbidden of [
    'storageKey',
    '/private',
    'must-not-leak',
    'arbitraryMetadata',
    'runToken',
  ])
    assert.equal(secondSerialized.includes(forbidden), false);

  const secondGetResponse = await fetch(
    `${work}/clip-versions/${secondRevision.id}`,
    { headers },
  );
  assert.equal(secondGetResponse.status, 200);
  const secondGet = (await secondGetResponse.json()) as ClipVersion;
  assert.equal(secondGet.review, null);
  assert.deepEqual(secondGet.snapshot, secondRevision.snapshot);

  const secondReview = await post<ClipReview>(
    `/clip-versions/${secondRevision.id}/reviews`,
    { decision: 'rejected', reason: 'Нужна другая редакция титров' },
  );
  assert.equal(secondReview.decision, 'rejected');
  assert.deepEqual(secondReview.snapshot, secondRevision.snapshot);
  assert.deepEqual(secondReview.snapshot.captions, captions);

  const firstAfterResponse = await fetch(work + versionPath, { headers });
  assert.equal(firstAfterResponse.status, 200);
  const firstAfter = (await firstAfterResponse.json()) as ClipVersion;
  assert.deepEqual(firstAfter.review, review);
  assert.deepEqual(firstAfter.snapshot, first.snapshot);

  const history = await getHistory(first.id);
  assert.deepEqual(
    history.map((item) => item.id),
    [secondRevision.id, first.id],
  );
  assert.deepEqual(history[0].review, secondReview);
  assert.deepEqual(history[1].review, review);
  assert.deepEqual(history[1].snapshot, first.snapshot);
  assert.equal(JSON.stringify(history).includes('storageKey'), false);
  assert.equal(JSON.stringify(history).includes('/private'), false);
  const repeatedHistory = await getHistory(secondRevision.id);
  assert.deepEqual(repeatedHistory, history);

  await withTemporaryApi(actorId, operatorToken, async (restartedBase) => {
    const restarted = await loginAt(restartedBase, operatorToken);
    const restartedWork = restartedBase + workPath;
    const persisted = await fetch(restartedWork + versionPath, {
      headers: restarted.headers,
    });
    assert.equal(persisted.status, 200);
    const version = (await persisted.json()) as ClipVersion;
    assert.deepEqual(version.review, review);
    assert.deepEqual(version.snapshot, first.snapshot);
    const listed = await fetch(
      `${restartedWork}/clip-versions?query=${encodeURIComponent('первый')}`,
      { headers: restarted.headers },
    );
    assert.equal(listed.status, 200);
    const items = (await listed.json()) as ClipVersion[];
    assert.equal(items.length, 1);
    assert.deepEqual(items[0].review, review);
    const restartedHistoryResponse = await fetch(
      `${restartedWork}/clip-versions/${first.id}/history`,
      { headers: restarted.headers },
    );
    assert.equal(restartedHistoryResponse.status, 200);
    const restartedHistory =
      (await restartedHistoryResponse.json()) as ClipVersion[];
    assert.deepEqual(
      restartedHistory.map((item) => item.id),
      [secondRevision.id, first.id],
    );
    assert.deepEqual(restartedHistory[0].review, secondReview);
    assert.deepEqual(restartedHistory[1].review, review);
    assert.deepEqual(restartedHistory[1].snapshot, first.snapshot);
    const restartedPreview = await fetch(
      `${restartedWork}/clip-versions/${first.id}/preview`,
      { method: 'POST', headers: restarted.headers, body: '{}' },
    );
    assert.equal(restartedPreview.status, 200);
    assert.equal(restartedPreview.headers.get('x-clip-version'), first.id);
    assert.equal(restartedPreview.headers.get('x-clip-sha256'), first.sha256);
    await restartedPreview.arrayBuffer();
  });

  await withTemporaryApi(
    'foreign-operator',
    'foreign-integration-token',
    async (foreignBase) => {
      const foreign = await loginAt(foreignBase, 'foreign-integration-token');
      const foreignWork = foreignBase + workPath;
      assert.equal(
        (await fetch(foreignWork + versionPath, { headers: foreign.headers }))
          .status,
        404,
      );
      assert.equal(
        (
          await fetch(`${foreignWork}/clip-versions`, {
            headers: foreign.headers,
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await fetch(`${foreignWork}/clip-versions/${first.id}/history`, {
            headers: foreign.headers,
          })
        ).status,
        404,
      );
      const foreignReview = await fetch(foreignWork + reviewPath, {
        method: 'POST',
        headers: foreign.headers,
        body: JSON.stringify({
          decision: 'rejected',
          reason: 'Чужой оператор',
        }),
      });
      assert.equal(foreignReview.status, 404);
    },
  );
});

test('external import runs the shared QC once and repeats the same version', async () => {
  const operatorToken = process.env.TEST_OPERATOR_TOKEN;
  assert.ok(operatorToken && fixture && process.env.TEST_DATABASE_URL);
  const primary = await loginAt(base, operatorToken);
  const workId = `import-quality-${randomUUID()}`;
  const artifactId = `artifact-${randomUUID()}`;
  const linkId = `link-${randomUUID()}`;
  const bytes = await readFile(fixture);
  const probe = await new FfprobeMediaProbe().probe(fixture);
  let checks = 0;
  const checker: Pick<Mp4QualityChecker, 'inspect'> = {
    async inspect() {
      checks += 1;
      return {
        passed: true,
        observed: {
          formatName: probe.formatName,
          durationMs: probe.durationMs,
          videoDurationMs: probe.durationMs,
          audioDurationMs: probe.durationMs,
          hasVideo: true,
          hasAudio: true,
          videoCodec: 'h264',
          audioCodec: 'aac',
          audioSilent: false,
        },
        findings: [],
      };
    },
  };
  const result = await withLibraryDatabase(async (db, _links, library) => {
    await db`
        INSERT INTO works (id, owner_id, title)
        VALUES (${workId}, ${primary.actorId}, 'Import QC')`;
    await db`
        INSERT INTO artifacts
          (id, kind, schema_version, storage_key, sha256, size_bytes,
           media_type, validation_status)
        VALUES
          (${artifactId}, 'video', 1, ${fixture},
           ${createHash('sha256').update(bytes).digest('hex')}, ${bytes.length},
           'video/mp4', 'accepted')`;
    await db`
        INSERT INTO work_artifacts
          (id, work_id, artifact_id, role, origin, origin_ref, filename,
           actor_id, metadata)
        VALUES
          (${linkId}, ${workId}, ${artifactId}, 'video', 'upload', NULL,
           'vertical.mp4', ${primary.actorId}, ${db.json({ probe })})`;
    const first = await library.importExternal(workId, primary.actorId, {
      linkId,
      author: 'Author',
      source: 'Source',
    });
    const repeated = await library.importExternal(workId, primary.actorId, {
      linkId,
      author: 'Author',
      source: 'Source',
    });
    assert.equal(repeated.id, first.id);
    return first;
  }, checker);
  assert.equal(checks, 1);
  assert.equal(result.review, null);
  assert.equal(result.provenance.kind, 'external');
  assert.equal(JSON.stringify(result).includes(fixture as string), false);
});

test('legacy clip version snapshots remain readable and idempotent', async () => {
  const operatorToken = process.env.TEST_OPERATOR_TOKEN;
  assert.ok(operatorToken);
  assert.ok(process.env.TEST_DATABASE_URL);
  const primary = await loginAt(base, operatorToken);
  const input: RegisterAcceptedClipVersionInput = {
    workId: 'legacy-a13-work',
    actorId: primary.actorId,
    linkId: 'legacy-a13-link',
    artifactId: 'legacy-a13-artifact',
    sha256: 'b'.repeat(64),
    sizeBytes: 12345,
    provenance: {
      kind: 'external',
      author: 'Legacy author',
      source: 'Legacy source',
      changes: null,
    },
    quality: {
      passed: true,
      observed: {
        formatName: 'mp4',
        durationMs: 1000,
        videoDurationMs: 1000,
        audioDurationMs: 1000,
        hasVideo: true,
        hasAudio: true,
        videoCodec: 'h264',
        audioCodec: 'aac',
        audioSilent: false,
      },
      findings: [],
    },
    snapshot: {
      profile: null,
      render: {},
      inputs: [],
      captions: null,
    },
  };
  const registered = await withLibraryDatabase(async (_db, _links, library) => {
    const first = await library.registerAccepted(input);
    assert.equal(first.reused, true);
    assert.equal(first.version.id, 'legacy-a13-version');
    assert.equal(first.version.snapshotVersion, 1);
    assert.equal(first.version.snapshot.version.profile, null);
    assert.equal(first.version.review, null);
    assert.match(first.version.inputFingerprint, /^[0-9a-f]{64}$/);
    const repeated = await library.registerAccepted(input);
    assert.equal(repeated.reused, true);
    assert.equal(repeated.version.id, first.version.id);
    await assert.rejects(
      () =>
        library.registerAccepted({
          ...input,
          snapshot: { ...input.snapshot, render: { startMs: 1 } },
        }),
      isRegistrationConflict,
    );
    return first.version;
  });
  assert.equal(registered.workId, 'legacy-a13-work');
  assert.equal(registered.snapshot.provenance.kind, 'external');
  assert.equal(JSON.stringify(registered).includes('storageKey'), false);
  assert.equal(JSON.stringify(registered).includes('/legacy'), false);

  const historyResponse = await fetch(
    `${base}/works/legacy-a13-work/clip-versions/legacy-a13-version/history`,
    { headers: primary.headers },
  );
  assert.equal(historyResponse.status, 200);
  const history = (await historyResponse.json()) as ClipVersion[];
  assert.equal(history.length, 1);
  assert.equal(history[0].id, 'legacy-a13-version');
  assert.deepEqual(history[0].snapshot, registered.snapshot);
});
