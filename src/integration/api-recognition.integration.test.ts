import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const base = process.env.TEST_API_URL;
const token = process.env.TEST_OPERATOR_TOKEN;
const mediaFixture = process.env.TEST_MULTI_AUDIO_FIXTURE;
const realAsrFixture = process.env.TEST_REAL_ASR_FIXTURE;
const asrMode = process.env.TEST_ASR_MODE;
const timeoutMs = Number(process.env.TEST_BACKGROUND_TIMEOUT_MS ?? '20000');

interface Session {
  readonly cookie: string;
  readonly csrfToken: string;
}

interface RecognitionOperation {
  readonly id: string;
  readonly status: string;
  readonly resultRef: {
    readonly transcriptId: string;
    readonly revision: number;
  } | null;
  readonly error: { readonly code: string } | null;
  readonly resultState: 'complete' | 'partial' | 'empty' | null;
  readonly conflictCount: number;
  readonly resources: {
    readonly wallMs: number;
    readonly cpuMs: number;
    readonly peakRssBytes: number;
    readonly diskBytes: number;
    readonly errorCount: number;
  } | null;
  readonly directCost: {
    readonly currency: string;
    readonly amountMicros: string;
  };
  readonly manualImportAvailable: boolean;
}

async function expectStatus(
  response: Response,
  status: number,
  label: string,
): Promise<Response> {
  if (response.status !== status) {
    const detail = await response.text().catch(() => '');
    assert.fail(
      `${label}: expected HTTP ${status}, got ${response.status}: ${detail}`,
    );
  }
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

async function login(): Promise<Session> {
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

function jsonHeaders(session: Session): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Cookie: session.cookie,
    'X-CSRF-Token': session.csrfToken,
  };
}

async function createWork(session: Session, title: string): Promise<string> {
  if (!base) throw new Error('API base required');
  const response = await fetch(`${base}/api/v1/works`, {
    method: 'POST',
    headers: jsonHeaders(session),
    body: JSON.stringify({ title }),
  });
  await expectStatus(response, 201, 'create work');
  return ((await response.json()) as { id: string }).id;
}

async function uploadMedia(
  session: Session,
  workId: string,
  bytes: Uint8Array,
  filename: string,
  role: 'audio' | 'video',
): Promise<string> {
  if (!base) throw new Error('API base required');
  const headers = jsonHeaders(session);
  const uploadResponse = await fetch(`${base}/api/v1/works/${workId}/uploads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ filename, role, sizeBytes: bytes.length }),
  });
  await expectStatus(uploadResponse, 201, `create ${filename} upload`);
  const upload = (await uploadResponse.json()) as {
    id: string;
    missingChunks: number[];
    chunkSizeBytes: number;
  };
  for (const index of upload.missingChunks) {
    const start = index * upload.chunkSizeBytes;
    const chunk = bytes.subarray(start, start + upload.chunkSizeBytes);
    const chunkResponse = await fetch(
      `${base}/api/v1/works/${workId}/uploads/${upload.id}/chunks/${index}`,
      {
        method: 'PUT',
        headers: {
          Cookie: session.cookie,
          'Content-Type': 'application/octet-stream',
          'X-CSRF-Token': session.csrfToken,
        },
        body: chunk,
      },
    );
    await expectStatus(chunkResponse, 200, `upload ${filename} chunk ${index}`);
  }
  const completeResponse = await fetch(
    `${base}/api/v1/works/${workId}/uploads/${upload.id}/complete`,
    { method: 'POST', headers, body: '{}' },
  );
  await expectStatus(completeResponse, 201, `complete ${filename} upload`);
  const complete = (await completeResponse.json()) as {
    media: { artifact: { id: string } };
  };
  return complete.media.artifact.id;
}

function pcmWav(durationMs: number): Uint8Array {
  const sampleRate = 16_000;
  const sampleCount = Math.round((sampleRate * durationMs) / 1_000);
  const dataBytes = sampleCount * 2;
  const bytes = Buffer.alloc(44 + dataBytes);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(36 + dataBytes, 4);
  bytes.write('WAVE', 8);
  bytes.write('fmt ', 12);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(dataBytes, 40);
  return bytes;
}

async function planRecognition(
  session: Session,
  workId: string,
  sourceArtifactId: string,
  query: URLSearchParams,
): Promise<
  Record<string, unknown> & {
    source: { artifactId: string; durationMs: number; filename: string };
    tracks: Array<{ trackIndex: number; streamIndex: number; label: string }>;
    selectedTrack: { trackIndex: number; streamIndex: number };
    scope: { mode: string; startMs: number; endMs: number; durationMs: number };
    coverage: {
      cacheHit: boolean;
      requestedIntervals: unknown[];
      missingIntervals: unknown[];
    };
    provider: {
      name: string;
      model: string;
      language: string;
      available: boolean;
      reason: string | null;
    };
    directCost: { currency: string; amountMicros: string };
    amortizedCost: string;
    manualImportAvailable: boolean;
  }
> {
  if (!base) throw new Error('API base required');
  query.set('sourceArtifactId', sourceArtifactId);
  const response = await fetch(
    `${base}/api/v1/works/${workId}/recognition/plan?${query.toString()}`,
    { headers: { Cookie: session.cookie } },
  );
  await expectStatus(response, 200, 'recognition plan');
  return (await response.json()) as Awaited<ReturnType<typeof planRecognition>>;
}

async function executeRecognition(
  session: Session,
  workId: string,
  selection: Record<string, unknown>,
  idempotencyKey: string,
): Promise<{ created: boolean; operation: RecognitionOperation }> {
  if (!base) throw new Error('API base required');
  const response = await fetch(
    `${base}/api/v1/works/${workId}/recognition/execute`,
    {
      method: 'POST',
      headers: { ...jsonHeaders(session), 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(selection),
    },
  );
  await expectStatus(response, 202, 'execute recognition');
  return (await response.json()) as {
    created: boolean;
    operation: RecognitionOperation;
  };
}

async function getOperation(
  session: Session,
  workId: string,
  operationId: string,
): Promise<RecognitionOperation> {
  if (!base) throw new Error('API base required');
  const response = await fetch(
    `${base}/api/v1/works/${workId}/recognition/operations/${operationId}`,
    { headers: { Cookie: session.cookie } },
  );
  await expectStatus(response, 200, 'read recognition operation');
  return (await response.json()) as RecognitionOperation;
}

async function waitForOperation(
  session: Session,
  workId: string,
  operationId: string,
  terminal: readonly string[],
): Promise<RecognitionOperation> {
  const timeout =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 20_000;
  const deadline = Date.now() + timeout;
  let operation = await getOperation(session, workId, operationId);
  while (Date.now() < deadline && !terminal.includes(operation.status)) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    operation = await getOperation(session, workId, operationId);
  }
  assert.ok(
    terminal.includes(operation.status),
    `operation did not finish: ${JSON.stringify(operation)}`,
  );
  return operation;
}

function assertNoDirectCost(operation: RecognitionOperation): void {
  assert.deepEqual(operation.directCost, {
    currency: 'USD',
    amountMicros: '0',
  });
  assert.equal(operation.manualImportAvailable, true);
}

function assertZeroResources(
  resources: RecognitionOperation['resources'],
): void {
  assert.ok(resources, 'cache hit must expose zero resource metrics');
  assert.deepEqual(resources, {
    wallMs: 0,
    cpuMs: 0,
    peakRssBytes: 0,
    diskBytes: 0,
    errorCount: 0,
  });
}

test('plans clipyyy recognition scope and keeps manual SRT import available', {
  skip: !base || !token || !mediaFixture,
}, async () => {
  if (!base || !token || !mediaFixture)
    throw new Error('API recognition planning settings required');
  const session = await login();
  const workId = await createWork(session, 'A09.08 local recognition scope');
  const sourceArtifactId = await uploadMedia(
    session,
    workId,
    await readFile(mediaFixture),
    'episode-multi-track.mp4',
    'video',
  );
  const full = await planRecognition(
    session,
    workId,
    sourceArtifactId,
    new URLSearchParams({ mode: 'full' }),
  );
  assert.equal(full.source.artifactId, sourceArtifactId);
  assert.equal(full.tracks.length, 2);
  assert.notEqual(full.tracks[0]?.streamIndex, full.tracks[1]?.streamIndex);
  assert.equal(full.selectedTrack.trackIndex, 0);
  assert.equal(full.scope.mode, 'full');
  assert.equal(full.scope.startMs, 0);
  assert.equal(full.scope.endMs, full.source.durationMs);
  assert.equal(full.scope.durationMs, full.source.durationMs);
  assert.deepEqual(full.provider, {
    name: 'clipyyy',
    model: 'small',
    language: 'ru',
    available: true,
    reason: null,
  });
  assert.deepEqual(full.directCost, { currency: 'USD', amountMicros: '0' });
  assert.equal(full.amortizedCost, 'unknown');
  assert.equal(full.manualImportAvailable, true);
  assert.deepEqual(full.coverage.requestedIntervals, [
    { startMs: 0, endMs: full.source.durationMs },
  ]);
  assert.equal(full.coverage.cacheHit, false);

  const selection = await planRecognition(
    session,
    workId,
    sourceArtifactId,
    new URLSearchParams({
      mode: 'selection',
      trackIndex: '1',
      startMs: '200',
      endMs: '1200',
    }),
  );
  assert.equal(selection.scope.mode, 'selection');
  assert.equal(selection.scope.startMs, 200);
  assert.equal(selection.scope.endMs, 1_200);
  assert.equal(selection.scope.durationMs, 1_000);
  assert.equal(selection.selectedTrack.trackIndex, 1);
  assert.equal(
    selection.selectedTrack.streamIndex,
    full.tracks[1]?.streamIndex,
  );

  const changedTrack = await planRecognition(
    session,
    workId,
    sourceArtifactId,
    new URLSearchParams({
      mode: 'selection',
      trackIndex: '0',
      startMs: '200',
      endMs: '1200',
    }),
  );
  assert.equal(changedTrack.coverage.cacheHit, false);

  const unauthenticated = await fetch(
    `${base}/api/v1/works/${workId}/recognition/plan?sourceArtifactId=${encodeURIComponent(sourceArtifactId)}&mode=full`,
  );
  await expectStatus(unauthenticated, 401, 'unauthenticated recognition plan');

  const manualImport = await fetch(
    `${base}/api/v1/works/${workId}/transcripts/import`,
    {
      method: 'POST',
      headers: jsonHeaders(session),
      body: JSON.stringify({
        format: 'srt',
        content: '1\n00:00:00,200 --> 00:00:01,000\nРучной маршрут\n',
        timeBase: 'source',
        audioArtifactId: sourceArtifactId,
      }),
    },
  );
  await expectStatus(manualImport, 201, 'manual SRT import with local ASR');
  assert.equal(
    ((await manualImport.json()) as { revision: number }).revision,
    1,
  );
});

test('executes local ASR durably, reuses cached coverage, reports failure and cancels', {
  skip: !base || !token || asrMode === 'real',
}, async () => {
  if (!base || !token)
    throw new Error('API recognition execution settings required');
  const session = await login();
  const workId = await createWork(
    session,
    'A09.07 local recognition lifecycle',
  );
  const selectionFor = async (durationMs: number, title: string) => {
    const artifactId = await uploadMedia(
      session,
      workId,
      pcmWav(durationMs),
      `${title}.wav`,
      'audio',
    );
    return { sourceArtifactId: artifactId, mode: 'full', trackIndex: 0 };
  };

  const defaultSelection = await selectionFor(1_000, 'recognition-default');
  const plan = await planRecognition(
    session,
    workId,
    defaultSelection.sourceArtifactId,
    new URLSearchParams({ mode: 'full' }),
  );
  assert.equal(
    plan.provider.available,
    true,
    'fake clipyyy and small model must be configured by the test harness',
  );
  const noCsrf = await fetch(
    `${base}/api/v1/works/${workId}/recognition/execute`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: session.cookie,
        'Idempotency-Key': randomUUID(),
      },
      body: JSON.stringify(defaultSelection),
    },
  );
  await expectStatus(noCsrf, 403, 'execute recognition without CSRF');
  const noIdempotency = await fetch(
    `${base}/api/v1/works/${workId}/recognition/execute`,
    {
      method: 'POST',
      headers: jsonHeaders(session),
      body: JSON.stringify(defaultSelection),
    },
  );
  await expectError(
    noIdempotency,
    400,
    'INVALID_RECOGNITION_REQUEST',
    'execute without idempotency key',
  );

  const key = `recognition-${randomUUID()}`;
  const accepted = await executeRecognition(
    session,
    workId,
    defaultSelection,
    key,
  );
  assert.equal(accepted.created, true);
  assertNoDirectCost(accepted.operation);
  const sameKey = await executeRecognition(
    session,
    workId,
    defaultSelection,
    key,
  );
  assert.equal(sameKey.created, false);
  assert.equal(sameKey.operation.id, accepted.operation.id);
  const succeeded = await waitForOperation(
    session,
    workId,
    accepted.operation.id,
    ['succeeded', 'failed', 'cancelled'],
  );
  assert.equal(succeeded.status, 'succeeded', JSON.stringify(succeeded));
  assert.equal(succeeded.resultState, 'complete');
  assert.ok(succeeded.resultRef);
  assert.equal(succeeded.conflictCount, 0);
  assert.ok(succeeded.resources);
  assert.ok(succeeded.resources.wallMs >= 0);
  assert.ok(succeeded.resources.cpuMs >= 0);
  assert.ok(succeeded.resources.peakRssBytes > 0);
  assert.ok(succeeded.resources.errorCount === 0);
  assertNoDirectCost(succeeded);

  const cacheHit = await executeRecognition(
    session,
    workId,
    defaultSelection,
    `recognition-cache-${randomUUID()}`,
  );
  const reused = await waitForOperation(
    session,
    workId,
    cacheHit.operation.id,
    ['succeeded', 'failed'],
  );
  assert.equal(reused.status, 'succeeded', JSON.stringify(reused));
  assert.equal(
    reused.resultRef?.transcriptId,
    succeeded.resultRef?.transcriptId,
  );
  assertZeroResources(reused.resources);
  assertNoDirectCost(reused);

  const emptySelection = await selectionFor(850, 'recognition-empty');
  const emptyAccepted = await executeRecognition(
    session,
    workId,
    emptySelection,
    `recognition-empty-${randomUUID()}`,
  );
  const empty = await waitForOperation(
    session,
    workId,
    emptyAccepted.operation.id,
    ['succeeded', 'failed', 'cancelled'],
  );
  assert.equal(empty.status, 'succeeded', JSON.stringify(empty));
  assert.equal(empty.resultState, 'empty');
  assertNoDirectCost(empty);

  const failedSelection = await selectionFor(650, 'recognition-failure');
  const failedAccepted = await executeRecognition(
    session,
    workId,
    failedSelection,
    `recognition-failed-${randomUUID()}`,
  );
  const failed = await waitForOperation(
    session,
    workId,
    failedAccepted.operation.id,
    ['succeeded', 'failed', 'cancelled'],
  );
  assert.equal(failed.status, 'failed', JSON.stringify(failed));
  assert.equal(failed.error?.code, 'ASR_PROCESS_FAILED');
  assert.equal(failed.resultRef, null);
  assertNoDirectCost(failed);

  const cancelSelection = await selectionFor(750, 'recognition-cancel');
  const cancelAccepted = await executeRecognition(
    session,
    workId,
    cancelSelection,
    `recognition-cancel-${randomUUID()}`,
  );
  const runningDeadline = Date.now() + Math.min(timeoutMs, 10_000);
  let running = await getOperation(
    session,
    workId,
    cancelAccepted.operation.id,
  );
  while (Date.now() < runningDeadline && running.status !== 'running') {
    assert.notEqual(running.status, 'failed', JSON.stringify(running));
    assert.notEqual(running.status, 'succeeded', JSON.stringify(running));
    await new Promise((resolve) => setTimeout(resolve, 50));
    running = await getOperation(session, workId, cancelAccepted.operation.id);
  }
  assert.equal(
    running.status,
    'running',
    `cancel fixture did not enter running state: ${JSON.stringify(running)}`,
  );
  const cancelResponse = await fetch(
    `${base}/api/v1/works/${workId}/recognition/operations/${cancelAccepted.operation.id}/cancel`,
    { method: 'POST', headers: jsonHeaders(session), body: '{}' },
  );
  await expectStatus(cancelResponse, 200, 'cancel recognition operation');
  const cancelled = (await cancelResponse.json()) as RecognitionOperation;
  assert.equal(cancelled.status, 'cancelled');
  assertNoDirectCost(cancelled);
});

test('real Russian ASR returns timed Cyrillic SRT and reuses the result without work', {
  skip: !base || !token || !realAsrFixture || asrMode !== 'real',
}, async () => {
  if (!base || !token || !realAsrFixture || asrMode !== 'real')
    throw new Error(
      'real ASR test requires TEST_REAL_ASR_FIXTURE and TEST_ASR_MODE=real',
    );
  const session = await login();
  const workId = await createWork(session, 'A09.09 gated real Russian ASR');
  const sourceArtifactId = await uploadMedia(
    session,
    workId,
    await readFile(realAsrFixture),
    'approved-russian-asr-fixture.wav',
    'audio',
  );
  const plan = await planRecognition(
    session,
    workId,
    sourceArtifactId,
    new URLSearchParams({ mode: 'full' }),
  );
  assert.equal(plan.provider.name, 'clipyyy');
  assert.equal(plan.provider.model, 'small');
  assert.equal(plan.provider.language, 'ru');
  assert.equal(plan.provider.available, true);

  const realIdempotencyKey = `real-asr-${randomUUID()}`;
  const accepted = await executeRecognition(
    session,
    workId,
    { sourceArtifactId, mode: 'full', trackIndex: 0 },
    realIdempotencyKey,
  );
  const sameKey = await executeRecognition(
    session,
    workId,
    { sourceArtifactId, mode: 'full', trackIndex: 0 },
    realIdempotencyKey,
  );
  assert.equal(sameKey.created, false);
  assert.equal(sameKey.operation.id, accepted.operation.id);
  const completed = await waitForOperation(
    session,
    workId,
    accepted.operation.id,
    ['succeeded', 'failed', 'cancelled'],
  );
  assert.equal(completed.status, 'succeeded', JSON.stringify(completed));
  assert.equal(completed.resultState, 'complete');
  assert.ok(completed.resultRef);
  assert.ok(completed.resources);
  assert.ok(completed.resources.wallMs > 0);
  assert.ok(completed.resources.cpuMs > 0);
  assert.ok(completed.resources.peakRssBytes > 0);
  assert.equal(completed.resources.errorCount, 0);
  assertNoDirectCost(completed);

  const transcriptResponse = await fetch(
    `${base}/api/v1/works/${workId}/transcripts/${completed.resultRef.transcriptId}?revision=${completed.resultRef.revision}`,
    { headers: { Cookie: session.cookie } },
  );
  await expectStatus(transcriptResponse, 200, 'read real ASR transcript');
  const transcript = (await transcriptResponse.json()) as {
    segments: Array<{ startMs: number; endMs: number; text: string }>;
  };
  assert.ok(transcript.segments.length > 0);
  assert.ok(
    transcript.segments.some((segment) =>
      /\p{Script=Cyrillic}/u.test(segment.text),
    ),
  );
  assert.ok(
    transcript.segments.every(
      (segment) =>
        Number.isSafeInteger(segment.startMs) &&
        Number.isSafeInteger(segment.endMs) &&
        segment.startMs >= 0 &&
        segment.endMs > segment.startMs,
    ),
  );

  const srtResponse = await fetch(
    `${base}/api/v1/works/${workId}/transcripts/${completed.resultRef.transcriptId}/export?format=srt&revision=${completed.resultRef.revision}`,
    { headers: { Cookie: session.cookie } },
  );
  await expectStatus(srtResponse, 200, 'export real ASR SRT');
  const srt = await srtResponse.text();
  assert.match(srt, /\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}/);
  assert.match(srt, /\p{Script=Cyrillic}/u);

  const cached = await executeRecognition(
    session,
    workId,
    { sourceArtifactId, mode: 'full', trackIndex: 0 },
    `real-asr-cache-${randomUUID()}`,
  );
  const reused = await waitForOperation(session, workId, cached.operation.id, [
    'succeeded',
    'failed',
  ]);
  assert.equal(reused.status, 'succeeded', JSON.stringify(reused));
  assert.equal(
    reused.resultRef?.transcriptId,
    completed.resultRef.transcriptId,
  );
  assertZeroResources(reused.resources);
  assertNoDirectCost(reused);

  process.stdout.write(
    `${JSON.stringify({
      event: 'real_asr_aggregate_metrics',
      wallMs: completed.resources.wallMs,
      cpuMs: completed.resources.cpuMs,
      peakRssBytes: completed.resources.peakRssBytes,
      diskBytes: completed.resources.diskBytes,
      errorCount: completed.resources.errorCount,
      segmentCount: transcript.segments.length,
      srtBytes: Buffer.byteLength(srt, 'utf8'),
      cacheWallMs: reused.resources?.wallMs ?? null,
    })}\n`,
  );
});
