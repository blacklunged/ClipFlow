import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createDefaultLayout } from '../modules/clips/composition/layout.js';

const base = process.env.TEST_API_URL;
const token = process.env.TEST_OPERATOR_TOKEN;
const fixture = process.env.TEST_VERTICAL_FIXTURE;
const timeoutMs = Number(process.env.TEST_BACKGROUND_TIMEOUT_MS ?? '30000');

type CompletedRenderRun = {
  status: string;
  steps: Array<{
    acceptedResultRef: { id: string; revision: number } | null;
    latestAttempt: { failureCode: string | null } | null;
  }>;
};

async function waitForRender(
  session: Awaited<ReturnType<typeof login>>,
  statusUrl: string,
  label: string,
): Promise<CompletedRenderRun> {
  let run: CompletedRenderRun | undefined;
  const deadline =
    Date.now() + (Number.isFinite(timeoutMs) ? timeoutMs : 30_000);
  while (Date.now() < deadline) {
    const status = await fetch(`${base}${statusUrl}`, {
      headers: session.cookieHeaders,
    });
    await expectStatus(status, 200, `read ${label} status`);
    run = (await status.json()) as CompletedRenderRun;
    if (
      run.status === 'succeeded' ||
      run.status === 'failed' ||
      run.status === 'cancelled'
    )
      return run;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${label} timed out: ${JSON.stringify(run)}`);
}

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

async function uploadVideo(
  session: Awaited<ReturnType<typeof login>>,
  workId: string,
  bytes: Buffer,
): Promise<string> {
  const create = await fetch(`${base}/api/v1/works/${workId}/uploads`, {
    method: 'POST',
    headers: session.jsonHeaders,
    body: JSON.stringify({
      filename: 'vertical.mp4',
      role: 'video',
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
  const sourceArtifactId = await uploadVideo(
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

  const captionedLayout = createDefaultLayout('circle');
  const captionedLayoutInput = {
    ...captionedInput,
    idempotencyKey: 'api-background-render-captioned-layout',
    layout: captionedLayout,
  };
  const captionedLayoutResponse = await fetch(renderPath, {
    method: 'POST',
    headers: asyncHeaders,
    body: JSON.stringify(captionedLayoutInput),
  });
  await expectStatus(captionedLayoutResponse, 202, 'accept captioned layout');
  const captionedLayoutAccepted = (await captionedLayoutResponse.json()) as {
    statusUrl: string;
  };
  const captionedLayoutRun = await waitForRender(
    reopenedSession,
    captionedLayoutAccepted.statusUrl,
    'captioned layout render',
  );
  assert.equal(
    captionedLayoutRun.status,
    'succeeded',
    `captioned layout render failed: ${JSON.stringify(captionedLayoutRun)}`,
  );
  const captionedLayoutRef = captionedLayoutRun.steps[0]?.acceptedResultRef;
  assert.ok(captionedLayoutRef);
  const captionedLayoutArtifactResponse = await fetch(
    `${base}/api/v1/artifacts/${captionedLayoutRef.id}`,
    { headers: reopenedSession.cookieHeaders },
  );
  await expectStatus(
    captionedLayoutArtifactResponse,
    200,
    'read captioned layout artifact',
  );
  const captionedLayoutArtifact =
    (await captionedLayoutArtifactResponse.json()) as {
      link: {
        metadata: {
          layout?: unknown;
          captions?: { transcriptId: string; revision: number };
          quality?: { passed?: boolean };
          boundaries?: { durationMs?: number };
        };
      };
    };
  assert.deepEqual(
    captionedLayoutArtifact.link.metadata.layout,
    captionedLayout,
  );
  assert.deepEqual(captionedLayoutArtifact.link.metadata.captions, {
    transcriptId: transcript.id,
    revision: transcript.revision,
  });
  assert.equal(captionedLayoutArtifact.link.metadata.quality?.passed, true);
  assert.equal(
    captionedLayoutArtifact.link.metadata.boundaries?.durationMs,
    1_000,
  );

  const artifactCount = async (): Promise<number> => {
    const listed = await fetch(`${base}/api/v1/works/${work.id}/artifacts`, {
      headers: reopenedSession.cookieHeaders,
    });
    await expectStatus(listed, 200, 'list work artifacts');
    return ((await listed.json()) as unknown[]).length;
  };
  const countBeforeVariants = await artifactCount();
  const contain = {
    ...createDefaultLayout('contain'),
    widthByWidth: 0.72,
    heightByHeight: 0.72,
    background: { kind: 'solid' as const, color: '#12ab34' },
  };
  const layouts = [
    { ...createDefaultLayout('cover'), zoom: 1.8, focusX: 0.63 },
    contain,
    createDefaultLayout('square'),
    createDefaultLayout('circle'),
  ];
  const variantArtifacts: { runId: string; id: string; sha256: string }[] = [];
  for (const [index, layout] of layouts.entries()) {
    const idempotencyKey = `api-background-render-layout-${index + 1}`;
    const layoutInput = { ...input, idempotencyKey, layout };
    const response = await fetch(renderPath, {
      method: 'POST',
      headers: asyncHeaders,
      body: JSON.stringify(layoutInput),
    });
    await expectStatus(response, 202, `accept layout variant ${index + 1}`);
    const acceptedLayout = (await response.json()) as {
      runId: string;
      statusUrl: string;
    };
    const completed = await waitForRender(
      reopenedSession,
      acceptedLayout.statusUrl,
      `layout variant ${index + 1}`,
    );
    assert.equal(
      completed.status,
      'succeeded',
      `layout variant ${index + 1} failed: ${JSON.stringify(completed)}`,
    );
    const ref = completed.steps[0]?.acceptedResultRef;
    assert.ok(ref);
    const responseArtifact = await fetch(`${base}/api/v1/artifacts/${ref.id}`, {
      headers: reopenedSession.cookieHeaders,
    });
    await expectStatus(
      responseArtifact,
      200,
      `read layout variant ${index + 1}`,
    );
    const saved = (await responseArtifact.json()) as {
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
    const expectedLayout =
      layout.kind === 'contain' && layout.background.kind === 'solid'
        ? {
            ...layout,
            background: {
              ...layout.background,
              color: layout.background.color.toUpperCase(),
            },
          }
        : layout;
    assert.deepEqual(saved.link.metadata.layout, expectedLayout);
    assert.equal(saved.link.metadata.quality?.passed, true);
    assert.equal(saved.link.metadata.boundaries?.durationMs, 1_000);
    assert.equal(saved.link.metadata.captions, undefined);
    variantArtifacts.push({
      runId: acceptedLayout.runId,
      id: ref.id,
      sha256: saved.sha256,
    });
  }
  assert.equal(variantArtifacts.length, 4);
  assert.equal(new Set(variantArtifacts.map(({ id }) => id)).size, 4);
  assert.equal(new Set(variantArtifacts.map(({ sha256 }) => sha256)).size, 4);
  assert.deepEqual(
    await artifactCount(),
    countBeforeVariants + 4,
    'the four selected variants create exactly four artifacts without ASR output',
  );

  const equivalentContain = {
    background: { color: '#12ab34', kind: 'solid' as const },
    heightByHeight: 0.72,
    kind: 'contain' as const,
    centerY: 0.5,
    centerX: 0.5,
    widthByWidth: 0.72,
  };
  const equivalentRepeat = await fetch(renderPath, {
    method: 'POST',
    headers: { ...reopenedSession.jsonHeaders, Prefer: 'respond-async' },
    body: JSON.stringify({
      ...input,
      idempotencyKey: 'api-background-render-layout-2',
      layout: equivalentContain,
    }),
  });
  await expectStatus(equivalentRepeat, 202, 'reuse canonical layout variant');
  assert.equal(
    ((await equivalentRepeat.json()) as { runId: string }).runId,
    variantArtifacts[1]?.runId,
  );
  const synchronousRepeat = await fetch(renderPath, {
    method: 'POST',
    headers: reopenedSession.jsonHeaders,
    body: JSON.stringify({
      ...input,
      idempotencyKey: 'api-background-render-layout-2',
      layout: equivalentContain,
    }),
  });
  await expectStatus(synchronousRepeat, 201, 'reuse layout synchronously');
  assert.equal(
    ((await synchronousRepeat.json()) as { artifact: { id: string } }).artifact
      .id,
    variantArtifacts[1]?.id,
  );
  const changedLayoutConflict = await fetch(renderPath, {
    method: 'POST',
    headers: { ...reopenedSession.jsonHeaders, Prefer: 'respond-async' },
    body: JSON.stringify({
      ...input,
      idempotencyKey: 'api-background-render-layout-2',
      layout: { ...contain, centerX: 0.48 },
    }),
  });
  await expectStatus(
    changedLayoutConflict,
    409,
    'reject changed layout variant',
  );
  assert.equal(
    ((await changedLayoutConflict.json()) as { code?: string }).code,
    'IDEMPOTENCY_CONFLICT',
  );

  const invalidLayout = {
    ...createDefaultLayout('square'),
    centerX: 0,
  };
  const rejectedLayout = await fetch(renderPath, {
    method: 'POST',
    headers: asyncHeaders,
    body: JSON.stringify({
      ...input,
      idempotencyKey: 'api-background-render-invalid-layout',
      layout: invalidLayout,
    }),
  });
  await expectStatus(
    rejectedLayout,
    400,
    'reject out-of-canvas layout before queue',
  );
  assert.equal(
    await artifactCount(),
    countBeforeVariants + 4,
    'invalid geometry does not create an artifact',
  );
});
