import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const base = process.env.TEST_API_URL;
const token = process.env.TEST_OPERATOR_TOKEN;
const fixture = process.env.TEST_MEDIA_FIXTURE;
const timeoutMs = Number(process.env.TEST_BACKGROUND_TIMEOUT_MS ?? '20000');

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

test('background upload copy survives client disconnect and is read by run ID', {
  skip: !base || !token || !fixture,
}, async () => {
  if (!base || !token || !fixture)
    throw new Error('background copy settings required');
  const firstSession = await login();
  const workResponse = await fetch(`${base}/api/v1/works`, {
    method: 'POST',
    headers: firstSession.jsonHeaders,
    body: JSON.stringify({ title: 'Background copy API' }),
  });
  await expectStatus(workResponse, 201, 'create work');
  const work = (await workResponse.json()) as { id: string };
  const bytes = await readFile(fixture);
  const uploadResponse = await fetch(
    `${base}/api/v1/works/${work.id}/uploads`,
    {
      method: 'POST',
      headers: firstSession.jsonHeaders,
      body: JSON.stringify({
        filename: 'background.mp4',
        role: 'video',
        sizeBytes: bytes.length,
      }),
    },
  );
  await expectStatus(uploadResponse, 201, 'create upload');
  const upload = (await uploadResponse.json()) as {
    id: string;
    totalChunks: number;
    chunkSizeBytes: number;
  };
  for (let index = 0; index < upload.totalChunks; index += 1) {
    const start = index * upload.chunkSizeBytes;
    const chunk = bytes.subarray(
      start,
      Math.min(bytes.length, start + upload.chunkSizeBytes),
    );
    const response = await fetch(
      `${base}/api/v1/works/${work.id}/uploads/${upload.id}/chunks/${index}`,
      {
        method: 'PUT',
        headers: {
          ...firstSession.cookieHeaders,
          'Content-Type': 'application/octet-stream',
          'X-CSRF-Token': firstSession.jsonHeaders['X-CSRF-Token'],
          'X-Chunk-Sha256': createHash('sha256').update(chunk).digest('hex'),
        },
        body: chunk,
      },
    );
    await expectStatus(response, 200, `upload chunk ${index}`);
  }

  const completeResponse = await fetch(
    `${base}/api/v1/works/${work.id}/uploads/${upload.id}/complete`,
    {
      method: 'POST',
      headers: {
        ...firstSession.jsonHeaders,
        Prefer: 'respond-async',
      },
      body: '{}',
    },
  );
  await expectStatus(completeResponse, 202, 'accept background copy');
  const accepted = (await completeResponse.json()) as {
    runId: string;
    stepId: string;
    statusUrl: string;
  };
  assert.ok(accepted.runId);
  assert.ok(accepted.stepId);
  assert.equal(accepted.statusUrl, `/api/v1/runs/${accepted.runId}`);
  assert.equal(completeResponse.headers.get('location'), accepted.statusUrl);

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
    Date.now() + (Number.isFinite(timeoutMs) ? timeoutMs : 20_000);
  while (Date.now() < deadline) {
    const status = await fetch(`${base}${accepted.statusUrl}`, {
      headers: reopenedSession.cookieHeaders,
    });
    await expectStatus(status, 200, 'read background run');
    run = (await status.json()) as typeof run;
    if (run?.status === 'succeeded') break;
    if (run?.status === 'failed' || run?.status === 'cancelled') break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(
    run?.status,
    'succeeded',
    `copy did not finish: ${JSON.stringify(run)}`,
  );
  assert.equal(run?.id, accepted.runId);
  assert.equal(run?.workId, work.id);
  assert.equal(run?.operation, 'copy');
  assert.equal(run?.steps.length, 1);
  assert.equal(run?.steps[0]?.id, accepted.stepId);
  assert.equal(run?.steps[0]?.latestAttempt?.failureCode, null);
  const resultRef = run?.steps[0]?.acceptedResultRef;
  assert.ok(resultRef);
  assert.equal(resultRef.revision, 1);

  const content = await fetch(
    `${base}/api/v1/artifacts/${resultRef.id}/content`,
    { headers: reopenedSession.cookieHeaders },
  );
  await expectStatus(content, 200, 'read copied artifact');
  assert.deepEqual(Buffer.from(await content.arrayBuffer()), bytes);

  const repeated = await fetch(
    `${base}/api/v1/works/${work.id}/uploads/${upload.id}/complete`,
    {
      method: 'POST',
      headers: {
        ...reopenedSession.jsonHeaders,
        Prefer: 'respond-async',
      },
      body: '{}',
    },
  );
  await expectStatus(repeated, 202, 'repeat background copy');
  const repeatedResult = (await repeated.json()) as { runId: string };
  assert.equal(repeatedResult.runId, accepted.runId);
});
