import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import postgres from 'postgres';

type JsonObject = Record<string, unknown>;

type Session = {
  actorId: string;
  csrfToken: string;
  cookie: string;
};

const apiUrl = process.env.TEST_API_URL;
const token = process.env.TEST_OPERATOR_TOKEN;
const databaseUrl = process.env.TEST_DATABASE_URL;
const mediaFixture = process.env.TEST_MEDIA_FIXTURE;
const vfrFixture = process.env.TEST_VFR_FIXTURE;

async function login(): Promise<Session> {
  if (!apiUrl || !token) throw new Error('API integration settings required');
  const response = await fetch(`${apiUrl}/api/v1/session`, {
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

async function createWork(base: string, session: Session): Promise<string> {
  const response = await fetch(`${base}/api/v1/works`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: session.cookie,
      'X-CSRF-Token': session.csrfToken,
    },
    body: JSON.stringify({ title: 'A06 preview API integration' }),
  });
  assert.equal(response.status, 201);
  return ((await response.json()) as { id: string }).id;
}

async function uploadVideo(
  base: string,
  session: Session,
  workId: string,
  filePath: string,
): Promise<{ artifactId: string; sizeBytes: number; durationMs: number }> {
  const bytes = await readFile(filePath);
  const filename = filePath.split('/').at(-1) ?? 'video.mp4';
  const headers = {
    'Content-Type': 'application/json',
    Cookie: session.cookie,
    'X-CSRF-Token': session.csrfToken,
  };
  const created = await fetch(`${base}/api/v1/works/${workId}/uploads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ filename, role: 'video', sizeBytes: bytes.length }),
  });
  assert.equal(created.status, 201);
  let upload = (await created.json()) as {
    id: string;
    missingChunks: number[];
    chunkSizeBytes: number;
  };
  for (const index of upload.missingChunks) {
    const start = index * upload.chunkSizeBytes;
    const end = Math.min(bytes.length, start + upload.chunkSizeBytes);
    const response = await fetch(
      `${base}/api/v1/works/${workId}/uploads/${upload.id}/chunks/${index}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          Cookie: session.cookie,
          'X-CSRF-Token': session.csrfToken,
        },
        body: bytes.subarray(start, end),
      },
    );
    assert.equal(response.status, 200);
    upload = (await response.json()) as typeof upload;
  }
  const completed = await fetch(
    `${base}/api/v1/works/${workId}/uploads/${upload.id}/complete`,
    { method: 'POST', headers, body: '{}' },
  );
  assert.equal(completed.status, 201);
  const result = (await completed.json()) as {
    media: {
      artifact: { id: string; sizeBytes: number };
      metadata: { probe?: { durationMs?: number | null } };
    };
  };
  const durationMs = result.media.metadata.probe?.durationMs;
  assert.ok(Number.isSafeInteger(durationMs));
  return {
    artifactId: result.media.artifact.id,
    sizeBytes: result.media.artifact.sizeBytes,
    durationMs: durationMs as number,
  };
}

function originalFrameTimestampsMs(filePath: string): number[] {
  const output = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_frames',
      '-show_entries',
      'frame=best_effort_timestamp_time',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      filePath,
    ],
    { encoding: 'utf8' },
  );
  const values = output
    .split(/\r?\n/)
    .map((line) => /^\s*(-?\d+(?:\.\d+)?)/.exec(line)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number)
    .filter(Number.isFinite);
  assert.ok(values.length > 2);
  const first = values[0] as number;
  return values.map((value) => Math.max(0, Math.round((value - first) * 1000)));
}

function asObject(value: unknown): JsonObject {
  assert.ok(
    value !== null && typeof value === 'object' && !Array.isArray(value),
  );
  return value as JsonObject;
}

function asArray(value: unknown): unknown[] {
  assert.ok(Array.isArray(value));
  return value;
}

async function responseBytes(response: Response): Promise<Buffer> {
  return Buffer.from(await response.arrayBuffer());
}

function mutationHeaders(session: Session): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Cookie: session.cookie,
    'X-CSRF-Token': session.csrfToken,
  };
}

test('preview API enforces session, CSRF and work ownership', {
  skip: !apiUrl || !token || !databaseUrl,
}, async () => {
  if (!apiUrl || !token || !databaseUrl)
    throw new Error('preview API integration settings required');
  const base = apiUrl;
  const db = postgres(databaseUrl);
  try {
    const session = await login();
    const workId = await createWork(base, session);
    const foreignWorkId = `work-foreign-${randomUUID()}`;
    await db`
      insert into works (id, owner_id, title)
      values (${foreignWorkId}, 'foreign-operator', 'Foreign preview fixture')`;

    const unauthenticated = await fetch(
      `${base}/api/v1/works/${workId}/previews/frames?sourceArtifactId=none&positionMs=0&direction=next`,
    );
    assert.equal(unauthenticated.status, 401);

    const missingThumbnailCsrf = await fetch(
      `${base}/api/v1/works/${workId}/previews/thumbnails`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: session.cookie,
        },
        body: JSON.stringify({
          sourceArtifactId: 'none',
          positionsMs: [0],
          width: 320,
          height: 180,
        }),
      },
    );
    assert.equal(missingThumbnailCsrf.status, 403);

    const missingWindowCsrf = await fetch(
      `${base}/api/v1/works/${workId}/previews/source-windows`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: session.cookie,
        },
        body: JSON.stringify({
          sourceArtifactId: 'none',
          startMs: 0,
          endMs: 1000,
        }),
      },
    );
    assert.equal(missingWindowCsrf.status, 403);

    const foreignFrame = await fetch(
      `${base}/api/v1/works/${foreignWorkId}/previews/frames?sourceArtifactId=none&positionMs=0&direction=next`,
      { headers: { Cookie: session.cookie } },
    );
    assert.equal(foreignFrame.status, 404);
    assert.equal(
      ((await foreignFrame.json()) as JsonObject).code,
      'WORK_NOT_FOUND',
    );

    const missingSource = await fetch(
      `${base}/api/v1/works/${workId}/previews/frames?sourceArtifactId=none&positionMs=0&direction=next`,
      { headers: { Cookie: session.cookie } },
    );
    assert.equal(missingSource.status, 404);
    assert.equal(
      ((await missingSource.json()) as JsonObject).code,
      'SOURCE_NOT_FOUND',
    );

    const invalidDirection = await fetch(
      `${base}/api/v1/works/${workId}/previews/frames?sourceArtifactId=none&positionMs=0&direction=sideways`,
      { headers: { Cookie: session.cookie } },
    );
    assert.equal(invalidDirection.status, 400);
    assert.deepEqual(await invalidDirection.json(), {
      message: 'INVALID_PREVIEW_REQUEST',
      code: 'INVALID_PREVIEW_REQUEST',
      field: 'direction',
    });
  } finally {
    await db.end();
  }
});

test('preview API serves cached VFR frames, thumbnails and bounded range windows', {
  skip: !apiUrl || !token || !databaseUrl || !mediaFixture || !vfrFixture,
}, async () => {
  if (!apiUrl || !token || !databaseUrl || !mediaFixture || !vfrFixture)
    throw new Error('preview API media integration settings required');
  const base = apiUrl;
  const db = postgres(databaseUrl);
  try {
    const session = await login();
    const workId = await createWork(base, session);
    const vfr = await uploadVideo(base, session, workId, vfrFixture);
    const media = await uploadVideo(base, session, workId, mediaFixture);
    const timestamps = originalFrameTimestampsMs(vfrFixture);
    const gapIndex = timestamps.findIndex(
      (value, index) =>
        index > 0 &&
        index + 1 < timestamps.length &&
        value - (timestamps[index - 1] as number) > 100,
    );
    assert.ok(gapIndex > 0);
    const nextTimestamp = timestamps[gapIndex] as number;
    const expectedFrameIndex = gapIndex + 1;
    const expectedTimestamp = timestamps[expectedFrameIndex] as number;

    const framePath = (resource: 'previews' | 'highlights') =>
      `${base}/api/v1/works/${workId}/${resource}/frames?${new URLSearchParams({
        sourceArtifactId: vfr.artifactId,
        positionMs: String(nextTimestamp),
        direction: 'next',
      }).toString()}`;
    const firstFrame = await fetch(framePath('previews'), {
      headers: { Cookie: session.cookie },
    });
    assert.equal(firstFrame.status, 200);
    assert.equal(firstFrame.headers.get('content-type'), 'image/jpeg');
    assert.equal(firstFrame.headers.get('cache-control'), 'private, immutable');
    assert.equal(
      Number(firstFrame.headers.get('x-clipflow-frame-timestamp-ms')),
      expectedTimestamp,
    );
    assert.equal(
      Number(firstFrame.headers.get('x-clipflow-frame-index')),
      expectedFrameIndex,
    );
    assert.equal(
      Number(firstFrame.headers.get('x-clipflow-frame-total')),
      timestamps.length,
    );
    assert.match(
      firstFrame.headers.get('x-clipflow-frame-cached') ?? '',
      /^(true|false)$/,
    );
    const frameBytes = await responseBytes(firstFrame);
    assert.equal(frameBytes[0], 0xff);
    assert.equal(frameBytes[1], 0xd8);

    const repeatedFrame = await fetch(framePath('previews'), {
      headers: { Cookie: session.cookie },
    });
    assert.equal(repeatedFrame.status, 200);
    assert.equal(repeatedFrame.headers.get('x-clipflow-frame-cached'), 'true');
    assert.deepEqual(await responseBytes(repeatedFrame), frameBytes);

    const highlightFrame = await fetch(framePath('highlights'), {
      headers: { Cookie: session.cookie },
    });
    assert.equal(highlightFrame.status, 200);
    assert.equal(highlightFrame.headers.get('content-type'), 'image/jpeg');
    assert.equal(
      highlightFrame.headers.get('cache-control'),
      'private, no-store',
    );
    assert.equal(
      Number(highlightFrame.headers.get('x-clipflow-frame-timestamp-ms')),
      expectedTimestamp,
    );
    assert.equal(highlightFrame.headers.get('x-clipflow-frame-cached'), 'true');
    assert.deepEqual(await responseBytes(highlightFrame), frameBytes);

    const invalidHighlightDirection = await fetch(
      `${base}/api/v1/works/${workId}/highlights/frames?${new URLSearchParams({
        sourceArtifactId: vfr.artifactId,
        positionMs: String(nextTimestamp),
        direction: 'sideways',
      }).toString()}`,
      { headers: { Cookie: session.cookie } },
    );
    assert.equal(invalidHighlightDirection.status, 422);
    assert.equal(
      ((await invalidHighlightDirection.json()) as JsonObject).code,
      'INVALID_FRAME_REQUEST',
    );

    const thumbnailsResponse = await fetch(
      `${base}/api/v1/works/${workId}/previews/thumbnails`,
      {
        method: 'POST',
        headers: mutationHeaders(session),
        body: JSON.stringify({
          sourceArtifactId: vfr.artifactId,
          positionsMs: [timestamps[0], timestamps[gapIndex]],
          width: 320,
          height: 180,
        }),
      },
    );
    assert.equal(thumbnailsResponse.status, 201);
    const thumbnails = asArray(await thumbnailsResponse.json()).map(asObject);
    assert.equal(thumbnails.length, 2);
    assert.deepEqual(
      thumbnails.map((item) => item.actualTimestampMs),
      [timestamps[0], timestamps[gapIndex]],
    );
    for (const item of thumbnails) {
      assert.ok((item.width as number) > 0 && (item.width as number) <= 320);
      assert.ok((item.height as number) > 0 && (item.height as number) <= 180);
    }
    const thumbnail = thumbnails[0] as JsonObject;
    const thumbnailUrl = `${base}${thumbnail.contentUrl as string}`;
    assert.match(
      thumbnail.contentUrl as string,
      new RegExp(`^/api/v1/works/${workId}/previews/assets/[^/]+/content$`),
    );
    const thumbnailContent = await fetch(thumbnailUrl, {
      headers: { Cookie: session.cookie },
    });
    assert.equal(thumbnailContent.status, 200);
    assert.equal(thumbnailContent.headers.get('accept-ranges'), 'bytes');
    const thumbnailSize = Number(
      thumbnailContent.headers.get('content-length'),
    );
    assert.ok(thumbnailSize > 1);
    assert.equal((await responseBytes(thumbnailContent)).length, thumbnailSize);
    const thumbnailRange = await fetch(thumbnailUrl, {
      headers: { Cookie: session.cookie, Range: 'bytes=0-0' },
    });
    assert.equal(thumbnailRange.status, 206);
    assert.equal(
      thumbnailRange.headers.get('content-range'),
      `bytes 0-0/${thumbnailSize}`,
    );
    const thumbnailHead = await fetch(thumbnailUrl, {
      method: 'HEAD',
      headers: { Cookie: session.cookie, Range: 'bytes=0-0' },
    });
    assert.equal(thumbnailHead.status, 206);
    assert.equal(Number(thumbnailHead.headers.get('content-length')), 1);
    assert.equal((await responseBytes(thumbnailHead)).length, 0);
    const thumbnailUnsatisfied = await fetch(thumbnailUrl, {
      headers: { Cookie: session.cookie, Range: `bytes=${thumbnailSize}-` },
    });
    assert.equal(thumbnailUnsatisfied.status, 416);
    assert.equal(
      thumbnailUnsatisfied.headers.get('content-range'),
      `bytes */${thumbnailSize}`,
    );
    assert.equal((await fetch(thumbnailUrl)).status, 401);

    const profileThumbnails = await fetch(
      `${base}/api/v1/works/${workId}/previews/thumbnails`,
      {
        method: 'POST',
        headers: mutationHeaders(session),
        body: JSON.stringify({
          sourceArtifactId: vfr.artifactId,
          positionsMs: [timestamps[0]],
          profile: 'source-thumbnail-320',
        }),
      },
    );
    assert.equal(profileThumbnails.status, 201);
    const profileItem = asObject(asArray(await profileThumbnails.json())[0]);
    assert.ok(
      (profileItem.width as number) > 0 && (profileItem.width as number) <= 320,
    );
    assert.ok(
      (profileItem.height as number) > 0 &&
        (profileItem.height as number) <= 180,
    );

    const mediaThumbnailsResponse = await fetch(
      `${base}/api/v1/works/${workId}/previews/thumbnails`,
      {
        method: 'POST',
        headers: mutationHeaders(session),
        body: JSON.stringify({
          sourceArtifactId: media.artifactId,
          positionsMs: [0, 1000],
          width: 320,
          height: 180,
        }),
      },
    );
    assert.equal(mediaThumbnailsResponse.status, 201);
    const mediaThumbnails = asArray(await mediaThumbnailsResponse.json()).map(
      asObject,
    );
    assert.deepEqual(
      mediaThumbnails.map((item) => [item.width, item.height]),
      [
        [320, 180],
        [320, 180],
      ],
    );

    const windowRequestBody = {
      sourceArtifactId: media.artifactId,
      startMs: 1000,
      endMs: 2500,
      profile: 'source-window-360p',
    };
    const windowResponse = await fetch(
      `${base}/api/v1/works/${workId}/previews/source-windows`,
      {
        method: 'POST',
        headers: mutationHeaders(session),
        body: JSON.stringify(windowRequestBody),
      },
    );
    assert.equal(windowResponse.status, 200);
    const window = asObject(await windowResponse.json());
    assert.deepEqual(window.actual, { startMs: 1000, endMs: 2500 });
    assert.deepEqual(window.requested, { startMs: 1000, endMs: 2500 });
    assert.equal(window.offsetMs, 1000);
    assert.equal(window.durationMs, 1500);
    assert.equal(window.mediaType, 'video/mp4');
    assert.equal(typeof window.previewId, 'string');
    assert.ok((window.sizeBytes as number) > 0);
    assert.ok((window.sizeBytes as number) < media.sizeBytes);
    const quality = asObject(window.quality);
    assert.equal(quality.profile, 'source-window-360p');
    assert.ok((quality.width as number) <= 640);
    assert.ok((quality.height as number) <= 360);
    assert.equal(quality.hasAudio, true);

    const repeatedWindowResponse = await fetch(
      `${base}/api/v1/works/${workId}/previews/source-windows`,
      {
        method: 'POST',
        headers: mutationHeaders(session),
        body: JSON.stringify(windowRequestBody),
      },
    );
    assert.equal(repeatedWindowResponse.status, 200);
    const repeatedWindow = asObject(await repeatedWindowResponse.json());
    assert.equal(repeatedWindow.previewId, window.previewId);
    assert.equal(repeatedWindow.cached, true);

    const startWindowResponse = await fetch(
      `${base}/api/v1/works/${workId}/previews/source-windows`,
      {
        method: 'POST',
        headers: mutationHeaders(session),
        body: JSON.stringify({
          sourceArtifactId: media.artifactId,
          startMs: -500,
          endMs: 1000,
        }),
      },
    );
    assert.equal(startWindowResponse.status, 200);
    const startWindow = asObject(await startWindowResponse.json());
    assert.deepEqual(startWindow.actual, { startMs: 0, endMs: 1000 });
    assert.equal(startWindow.offsetMs, 0);
    assert.equal(startWindow.durationMs, 1000);

    const endStartMs = media.durationMs - 1000;
    const endWindowResponse = await fetch(
      `${base}/api/v1/works/${workId}/previews/source-windows`,
      {
        method: 'POST',
        headers: mutationHeaders(session),
        body: JSON.stringify({
          sourceArtifactId: media.artifactId,
          startMs: endStartMs,
          endMs: media.durationMs + 500,
        }),
      },
    );
    assert.equal(endWindowResponse.status, 200);
    const endWindow = asObject(await endWindowResponse.json());
    assert.deepEqual(endWindow.actual, {
      startMs: endStartMs,
      endMs: media.durationMs,
    });
    assert.equal(endWindow.offsetMs, endStartMs);
    assert.equal(endWindow.durationMs, 1000);

    const fullSourceResponse = await fetch(
      `${base}/api/v1/works/${workId}/previews/source-windows`,
      {
        method: 'POST',
        headers: mutationHeaders(session),
        body: JSON.stringify({
          sourceArtifactId: media.artifactId,
          startMs: 0,
          endMs: media.durationMs,
        }),
      },
    );
    assert.equal(fullSourceResponse.status, 422);
    const fullSourceError = asObject(await fullSourceResponse.json());
    assert.equal(fullSourceError.code, 'WINDOW_LIMIT_EXCEEDED');
    assert.equal(fullSourceError.field, 'endMs');

    const contentUrl = `${base}${window.contentUrl as string}`;
    const contentLength = window.sizeBytes as number;
    const fullContent = await fetch(contentUrl, {
      headers: { Cookie: session.cookie },
    });
    assert.equal(fullContent.status, 200);
    assert.equal(fullContent.headers.get('content-type'), 'video/mp4');
    assert.equal(fullContent.headers.get('accept-ranges'), 'bytes');
    assert.equal(
      Number(fullContent.headers.get('content-length')),
      contentLength,
    );
    const etag = fullContent.headers.get('etag');
    assert.ok(etag);
    assert.equal((await responseBytes(fullContent)).byteLength, contentLength);

    const rangeEnd = Math.min(15, contentLength - 1);
    const rangeLength = rangeEnd + 1;
    const partial = await fetch(contentUrl, {
      headers: { Cookie: session.cookie, Range: `bytes=0-${rangeEnd}` },
    });
    assert.equal(partial.status, 206);
    assert.equal(
      partial.headers.get('content-range'),
      `bytes 0-${rangeEnd}/${contentLength}`,
    );
    assert.equal(Number(partial.headers.get('content-length')), rangeLength);
    assert.equal((await responseBytes(partial)).byteLength, rangeLength);

    const matchingIfRange = await fetch(contentUrl, {
      headers: {
        Cookie: session.cookie,
        Range: `bytes=0-${rangeEnd}`,
        'If-Range': etag,
      },
    });
    assert.equal(matchingIfRange.status, 206);

    const staleIfRange = await fetch(contentUrl, {
      headers: {
        Cookie: session.cookie,
        Range: `bytes=0-${rangeEnd}`,
        'If-Range': '"stale-preview-etag"',
      },
    });
    assert.equal(staleIfRange.status, 200);
    assert.equal((await responseBytes(staleIfRange)).byteLength, contentLength);

    const head = await fetch(contentUrl, {
      method: 'HEAD',
      headers: { Cookie: session.cookie, Range: `bytes=0-${rangeEnd}` },
    });
    assert.equal(head.status, 206);
    assert.equal(Number(head.headers.get('content-length')), rangeLength);
    assert.equal((await responseBytes(head)).byteLength, 0);

    const unsatisfied = await fetch(contentUrl, {
      headers: { Cookie: session.cookie, Range: `bytes=${contentLength}-` },
    });
    assert.equal(unsatisfied.status, 416);
    assert.equal(
      unsatisfied.headers.get('content-range'),
      `bytes */${contentLength}`,
    );
    assert.equal((await responseBytes(unsatisfied)).byteLength, 0);

    const foreignWorkId = `work-foreign-${randomUUID()}`;
    await db`
      insert into works (id, owner_id, title)
      values (${foreignWorkId}, 'foreign-operator', 'Foreign preview ownership')`;
    const foreignContentUrl = contentUrl.replace(workId, foreignWorkId);
    const foreignContent = await fetch(foreignContentUrl, {
      headers: { Cookie: session.cookie },
    });
    assert.equal(foreignContent.status, 404);
    const foreignAssetUrl = thumbnailUrl.replace(workId, foreignWorkId);
    assert.equal(
      (
        await fetch(foreignAssetUrl, {
          headers: { Cookie: session.cookie },
        })
      ).status,
      404,
    );

    const unauthenticatedContent = await fetch(contentUrl);
    assert.equal(unauthenticatedContent.status, 401);
  } finally {
    await db.end();
  }
});
