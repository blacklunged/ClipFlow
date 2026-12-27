import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runBoundedProcess } from '../infrastructure/process/bounded-process.js';
import type { BannerSettings } from '../modules/clips/composition/banner-settings.js';

const base = process.env.TEST_API_URL;
const token = process.env.TEST_OPERATOR_TOKEN;
const fixture = process.env.TEST_VERTICAL_FIXTURE;
const timeoutMs = Number(process.env.TEST_BACKGROUND_TIMEOUT_MS ?? '30000');

async function expectStatus(
  response: Response,
  expected: number,
  label: string,
): Promise<Response> {
  if (response.status !== expected) {
    const detail = await response.text().catch(() => '');
    throw new Error(
      `${label}: expected HTTP ${expected}, got ${response.status}: ${detail}`,
    );
  }
  return response;
}

async function login(): Promise<{
  cookieHeaders: { Cookie: string };
  jsonHeaders: {
    Cookie: string;
    'Content-Type': string;
    'X-CSRF-Token': string;
  };
}> {
  if (!base || !token) throw new Error('API settings required');
  const response = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  await expectStatus(response, 201, 'login');
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('login did not set a session cookie');
  const session = (await response.json()) as { csrfToken: string };
  return {
    cookieHeaders: { Cookie: cookie },
    jsonHeaders: {
      Cookie: cookie,
      'Content-Type': 'application/json',
      'X-CSRF-Token': session.csrfToken,
    },
  };
}

async function upload(
  session: Awaited<ReturnType<typeof login>>,
  workId: string,
  bytes: Buffer,
  filename = 'vertical.mp4',
  role: 'video' | 'image' = 'video',
): Promise<string> {
  const create = await fetch(`${base}/api/v1/works/${workId}/uploads`, {
    method: 'POST',
    headers: session.jsonHeaders,
    body: JSON.stringify({
      filename,
      role,
      sizeBytes: bytes.length,
    }),
  });
  await expectStatus(create, 201, 'create upload');
  const upload = (await create.json()) as {
    id: string;
    chunkSizeBytes: number;
    missingChunks: number[];
  };
  for (const index of upload.missingChunks) {
    const start = index * upload.chunkSizeBytes;
    const chunk = bytes.subarray(
      start,
      Math.min(bytes.length, start + upload.chunkSizeBytes),
    );
    const response = await fetch(
      `${base}/api/v1/works/${workId}/uploads/${upload.id}/chunks/${index}`,
      {
        method: 'PUT',
        headers: {
          ...session.cookieHeaders,
          'Content-Type': 'application/octet-stream',
          'X-CSRF-Token': session.jsonHeaders['X-CSRF-Token'],
          'X-Chunk-Sha256': createHash('sha256').update(chunk).digest('hex'),
        },
        body: chunk,
      },
    );
    await expectStatus(response, 200, `upload chunk ${index}`);
  }
  const complete = await fetch(
    `${base}/api/v1/works/${workId}/uploads/${upload.id}/complete`,
    {
      method: 'POST',
      headers: session.jsonHeaders,
      body: '{}',
    },
  );
  await expectStatus(complete, 201, 'complete upload');
  const result = (await complete.json()) as {
    media: { artifact: { id: string } };
  };
  return result.media.artifact.id;
}

test('background render accepts a durable request and exposes status by run ID', {
  skip: !base || !token || !fixture,
  timeout: 120_000,
}, async () => {
  if (!base || !token || !fixture)
    throw new Error('background render settings required');
  const firstSession = await login();
  const workResponse = await fetch(`${base}/api/v1/works`, {
    method: 'POST',
    headers: firstSession.jsonHeaders,
    body: JSON.stringify({ title: 'Background render API' }),
  });
  await expectStatus(workResponse, 201, 'create work');
  const work = (await workResponse.json()) as { id: string };
  const sourceArtifactId = await upload(
    firstSession,
    work.id,
    await readFile(fixture),
  );
  const renderPath = `${base}/api/v1/works/${work.id}/renders`;
  const asyncHeaders = {
    ...firstSession.jsonHeaders,
    Prefer: 'respond-async, wait=0',
  };
  const input = {
    sourceArtifactId,
    startMs: 0,
    endMs: 1_000,
    profile: 'vertical-360-preview',
    idempotencyKey: 'api-background-render',
  };

  const invalid = await fetch(renderPath, {
    method: 'POST',
    headers: asyncHeaders,
    body: JSON.stringify({ ...input, startMs: -1 }),
  });
  await expectStatus(invalid, 400, 'reject invalid async render');

  const acceptedResponse = await fetch(renderPath, {
    method: 'POST',
    headers: asyncHeaders,
    body: JSON.stringify(input),
  });
  await expectStatus(acceptedResponse, 202, 'accept background render');
  const accepted = (await acceptedResponse.json()) as {
    runId: string;
    stepId: string;
    status: string;
    statusUrl: string;
  };
  assert.ok(accepted.runId);
  assert.ok(accepted.stepId);
  assert.equal(accepted.status, 'queued');
  assert.equal(accepted.statusUrl, `/api/v1/runs/${accepted.runId}`);
  assert.equal(acceptedResponse.headers.get('location'), accepted.statusUrl);

  const unauthorized = await fetch(`${base}${accepted.statusUrl}`);
  assert.equal(unauthorized.status, 401);

  const reopenedSession = await login();
  let run:
    | {
        id: string;
        workId: string;
        operation: string;
        status: string;
        steps: Array<{
          id: string;
          status: string;
          acceptedResultRef: { id: string; revision: number } | null;
          latestAttempt: { failureCode: string | null } | null;
        }>;
      }
    | undefined;
  const deadline =
    Date.now() + (Number.isFinite(timeoutMs) ? timeoutMs : 30_000);
  while (Date.now() < deadline) {
    const status = await fetch(`${base}${accepted.statusUrl}`, {
      headers: reopenedSession.cookieHeaders,
    });
    await expectStatus(status, 200, 'read background render');
    run = (await status.json()) as typeof run;
    if (run?.status === 'succeeded') break;
    if (run?.status === 'failed' || run?.status === 'cancelled') break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(
    run?.status,
    'succeeded',
    `render did not finish: ${JSON.stringify(run)}`,
  );
  assert.equal(run?.id, accepted.runId);
  assert.equal(run?.workId, work.id);
  assert.equal(run?.operation, 'render');
  assert.equal(run?.steps.length, 1);
  assert.equal(run?.steps[0]?.id, accepted.stepId);
  assert.equal(run?.steps[0]?.latestAttempt?.failureCode, null);
  const resultRef = run?.steps[0]?.acceptedResultRef;
  assert.ok(resultRef);
  assert.equal(resultRef.revision, 1);

  const artifactResponse = await fetch(
    `${base}/api/v1/artifacts/${resultRef.id}`,
    { headers: reopenedSession.cookieHeaders },
  );
  await expectStatus(artifactResponse, 200, 'read rendered artifact');
  const artifact = (await artifactResponse.json()) as {
    sha256: string;
    sizeBytes: number;
    mediaType: string;
    link: {
      origin: string;
      originRef: string;
      metadata: { quality?: { passed?: boolean } };
    };
  };
  assert.equal(artifact.mediaType, 'video/mp4');
  assert.equal(artifact.link.origin, 'render');
  assert.equal(artifact.link.originRef, 'render:key:api-background-render');
  assert.equal(artifact.link.metadata.quality?.passed, true);

  const contentResponse = await fetch(
    `${base}/api/v1/artifacts/${resultRef.id}/content`,
    { headers: reopenedSession.cookieHeaders },
  );
  await expectStatus(contentResponse, 200, 'read rendered content');
  const content = Buffer.from(await contentResponse.arrayBuffer());
  assert.equal(content.length, artifact.sizeBytes);
  assert.equal(
    createHash('sha256').update(content).digest('hex'),
    artifact.sha256,
  );
  assert.equal(content.subarray(4, 8).toString('ascii'), 'ftyp');

  const repeated = await fetch(renderPath, {
    method: 'POST',
    headers: { ...reopenedSession.jsonHeaders, Prefer: 'respond-async' },
    body: JSON.stringify(input),
  });
  await expectStatus(repeated, 202, 'repeat background render');
  const repeatedResult = (await repeated.json()) as { runId: string };
  assert.equal(repeatedResult.runId, accepted.runId);

  const conflict = await fetch(renderPath, {
    method: 'POST',
    headers: { ...reopenedSession.jsonHeaders, Prefer: 'respond-async' },
    body: JSON.stringify({ ...input, endMs: 1_500 }),
  });
  await expectStatus(conflict, 409, 'reject changed render request');
  assert.equal(
    ((await conflict.json()) as { code?: string; message?: string }).code,
    'IDEMPOTENCY_CONFLICT',
  );

  const importedResponse = await fetch(
    `${base}/api/v1/works/${work.id}/transcripts/import`,
    {
      method: 'POST',
      headers: reopenedSession.jsonHeaders,
      body: JSON.stringify({
        format: 'srt',
        content: '1\n00:00:00,100 --> 00:00:00,900\nПривет, мир!\n',
        timeBase: 'source',
        audioArtifactId: sourceArtifactId,
      }),
    },
  );
  await expectStatus(importedResponse, 201, 'import captions for render');
  const transcript = (await importedResponse.json()) as {
    id: string;
    revision: number;
  };
  const captionedInput = {
    ...input,
    idempotencyKey: 'api-background-render-captions',
    captions: { transcriptId: transcript.id, revision: transcript.revision },
  };
  const captionedAcceptedResponse = await fetch(renderPath, {
    method: 'POST',
    headers: asyncHeaders,
    body: JSON.stringify(captionedInput),
  });
  await expectStatus(
    captionedAcceptedResponse,
    202,
    'accept captioned background render',
  );
  const captionedAccepted = (await captionedAcceptedResponse.json()) as {
    runId: string;
    statusUrl: string;
  };
  let captionedRun:
    | {
        status: string;
        steps: Array<{
          acceptedResultRef: { id: string; revision: number } | null;
          latestAttempt: { failureCode: string | null } | null;
        }>;
      }
    | undefined;
  const captionedDeadline =
    Date.now() + (Number.isFinite(timeoutMs) ? timeoutMs : 30_000);
  while (Date.now() < captionedDeadline) {
    const status = await fetch(`${base}${captionedAccepted.statusUrl}`, {
      headers: reopenedSession.cookieHeaders,
    });
    await expectStatus(status, 200, 'read captioned background render');
    captionedRun = (await status.json()) as typeof captionedRun;
    if (
      captionedRun?.status === 'succeeded' ||
      captionedRun?.status === 'failed' ||
      captionedRun?.status === 'cancelled'
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(
    captionedRun?.status,
    'succeeded',
    `captioned render did not finish: ${JSON.stringify(captionedRun)}`,
  );
  const captionedRef = captionedRun?.steps[0]?.acceptedResultRef;
  assert.ok(captionedRef);
  assert.notEqual(captionedRef.id, resultRef.id);

  const captionedArtifactResponse = await fetch(
    `${base}/api/v1/artifacts/${captionedRef.id}`,
    { headers: reopenedSession.cookieHeaders },
  );
  await expectStatus(captionedArtifactResponse, 200, 'read captioned artifact');
  const captionedArtifact = (await captionedArtifactResponse.json()) as {
    sha256: string;
    link: {
      metadata: {
        captions?: { transcriptId: string; revision: number };
      };
    };
  };
  assert.deepEqual(captionedArtifact.link.metadata.captions, {
    transcriptId: transcript.id,
    revision: transcript.revision,
  });
  assert.notEqual(captionedArtifact.sha256, artifact.sha256);

  const repeatedCaptioned = await fetch(renderPath, {
    method: 'POST',
    headers: { ...reopenedSession.jsonHeaders, Prefer: 'respond-async' },
    body: JSON.stringify(captionedInput),
  });
  await expectStatus(repeatedCaptioned, 202, 'repeat captioned render');
  assert.equal(
    ((await repeatedCaptioned.json()) as { runId: string }).runId,
    captionedAccepted.runId,
  );
  const captionedConflict = await fetch(renderPath, {
    method: 'POST',
    headers: { ...reopenedSession.jsonHeaders, Prefer: 'respond-async' },
    body: JSON.stringify({ ...captionedInput, captions: undefined }),
  });
  await expectStatus(
    captionedConflict,
    409,
    'reject changed caption selection',
  );
  assert.equal(
    ((await captionedConflict.json()) as { code?: string }).code,
    'IDEMPOTENCY_CONFLICT',
  );
});

const pngFixture = process.env.TEST_BANNER_FIXTURE;
const videoFixture = process.env.TEST_BANNER_VIDEO_FIXTURE;
const realBanner = process.env.TEST_REAL_BANNER_VIDEO;
const bannerBase = process.env.TEST_BANNER_BASE_FIXTURE;

interface BannerRun {
  status: string;
  steps: Array<{
    acceptedResultRef: { id: string } | null;
    latestAttempt: { failureCode: string | null } | null;
  }>;
}

type BannerScenario = (context: {
  post: (
    route: string,
    body: unknown,
    background?: boolean,
  ) => Promise<Response>;
  render: (
    body: unknown,
  ) => Promise<{ file: string; id: string; metadata: Record<string, unknown> }>;
  workId: string;
  sourceId: string;
  session: Awaited<ReturnType<typeof login>>;
}) => Promise<void>;

async function withBannerWork(visit: BannerScenario): Promise<void> {
  if (!base || !bannerBase) throw new Error('banner test settings required');
  const session = await login();
  const root = `${base}/api/v1`;
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-test-banner-'));
  try {
    const workResponse = await fetch(`${root}/works`, {
      method: 'POST',
      headers: session.jsonHeaders,
      body: JSON.stringify({ title: 'Banner render API' }),
    });
    await expectStatus(workResponse, 201, 'create banner work');
    const { id: workId } = (await workResponse.json()) as { id: string };
    const sourceId = await upload(session, workId, await readFile(bannerBase));
    const post = (route: string, body: unknown, background = false) =>
      fetch(`${root}/works/${workId}/${route}`, {
        method: 'POST',
        headers: background
          ? { ...session.jsonHeaders, Prefer: 'respond-async' }
          : session.jsonHeaders,
        body: JSON.stringify(body),
      });
    const render = async (body: unknown) => {
      const accepted = await expectStatus(
        await post('renders', body, true),
        202,
        'enqueue banner render',
      );
      const { statusUrl } = (await accepted.json()) as { statusUrl: string };
      let run: BannerRun | undefined;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const response = await expectStatus(
          await fetch(`${base}${statusUrl}`, {
            headers: session.cookieHeaders,
          }),
          200,
          'read banner render status',
        );
        run = (await response.json()) as BannerRun;
        if (['succeeded', 'failed', 'cancelled'].includes(run.status)) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(run?.status, 'succeeded', JSON.stringify(run));
      const result = run?.steps[0]?.acceptedResultRef;
      assert.ok(result);
      const artifact = await expectStatus(
        await fetch(`${root}/artifacts/${result.id}`, {
          headers: session.cookieHeaders,
        }),
        200,
        'read banner artifact',
      );
      const {
        link: { metadata },
      } = (await artifact.json()) as {
        link: { metadata: Record<string, unknown> };
      };
      const content = await expectStatus(
        await fetch(`${root}/artifacts/${result.id}/content`, {
          headers: session.cookieHeaders,
        }),
        200,
        'read banner render bytes',
      );
      const file = join(directory, `${result.id}.mp4`);
      await writeFile(file, Buffer.from(await content.arrayBuffer()));
      return { file, id: result.id, metadata };
    };
    await visit({ post, render, sourceId, session, workId });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function readBannerPixel(
  path: string,
  milliseconds: number,
  x: number,
  y: number,
) {
  const result = await runBoundedProcess(
    process.env.CLIPFLOW_FFMPEG_BIN ?? 'ffmpeg',
    [
      '-v',
      'error',
      '-ss',
      String(milliseconds / 1000),
      '-i',
      path,
      '-vf',
      `format=rgb24,crop=1:1:${x}:${y}`,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { timeoutMs: 10_000, maxStdoutBytes: 3, maxStderrBytes: 8192 },
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.length, 3);
  return [...result.stdout];
}

async function audioDigest(path: string) {
  const result = await runBoundedProcess(
    process.env.CLIPFLOW_FFMPEG_BIN ?? 'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      path,
      '-map',
      '0:a',
      '-c:a',
      'pcm_s16le',
      '-f',
      'streamhash',
      'pipe:1',
    ],
    { timeoutMs: 10_000, maxStdoutBytes: 1024, maxStderrBytes: 8192 },
  );
  assert.equal(result.code, 0, result.stderr);
  const digest = result.stdout.toString('utf8').trim();
  assert.match(digest, /^0,a,SHA256=[0-9a-f]{64}$/);
  return digest;
}

const red = ([r, g, b]: number[]) => r > 150 && g < 100 && b < 100;
const blue = ([r, g, b]: number[]) => b > 145 && r < 100 && g < 100;
const green = ([r, g, b]: number[]) => g > 90 && r < 100 && b < 100;
const magenta = ([r, g, b]: number[]) => r > 130 && b > 130 && g < 90;

test('renders all banner materials from the durable work-card path', {
  skip: !base || !token || !bannerBase || !pngFixture || !videoFixture,
  timeout: 120_000,
}, async () => {
  if (!pngFixture || !videoFixture) throw new Error('missing banner fixtures');
  await withBannerWork(async ({ post, render, sourceId, workId, session }) => {
    const pngId = await upload(
      session,
      workId,
      await readFile(pngFixture),
      'banner.png',
      'image',
    );
    const videoId = await upload(
      session,
      workId,
      await readFile(videoFixture),
      'key.mp4',
    );
    const capture = {
      sourceArtifactId: sourceId,
      positionMs: 2100,
      crop: { x: 0, y: 32, width: 160, height: 80 },
      width: 240,
      height: 120,
    };
    const capturedResponse = await expectStatus(
      await post('banner-frames', capture),
      201,
      'capture outside scene',
    );
    const { artifact: frame } = (await capturedResponse.json()) as {
      artifact: { id: string; mediaType: string };
    };
    assert.equal(frame.mediaType, 'image/png');
    const zero = await expectStatus(
      await post('banner-frames', {
        ...capture,
        crop: { ...capture.crop, width: 0 },
      }),
      400,
      'reject empty crop',
    );
    assert.equal(
      ((await zero.json()) as { field: string }).field,
      'frame.crop.width',
    );

    const input = {
      sourceArtifactId: sourceId,
      startMs: 0,
      endMs: 2000,
      profile: 'vertical-360-preview',
    };
    const baseline = await render(input);
    const sound = await audioDigest(baseline.file);
    const banner = {
      material: { kind: 'png', artifactId: pngId },
      rect: { x: 660, y: 180, width: 240, height: 240 },
      timing: { mode: 'interval', startMs: 500, endMs: 1500 },
    } satisfies BannerSettings;
    const rejectedInsert = await expectStatus(
      await post('renders', { ...input, banner, insertion: {} }, true),
      400,
      'reject simultaneous effects',
    );
    assert.equal(
      ((await rejectedInsert.json()) as { code: string }).code,
      'BANNER_INSERTION_CONFLICT',
    );
    const png = await render({
      ...input,
      banner,
      idempotencyKey: 'transparent-banner',
    });
    assert.deepEqual(png.metadata.banner, banner);
    assert.deepEqual(png.metadata.bannerInterval, {
      startMs: 500,
      endMs: 1500,
    });
    const spec = png.metadata.editSpec as {
      effects: Array<{ kind: string; settings: BannerSettings }>;
      inputFiles: Array<{ id: string; sha256: string }>;
    };
    assert.deepEqual(spec.effects[0]?.settings, banner);
    assert.deepEqual(
      spec.inputFiles.map((file) => file.id),
      [sourceId, pngId],
    );
    assert.ok(
      spec.inputFiles.every((file) => /^[0-9a-f]{64}$/.test(file.sha256)),
    );
    assert.ok(blue(await readBannerPixel(png.file, 400, 260, 100)));
    assert.ok(red(await readBannerPixel(png.file, 500, 260, 100)));
    assert.ok(blue(await readBannerPixel(png.file, 1500, 260, 100)));
    assert.equal(await audioDigest(png.file), sound);
    const changed = await expectStatus(
      await post(
        'renders',
        {
          ...input,
          banner: { ...banner, rect: { ...banner.rect, y: 300 } },
          idempotencyKey: 'transparent-banner',
        },
        true,
      ),
      409,
      'reject changed banner with the same key',
    );
    assert.equal(
      ((await changed.json()) as { code: string }).code,
      'IDEMPOTENCY_CONFLICT',
    );

    const still = await render({
      ...input,
      banner: {
        ...banner,
        material: { kind: 'frame', artifactId: frame.id },
        timing: { mode: 'all' },
      },
    });
    assert.ok(green(await readBannerPixel(still.file, 100, 260, 100)));
    assert.equal(await audioDigest(still.file), sound);

    const material = {
      kind: 'video',
      artifactId: videoId,
      startMs: 300,
      key: { color: '00ff00', similarity: 0.2, blend: 0 },
    } as const;
    const video = await render({ ...input, banner: { ...banner, material } });
    assert.ok(blue(await readBannerPixel(video.file, 400, 260, 100)));
    assert.ok(magenta(await readBannerPixel(video.file, 900, 260, 100)));
    assert.ok(blue(await readBannerPixel(video.file, 900, 225, 70)));
    assert.ok(green(await readBannerPixel(video.file, 900, 70, 100)));
    assert.ok(blue(await readBannerPixel(video.file, 1500, 260, 100)));
    assert.equal(await audioDigest(video.file), sound);
    const tooShort = await expectStatus(
      await post(
        'renders',
        {
          ...input,
          banner: { ...banner, material: { ...material, startMs: 1900 } },
        },
        true,
      ),
      400,
      'reject short key video before queuing',
    );
    assert.equal(
      ((await tooShort.json()) as { code: string }).code,
      'BANNER_VIDEO_TOO_SHORT',
    );
    for (const result of [png, still, video])
      assert.deepEqual(result.metadata.boundaries, {
        startMs: 0,
        endMs: 2000,
        durationMs: 2000,
      });

    const transcriptResponse = await expectStatus(
      await post('transcripts/import', {
        format: 'srt',
        content:
          '1\n00:00:00,200 --> 00:00:01,500\nДлинная русская реплика с переносом\n',
        timeBase: 'source',
        audioArtifactId: sourceId,
      }),
      201,
      'import ready captions',
    );
    const { id: transcriptId, revision } =
      (await transcriptResponse.json()) as { id: string; revision: number };
    const captioned = {
      ...input,
      startMs: 100,
      endMs: 1900,
      captions: { transcriptId, revision },
    };
    const overlap = await expectStatus(
      await post(
        'renders',
        {
          ...captioned,
          banner: {
            ...banner,
            rect: { x: 420, y: 1510, width: 240, height: 240 },
          },
        },
        true,
      ),
      422,
      'reject caption collision before queuing',
    );
    const rejected = (await overlap.json()) as {
      code: string;
      conflict: {
        startMs: number;
        endMs: number;
        suggestedRect: BannerSettings['rect'];
      };
    };
    assert.equal(rejected.code, 'CAPTION_BANNER_OVERLAP');
    assert.equal(rejected.conflict.startMs, 500);
    assert.equal(rejected.conflict.endMs, 1400);
    assert.ok(rejected.conflict.suggestedRect);
    const moved = await render({
      ...captioned,
      banner: { ...banner, rect: rejected.conflict.suggestedRect },
    });
    assert.deepEqual(moved.metadata.captions, { transcriptId, revision });
  });
});

test('keys the uploaded v3 video at two placements while preserving the main picture and sound', {
  skip: !base || !token || !bannerBase || !realBanner,
  timeout: 120_000,
}, async () => {
  if (!realBanner) throw new Error('missing v3 test input');
  const original = await readFile(realBanner);
  await withBannerWork(async ({ post, render, sourceId, workId, session }) => {
    const artifactId = await upload(session, workId, original, 'v3.mp4');
    const input = {
      sourceArtifactId: sourceId,
      startMs: 0,
      endMs: 2000,
      profile: 'vertical-360-preview',
    };
    const baseline = await render(input);
    const digest = await audioDigest(baseline.file);
    const material = {
      kind: 'video',
      artifactId,
      startMs: 850,
      key: { color: '00ff00', similarity: 0.26, blend: 0.05 },
    } as const;
    const placements = [
      {
        rect: { x: 600, y: 60, width: 360, height: 645 },
        colored: [250, 50],
        transparent: [250, 200],
      },
      {
        rect: { x: 690, y: 780, width: 240, height: 429 },
        colored: [270, 280],
        transparent: [270, 380],
      },
    ];
    for (const { rect, colored, transparent } of placements) {
      const result = await render({
        ...input,
        banner: {
          material,
          rect,
          timing: { mode: 'interval', startMs: 500, endMs: 1500 },
        },
      });
      assert.equal(await audioDigest(result.file), digest);
      assert.deepEqual(result.metadata.boundaries, {
        startMs: 0,
        endMs: 2000,
        durationMs: 2000,
      });
      const [x, y] = colored;
      assert.ok(blue(await readBannerPixel(result.file, 400, x, y)));
      assert.ok(!blue(await readBannerPixel(result.file, 800, x, y)));
      assert.ok(blue(await readBannerPixel(result.file, 1500, x, y)));
      assert.ok(
        blue(
          await readBannerPixel(
            result.file,
            800,
            transparent[0],
            transparent[1],
          ),
        ),
      );
      assert.ok(green(await readBannerPixel(result.file, 800, 75, 100)));
    }
    const tooShort = await expectStatus(
      await post(
        'renders',
        {
          ...input,
          banner: {
            material: { ...material, startMs: 5500 },
            rect: placements[0].rect,
            timing: { mode: 'interval', startMs: 500, endMs: 1500 },
          },
        },
        true,
      ),
      400,
      'reject a short v3 selection',
    );
    assert.equal(
      ((await tooShort.json()) as { code: string }).code,
      'BANNER_VIDEO_TOO_SHORT',
    );
  });
  assert.ok(original.equals(await readFile(realBanner)));
});
