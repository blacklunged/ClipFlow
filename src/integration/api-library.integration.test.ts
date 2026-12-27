import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type {
  ClipReview,
  ClipVersion,
} from '../modules/clips/library/library.js';

const base = `${process.env.TEST_API_URL}/api/v1`;
const fixture = process.env.TEST_VERTICAL_FIXTURE;
const horizontal = process.env.TEST_MEDIA_FIXTURE;
const correction = process.env.TEST_BANNER_BASE_FIXTURE;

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
      media: { link: { id: string }; artifact: { id: string; sha256: string } };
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
      actorId: first.actorId,
      reportId: first.reportId,
      quality: first.quality,
      createdAt: first.createdAt,
    },
    provenance: first.provenance,
    render: {},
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

  await withTemporaryApi(actorId, operatorToken, async (restartedBase) => {
    const restarted = await loginAt(restartedBase, operatorToken);
    const restartedWork = restartedBase + workPath;
    const persisted = await fetch(restartedWork + versionPath, {
      headers: restarted.headers,
    });
    assert.equal(persisted.status, 200);
    const version = (await persisted.json()) as ClipVersion;
    assert.deepEqual(version.review, review);
    const listed = await fetch(
      `${restartedWork}/clip-versions?query=${encodeURIComponent('первый')}`,
      { headers: restarted.headers },
    );
    assert.equal(listed.status, 200);
    const items = (await listed.json()) as ClipVersion[];
    assert.equal(items.length, 1);
    assert.deepEqual(items[0].review, review);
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
