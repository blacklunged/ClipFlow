import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ClipFlowApi } from './api.ts';
import {
  candidateEditDraft,
  candidateRenderInput,
  candidateSelectionSummary,
  parseCandidateEditDraft,
} from './candidates.ts';
import {
  formatTimecodeMs,
  isEditableTarget,
  markerKeyAction,
  parseHighlightDraft,
  parseTimecodeMs,
  previewHighlightTiming,
  sceneCoordinates,
  sceneWindow,
} from './highlights.ts';
import {
  isTerminalSourceStatus,
  pollRemoteSource,
  RemoteSourceController,
  sourceStatusLabel,
} from './remote-source.ts';
import {
  absoluteSourceMs,
  createSourceWindowController,
  localWindowMs,
  previewErrorMessage,
  sourceWindowContextKey,
  sourceWindowHasAudio,
  sourceWindowQualityText,
} from './source-preview.ts';

test('millisecond fields keep millisecond precision', () => {
  assert.equal(parseTimecodeMs('120000'), 120_000);
  assert.equal(parseTimecodeMs('02:00.005'), 120_005);
  assert.equal(parseTimecodeMs('1:02:03.040'), 3_723_040);
  assert.equal(parseTimecodeMs('120.5'), null);
  assert.equal(formatTimecodeMs(120_005), '02:00.005');
});

test('I/M/O shortcuts are ignored while typing in editable fields', () => {
  assert.equal(markerKeyAction('i'), 'start');
  assert.equal(markerKeyAction('M'), 'punchline');
  assert.equal(markerKeyAction('o'), 'end');
  assert.equal(markerKeyAction('x'), null);
  assert.equal(isEditableTarget({ tagName: 'INPUT' }), true);
  assert.equal(isEditableTarget({ tagName: 'textarea' }), true);
  assert.equal(isEditableTarget({ isContentEditable: true }), true);
  assert.equal(isEditableTarget({ tagName: 'VIDEO' }), false);
});

test('timing preview computes P and blocks a non-positive break', () => {
  assert.deepEqual(
    previewHighlightTiming({
      startMs: 120_000,
      punchlineMs: 140_000,
      endMs: 165_000,
      leadMs: 500,
    }),
    {
      baseDurationMs: 45_000,
      breakMs: 19_500,
      insertionAllowed: true,
      reason: null,
    },
  );
  assert.equal(
    previewHighlightTiming({
      startMs: 120_000,
      punchlineMs: 140_000,
      endMs: 165_000,
      leadMs: 20_000,
    })?.insertionAllowed,
    false,
  );
});

test('changing the scene window preserves absolute punchline time', () => {
  const scene = {
    sourceDurationMs: 180_000,
    startMs: 120_000,
    punchlineMs: 140_000,
    endMs: 165_000,
  };
  const before = sceneWindow(scene, 'before');
  const sceneRange = sceneWindow(scene, 'scene');
  const punchline = sceneWindow(scene, 'punchline');
  assert.equal(scene.punchlineMs, 140_000);
  assert.deepEqual(sceneCoordinates(scene, before, 140_000), {
    sourceMs: 140_000,
    windowMs: 25_000,
    resultMs: 20_000,
  });
  assert.equal(sceneCoordinates(scene, sceneRange, 140_000).windowMs, 20_000);
  assert.equal(sceneCoordinates(scene, punchline, 140_000).windowMs, 5_000);
});

test('unsaved highlight draft survives serialization during an interruption', () => {
  const draft = {
    sourceArtifactId: '',
    sourceDurationMs: '180000',
    startMs: '120000',
    punchlineMs: '140000',
    endMs: '165000',
    leadMs: '500',
  };
  assert.deepEqual(parseHighlightDraft(JSON.stringify(draft)), draft);
  assert.equal(parseHighlightDraft('{'), null);
});

const candidateScene = {
  id: 'highlight-1',
  workId: 'work-1',
  revision: 1,
  sourceArtifactId: 'video-1',
  timeBase: 'source',
  unit: 'ms',
  sourceDurationMs: 180_000,
  startMs: 120_000,
  punchlineMs: 140_000,
  endMs: 165_000,
  leadMs: 0,
  hookStartMs: 120_500,
  lastSentenceEndMs: 145_000,
  sentences: [{ startMs: 120_500, endMs: 145_000, text: 'Шутка' }],
  framing: {
    mode: 'face',
    sourceWidth: 1920,
    sourceHeight: 1080,
    boxes: [{ startMs: 120_000, x: 500, y: 0, width: 608, height: 1080 }],
  },
  candidateId: 'clip-1',
  selectionRunId: 'run-1',
  draft: false,
  origin: 'clipyyy',
  actorId: 'operator-1',
  createdAt: '2026-12-28T00:00:00Z',
};

test('candidate edits preserve framing and produce a source-based render request', () => {
  const draft = candidateEditDraft(candidateScene);
  const parsed = parseCandidateEditDraft(draft);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.ok && parsed.input.endMs, 165_000);
  const broken = {
    ...draft,
    framing: {
      ...draft.framing,
      boxes: [{ ...draft.framing.boxes[0], x: '1800' }],
    },
  };
  assert.equal(parseCandidateEditDraft(broken).ok, false);

  const input = candidateRenderInput(candidateScene, {
    profile: 'vertical-1080-v1',
    layout: { kind: 'cover', focusX: 0.5, focusY: 0.5, zoom: 1 },
    captions: { transcriptId: 'transcript-1', revision: 2 },
    captionStyle: {
      fontId: 'lato',
      fontSize: 72,
      wordHighlight: true,
    },
    idempotencyKey: 'candidate-render-1',
  });
  assert.equal(input.sourceArtifactId, 'video-1');
  assert.deepEqual(input.framing, candidateScene.framing);
  assert.deepEqual(input.captionStyle, {
    fontId: 'lato',
    fontSize: 72,
    wordHighlight: true,
  });
});

test('candidate summary reports actual unique and rejected counts', () => {
  assert.deepEqual(
    candidateSelectionSummary({
      requestedCount: 4,
      accepted: [candidateScene],
      duplicates: [
        {
          candidateId: 'dup',
          matchedHighlightId: 'old',
          textSimilarity: 1,
          punchlineOverlap: 1,
        },
      ],
      boundaryMatches: [],
      rejected: [{ candidateId: 'bad', field: 'framing' }],
    }),
    {
      requested: 4,
      returned: 3,
      accepted: 1,
      duplicates: 1,
      boundaryMatches: 0,
      rejected: 1,
    },
  );
});

const windowPreview = {
  previewId: 'prv-1',
  requested: { startMs: 120000, endMs: 125000 },
  actual: { startMs: 120000, endMs: 125000 },
  offsetMs: 120000,
  durationMs: 5000,
  sizeBytes: 512000,
  mediaType: 'video/mp4',
  quality: {
    profile: 'source-window-360p',
    width: 640,
    height: 360,
    videoBitrateKbps: 400,
    audioBitrateKbps: 96,
    hasAudio: true,
  },
  hasAudio: true,
  cached: false,
  contentUrl: '/api/v1/works/work-1/previews/source-windows/prv-1/content',
};

const boundedWindowInput = {
  sourceArtifactId: 'video-1',
  startMs: 120000,
  endMs: 125000,
  profile: 'source-window-360p',
};

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for state.');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

test('source window integration aborts stale context and loads or reuses bounded content after explicit action', async () => {
  const oldContext = sourceWindowContextKey({
    sourceArtifactId: 'video-1',
    sourceDurationMs: 180000,
    startMs: 120000,
    punchlineMs: 140000,
    endMs: 165000,
  });
  const currentContext = sourceWindowContextKey({
    sourceArtifactId: 'video-1',
    sourceDurationMs: 180000,
    startMs: 130000,
    punchlineMs: 141000,
    endMs: 165000,
  });
  const changedContext = sourceWindowContextKey({
    sourceArtifactId: 'video-1',
    sourceDurationMs: 180000,
    startMs: 130000,
    punchlineMs: 142000,
    endMs: 165000,
  });
  const errorContext = sourceWindowContextKey({
    sourceArtifactId: 'video-1',
    sourceDurationMs: 180000,
    startMs: 140000,
    punchlineMs: 142000,
    endMs: 165000,
  });
  const currentPreview = {
    ...windowPreview,
    previewId: 'prv-2',
    requested: { startMs: 130000, endMs: 135000 },
    actual: { startMs: 130000, endMs: 135000 },
    offsetMs: 130000,
    sizeBytes: 256000,
    contentUrl: '/api/v1/works/work-1/previews/source-windows/prv-2/content',
  };
  const thirdPreview = {
    ...currentPreview,
    previewId: 'prv-3',
    requested: { startMs: 135000, endMs: 140000 },
    actual: { startMs: 135000, endMs: 140000 },
    offsetMs: 135000,
    sizeBytes: 128000,
    contentUrl: '/api/v1/works/work-1/previews/source-windows/prv-3/content',
  };
  const calls = [];
  const pendingCreates = [];
  const pendingContents = [];
  let createCalls = 0;
  let contentCalls = 0;
  const createdUrls = [];
  const revokedUrls = [];
  const request = (path, init = {}) => {
    calls.push({ path, init });
    if (path.endsWith('/previews/source-windows')) {
      assert.equal(init.method, 'POST');
      assert.ok(init.signal instanceof AbortSignal);
      const body = JSON.parse(init.body);
      createCalls += 1;
      if (createCalls === 1) {
        const response = deferred();
        pendingCreates.push({
          body,
          signal: init.signal,
          resolve: response.resolve,
        });
        return response.promise;
      }
      if (body.startMs === 130000)
        return Promise.resolve(Response.json(currentPreview));
      if (body.startMs === 135000)
        return Promise.resolve(Response.json(thirdPreview));
      if (body.startMs === 140000)
        return Promise.resolve(
          Response.json(
            {
              code: 'SOURCE_URL_EXPIRED',
              message: 'expired https://cdn.example/private?token=secret',
            },
            { status: 422 },
          ),
        );
    }
    if (path.endsWith('/content')) {
      assert.equal(init.method, 'GET');
      assert.ok(init.signal instanceof AbortSignal);
      contentCalls += 1;
      const response = deferred();
      pendingContents.push({ signal: init.signal, resolve: response.resolve });
      return response.promise;
    }
    throw new Error(`unexpected request ${path}`);
  };
  const api = new ClipFlowApi(request);
  const controller = createSourceWindowController(api, 'work-1', 'csrf-1', {
    createObjectUrl: (blob) => {
      const url = `blob:test-${createdUrls.length + 1}-${blob.size}`;
      createdUrls.push(url);
      return url;
    },
    revokeObjectUrl: (url) => revokedUrls.push(url),
  });

  assert.equal(createCalls, 0);
  assert.equal(contentCalls, 0);
  assert.equal(createdUrls.length, 0);

  const firstPrepare = controller.prepare(boundedWindowInput, oldContext);
  assert.equal(createCalls, 1);
  assert.equal(contentCalls, 0);
  const firstCreate = pendingCreates[0];
  assert.deepEqual(firstCreate.body, boundedWindowInput);
  assert.equal(firstCreate.signal.aborted, false);
  const beforeContextChange = controller.state;
  assert.equal(controller.setContext(currentContext), true);
  const afterContextChange = controller.state;
  assert.equal(firstCreate.signal.aborted, true);
  assert.ok(
    afterContextChange.previewGeneration >
      beforeContextChange.previewGeneration,
  );
  assert.ok(
    afterContextChange.contentGeneration >
      beforeContextChange.contentGeneration,
  );
  assert.equal(afterContextChange.activeKey, null);
  firstCreate.resolve(Response.json(windowPreview));
  assert.deepEqual(await firstPrepare, { applied: false });
  assert.equal(createdUrls.length, 0);

  const currentInput = {
    ...boundedWindowInput,
    startMs: 130000,
    endMs: 135000,
  };
  const prepared = await controller.prepare(currentInput, currentContext);
  assert.equal(prepared.applied, true);
  assert.equal(prepared.reused, false);
  assert.equal(prepared.preview.actual.startMs, 130000);
  assert.equal(prepared.preview.offsetMs, 130000);
  assert.equal(prepared.preview.sizeBytes, 256000);
  assert.equal(sourceWindowHasAudio(prepared.preview), true);
  assert.match(sourceWindowQualityText(prepared.preview), /640×360/);
  assert.match(sourceWindowQualityText(prepared.preview), /400 кбит\/с/);
  assert.match(sourceWindowQualityText(prepared.preview), /96 кбит\/с/);
  assert.equal(createCalls, 2);
  assert.equal(contentCalls, 0);
  assert.equal(createdUrls.length, 0);

  const repeatedPrepare = await controller.prepare(
    currentInput,
    currentContext,
  );
  assert.equal(repeatedPrepare.applied, true);
  assert.equal(repeatedPrepare.reused, true);
  assert.equal(repeatedPrepare.preview.cached, true);
  assert.equal(createCalls, 2);

  const loading = controller.loadContent(
    repeatedPrepare.key,
    repeatedPrepare.preview,
    currentContext,
  );
  assert.equal(contentCalls, 1);
  const firstContentFetch = pendingContents[0];
  assert.equal(firstContentFetch.signal.aborted, false);
  assert.equal(createdUrls.length, 0);
  firstContentFetch.resolve(
    new Response(new Blob([new Uint8Array([1, 2, 3, 4])]), {
      headers: { 'Content-Type': 'video/mp4' },
    }),
  );
  const loaded = await loading;
  assert.equal(loaded.applied, true);
  assert.equal(loaded.reused, false);
  assert.deepEqual(createdUrls, ['blob:test-1-4']);

  const repeatedAgain = await controller.prepare(currentInput, currentContext);
  assert.equal(repeatedAgain.reused, true);
  const repeatedContent = await controller.loadContent(
    repeatedAgain.key,
    repeatedAgain.preview,
    currentContext,
  );
  assert.equal(repeatedContent.applied, true);
  assert.equal(repeatedContent.reused, true);
  assert.equal(contentCalls, 1);
  assert.equal(createCalls, 2);
  assert.deepEqual(createdUrls, ['blob:test-1-4', 'blob:test-2-4']);
  assert.ok(revokedUrls.includes('blob:test-1-4'));
  assert.equal(controller.state.hasContentUrl, true);
  const beforeSceneChange = controller.state;
  assert.equal(controller.setContext(changedContext), true);
  const afterSceneChange = controller.state;
  assert.equal(afterSceneChange.hasContentUrl, false);
  assert.equal(afterSceneChange.activeKey, null);
  assert.ok(
    afterSceneChange.previewGeneration > beforeSceneChange.previewGeneration,
  );
  assert.ok(
    afterSceneChange.contentGeneration > beforeSceneChange.contentGeneration,
  );
  assert.ok(revokedUrls.includes('blob:test-2-4'));
  assert.equal(controller.setContext(currentContext), true);

  const third = await controller.prepare(
    { ...boundedWindowInput, startMs: 135000, endMs: 140000 },
    currentContext,
  );
  assert.equal(third.applied, true);
  assert.equal(createCalls, 3);
  const staleContent = controller.loadContent(
    third.key,
    third.preview,
    currentContext,
  );
  assert.equal(contentCalls, 2);
  const staleContentFetch = pendingContents[1];
  const beforeStaleInvalidation = controller.state;
  assert.equal(controller.setContext(changedContext), true);
  const afterStaleInvalidation = controller.state;
  assert.equal(staleContentFetch.signal.aborted, true);
  assert.ok(
    afterStaleInvalidation.contentGeneration >
      beforeStaleInvalidation.contentGeneration,
  );
  assert.equal(afterStaleInvalidation.activeKey, null);
  staleContentFetch.resolve(
    new Response(new Blob([new Uint8Array([9])]), {
      headers: { 'Content-Type': 'video/mp4' },
    }),
  );
  assert.deepEqual(await staleContent, { applied: false });
  assert.equal(createdUrls.length, 2);

  let previewFailure;
  try {
    await controller.prepare(
      { ...boundedWindowInput, startMs: 140000, endMs: 145000 },
      errorContext,
    );
  } catch (error) {
    previewFailure = error;
  }
  assert.equal(previewFailure?.code, 'SOURCE_URL_EXPIRED');
  assert.match(previewErrorMessage(previewFailure), /Ссылка источника истекла/);
  assert.equal(contentCalls, 2);
  assert.ok(
    calls.every((call) =>
      call.path.startsWith('/api/v1/works/work-1/previews/'),
    ),
  );
  assert.ok(
    calls.every(
      (call) =>
        !call.path.includes('/artifacts/') &&
        !call.path.includes('cdn.example'),
    ),
  );
  controller.dispose();
  assert.ok(revokedUrls.includes('blob:test-1-4'));
  assert.ok(revokedUrls.includes('blob:test-2-4'));
});

test('remote source workflow clears the signed URL and reuses an idempotency key without local-file fallback', async () => {
  const queued = {
    sourceId: 'src-1',
    workId: 'work-1',
    revision: 1,
    inputKind: 'directFile',
    provider: 'generic-https',
    adapterVersion: '1',
    status: 'queued',
    role: 'video',
    urlFingerprint: 'f'.repeat(64),
    credentialExpiresAt: null,
    run: null,
    progress: null,
    media: null,
    failure: null,
    allowedActions: [],
  };
  const accepted = {
    ...queued,
    status: 'accepted',
    media: {
      artifactId: 'artifact-1',
      linkId: 'link-1',
      sha256: 'a'.repeat(64),
      sizeBytes: 1024,
      mediaType: 'video/mp4',
      filename: 'episode.mp4',
      durationMs: 180000,
      role: 'video',
      origin: 'remoteFile',
    },
  };
  const calls = [];
  const createCalls = [];
  let getCalls = 0;
  let localFileRequests = 0;
  let generatedKeys = 0;
  const request = async (path, init = {}) => {
    calls.push({ path, init });
    if (path === '/api/v1/works/work-1/sources' && init.method === 'GET')
      return Response.json([]);
    if (path === '/api/v1/works/work-1/sources' && init.method === 'POST') {
      createCalls.push({
        headers: init.headers,
        body: JSON.parse(init.body),
        signal: init.signal,
      });
      if (createCalls.length === 1)
        throw new TypeError('temporary intake failure');
      return Response.json(
        {
          sourceId: 'src-1',
          revision: 1,
          status: 'accepted',
          runId: null,
        },
        { status: 202 },
      );
    }
    if (
      path === '/api/v1/works/work-1/sources/src-1' &&
      init.method === 'GET'
    ) {
      getCalls += 1;
      return Response.json(accepted);
    }
    throw new Error(`unexpected request ${path}`);
  };
  const api = new ClipFlowApi(request);
  const controller = new RemoteSourceController({
    client: api,
    workId: 'work-1',
    csrfToken: 'csrf-1',
    initialDelayMs: 1,
    createIdempotencyKey: () => `source-key-${++generatedKeys}`,
    onLocalFileRequest: () => {
      localFileRequests += 1;
    },
  });
  controller.start();
  await waitFor(() => !controller.getSnapshot().loading);
  const signedUrl = 'https://cdn.example/episode.mp4?token=secret';
  controller.setCreateDraft({
    kind: 'directFile',
    role: 'video',
    filename: 'episode.mp4',
    url: signedUrl,
  });

  const firstSubmit = controller.submitCreate();
  assert.equal(controller.getSnapshot().url, '');
  assert.equal(controller.getSnapshot().creating, true);
  await firstSubmit;
  assert.equal(controller.getSnapshot().url, '');
  assert.match(controller.getSnapshot().error, /temporary intake failure/);
  assert.equal(localFileRequests, 0);
  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0].signal instanceof AbortSignal, true);
  assert.equal(createCalls[0].headers['X-CSRF-Token'], 'csrf-1');
  assert.equal(
    createCalls[0].headers['Idempotency-Key'],
    createCalls[0].body.idempotencyKey,
  );
  assert.equal(createCalls[0].body.url, signedUrl);

  controller.setCreateDraft({ url: signedUrl });
  const secondSubmit = controller.submitCreate();
  assert.equal(controller.getSnapshot().url, '');
  await secondSubmit;
  assert.equal(controller.getSnapshot().url, '');
  assert.equal(controller.getSnapshot().error, '');
  assert.equal(controller.getSnapshot().selectedId, 'src-1');
  assert.equal(controller.getSnapshot().sources[0].status, 'accepted');
  assert.equal(controller.getSnapshot().polling, false);
  assert.equal(createCalls.length, 2);
  assert.equal(generatedKeys, 1);
  assert.equal(
    createCalls[1].headers['Idempotency-Key'],
    createCalls[0].headers['Idempotency-Key'],
  );
  assert.equal(
    createCalls[1].body.idempotencyKey,
    createCalls[0].body.idempotencyKey,
  );
  assert.equal(getCalls, 1);
  assert.equal(localFileRequests, 0);
  assert.equal(
    JSON.stringify(controller.getSnapshot()).includes('token=secret'),
    false,
  );

  controller.requestLocalFile();
  assert.equal(localFileRequests, 1);
  assert.ok(calls.every((call) => call.path.startsWith('/api/v1/')));
  assert.ok(calls.every((call) => !call.path.includes('/artifacts/')));
  assert.ok(calls.every((call) => !call.path.includes('cdn.example')));
  controller.dispose();
});

test('remote source workflow refetches on 412 conflict and preserves the source id', async () => {
  const expired = {
    sourceId: 'src-1',
    workId: 'work-1',
    revision: 1,
    inputKind: 'directFile',
    provider: 'generic-https',
    adapterVersion: '1',
    status: 'expired',
    role: 'video',
    urlFingerprint: 'f'.repeat(64),
    credentialExpiresAt: null,
    run: null,
    progress: null,
    media: null,
    failure: {
      code: 'SOURCE_URL_EXPIRED',
      message: 'expired',
      retryable: false,
      actions: ['replace_url'],
    },
    allowedActions: ['replace_url', 'upload_local_file'],
  };
  const current = { ...expired, revision: 2 };
  const calls = [];
  let getSourceCalls = 0;
  let localFileRequests = 0;
  let generatedKeys = 0;
  const request = async (path, init = {}) => {
    calls.push({ path, init });
    if (path === '/api/v1/works/work-1/sources' && init.method === 'GET')
      return Response.json([expired]);
    if (
      path === '/api/v1/works/work-1/sources/src-1/url' &&
      init.method === 'POST'
    ) {
      assert.equal(init.headers['If-Match'], '"1"');
      assert.equal(init.headers['X-CSRF-Token'], 'csrf-1');
      assert.ok(init.headers['Idempotency-Key']);
      assert.equal(JSON.parse(init.body).expectedRevision, 1);
      assert.equal(
        JSON.parse(init.body).idempotencyKey,
        init.headers['Idempotency-Key'],
      );
      return Response.json(
        {
          code: 'SOURCE_REVISION_CONFLICT',
          message: 'revision conflict',
          currentRevision: 2,
        },
        { status: 412 },
      );
    }
    if (
      path === '/api/v1/works/work-1/sources/src-1' &&
      init.method === 'GET'
    ) {
      getSourceCalls += 1;
      assert.ok(init.signal instanceof AbortSignal);
      return Response.json(current);
    }
    throw new Error(`unexpected request ${path}`);
  };
  const api = new ClipFlowApi(request);
  const controller = new RemoteSourceController({
    client: api,
    workId: 'work-1',
    csrfToken: 'csrf-1',
    initialDelayMs: 1,
    createIdempotencyKey: () => `replace-key-${++generatedKeys}`,
    onLocalFileRequest: () => {
      localFileRequests += 1;
    },
  });
  controller.start();
  await waitFor(() => !controller.getSnapshot().loading);
  controller.openReplace();
  controller.setReplaceUrl('https://cdn.example/fresh.mp4?token=secret-2');
  const submit = controller.submitReplace();
  assert.equal(controller.getSnapshot().replaceUrl, '');
  assert.equal(controller.getSnapshot().replacing, true);
  await submit;
  assert.equal(controller.getSnapshot().replacing, false);
  assert.equal(controller.getSnapshot().error, '');
  assert.match(controller.getSnapshot().notice, /Конфликт редакции/);
  assert.equal(controller.getSnapshot().selectedId, 'src-1');
  assert.equal(controller.getSnapshot().sources[0].sourceId, 'src-1');
  assert.equal(controller.getSnapshot().sources[0].revision, 2);
  assert.equal(controller.getSnapshot().polling, false);
  assert.equal(getSourceCalls, 1);
  assert.equal(generatedKeys, 1);
  assert.equal(calls.filter((call) => call.path.endsWith('/url')).length, 1);
  assert.equal(localFileRequests, 0);
  assert.ok(calls.every((call) => call.path.startsWith('/api/v1/')));
  assert.ok(calls.every((call) => !call.path.includes('/artifacts/')));
  controller.dispose();
});

test('remote source workflow stops polling on terminal state and aborts polling on dispose', async () => {
  const queued = {
    sourceId: 'src-1',
    workId: 'work-1',
    revision: 1,
    inputKind: 'directFile',
    provider: 'generic-https',
    adapterVersion: '1',
    status: 'queued',
    role: 'video',
    urlFingerprint: 'f'.repeat(64),
    credentialExpiresAt: null,
    run: null,
    progress: null,
    media: null,
    failure: null,
    allowedActions: [],
  };
  const accepted = { ...queued, status: 'accepted' };
  let getSourceCalls = 0;
  const pollSignals = [];
  const terminalController = new RemoteSourceController({
    client: new ClipFlowApi(async (path, init) => {
      if (path === '/api/v1/works/work-1/sources')
        return Response.json([queued]);
      if (path === '/api/v1/works/work-1/sources/src-1') {
        getSourceCalls += 1;
        assert.ok(init.signal instanceof AbortSignal);
        pollSignals.push(init.signal);
        if (getSourceCalls === 1)
          return Response.json({
            ...queued,
            revision: 2,
            status: 'fetching',
          });
        return Response.json({ ...accepted, revision: 2 });
      }
      throw new Error(`unexpected request ${path}`);
    }),
    workId: 'work-1',
    csrfToken: 'csrf-1',
    initialDelayMs: 1,
    maxDelayMs: 2,
  });
  terminalController.start();
  await waitFor(
    () =>
      getSourceCalls === 2 &&
      !terminalController.getSnapshot().polling &&
      terminalController.getSnapshot().sources[0]?.status === 'accepted',
  );
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(getSourceCalls, 2);
  assert.equal(terminalController.getSnapshot().sources[0]?.revision, 2);
  assert.match(terminalController.getSnapshot().notice, /изменилась/);
  assert.equal(pollSignals[0].aborted, true);
  assert.equal(pollSignals[1].aborted, false);
  terminalController.dispose();

  const sourceSignals = [];
  const pendingResolvers = [];
  let unmountGetCalls = 0;
  const unmountController = new RemoteSourceController({
    client: new ClipFlowApi((path, init) => {
      if (path === '/api/v1/works/work-1/sources')
        return Promise.resolve(Response.json([queued]));
      if (path === '/api/v1/works/work-1/sources/src-1') {
        unmountGetCalls += 1;
        sourceSignals.push(init.signal);
        const response = deferred();
        pendingResolvers.push(() => response.resolve(Response.json(accepted)));
        return response.promise;
      }
      return Promise.reject(new Error(`unexpected request ${path}`));
    }),
    workId: 'work-1',
    csrfToken: 'csrf-1',
    initialDelayMs: 1,
  });
  unmountController.start();
  await waitFor(() => sourceSignals.length === 1);
  assert.equal(sourceSignals[0].aborted, false);
  unmountController.stop();
  assert.equal(sourceSignals[0].aborted, true);
  pendingResolvers[0]();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(unmountController.getSnapshot().sources[0]?.status, 'queued');

  unmountController.start();
  await waitFor(() => sourceSignals.length === 2);
  assert.equal(sourceSignals[1].aborted, false);
  let notificationsAfterDispose = 0;
  let disposing = false;
  unmountController.subscribe(() => {
    if (disposing) notificationsAfterDispose += 1;
  });
  disposing = true;
  unmountController.dispose();
  assert.equal(sourceSignals[1].aborted, true);
  pendingResolvers[1]();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(notificationsAfterDispose, 0);
  assert.equal(unmountGetCalls, 2);
});

test('source polling backs off to a terminal state and aborts cleanly', async () => {
  const initial = {
    sourceId: 'src-1',
    workId: 'work-1',
    revision: 1,
    inputKind: 'directFile',
    provider: 'generic-https',
    adapterVersion: '1',
    status: 'queued',
    role: 'video',
    urlFingerprint: 'f'.repeat(64),
    credentialExpiresAt: null,
    run: {
      runId: 'run-source-1',
      stepId: 'step-source-1',
      statusUrl: '/api/v1/runs/run-source-1',
    },
    progress: { bytesReceived: 0, totalBytes: 100, attemptNo: 1 },
    media: null,
    failure: null,
    allowedActions: [],
  };
  const sequence = [
    {
      ...initial,
      status: 'fetching',
      progress: { ...initial.progress, bytesReceived: 50 },
    },
    { ...initial, status: 'accepted' },
  ];
  let reads = 0;
  const updates = [];
  const delays = [];
  const result = await pollRemoteSource({
    initial,
    expectedRevision: 1,
    signal: new AbortController().signal,
    initialDelayMs: 1,
    maxDelayMs: 3,
    backoffFactor: 2,
    onDelay: (delayMs) => delays.push(delayMs),
    load: async () => sequence[reads++],
    onUpdate: (source) => updates.push(source.status),
  });
  assert.equal(result.source.status, 'accepted');
  assert.equal(result.revisionChanged, false);
  assert.equal(reads, 2);
  assert.deepEqual(delays, [1, 2]);
  assert.deepEqual(updates, ['fetching', 'accepted']);
  assert.equal(isTerminalSourceStatus('accepted'), true);
  assert.equal(sourceStatusLabel('fetching'), 'Сервер получает файл');

  let changedReads = 0;
  const changed = await pollRemoteSource({
    initial,
    expectedRevision: 1,
    signal: new AbortController().signal,
    initialDelayMs: 1,
    load: async () => ({ ...initial, revision: 2, status: 'fetching' }),
    onUpdate: () => {
      changedReads += 1;
    },
  });
  assert.equal(changed.revisionChanged, true);
  assert.equal(changed.source.revision, 2);
  assert.equal(changedReads, 0);

  const abort = new AbortController();
  const pending = pollRemoteSource({
    initial,
    expectedRevision: 1,
    signal: abort.signal,
    initialDelayMs: 100,
    load: async () => {
      throw new Error('must not load after abort');
    },
    onUpdate: () => {},
  });
  abort.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError');
});

test('window offsets preserve absolute source M and components bind to tested controllers', () => {
  const mMs = 140000;
  assert.equal(absoluteSourceMs(120000, 20000), mMs);
  assert.equal(absoluteSourceMs(135000, 5000), mMs);
  assert.equal(localWindowMs(mMs, 120000, 45000), 20000);
  assert.equal(localWindowMs(mMs, 135000, 10000), 5000);

  const editorSource = readFileSync(
    new URL('./HighlightEditor.tsx', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(editorSource, /artifactContentUrl/);
  assert.doesNotMatch(editorSource, /preload=["']metadata/);
  assert.match(editorSource, /createSourceWindowController\(/);
  assert.match(editorSource, /sourceWindowContextKey\(/);
  assert.match(editorSource, /controller\.setContext\(windowContext\)/);
  assert.match(
    editorSource,
    /controller\.prepare\(\s*\{[\s\S]*?\},\s*windowContext,?\s*\)/,
  );
  assert.match(
    editorSource,
    /controller\.loadContent\(\s*sourceWindowKey,\s*sourceWindow,\s*windowContext,?\s*\)/,
  );
  assert.match(editorSource, /sourceWindow && sourceWindowContentUrl/);
  assert.match(editorSource, /formatBytes\(sourceWindow\.sizeBytes\)/);
  assert.match(editorSource, /sourceWindow\.offsetMs/);
  assert.match(editorSource, /sourceWindowQualityText\(sourceWindow\)/);
  assert.equal(
    editorSource.match(/onClick=\{\(\) => void prepareSourceWindow/g)?.length,
    4,
  );

  const panelSource = readFileSync(
    new URL('./RemoteSourcePanel.tsx', import.meta.url),
    'utf8',
  );
  assert.match(panelSource, /new RemoteSourceController\(/);
  assert.match(panelSource, /controller\.submitCreate\(\)/);
  assert.match(panelSource, /controller\.submitReplace\(\)/);
  assert.match(panelSource, /controller\.requestLocalFile\(\)/);
  assert.doesNotMatch(
    panelSource,
    /localStorage\.|history\.(?:push|replace)State|location\.search/,
  );
});
