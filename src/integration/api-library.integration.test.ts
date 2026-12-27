import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { ClipVersion } from '../modules/clips/library/library.js';

const base = `${process.env.TEST_API_URL}/api/v1`;
const fixture = process.env.TEST_VERTICAL_FIXTURE;
const horizontal = process.env.TEST_MEDIA_FIXTURE;
const correction = process.env.TEST_BANNER_BASE_FIXTURE;

test('external MP4 is checked independently of source editing and ASR', async () => {
  assert.ok(fixture && horizontal && correction);
  const login = await fetch(`${base}/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: process.env.TEST_OPERATOR_TOKEN }),
  });
  assert.equal(login.status, 201);
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const { csrfToken, actorId } = (await login.json()) as {
    csrfToken: string;
    actorId: string;
  };
  const headers = {
    Cookie: cookie,
    'X-CSRF-Token': csrfToken,
    'Content-Type': 'application/json',
  };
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
  const upload = async (path: string) => {
    const bytes = await readFile(path);
    const session = await post<{
      id: string;
      chunkSizeBytes: number;
      missingChunks: number[];
    }>('/uploads', {
      role: 'video',
      filename: 'готовый.mp4',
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
  const media = await upload(fixture);
  const path = '/imports/external-clip';
  const input = {
    linkId: media.link.id,
    author: 'Монтажёр',
    source: 'Редактор',
  };
  await post(path, { ...input, actorId: 'fake' }, 400);
  const first = await post<ClipVersion>(path, input);
  assert.equal(first.actorId, actorId);
  assert.equal(first.artifactId, media.artifact.id);
  assert.equal(first.sha256, media.artifact.sha256);
  assert.deepEqual(first.provenance, {
    kind: 'external',
    author: input.author,
    source: input.source,
    changes: null,
  });
  assert.equal(first.quality.passed, true);
  assert.equal(first.quality.observed.videoCodec, 'h264');
  assert.equal(first.quality.observed.hasAudio, true);
  assert.equal((await post<ClipVersion>(path, input)).id, first.id);
  await post(path, { ...input, author: 'Подмена' }, 409);
  const versionPath = `/clip-versions/${first.id}`;
  const get = await fetch(work + versionPath, { headers });
  assert.equal(get.status, 200);
  assert.deepEqual(await get.json(), first);
  assert.equal(
    (await fetch((await create()) + versionPath, { headers })).status,
    404,
  );
  assert.equal((await fetch(work + versionPath)).status, 401);
  const failed = await post<ClipVersion>(path, {
    ...input,
    linkId: (await upload(horizontal)).link.id,
  });
  assert.equal(failed.quality.passed, false);
  assert.ok(failed.quality.findings.some((f) => f.severity === 'error'));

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
});
