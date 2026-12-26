import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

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
});
