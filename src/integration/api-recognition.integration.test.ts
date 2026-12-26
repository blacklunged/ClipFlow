import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import postgres from 'postgres';

const base = process.env.TEST_API_URL;
const token = process.env.TEST_OPERATOR_TOKEN;
const databaseUrl = process.env.TEST_DATABASE_URL;
const mediaFixture = process.env.TEST_MULTI_AUDIO_FIXTURE;

async function expectStatus(
  response: Response,
  status: number,
  label: string,
): Promise<Response> {
  if (response.status !== status)
    assert.fail(
      `${label}: expected HTTP ${status}, got ${response.status}: ${await response.text()}`,
    );
  return response;
}

async function expectError(
  response: Response,
  status: number,
  code: string,
  label: string,
): Promise<void> {
  await expectStatus(response, status, label);
  const payload = (await response.json()) as { code?: string };
  assert.equal(payload.code, code, label);
}

async function login(): Promise<{
  readonly cookie: string;
  readonly csrfToken: string;
}> {
  if (!base || !token) throw new Error('API recognition settings required');
  const response = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  await expectStatus(response, 201, 'login');
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const session = (await response.json()) as { csrfToken: string };
  return { cookie, csrfToken: session.csrfToken };
}

async function createWork(
  session: { readonly cookie: string; readonly csrfToken: string },
  title: string,
): Promise<string> {
  if (!base) throw new Error('API base required');
  const response = await fetch(`${base}/api/v1/works`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: session.cookie,
      'X-CSRF-Token': session.csrfToken,
    },
    body: JSON.stringify({ title }),
  });
  await expectStatus(response, 201, 'create work');
  return ((await response.json()) as { id: string }).id;
}

async function uploadMedia(
  session: { readonly cookie: string; readonly csrfToken: string },
  workId: string,
  fixture: string,
): Promise<string> {
  if (!base) throw new Error('API base required');
  const bytes = await readFile(fixture);
  const headers = {
    'Content-Type': 'application/json',
    Cookie: session.cookie,
    'X-CSRF-Token': session.csrfToken,
  };
  const uploadResponse = await fetch(`${base}/api/v1/works/${workId}/uploads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      filename: 'episode-multi-track.mp4',
      role: 'video',
      sizeBytes: bytes.length,
    }),
  });
  await expectStatus(uploadResponse, 201, 'create multi-track upload');
  const upload = (await uploadResponse.json()) as {
    id: string;
    missingChunks: number[];
    chunkSizeBytes: number;
  };
  for (const index of upload.missingChunks) {
    const start = index * upload.chunkSizeBytes;
    const chunkResponse = await fetch(
      `${base}/api/v1/works/${workId}/uploads/${upload.id}/chunks/${index}`,
      {
        method: 'PUT',
        headers: {
          Cookie: session.cookie,
          'Content-Type': 'application/octet-stream',
          'X-CSRF-Token': session.csrfToken,
        },
        body: bytes.subarray(start, start + upload.chunkSizeBytes),
      },
    );
    await expectStatus(chunkResponse, 200, `upload chunk ${index}`);
  }
  const completeResponse = await fetch(
    `${base}/api/v1/works/${workId}/uploads/${upload.id}/complete`,
    { method: 'POST', headers, body: '{}' },
  );
  await expectStatus(completeResponse, 201, 'complete multi-track upload');
  const completed = (await completeResponse.json()) as {
    media: { artifact: { id: string } };
  };
  return completed.media.artifact.id;
}

function priceMicros(durationMs: number): bigint {
  return (BigInt(durationMs) * 4_300n + 59_999n) / 60_000n;
}

function formatUsd(micros: bigint): string {
  const whole = micros / 1_000_000n;
  const fraction = (micros % 1_000_000n).toString().padStart(6, '0');
  return `${whole}.${fraction}`;
}

test('plans full and selected recognition scopes and keeps manual import available without a provider', {
  skip: !base || !token || !databaseUrl || !mediaFixture,
}, async () => {
  if (!base || !token || !databaseUrl || !mediaFixture)
    throw new Error('API recognition settings required');
  const session = await login();
  const workId = await createWork(session, 'A09.08 recognition scope');
  const sourceArtifactId = await uploadMedia(session, workId, mediaFixture);
  const db = postgres(databaseUrl);
  try {
    const planUrl = (query: string) =>
      `${base}/api/v1/works/${workId}/recognition/plan?${query}`;
    const sourceQuery = `sourceArtifactId=${encodeURIComponent(sourceArtifactId)}`;

    const unauthenticated = await fetch(planUrl(`${sourceQuery}&mode=full`));
    await expectStatus(unauthenticated, 401, 'unauthenticated plan');

    const fullResponse = await fetch(planUrl(`${sourceQuery}&mode=full`), {
      headers: { Cookie: session.cookie },
    });
    await expectStatus(fullResponse, 200, 'full plan');
    const full = (await fullResponse.json()) as {
      source: { artifactId: string; durationMs: number; filename: string };
      tracks: Array<{
        trackIndex: number;
        streamIndex: number;
        label: string;
      }>;
      selectedTrack: { trackIndex: number; streamIndex: number };
      scope: {
        mode: string;
        startMs: number;
        endMs: number;
        durationMs: number;
      };
      estimate: {
        status: string;
        currency: string;
        amount: string;
        amountMicros: string;
      };
      provider: { available: boolean; reason: string };
      manualImportAvailable: boolean;
    };
    assert.equal(full.source.artifactId, sourceArtifactId);
    assert.equal(full.tracks.length, 2);
    assert.notEqual(full.tracks[0]?.streamIndex, full.tracks[1]?.streamIndex);
    assert.match(full.tracks[0]?.label ?? '', /дорожка 0 · поток \d+/);
    assert.equal(full.selectedTrack.trackIndex, 0);
    assert.equal(full.scope.mode, 'full');
    assert.equal(full.scope.startMs, 0);
    assert.equal(full.scope.endMs, full.source.durationMs);
    assert.equal(full.scope.durationMs, full.source.durationMs);
    assert.equal(full.estimate.status, 'estimated');
    assert.equal(full.estimate.currency, 'USD');
    assert.equal(
      full.estimate.amountMicros,
      priceMicros(full.scope.durationMs).toString(),
    );
    assert.equal(
      full.estimate.amount,
      formatUsd(priceMicros(full.scope.durationMs)),
    );
    assert.equal(full.provider.available, false);
    assert.equal(full.provider.reason, 'PROVIDER_NOT_CONFIGURED');
    assert.equal(full.manualImportAvailable, true);

    const selectionQuery = `${sourceQuery}&mode=selection&trackIndex=1&startMs=200&endMs=1200`;
    const selectionResponse = await fetch(planUrl(selectionQuery), {
      headers: { Cookie: session.cookie },
    });
    await expectStatus(selectionResponse, 200, 'selection plan');
    const selection = (await selectionResponse.json()) as typeof full;
    assert.equal(selection.scope.mode, 'selection');
    assert.equal(selection.scope.startMs, 200);
    assert.equal(selection.scope.endMs, 1_200);
    assert.equal(selection.scope.durationMs, 1_000);
    assert.equal(selection.selectedTrack.trackIndex, 1);
    assert.equal(
      selection.selectedTrack.streamIndex,
      full.tracks[1]?.streamIndex,
    );
    assert.equal(selection.estimate.amountMicros, '72');
    assert.equal(selection.estimate.amount, '0.000072');
    assert.equal(selection.manualImportAvailable, true);

    await expectError(
      await fetch(
        planUrl(`${sourceQuery}&mode=selection&startMs=1200&endMs=1200`),
        { headers: { Cookie: session.cookie } },
      ),
      422,
      'INVALID_RANGE',
      'empty selection',
    );
    await expectError(
      await fetch(
        planUrl(
          `${sourceQuery}&mode=selection&startMs=100&endMs=${full.source.durationMs + 1}`,
        ),
        { headers: { Cookie: session.cookie } },
      ),
      422,
      'INVALID_RANGE',
      'selection beyond source',
    );
    await expectError(
      await fetch(
        planUrl(`${sourceQuery}&mode=selection&startMs=1.5&endMs=1200`),
        { headers: { Cookie: session.cookie } },
      ),
      422,
      'INVALID_RANGE',
      'fractional selection bound',
    );
    await expectError(
      await fetch(planUrl(`${sourceQuery}&mode=full&trackIndex=`), {
        headers: { Cookie: session.cookie },
      }),
      400,
      'INVALID_TRACK_SELECTION',
      'empty track selector',
    );
    await expectError(
      await fetch(planUrl(`${sourceQuery}&mode=full&trackIndex=9`), {
        headers: { Cookie: session.cookie },
      }),
      422,
      'AUDIO_TRACK_NOT_FOUND',
      'missing track',
    );

    const executeBody = JSON.stringify({
      sourceArtifactId,
      mode: 'selection',
      trackIndex: 1,
      startMs: 200,
      endMs: 1_200,
      budgetId: 'budget-integration-1',
    });
    const executeHeaders = {
      'Content-Type': 'application/json',
      Cookie: session.cookie,
      'X-CSRF-Token': session.csrfToken,
    };
    const noCsrf = await fetch(
      `${base}/api/v1/works/${workId}/recognition/execute`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: session.cookie,
        },
        body: executeBody,
      },
    );
    await expectStatus(noCsrf, 403, 'execute without CSRF');

    const noIdempotency = await fetch(
      `${base}/api/v1/works/${workId}/recognition/execute`,
      { method: 'POST', headers: executeHeaders, body: executeBody },
    );
    await expectError(
      noIdempotency,
      400,
      'INVALID_RECOGNITION_REQUEST',
      'execute without idempotency key',
    );

    const providerUnavailable = await fetch(
      `${base}/api/v1/works/${workId}/recognition/execute`,
      {
        method: 'POST',
        headers: {
          ...executeHeaders,
          'Idempotency-Key': `execute-${randomUUID()}`,
        },
        body: executeBody,
      },
    );
    await expectError(
      providerUnavailable,
      503,
      'RECOGNITION_PROVIDER_NOT_CONFIGURED',
      'execute without provider',
    );
    const operationRows = await db`
      SELECT count(*)::int AS count
      FROM recognition_operations
      WHERE work_id = ${workId}`;
    assert.equal(operationRows[0]?.count, 0);

    const manualResponse = await fetch(
      `${base}/api/v1/works/${workId}/transcripts/import`,
      {
        method: 'POST',
        headers: executeHeaders,
        body: JSON.stringify({
          format: 'srt',
          content: '1\n00:00:00,200 --> 00:00:01,000\nРучной маршрут\n',
          timeBase: 'source',
          audioArtifactId: sourceArtifactId,
        }),
      },
    );
    await expectStatus(manualResponse, 201, 'manual import without provider');
    const imported = (await manualResponse.json()) as { revision: number };
    assert.equal(imported.revision, 1);
  } finally {
    await db.end();
  }
});

test('returns durable operation status, reconciliation state and expense with ownership checks', {
  skip: !base || !token || !databaseUrl,
}, async () => {
  if (!base || !token || !databaseUrl)
    throw new Error('API recognition operation settings required');
  const session = await login();
  const workId = await createWork(session, 'A09.08 operation view');
  const otherWorkId = await createWork(session, 'A09.08 other work');
  const suffix = randomUUID();
  const budgetId = `budget-recognition-${suffix}`;
  const operationId = `recognition-operation-${suffix}`;
  const reserveId = `reserve-recognition-${suffix}`;
  const db = postgres(databaseUrl);
  try {
    await db`
      INSERT INTO budgets
        (id, scope, period_start, period_end, currency, limit_micros)
      VALUES
        (${budgetId}, ${`provider:deepgram:${suffix}`},
         '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', 'USD', 1000000)`;
    await db`
      INSERT INTO recognition_operations
        (id, actor_id, work_id, request_key, request_fingerprint, budget_id,
         request_payload, currency, estimated_micros, state,
         reconciliation_status, provider_request_id, error_code,
         dispatched_at)
      VALUES
        (${operationId}, 'operator-1', ${workId}, ${`request-${suffix}`},
         ${'a'.repeat(64)}, ${budgetId},
         ${db.json({
           identity: {
             sourceArtifactId: 'source-operation-1',
             sourceSha256: 'b'.repeat(64),
             audioRef: 'artifact:operation:track:0:stream:1',
             trackIndex: 0,
             streamIndex: 1,
             language: 'ru',
             contractVersion: 'deepgram-contract-v1',
             normalizationVersion: 'deepgram-normalization-v1',
             asr: {
               provider: 'deepgram',
               endpoint: 'https://api.deepgram.com/v1/listen',
               model: 'nova-3',
               options: {
                 smart_format: true,
                 utterances: true,
                 utt_split: 0.8,
                 mip_opt_out: true,
               },
             },
           },
           intervals: [{ startMs: 200, endMs: 1200 }],
           estimate: { currency: 'USD', amountMicros: '72' },
         })},
         'USD', 72, 'uncertain', 'pending', 'provider-request-1',
         'ADAPTER_OUTCOME_UNCERTAIN', now())`;
    await db`
      INSERT INTO cost_entries
        (id, operation_id, kind, status, actor_id, work_id, budget_id, currency,
         amount_micros, request_fingerprint, evidence, metadata)
      VALUES
        (${reserveId}, ${operationId}, 'reserve', 'active', 'operator-1',
         ${workId}, ${budgetId}, 'USD', 72, ${'c'.repeat(64)},
         ${db.json({ source: 'recognition-estimate' })},
         ${db.json({ provider: 'deepgram', model: 'nova-3' })})`;

    const operationUrl = `${base}/api/v1/works/${workId}/recognition/operations/${operationId}`;
    const unauthenticated = await fetch(operationUrl);
    await expectStatus(unauthenticated, 401, 'unauthenticated operation');

    const response = await fetch(operationUrl, {
      headers: { Cookie: session.cookie },
    });
    await expectStatus(response, 200, 'read operation');
    const operation = (await response.json()) as {
      id: string;
      state: string;
      reconciliationStatus: string;
      providerRequestId: string;
      expense: {
        state: string;
        currency: string;
        estimateMicros: string;
        reserveMicros: string;
        actualMicros: string | null;
      };
      manualImportAvailable: boolean;
    };
    assert.equal(operation.id, operationId);
    assert.equal(operation.state, 'uncertain');
    assert.equal(operation.reconciliationStatus, 'pending');
    assert.equal(operation.providerRequestId, 'provider-request-1');
    assert.deepEqual(operation.expense, {
      state: 'reserved',
      currency: 'USD',
      estimateMicros: '72',
      reserveMicros: '72',
      actualMicros: null,
    });
    assert.equal(operation.manualImportAvailable, true);

    const wrongWork = await fetch(
      `${base}/api/v1/works/${otherWorkId}/recognition/operations/${operationId}`,
      { headers: { Cookie: session.cookie } },
    );
    await expectError(
      wrongWork,
      404,
      'RECOGNITION_OPERATION_NOT_FOUND',
      'operation under wrong work',
    );

    const reconcileResponse = await fetch(
      `${base}/api/v1/works/${workId}/recognition/operations/${operationId}/reconcile`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: session.cookie,
          'X-CSRF-Token': session.csrfToken,
        },
        body: '{}',
      },
    );
    await expectError(
      reconcileResponse,
      503,
      'RECOGNITION_PROVIDER_NOT_CONFIGURED',
      'reconcile without provider',
    );
  } finally {
    await db.end();
  }
});
