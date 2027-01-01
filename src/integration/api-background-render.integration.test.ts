import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runBoundedProcess } from '../infrastructure/process/bounded-process.js';
import type { RenderPreset } from '../modules/catalog/render-preset.js';
import { DEFAULT_WORKSPACE_SETTINGS } from '../modules/catalog/workspace-preset-settings.js';
import type { BannerSettings } from '../modules/clips/composition/banner-settings.js';
import type { InsertSettings } from '../modules/clips/composition/insert-settings.js';
import type { InsertSpan } from '../modules/clips/composition/insert-timing.js';
import {
  type CompositionLayout,
  createDefaultLayout,
} from '../modules/clips/composition/layout.js';
import type { RenderPlayback } from '../modules/clips/composition/playback.js';
import { DIRECT_PASS_THROUGH_PROFILE_ID } from '../modules/clips/direct/pass-through.js';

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
  role: 'video' | 'image' | 'audio' = 'video',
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
    captionStyle: {
      fontId: 'lato',
      fontSize: 48,
      wordHighlight: true,
    },
    framing: {
      mode: 'center',
      sourceWidth: 360,
      sourceHeight: 640,
      boxes: [{ startMs: 0, x: 78, y: 0, width: 203, height: 360 }],
    },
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
        captionStyle?: { fontId: string; fontSize: number };
        framing?: { mode: string };
      };
    };
  };
  assert.deepEqual(captionedArtifact.link.metadata.captions, {
    transcriptId: transcript.id,
    revision: transcript.revision,
  });
  assert.equal(captionedArtifact.link.metadata.captionStyle?.fontId, 'lato');
  assert.equal(captionedArtifact.link.metadata.captionStyle?.fontSize, 48);
  assert.equal(captionedArtifact.link.metadata.framing?.mode, 'center');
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
    body: JSON.stringify({
      ...captionedInput,
      captions: undefined,
      captionStyle: undefined,
      framing: undefined,
    }),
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

type WorkRenderScenario = (context: {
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

async function withRenderWork(
  source: string | undefined,
  visit: WorkRenderScenario,
): Promise<void> {
  if (!base || !source) throw new Error('render test settings required');
  const session = await login();
  const root = `${base}/api/v1`;
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-test-render-'));
  try {
    const workResponse = await fetch(`${root}/works`, {
      method: 'POST',
      headers: session.jsonHeaders,
      body: JSON.stringify({ title: 'Background composition render' }),
    });
    await expectStatus(workResponse, 201, 'create work');
    const { id: workId } = (await workResponse.json()) as { id: string };
    const sourceId = await upload(session, workId, await readFile(source));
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
        'enqueue render',
      );
      const { statusUrl } = (await accepted.json()) as { statusUrl: string };
      let run: BannerRun | undefined;
      const deadline = Date.now() + Math.max(timeoutMs, 90_000);
      while (Date.now() < deadline) {
        const response = await expectStatus(
          await fetch(`${base}${statusUrl}`, {
            headers: session.cookieHeaders,
          }),
          200,
          'read render status',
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
        'read artifact',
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
        'read render bytes',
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

test('layout variants persist canonically and are bound to render idempotency', {
  skip: !base || !token || !fixture,
  timeout: 240_000,
}, async () => {
  await withRenderWork(fixture, async ({ post, session, sourceId, workId }) => {
    if (!base) throw new Error('API settings required');
    const input = {
      sourceArtifactId: sourceId,
      startMs: 0,
      endMs: 1_000,
      profile: 'vertical-360-preview',
    };
    const contain = {
      kind: 'contain' as const,
      centerX: 0.5,
      centerY: 0.5,
      widthByWidth: 0.72,
      heightByHeight: 0.72,
      background: { kind: 'solid', color: '#12ab34' },
    } satisfies CompositionLayout;
    const layouts: CompositionLayout[] = [
      { kind: 'cover', zoom: 1.8, focusX: 0.63, focusY: 0.5 },
      contain,
      createDefaultLayout('square'),
      createDefaultLayout('circle'),
    ];
    const artifactPath = `${base}/api/v1/artifacts`;
    const listArtifacts = async (): Promise<unknown[]> => {
      const response = await expectStatus(
        await fetch(`${base}/api/v1/works/${workId}/artifacts`, {
          headers: session.cookieHeaders,
        }),
        200,
        'list work artifacts',
      );
      return (await response.json()) as unknown[];
    };
    const initialArtifactCount = (await listArtifacts()).length;
    const variants: Array<{
      runId: string;
      id: string;
      sha256: string;
    }> = [];

    for (const [index, layout] of layouts.entries()) {
      const idempotencyKey = `api-a10-layout-${index + 1}`;
      const acceptedResponse = await expectStatus(
        await post('renders', { ...input, idempotencyKey, layout }, true),
        202,
        `accept layout variant ${index + 1}`,
      );
      const accepted = (await acceptedResponse.json()) as {
        runId: string;
        statusUrl: string;
      };
      let run: BannerRun | undefined;
      const deadline = Date.now() + Math.max(timeoutMs, 90_000);
      while (Date.now() < deadline) {
        const response = await expectStatus(
          await fetch(`${base}${accepted.statusUrl}`, {
            headers: session.cookieHeaders,
          }),
          200,
          `read layout variant ${index + 1}`,
        );
        run = (await response.json()) as BannerRun;
        if (['succeeded', 'failed', 'cancelled'].includes(run.status)) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(
        run?.status,
        'succeeded',
        `layout variant ${index + 1} failed: ${JSON.stringify(run)}`,
      );
      const ref = run?.steps[0]?.acceptedResultRef;
      assert.ok(ref);
      const artifactResponse = await expectStatus(
        await fetch(`${artifactPath}/${ref.id}`, {
          headers: session.cookieHeaders,
        }),
        200,
        `read layout artifact ${index + 1}`,
      );
      const artifact = (await artifactResponse.json()) as {
        sha256: string;
        link: {
          metadata: {
            layout?: unknown;
            quality?: { passed?: boolean };
            boundaries?: { durationMs?: number };
            captions?: unknown;
          };
        };
      };
      const expected =
        layout.kind === 'contain' && layout.background.kind === 'solid'
          ? {
              ...layout,
              background: {
                ...layout.background,
                color: layout.background.color.toUpperCase(),
              },
            }
          : layout;
      assert.deepEqual(artifact.link.metadata.layout, expected);
      assert.equal(artifact.link.metadata.quality?.passed, true);
      assert.equal(artifact.link.metadata.boundaries?.durationMs, 1_000);
      assert.equal(artifact.link.metadata.captions, undefined);
      variants.push({ runId: accepted.runId, ...ref, sha256: artifact.sha256 });
    }

    assert.equal(new Set(variants.map(({ id }) => id)).size, layouts.length);
    assert.equal(
      new Set(variants.map(({ sha256 }) => sha256)).size,
      layouts.length,
    );
    assert.equal(
      (await listArtifacts()).length,
      initialArtifactCount + layouts.length,
    );

    const equivalentContain = {
      background: { color: '#12AB34', kind: 'solid' as const },
      heightByHeight: 0.72,
      kind: 'contain' as const,
      centerY: 0.5,
      centerX: 0.5,
      widthByWidth: 0.72,
    };
    const repeated = await expectStatus(
      await post(
        'renders',
        {
          ...input,
          idempotencyKey: 'api-a10-layout-2',
          layout: equivalentContain,
        },
        true,
      ),
      202,
      'reuse canonical layout variant',
    );
    assert.equal(
      ((await repeated.json()) as { runId: string }).runId,
      variants[1]?.runId,
    );
    const synchronous = await expectStatus(
      await post('renders', {
        ...input,
        idempotencyKey: 'api-a10-layout-2',
        layout: equivalentContain,
      }),
      201,
      'reuse layout variant synchronously',
    );
    assert.equal(
      ((await synchronous.json()) as { artifact: { id: string } }).artifact.id,
      variants[1]?.id,
    );

    const conflict = await expectStatus(
      await post(
        'renders',
        {
          ...input,
          idempotencyKey: 'api-a10-layout-2',
          layout: { ...contain, centerX: 0.48 },
        },
        true,
      ),
      409,
      'reject changed layout with the same key',
    );
    assert.equal(
      ((await conflict.json()) as { code?: string }).code,
      'IDEMPOTENCY_CONFLICT',
    );

    const invalid = await expectStatus(
      await post(
        'renders',
        {
          ...input,
          idempotencyKey: 'api-a10-invalid-layout',
          layout: { ...createDefaultLayout('square'), centerX: 0 },
        },
        true,
      ),
      400,
      'reject out-of-canvas layout before queue',
    );
    assert.equal(
      ((await invalid.json()) as { code?: string }).code,
      'INVALID_LAYOUT',
    );
    assert.equal(
      (await listArtifacts()).length,
      initialArtifactCount + layouts.length,
    );
  });
});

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

function withBannerWork(visit: WorkRenderScenario): Promise<void> {
  return withRenderWork(bannerBase, visit);
}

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
      422,
      'reject malformed insertion alongside a banner',
    );
    assert.equal(
      ((await rejectedInsert.json()) as { code: string }).code,
      'INVALID_INSERTION',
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

const insertBase = process.env.TEST_INSERT_BASE_FIXTURE;
const silentInsert = process.env.TEST_SILENT_INSERT_FIXTURE;
const realInsert = process.env.TEST_REAL_INSERT_VIDEO;

test('keeps the original and selected caption revision for preview and final', {
  skip: !base || !token || !bannerBase || !pngFixture,
  timeout: 120_000,
}, async () => {
  if (!bannerBase || !pngFixture) throw new Error('missing edit fixtures');
  await withRenderWork(
    bannerBase,
    async ({ render, post, sourceId, session, workId }) => {
      const background = await readFile(pngFixture);
      const backgroundId = await upload(
        session,
        workId,
        background,
        'background.png',
        'image',
      );
      const backgroundHash = createHash('sha256')
        .update(background)
        .digest('hex');
      const imported = await expectStatus(
        await post('transcripts/import', {
          format: 'srt',
          content: '1\n00:00:01,400 --> 00:00:02,100\nПосле вставки.\n',
          timeBase: 'source',
          audioArtifactId: sourceId,
        }),
        201,
        'import the selected captions',
      );
      const { id: transcriptId, revision } = (await imported.json()) as {
        id: string;
        revision: number;
      };
      const insertion = {
        artifactId: sourceId,
        startMs: 0,
        endMs: 400,
        punchlineMs: 1000,
        leadMs: 0,
        captions: 'off',
        audio: 'source',
      } satisfies InsertSettings;
      const input = {
        sourceArtifactId: sourceId,
        startMs: 0,
        endMs: 2400,
        insertion,
        captions: { transcriptId, revision },
        layout: {
          ...createDefaultLayout('circle'),
          background: {
            kind: 'image',
            artifactId: backgroundId,
            sha256: backgroundHash,
            fit: 'cover',
            focusX: 0.5,
            focusY: 0.5,
          },
        },
      };
      const preview = await render({
        ...input,
        profile: 'vertical-360-preview',
      });
      await expectStatus(
        await fetch(
          `${base}/api/v1/works/${workId}/transcripts/${transcriptId}`,
          {
            method: 'PATCH',
            headers: session.jsonHeaders,
            body: JSON.stringify({
              expectedRevision: revision,
              segments: [
                { startMs: 1400, endMs: 2100, text: 'Новая редакция.' },
              ],
            }),
          },
        ),
        200,
        'edit captions after preview',
      );
      const final = await render({
        ...input,
        profile: 'vertical-1080-v1',
        idempotencyKey: 'pinned-edit-final',
      });
      const { profileRef: previewProfile, ...previewEdit } = preview.metadata
        .editSpec as Record<string, unknown>;
      const { profileRef: finalProfile, ...finalEdit } = final.metadata
        .editSpec as Record<string, unknown>;
      assert.equal(previewProfile, 'vertical-360-preview');
      assert.equal(finalProfile, 'vertical-1080-v1');
      assert.deepEqual(finalEdit, previewEdit);
      assert.equal(finalEdit.sourceArtifactId, sourceId);
      assert.deepEqual(finalEdit.layout, input.layout);
      assert.deepEqual(final.metadata.captions, { transcriptId, revision });
      assert.match(String(preview.metadata.assSha256), /^[a-f0-9]{64}$/);
      assert.equal(final.metadata.assSha256, preview.metadata.assSha256);
      for (const result of [preview, final]) {
        assert.equal(await captionPixels(result.file, 1200), 0);
        assert.ok((await captionPixels(result.file, 1950)) > 20);
      }
      const inputs = finalEdit.inputFiles as { id: string; sha256: string }[];
      assert.deepEqual(
        inputs.map(({ id }) => id),
        [sourceId, backgroundId],
      );
      assert.equal(
        inputs[0]?.sha256,
        createHash('sha256')
          .update(await readFile(bannerBase))
          .digest('hex'),
      );
      assert.equal(inputs[1]?.sha256, backgroundHash);
    },
  );
});

test('renders the same 50-second insert map in preview and final without ASR', {
  skip: !base || !token || !insertBase || !silentInsert,
  timeout: 240_000,
}, async () => {
  if (!silentInsert) throw new Error('missing silent insert');
  await withRenderWork(
    insertBase,
    async ({ render, post, sourceId, session, workId }) => {
      const insertion = {
        artifactId: sourceId,
        startMs: 30000,
        endMs: 35000,
        punchlineMs: 140000,
        leadMs: 0,
        captions: 'off',
        audio: 'source',
      } satisfies InsertSettings;
      const input = {
        sourceArtifactId: sourceId,
        startMs: 120000,
        endMs: 165000,
        insertion,
      };
      const preview = await render({
        ...input,
        profile: 'vertical-360-preview',
      });
      const final = await render({
        ...input,
        profile: 'vertical-1080-v1',
        idempotencyKey: 'midroll-final',
      });
      for (const [result, factor] of [
        [preview, 1],
        [final, 3],
      ] as const) {
        const spec = result.metadata.editSpec as {
          outputDurationMs: number;
          timeMap: InsertSpan[];
          effects: { punchlineOutputMs: number }[];
        };
        assert.equal(spec.outputDurationMs, 50000);
        assert.equal(spec.effects[0]?.punchlineOutputMs, 25000);
        assert.deepEqual(result.metadata.insertionInterval, {
          startMs: 20000,
          endMs: 25000,
        });
        assert.deepEqual(result.metadata.insertionVideoTiming, {
          framesPerSecond: 30,
          entryFrame: 600,
          exitFrame: 750,
          outputFrames: 1500,
        });
        assert.deepEqual(
          spec.timeMap.map(({ role, sourceStartMs, sourceEndMs }) => [
            role,
            sourceStartMs,
            sourceEndMs,
          ]),
          [
            ['main', 120000, 140000],
            ['insert', 30000, 35000],
            ['main', 140000, 165000],
          ],
        );
        const { observed } = result.metadata.quality as {
          observed: { durationMs: number };
        };
        assert.equal(observed.durationMs, 50000);
        assert.ok(
          blue(
            await readBannerPixel(
              result.file,
              19950,
              180 * factor,
              300 * factor,
            ),
          ),
        );
        assert.ok(
          red(
            await readBannerPixel(
              result.file,
              20000,
              180 * factor,
              300 * factor,
            ),
          ),
        );
        assert.ok(
          red(
            await readBannerPixel(
              result.file,
              24950,
              180 * factor,
              300 * factor,
            ),
          ),
        );
        const [r, g, b] = await readBannerPixel(
          result.file,
          25000,
          180 * factor,
          300 * factor,
        );
        assert.ok(r > 140 && g > 140 && b < 100);
      }
      const retry = await render({
        ...input,
        profile: 'vertical-1080-v1',
        idempotencyKey: 'midroll-final',
      });
      assert.equal(retry.id, final.id);
      const changed = await expectStatus(
        await post(
          'renders',
          {
            ...input,
            profile: 'vertical-1080-v1',
            idempotencyKey: 'midroll-final',
            insertion: { ...insertion, leadMs: 500 },
          },
          true,
        ),
        409,
        'reject changed insert under an existing key',
      );
      assert.equal(
        ((await changed.json()) as { code: string }).code,
        'IDEMPOTENCY_CONFLICT',
      );

      const silentId = await upload(
        session,
        workId,
        await readFile(silentInsert),
        'silent.mp4',
      );
      const silentSettings = {
        ...insertion,
        artifactId: silentId,
        startMs: 0,
        endMs: 1000,
        leadMs: 500,
      };
      const missingAudio = await expectStatus(
        await post(
          'renders',
          {
            ...input,
            insertion: silentSettings,
          },
          true,
        ),
        422,
        'require an explicit silence policy',
      );
      assert.equal(
        ((await missingAudio.json()) as { code: string }).code,
        'INSERT_AUDIO_MISSING',
      );
      const musicFixture = process.env.TEST_WORKSPACE_AUDIO;
      let audioMix: RenderPreset['audioMix'] = null;
      if (musicFixture) {
        const bytes = await readFile(musicFixture);
        const artifactId = await upload(
          session,
          workId,
          bytes,
          'music.wav',
          'audio',
        );
        audioMix = {
          source: {
            gainDb: 0,
            normalize: false,
            levelChanges: [],
            muteIntervals: [],
            fades: [],
          },
          music: {
            artifactId,
            sha256: createHash('sha256').update(bytes).digest('hex'),
            offsetMs: 0,
            loop: true,
            gainDb: 0,
            ducking: null,
          },
        };
      }
      const profiles = audioMix
        ? (['vertical-360-preview', 'vertical-1080-v1'] as const)
        : (['vertical-360-preview'] as const);
      for (const profile of profiles) {
        const silent = await render({
          ...input,
          startMs: 138000,
          endMs: 142000,
          profile,
          insertion: { ...silentSettings, audio: 'silence' },
          ...(audioMix ? { audioMix } : {}),
        });
        assert.deepEqual(silent.metadata.insertionInterval, {
          startMs: 1500,
          endMs: 2500,
        });
        assert.ok((await audioRms(silent.file, 500)) > 500);
        assert.ok((await audioRms(silent.file, 1800)) < 20);
        assert.ok((await audioRms(silent.file, 3000)) > 500);
      }
    },
  );
});

test('projects an explicitly selected caption revision and blocks an unverified cut', {
  skip: !base || !token || !insertBase || !silentInsert,
  timeout: 120_000,
}, async () => {
  if (!silentInsert)
    throw new Error('missing independent caption source fixture');
  await withRenderWork(
    insertBase,
    async ({ render, post, sourceId, session, workId }) => {
      const captionsFrom = async (
        content: string,
        audioArtifactId = sourceId,
      ) => {
        const response = await expectStatus(
          await post('transcripts/import', {
            format: 'srt',
            content,
            timeBase: 'source',
            audioArtifactId,
          }),
          201,
          'import captions',
        );
        const { id, revision } = (await response.json()) as {
          id: string;
          revision: number;
        };
        return { transcriptId: id, revision };
      };
      const clips = {
        sourceArtifactId: sourceId,
        startMs: 137000,
        endMs: 148000,
        profile: 'vertical-360-preview',
        insertion: {
          artifactId: sourceId,
          startMs: 30000,
          endMs: 35000,
          punchlineMs: 140000,
          leadMs: 0,
          captions: 'off',
          audio: 'source',
        } satisfies InsertSettings,
      };
      const ready = await captionsFrom(
        '1\n00:00:31,000 --> 00:00:32,000\nВставка\n\n2\n00:02:25,000 --> 00:02:27,000\nПосле вставки\n',
      );
      const otherId = await upload(
        session,
        workId,
        await readFile(silentInsert),
        'unrelated.mp4',
      );
      const unrelatedCaptions = await captionsFrom(
        '1\n00:00:00,100 --> 00:00:00,500\nДругой исходник\n',
        otherId,
      );
      const rejectedSource = await expectStatus(
        await post('renders', { ...clips, captions: unrelatedCaptions }, true),
        422,
        'require captions for the main source',
      );
      assert.equal(
        ((await rejectedSource.json()) as { field: string }).field,
        'captions.transcriptId',
      );
      const plain = await render(clips);
      const mainOnly = await render({ ...clips, captions: ready });
      const withInsert = await render({
        ...clips,
        captions: ready,
        insertion: { ...clips.insertion, captions: 'source' },
      });
      assert.equal(await captionPixels(mainOnly.file, 4500), 0);
      assert.ok((await captionPixels(withInsert.file, 4500)) > 20);
      assert.equal(await captionPixels(plain.file, 13500), 0);
      assert.ok((await captionPixels(mainOnly.file, 13500)) > 20);
      assert.deepEqual(mainOnly.metadata.captions, ready);

      const straddles = await captionsFrom(
        '1\n00:02:19,700 --> 00:02:20,400\nРеплика попала на стык\n',
      );
      const invalid = await expectStatus(
        await post('renders', { ...clips, captions: straddles }, true),
        422,
        'require a safe caption boundary',
      );
      const failure = (await invalid.json()) as {
        code: string;
        conflict: { cueIndex: number; boundarySourceMs: number };
      };
      assert.equal(failure.code, 'CAPTION_INSERT_BOUNDARY');
      assert.equal(failure.conflict.cueIndex, 0);
      assert.equal(failure.conflict.boundarySourceMs, 140000);
      const moved = await render({
        ...clips,
        captions: straddles,
        insertion: { ...clips.insertion, leadMs: 500 },
      });
      assert.deepEqual(moved.metadata.insertionInterval, {
        startMs: 2500,
        endMs: 7500,
      });
      assert.equal(
        (moved.metadata.insertion as InsertSettings).punchlineMs,
        140000,
      );
    },
  );
});

async function captionPixels(file: string, startMs: number) {
  const size = 240 * 100;
  const result = await runBoundedProcess(
    process.env.CLIPFLOW_FFMPEG_BIN ?? 'ffmpeg',
    [
      '-v',
      'error',
      '-ss',
      String(startMs / 1000),
      '-i',
      file,
      '-vf',
      'scale=360:640,format=rgb24,crop=240:100:60:500',
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { timeoutMs: 10_000, maxStdoutBytes: size * 3, maxStderrBytes: 8192 },
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.length, size * 3);
  let count = 0;
  for (let offset = 0; offset < result.stdout.length; offset += 3)
    if (
      result.stdout[offset] > 170 &&
      result.stdout[offset + 1] > 170 &&
      result.stdout[offset + 2] > 170
    )
      count++;
  return count;
}

async function audioRms(file: string, startMs: number) {
  const result = await runBoundedProcess(
    process.env.CLIPFLOW_FFMPEG_BIN ?? 'ffmpeg',
    [
      '-v',
      'error',
      '-ss',
      String(startMs / 1000),
      '-i',
      file,
      '-vn',
      '-t',
      '0.2',
      '-ac',
      '1',
      '-ar',
      '8000',
      '-f',
      's16le',
      'pipe:1',
    ],
    { timeoutMs: 10_000, maxStdoutBytes: 3300, maxStderrBytes: 8192 },
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.length, 3200);
  let squares = 0;
  for (let offset = 0; offset < result.stdout.length; offset += 2)
    squares += result.stdout.readInt16LE(offset) ** 2;
  return Math.sqrt(squares / (result.stdout.length / 2));
}

test('plays the uploaded midroll over the paused scene and resumes it after six seconds', {
  skip: !base || !token || !insertBase || !realInsert,
  timeout: 120_000,
}, async () => {
  if (!realInsert) throw new Error('missing real midroll');
  await withRenderWork(
    insertBase,
    async ({ render, sourceId, session, workId }) => {
      const bytes = await readFile(realInsert);
      const artifactId = await upload(
        session,
        workId,
        bytes,
        'vee-midroll-chromakey-final.mp4',
      );
      const configuration = {
        sourceArtifactId: sourceId,
        startMs: 138000,
        endMs: 142000,
        insertion: {
          artifactId,
          startMs: 0,
          endMs: 6000,
          punchlineMs: 140000,
          leadMs: 0,
          audio: 'source',
          captions: 'off',
          chromaKey: {
            rect: { x: 0, y: 420, width: 1080, height: 1080 },
            key: { color: 'db00dd', similarity: 0.14, blend: 0 },
          },
        } satisfies InsertSettings,
      };
      for (const [profile, scale] of [
        ['vertical-360-preview', 1],
        ['vertical-1080-v1', 3],
      ] as const) {
        const result = await render({ ...configuration, profile });
        const spec = result.metadata.editSpec as {
          outputDurationMs: number;
          inputFiles: { id: string; sha256: string }[];
        };
        assert.equal(spec.outputDurationMs, 10000);
        assert.equal(
          (result.metadata.quality as { observed: { durationMs: number } })
            .observed.durationMs,
          10000,
        );
        assert.deepEqual(result.metadata.insertionVideoTiming, {
          framesPerSecond: 30,
          entryFrame: 60,
          exitFrame: 240,
          outputFrames: 300,
        });
        assert.equal(
          spec.inputFiles.find(({ id }) => id === artifactId)?.sha256,
          createHash('sha256').update(bytes).digest('hex'),
        );
        assert.deepEqual(result.metadata.insertionInterval, {
          startMs: 2000,
          endMs: 8000,
        });
        assert.ok(
          blue(
            await readBannerPixel(result.file, 1950, 16 * scale, 280 * scale),
          ),
        );
        assert.ok(
          blue(
            await readBannerPixel(result.file, 3000, 16 * scale, 280 * scale),
          ),
        );
        assert.ok(
          blue(
            await readBannerPixel(result.file, 7500, 16 * scale, 280 * scale),
          ),
        );
        assert.ok(
          !blue(
            await readBannerPixel(result.file, 3000, 180 * scale, 320 * scale),
          ),
        );
        const [r, g, b] = await readBannerPixel(
          result.file,
          8000,
          16 * scale,
          280 * scale,
        );
        assert.ok(r > 140 && g > 140 && b < 100);
        assert.ok((await audioRms(result.file, 2500)) > 50);
        assert.ok((await audioRms(result.file, 7400)) < 20);
        assert.ok((await audioRms(result.file, 8300)) > 500);
      }
    },
  );
});

test('uses cached A09 words only for the unchanged accepted caption revision', {
  skip: !base || !token || !insertBase || process.env.TEST_ASR_MODE !== 'fake',
  timeout: 120_000,
}, async () => {
  await withRenderWork(
    insertBase,
    async ({ render, post, sourceId, session, workId }) => {
      const workUrl = `${base}/api/v1/works/${workId}`;
      const dispatched = await expectStatus(
        await fetch(`${workUrl}/recognition/execute`, {
          method: 'POST',
          headers: {
            ...session.jsonHeaders,
            'Idempotency-Key': 'a12-verified-words',
          },
          body: JSON.stringify({
            sourceArtifactId: sourceId,
            mode: 'selection',
            trackIndex: 0,
            startMs: 1000,
            endMs: 2000,
          }),
        }),
        202,
        'run isolated fake ASR for trusted timings',
      );
      const { operation } = (await dispatched.json()) as {
        operation: { id: string };
      };
      let recognized:
        | {
            status: string;
            resultRef: { transcriptId: string; revision: number } | null;
          }
        | undefined;
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const current = await expectStatus(
          await fetch(`${workUrl}/recognition/operations/${operation.id}`, {
            headers: session.cookieHeaders,
          }),
          200,
          'poll fake ASR operation',
        );
        recognized = (await current.json()) as NonNullable<typeof recognized>;
        if (['succeeded', 'failed', 'cancelled'].includes(recognized.status))
          break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(recognized?.status, 'succeeded');
      const captions = recognized.resultRef;
      assert.ok(captions);
      const insertion = {
        artifactId: sourceId,
        startMs: 30000,
        endMs: 31000,
        punchlineMs: 1250,
        leadMs: 0,
        audio: 'source',
        captions: 'off',
      } satisfies InsertSettings;
      const input = {
        sourceArtifactId: sourceId,
        startMs: 500,
        endMs: 2000,
        profile: 'vertical-360-preview',
        insertion,
        captions,
      };
      const accepted = await render(input);
      assert.ok((await captionPixels(accepted.file, 650)) > 20);
      assert.equal(await captionPixels(accepted.file, 1000), 0);
      assert.ok((await captionPixels(accepted.file, 1850)) > 20);

      const withinWord = await expectStatus(
        await post(
          'renders',
          {
            ...input,
            insertion: { ...insertion, punchlineMs: 1400 },
          },
          true,
        ),
        422,
        'reject a cut inside a recognized word',
      );
      assert.equal(
        ((await withinWord.json()) as { code: string }).code,
        'CAPTION_INSERT_BOUNDARY',
      );

      const updated = await expectStatus(
        await fetch(`${workUrl}/transcripts/${captions.transcriptId}`, {
          method: 'PATCH',
          headers: session.jsonHeaders,
          body: JSON.stringify({
            expectedRevision: captions.revision,
            segments: [
              { startMs: 1100, endMs: 1500, text: 'Изменённая реплика.' },
            ],
          }),
        }),
        200,
        'save a new caption revision',
      );
      const { revision } = (await updated.json()) as { revision: number };
      const untrusted = await expectStatus(
        await post(
          'renders',
          {
            ...input,
            captions: { ...captions, revision },
          },
          true,
        ),
        422,
        'reject use of old words with changed text',
      );
      assert.equal(
        ((await untrusted.json()) as { code: string }).code,
        'CAPTION_INSERT_BOUNDARY',
      );
    },
  );
});

test('episode selection saves scenes and framing for portrait renders with or without a midroll', {
  skip: !base || !token || !process.env.TEST_EPISODE_SOURCE,
  timeout: 120_000,
}, async () => {
  const filename = process.env.TEST_EPISODE_SOURCE;
  const insertionFile = process.env.TEST_SILENT_INSERT_FIXTURE;
  assert.ok(filename && insertionFile);
  const session = await login();
  const created = await fetch(`${base}/api/v1/works`, {
    method: 'POST',
    headers: session.jsonHeaders,
    body: JSON.stringify({ title: 'Episode selection' }),
  });
  await expectStatus(created, 201, 'episode work');
  const { id } = (await created.json()) as { id: string };
  const workUrl = `${base}/api/v1/works/${id}`;
  const sourceArtifactId = await upload(
    session,
    id,
    await readFile(filename),
    'episode.mp4',
  );
  const imported = await fetch(`${workUrl}/transcripts/import`, {
    method: 'POST',
    headers: session.jsonHeaders,
    body: JSON.stringify({
      audioArtifactId: sourceArtifactId,
      format: 'srt',
      timeBase: 'source',
      content:
        '1\n00:00:01,000 --> 00:00:03,000\nПервая сцена.\n\n2\n00:00:05,000 --> 00:00:08,000\nКонец первой сцены.\n\n3\n00:02:00,000 --> 00:02:02,000\nВторая сцена.\n\n4\n00:02:04,000 --> 00:02:08,000\nДругой финал.\n',
    }),
  });
  await expectStatus(imported, 201, 'import episode transcript');
  const transcript = (await imported.json()) as {
    id: string;
    revision: number;
  };
  const caption = {
    transcriptId: transcript.id,
    revision: transcript.revision,
  };
  const selection = {
    ...caption,
    sourceArtifactId,
    genre: 'series',
    framing: 'center',
    count: 2,
    minSeconds: 5,
    maxSeconds: 10,
  };
  const queue = () =>
    fetch(`${workUrl}/episode-selections`, {
      method: 'POST',
      headers: { ...session.jsonHeaders, 'Idempotency-Key': 'episode-fixture' },
      body: JSON.stringify(selection),
    });
  const submitted = await queue();
  await expectStatus(submitted, 202, 'queue episode selection');
  const accepted = (await submitted.json()) as {
    runId: string;
    statusUrl: string;
  };
  const repeated = await queue();
  await expectStatus(repeated, 202, 'reuse episode request');
  assert.equal(
    ((await repeated.json()) as { runId: string }).runId,
    accepted.runId,
  );
  const reopened = await login();

  async function waitForResult(statusUrl: string) {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const response = await fetch(`${base}${statusUrl}`, {
        headers: reopened.cookieHeaders,
      });
      await expectStatus(response, 200, 'read episode run');
      const run = (await response.json()) as {
        status: string;
        steps: {
          acceptedResultRef?: { id: string };
          latestAttempt?: { failureCode: string };
        }[];
      };
      if (run.status === 'succeeded')
        return run.steps[0]?.acceptedResultRef?.id;
      assert.notEqual(
        run.status,
        'failed',
        run.steps[0]?.latestAttempt?.failureCode,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('Episode run timed out');
  }

  await waitForResult(accepted.statusUrl);
  const stored = await fetch(`${workUrl}/highlights`, {
    headers: reopened.cookieHeaders,
  });
  await expectStatus(stored, 200, 'list selected scenes');
  const scenes = (
    (await stored.json()) as Array<{
      startMs: number;
      endMs: number;
      selectionRunId: string;
      framing: { mode: string; boxes: unknown[] };
    }>
  ).sort((a, b) => a.startMs - b.startMs);
  assert.deepEqual(
    scenes.map(({ startMs, endMs }) => [startMs, endMs]),
    [
      [1000, 8000],
      [120000, 128000],
    ],
  );
  assert.ok(
    scenes.every(
      (scene) =>
        scene.selectionRunId === accepted.runId &&
        scene.framing.mode === 'center' &&
        scene.framing.boxes.length === 1,
    ),
  );
  const first = scenes[0];
  assert.ok(first);
  const insertArtifactId = await upload(
    reopened,
    id,
    await readFile(insertionFile),
    'midroll.mp4',
  );
  const common = {
    sourceArtifactId,
    startMs: first.startMs,
    endMs: first.endMs,
    framing: first.framing,
    profile: 'vertical-360-preview',
    layout: { kind: 'cover', focusX: 0.5, focusY: 0.5, zoom: 1 },
    captions: caption,
    captionStyle: {
      fontId: 'dejavu-sans',
      fontSize: 84,
      singleLine: true,
      splitLongCues: true,
      wordHighlight: true,
    },
  };
  for (const withMidroll of [false, true]) {
    const response = await fetch(`${workUrl}/renders`, {
      method: 'POST',
      headers: { ...reopened.jsonHeaders, Prefer: 'respond-async' },
      body: JSON.stringify({
        ...common,
        idempotencyKey: `episode-render-${withMidroll}`,
        ...(withMidroll
          ? {
              insertion: {
                artifactId: insertArtifactId,
                startMs: 0,
                endMs: 600,
                punchlineMs: 4000,
                leadMs: 0,
                audio: 'silence',
                captions: 'off',
              },
            }
          : {}),
      }),
    });
    await expectStatus(response, 202, 'queue episode render');
    const { statusUrl } = (await response.json()) as { statusUrl: string };
    const artifactId = await waitForResult(statusUrl);
    assert.ok(artifactId);
    const assetsResponse = await fetch(`${workUrl}/artifacts`, {
      headers: reopened.cookieHeaders,
    });
    const assets = (await assetsResponse.json()) as Array<{
      artifact: { id: string };
      link: {
        metadata: {
          boundaries: { durationMs: number };
          insertion?: unknown;
          quality: { passed: boolean };
        };
      };
    }>;
    const rendered = assets.find(({ artifact }) => artifact.id === artifactId);
    assert.ok(rendered?.link.metadata.quality.passed);
    assert.equal(
      rendered.link.metadata.boundaries.durationMs,
      withMidroll ? 7600 : 7000,
    );
    assert.equal(Boolean(rendered.link.metadata.insertion), withMidroll);
  }
});

test('workspace keeps a preset, renders two scenes, and retains publication history after MP4 removal', {
  skip:
    !base ||
    !token ||
    !process.env.TEST_EPISODE_SOURCE ||
    !process.env.TEST_WORKSPACE,
  timeout: 180_000,
}, async () => {
  const session = await login();

  async function api<T>(
    url: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET',
    body?: unknown,
    expected = method === 'POST' ? 201 : 200,
  ) {
    const response = await fetch(`${base}/api/v1${url}`, {
      method,
      headers: method === 'GET' ? session.cookieHeaders : session.jsonHeaders,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    await expectStatus(response, expected, `${method} ${url}`);
    return (await response.json()) as T;
  }

  type Scene = {
    id: string;
    startMs: number;
    endMs: number;
    errorCode: string | null;
    status: string;
    artifactId: string | null;
    versionId: string | null;
  };
  type WorkspaceRun = {
    run: { id: string; status: string };
    presetSnapshot: { version: number };
    settings: { workspace: { autoRender: boolean } };
    scenes: Scene[];
  };

  const work = await api<{ id: string }>('/works', 'POST', {
    title: 'Выпуск для фронтенда',
  });
  const sourceBytes = await readFile(process.env.TEST_EPISODE_SOURCE as string);
  const sourceId = await upload(
    session,
    work.id,
    sourceBytes,
    'workspace-episode.mp4',
  );
  const materialsWork = await api<{ id: string }>('/works', 'POST', {
    title: 'Материалы для фронтенда',
  });
  const imageBytes = await readFile(process.env.TEST_BANNER_FIXTURE as string);
  const imageId = await upload(
    session,
    materialsWork.id,
    imageBytes,
    'workspace-background.png',
    'image',
  );
  const insertBytes = await readFile(
    process.env.TEST_SILENT_INSERT_FIXTURE as string,
  );
  const insertId = await upload(
    session,
    materialsWork.id,
    insertBytes,
    'workspace-insert.mp4',
  );

  await api(
    `/works/${materialsWork.id}/media/${imageId}/link`,
    'POST',
    {
      role: 'image',
      catalogKind: 'material',
      materialRole: 'background',
    },
    200,
  );
  const sources =
    await api<Array<{ artifact: { id: string }; thumbnailUrl: string }>>(
      '/media?kind=source',
    );
  const entry = sources.find(({ artifact }) => artifact.id === sourceId);
  assert.ok(entry);
  const thumbnail = await fetch(`${base}${entry.thumbnailUrl}`, {
    headers: session.cookieHeaders,
  });
  await expectStatus(thumbnail, 200, 'source thumbnail');
  assert.match(thumbnail.headers.get('Content-Type') ?? '', /^image\/jpeg/);
  assert.ok(
    (await thumbnail.arrayBuffer()).byteLength < sourceBytes.byteLength,
  );
  await expectStatus(
    await fetch(`${base}${entry.thumbnailUrl}`),
    401,
    'thumbnail authorization',
  );

  const transcript = await api<{ id: string; revision: number }>(
    `/works/${work.id}/transcripts/import`,
    'POST',
    {
      format: 'srt',
      timeBase: 'source',
      audioArtifactId: sourceId,
      content:
        '1\n00:00:01,000 --> 00:00:03,000\nПервая сцена.\n\n2\n00:00:05,000 --> 00:00:08,000\nКонец первой сцены.\n\n3\n00:02:00,000 --> 00:02:02,000\nВторая сцена.\n\n4\n00:02:04,000 --> 00:02:08,000\nДругой финал.\n',
    },
  );
  type SavedPreset = {
    workId: string;
    snapshot: { id: string; version: number };
  };
  const draft: Omit<RenderPreset, 'version'> = {
    id: 'workspace-episode-test',
    processingPresetId: 'series-story-scene-v1',
    processingPresetVersion: 1,
    renderProfile: 'vertical-1080-v1',
    layers: [
      {
        role: 'background',
        artifactId: imageId,
        sha256: createHash('sha256').update(imageBytes).digest('hex'),
        startMs: null,
        endMs: null,
      },
    ],
    captions: { enabled: false, styleId: null },
    audioMix: null,
    workspace: {
      ...DEFAULT_WORKSPACE_SETTINGS,
      title: 'Тест нового пресета',
      sceneCount: 2,
      minDurationMs: 5000,
      maxDurationMs: 10000,
      layout: { ...DEFAULT_WORKSPACE_SETTINGS.layout, kind: 'circle' },
    },
  };
  const first = await api<SavedPreset>('/workspace/presets', 'POST', {
    preset: draft,
  });
  const input = {
    sourceWorkId: work.id,
    sourceArtifactId: sourceId,
    presetWorkId: first.workId,
    presetId: first.snapshot.id,
    presetVersion: first.snapshot.version,
    transcript: { transcriptId: transcript.id, revision: transcript.revision },
  };
  const initial = await api<WorkspaceRun>('/workspace/runs', 'POST', input);
  const runUrl = `/workspace/runs/${initial.run.id}`;

  async function waitForWorkspace(
    url: string,
    desired: string,
    permitFailure = false,
  ) {
    const deadline = Date.now() + 85_000;
    while (Date.now() < deadline) {
      const current = await api<WorkspaceRun>(url);
      if (current.run.status === desired) return current;
      if (!permitFailure)
        assert.notEqual(current.run.status, 'failed', JSON.stringify(current));
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error(`Timed out waiting for ${desired} at ${url}`);
  }
  const marked = await waitForWorkspace(runUrl, 'ready');
  assert.deepEqual(
    marked.scenes.map(({ startMs, endMs }) => [startMs, endMs]),
    [
      [1000, 8000],
      [120000, 128000],
    ],
  );
  const sound = await readFile(process.env.TEST_WORKSPACE_AUDIO as string);
  const soundId = await upload(
    session,
    materialsWork.id,
    sound,
    'music.wav',
    'audio',
  );
  const next = await api<SavedPreset>('/workspace/presets', 'POST', {
    workId: first.workId,
    preset: {
      ...draft,
      processingPresetId:
        process.env.TEST_ASR_MODE === 'fake'
          ? 'standup-highlights-v1'
          : draft.processingPresetId,
      workspace: { ...draft.workspace, autoRender: true },
      audioMix: {
        source: {
          gainDb: -3,
          normalize: false,
          levelChanges: [],
          muteIntervals: [],
          fades: [],
        },
        music: {
          artifactId: soundId,
          sha256: createHash('sha256').update(sound).digest('hex'),
          offsetMs: 0,
          loop: true,
          gainDb: -18,
          ducking: null,
        },
      },
    },
  });
  assert.equal(next.snapshot.version, first.snapshot.version + 1);
  const reopened = await api<WorkspaceRun>(runUrl);
  assert.equal(reopened.presetSnapshot.version, first.snapshot.version);
  assert.equal(reopened.settings.workspace.autoRender, false);

  const [firstScene, secondScene] = marked.scenes;
  const effects = {
    varyVideo: true,
    playback: { speed: 0.95, pitchSemitones: 1 },
    captionStyle: {
      fontId: 'dejavu-sans',
      fontSize: 64,
      wordHighlight: false,
      anchorX: 0.35,
      anchorY: 0.6,
      singleWord: true,
    },
  };
  const insertion = {
    role: 'insert',
    artifactId: insertId,
    sha256: createHash('sha256').update(insertBytes).digest('hex'),
    startMs: 0,
    endMs: 400,
  };
  await api(`${runUrl}/scenes`, 'PATCH', {
    scenes: [
      {
        id: secondScene.id,
        overrides: {
          settings: { insertAtMs: 3000, ...effects },
          captions: { enabled: true, styleId: null },
          layers: [...draft.layers, insertion],
        },
      },
    ],
  });
  const preview = await api<{
    runId: string;
    stepId: string;
    untimedCaptionCues?: boolean;
  }>(`${runUrl}/previews`, 'POST', { sceneId: secondScene.id });
  assert.equal(preview.untimedCaptionCues, true);
  let previewArtifactId: string | undefined;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const render = await api<{
      status: string;
      steps: Array<{
        acceptedResultRef?: { id: string };
        latestAttempt?: { failureCode: string };
      }>;
    }>(`/runs/${preview.runId}`);
    assert.notEqual(
      render.status,
      'failed',
      render.steps[0]?.latestAttempt?.failureCode,
    );
    previewArtifactId = render.steps[0]?.acceptedResultRef?.id;
    if (render.status === 'succeeded') break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.ok(previewArtifactId);
  const previewFile = await fetch(
    `${base}/api/v1/artifacts/${previewArtifactId}/content`,
    {
      headers: { ...session.cookieHeaders, Range: 'bytes=0-63' },
    },
  );
  await expectStatus(previewFile, 206, 'preview partial playback');
  assert.equal((await previewFile.arrayBuffer()).byteLength, 64);

  await api(`${runUrl}/scenes`, 'PATCH', {
    scenes: [
      {
        id: secondScene.id,
        overrides: {
          settings: { insertAtMs: 9000 },
          layers: [...draft.layers, insertion],
        },
      },
    ],
  });
  await api(`${runUrl}/renders`, 'POST', {
    sceneIds: [firstScene.id, secondScene.id],
  });
  const firstAttempt = await waitForWorkspace(runUrl, 'failed', true);
  assert.ok(firstAttempt.scenes[0].versionId);
  assert.equal(firstAttempt.scenes[1].status, 'failed');
  await api(`${runUrl}/scenes`, 'PATCH', {
    scenes: [
      {
        id: secondScene.id,
        overrides: {
          settings: { insertAtMs: 3000, ...effects },
          captions: { enabled: true, styleId: null },
          layers: [...draft.layers, insertion],
        },
      },
    ],
  });
  await api(`${runUrl}/renders`, 'POST', {
    sceneIds: [firstScene.id, secondScene.id],
  });
  const complete = await waitForWorkspace(runUrl, 'completed');
  assert.ok(
    complete.scenes.every(
      ({ versionId, artifactId }) => versionId && artifactId,
    ),
  );
  assert.equal(complete.scenes[0].versionId, firstAttempt.scenes[0].versionId);
  const [clip, editedClip] = complete.scenes;
  const runVersions = await api<Array<{ version: { id: string } }>>(
    `/publishing/review?state=all&runId=${encodeURIComponent(initial.run.id)}&query=workspace-episode.mp4`,
  );
  assert.deepEqual(
    runVersions.map(({ version }) => version.id).sort(),
    [clip.versionId, editedClip.versionId].sort(),
  );

  const readComposition = async (artifactId: string) => {
    const detail = await api<{
      link: {
        metadata: {
          layout: { kind: string };
          insertion?: { punchlineMs: number };
          playback?: RenderPlayback;
          videoVariation?: { seed: number };
          captionStyle?: Partial<typeof effects.captionStyle>;
        };
      };
    }>(`/artifacts/${artifactId}`);
    return detail.link.metadata;
  };
  const firstComposition = await readComposition(clip.artifactId as string);
  const secondComposition = await readComposition(
    editedClip.artifactId as string,
  );
  const previewComposition = await readComposition(previewArtifactId);
  assert.equal(firstComposition.layout.kind, 'circle');
  assert.deepEqual(secondComposition.layout, firstComposition.layout);
  assert.equal(firstComposition.insertion, undefined);
  assert.deepEqual(secondComposition.insertion, previewComposition.insertion);
  assert.equal(firstComposition.playback?.speed, 1);
  assert.equal(secondComposition.playback?.speed, effects.playback.speed);
  for (const { playback } of [firstComposition, secondComposition]) {
    assert.ok(playback);
    assert.equal(playback.audioProfile, 'room-v1');
    const shift = Math.abs(playback.pitchSemitones);
    assert.ok(shift >= 0.4 && shift <= 0.7);
  }
  assert.deepEqual(previewComposition.playback, secondComposition.playback);
  assert.ok(Number.isInteger(previewComposition.videoVariation?.seed));
  assert.ok(Number.isInteger(secondComposition.videoVariation?.seed));
  assert.equal(secondComposition.captionStyle?.anchorX, 0.35);
  assert.equal(secondComposition.captionStyle?.anchorY, 0.6);
  assert.equal(secondComposition.captionStyle?.singleWord, true);
  assert.equal(
    secondComposition.insertion?.punchlineMs,
    secondScene.startMs + 3000,
  );
  assert.ok(clip.versionId && clip.artifactId);
  const versionPath = `/publishing/clip-versions/${clip.versionId}`;
  const version = await api<{ version: { id: string; sha256: string } }>(
    versionPath,
  );
  const poster = await fetch(`${base}/api/v1${versionPath}/thumbnail`, {
    headers: session.cookieHeaders,
  });
  await expectStatus(poster, 200, 'version poster');
  assert.equal(poster.headers.get('Content-Type'), 'image/jpeg');
  assert.ok((await poster.arrayBuffer()).byteLength < 512 * 1024);
  const approved = await api<{ sha256: string }>(
    `${versionPath}/review`,
    'POST',
    { decision: 'approved' },
  );
  assert.equal(approved.sha256, version.version.sha256);
  const file = await fetch(`${base}/api/v1${versionPath}/content?download=1`, {
    headers: session.cookieHeaders,
  });
  await expectStatus(file, 200, 'download approved clip');
  assert.equal(
    createHash('sha256')
      .update(Buffer.from(await file.arrayBuffer()))
      .digest('hex'),
    approved.sha256,
  );

  const channel = await api<{ id: string }>('/publishing/channels', 'POST', {
    displayName: 'Канал стендовой проверки',
    externalChannelId: 'UC0000000000000000000000',
  });
  await api(`/publishing/channels/${channel.id}`, 'PATCH', {
    currentCampaign: 'Кампания стендовой проверки',
    channelUrl: null,
  });
  const publication = await api<{ id: string }>(
    '/publishing/publications',
    'POST',
    {
      versionId: clip.versionId,
      accountId: channel.id,
      publishedUrl: 'https://example.test/clipflow-manual-publication',
      publishedAt: new Date().toISOString(),
    },
  );
  const removed = await api<{ status: string }>(
    `${versionPath}/media`,
    'DELETE',
  );
  assert.equal(removed.status, 'deleted');
  await expectStatus(
    await fetch(`${base}/api/v1${versionPath}/content`, {
      headers: session.cookieHeaders,
    }),
    404,
    'removed version cannot be downloaded',
  );
  await expectStatus(
    await fetch(`${base}/api/v1${versionPath}/thumbnail`, {
      headers: session.cookieHeaders,
    }),
    404,
    'removed version poster is inaccessible',
  );
  const history = await api<
    Array<{
      id: string;
      campaign: string;
      mediaRemoved: boolean;
      publishedUrl: string;
    }>
  >(`/publishing/publications?accountId=${encodeURIComponent(channel.id)}`);
  const savedPublication = history.find(({ id }) => id === publication.id);
  assert.equal(
    savedPublication?.publishedUrl,
    'https://example.test/clipflow-manual-publication',
  );
  assert.equal(savedPublication?.campaign, 'Кампания стендовой проверки');
  assert.equal(savedPublication?.mediaRemoved, true);

  await expectStatus(
    await fetch(`${base}/api/v1/media/${sourceId}`, {
      method: 'DELETE',
      headers: session.jsonHeaders,
    }),
    409,
    'shared source cannot be removed',
  );
  const free = Buffer.alloc(20);
  free.writeUInt32BE(free.length, 0);
  free.write('free', 4);
  free.write('workspace-qc', 8);
  const unused = await upload(
    session,
    materialsWork.id,
    Buffer.concat([await readFile(fixture as string), free]),
    'unused-workspace-source.mp4',
  );
  await api(`/media/${unused}`, 'DELETE');
  await expectStatus(
    await fetch(`${base}/api/v1/artifacts/${unused}/content`, {
      headers: session.cookieHeaders,
    }),
    404,
    'removed unused source is inaccessible',
  );

  const { transcript: _transcript, ...freshInput } = input;
  const automatic = await api<WorkspaceRun>('/workspace/runs', 'POST', {
    ...(process.env.TEST_ASR_MODE === 'fake' ? freshInput : input),
    presetVersion: next.snapshot.version,
  });
  if (process.env.TEST_ASR_MODE === 'fake')
    assert.equal(automatic.run.status, 'recognizing');
  const autoComplete = await waitForWorkspace(
    `/workspace/runs/${automatic.run.id}`,
    'completed',
  );
  assert.equal(autoComplete.scenes.length, 2);
  assert.ok(autoComplete.scenes.every(({ versionId }) => versionId));

  const wholeWork = await api<{ id: string }>('/works', 'POST', {
    title: 'Готовое смешное видео',
  });
  const wholeSource = await upload(
    session,
    wholeWork.id,
    await readFile(fixture as string),
    'whole.mp4',
  );
  const wholePreset = await api<SavedPreset>('/workspace/presets', 'POST', {
    preset: {
      ...draft,
      id: 'workspace-whole-test',
      processingPresetId: 'funny-direct-v1',
      workspace: { ...draft.workspace, title: 'Круг для готового ролика' },
    },
  });
  const whole = await api<WorkspaceRun>('/workspace/runs', 'POST', {
    sourceWorkId: wholeWork.id,
    sourceArtifactId: wholeSource,
    presetWorkId: wholePreset.workId,
    presetId: wholePreset.snapshot.id,
    presetVersion: wholePreset.snapshot.version,
  });
  const wholePath = `/workspace/runs/${whole.run.id}`;
  assert.equal(whole.run.status, 'ready');
  assert.equal(whole.scenes.length, 1);
  assert.equal(whole.scenes[0].startMs, 0);
  await api(`${wholePath}/renders`, 'POST', { sceneIds: [whole.scenes[0].id] });
  const wholeResult = await waitForWorkspace(wholePath, 'completed');
  assert.ok(wholeResult.scenes[0].artifactId);
  assert.notEqual(wholeResult.scenes[0].artifactId, wholeSource);
  const wholeComposition = await readComposition(
    wholeResult.scenes[0].artifactId as string,
  );
  assert.equal(wholeComposition.layout.kind, 'circle');

  const wholeVersionId = wholeResult.scenes[0].versionId;
  assert.ok(wholeVersionId);
  const wholeVersionPath = `/publishing/clip-versions/${wholeVersionId}`;
  await api(`${wholeVersionPath}/review`, 'POST', { decision: 'approved' });
  await api(`${wholePath}/scenes`, 'PATCH', {
    scenes: [{ id: whole.scenes[0].id, endMs: whole.scenes[0].endMs - 200 }],
  });
  await api(`${wholePath}/renders`, 'POST', { sceneIds: [whole.scenes[0].id] });
  const revised = await waitForWorkspace(wholePath, 'completed');
  assert.notEqual(revised.scenes[0].versionId, wholeVersionId);

  const revisions = await api<
    Array<{
      version: {
        id: string;
        revision: number;
        review: { decision: string } | null;
      };
    }>
  >(`${wholeVersionPath}/history`);
  assert.deepEqual(
    revisions.map(({ version }) => [
      version.id,
      version.revision,
      version.review?.decision ?? null,
    ]),
    [
      [revised.scenes[0].versionId, 2, null],
      [wholeVersionId, 1, 'approved'],
    ],
  );

  const passThroughPreset = await api<SavedPreset>(
    '/workspace/presets',
    'POST',
    {
      preset: {
        ...draft,
        id: 'workspace-pass-through-test',
        processingPresetId: 'funny-direct-v1',
        renderProfile: DIRECT_PASS_THROUGH_PROFILE_ID,
        layers: [],
        workspace: {
          ...DEFAULT_WORKSPACE_SETTINGS,
          title: 'Готовое видео без оформления',
        },
      },
    },
  );
  const runPassThrough = async () => {
    const attempt = await api<WorkspaceRun>('/workspace/runs', 'POST', {
      sourceWorkId: wholeWork.id,
      sourceArtifactId: wholeSource,
      presetWorkId: passThroughPreset.workId,
      presetId: passThroughPreset.snapshot.id,
      presetVersion: passThroughPreset.snapshot.version,
    });
    const path = `/workspace/runs/${attempt.run.id}`;
    await api(`${path}/renders`, 'POST', { sceneIds: [attempt.scenes[0].id] });
    const { scenes } = await waitForWorkspace(path, 'completed');
    assert.ok(scenes[0].versionId);
    return scenes[0];
  };
  const passThrough = await runPassThrough();
  assert.equal(passThrough.artifactId, wholeSource);
  const repeated = await runPassThrough();
  assert.notEqual(repeated.versionId, passThrough.versionId);
  assert.notEqual(repeated.artifactId, wholeSource);
});
