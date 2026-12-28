import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ApiError,
  ClipFlowApi,
  formatBytes,
  HighlightConflictError,
  manualStep,
  previewContentPath,
  SourceRevisionConflictError,
  TranscriptConflictError,
  uploadPercent,
} from './api.ts';
import {
  buildClipReviewInput,
  clipLibraryErrorText,
  clipVersionStatusLabel,
  sortClipVersionsNewestFirst,
  verifiedReviewPreviewId,
} from './clip-library.ts';

test('session, create, import and export use cookie and CSRF', async () => {
  const calls = [];
  const request = async (path, init) => {
    calls.push({ path, init });
    return new Response(
      JSON.stringify(
        path.endsWith('/session')
          ? { actorId: 'operator-1', csrfToken: 'csrf-1' }
          : path.endsWith('/exports')
            ? { schemaVersion: 1 }
            : {
                id: 'work-1',
                revision: path.endsWith('/imports') ? 2 : 1,
                title: 'Test',
                ownerId: 'operator-1',
                results: [],
              },
      ),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
  const api = new ClipFlowApi(request);
  const session = await api.session('token-1');
  const work = await api.createWork('Test', session.csrfToken);
  const result = manualStep(
    work.id,
    session.actorId,
    'manualReview',
    'result-1',
  );
  assert.equal(result.validationStatus, 'candidate');
  assert.equal(result.payload.status, 'waiting');
  const updated = await api.importResult(
    work.id,
    work.revision,
    result,
    session.csrfToken,
  );
  await api.exportWork(work.id, session.csrfToken);
  assert.equal(updated.revision, 2);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].init.credentials, 'include');
  for (const call of calls.slice(1))
    assert.equal(call.init.headers['X-CSRF-Token'], 'csrf-1');
  assert.equal(JSON.parse(calls[2].init.body).result.payload.workId, 'work-1');
});

test('failed API response cannot be treated as saved', async () => {
  const api = new ClipFlowApi(
    async () =>
      new Response(JSON.stringify({ message: 'Revision conflict' }), {
        status: 412,
      }),
  );
  await assert.rejects(
    api.importResult(
      'work-1',
      1,
      manualStep('work-1', 'operator-1', 'manualReview', 'result-1'),
      'csrf',
    ),
    /Revision conflict/,
  );
  assert.throws(
    () => manualStep('work-1', 'operator-1', ' ', 'result-1'),
    /Укажите/,
  );
});

test('banner frame request uses the accepted work route and CSRF header', async () => {
  let observed;
  const media = {
    artifact: { id: 'png-1', mediaType: 'image/png' },
    link: { role: 'image' },
    reused: false,
    metadata: { bannerFrame: {} },
  };
  const api = new ClipFlowApi(async (path, init) => {
    observed = { path, init };
    return Response.json(media);
  });
  const result = await api.createBannerFrame(
    'work /1',
    {
      sourceArtifactId: 'video-1',
      positionMs: 1200,
      crop: { x: 10, y: 20, width: 640, height: 360 },
      width: 360,
      height: 202,
    },
    'csrf',
  );
  assert.equal(observed.path, '/api/v1/works/work%20%2F1/banner-frames');
  assert.equal(observed.init.headers['X-CSRF-Token'], 'csrf');
  assert.equal(JSON.parse(observed.init.body).positionMs, 1200);
  assert.equal(result.artifact.id, 'png-1');
});

test('candidate selection posts structured options and loads pinned caption fonts', async () => {
  const calls = [];
  const api = new ClipFlowApi(async (path, init = {}) => {
    calls.push({ path, init });
    if (path.endsWith('/clip-selections')) {
      return Response.json({
        accepted: [],
        rejected: [],
        duplicates: [],
        boundaryMatches: [],
        acceptedCount: 0,
      });
    }
    return Response.json([{ id: 'dejavu-sans', family: 'DejaVu Sans' }]);
  });
  await api.selectClipCandidates(
    'work /1',
    {
      sourceArtifactId: 'video-1',
      model: 'moonshotai/kimi-k3.1-pro',
      options: { count: 3, minSeconds: 15, maxSeconds: 45 },
    },
    'csrf',
  );
  await api.listCaptionFonts();
  assert.equal(calls[0]?.path, '/api/v1/works/work%20%2F1/clip-selections');
  assert.equal(calls[0]?.init.headers['X-CSRF-Token'], 'csrf');
  assert.equal(JSON.parse(calls[0]?.init.body).options.count, 3);
  assert.equal(calls[1]?.path, '/api/v1/caption-fonts');
  assert.equal(calls[1]?.init.method, 'GET');
});

test('chunked upload resumes missing parts and reports progress', async () => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  let session = {
    id: 'upload-1',
    workId: 'work-1',
    direction: 'upload',
    filename: 'clip.mp4',
    role: 'video',
    sizeBytes: 8,
    chunkSizeBytes: 4,
    totalChunks: 2,
    receivedBytes: 0,
    missingChunks: [0, 1],
    status: 'uploading',
    artifactId: null,
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
  };
  const calls = [];
  let failSecondChunk = true;
  const request = async (path, init) => {
    calls.push({ path, init });
    if (path.endsWith('/uploads') && init.method === 'POST')
      return Response.json(session);
    if (path.endsWith('/chunks/0')) {
      assert.ok(init.body instanceof Blob);
      assert.match(init.headers['X-Chunk-Sha256'], /^[a-f0-9]{64}$/);
      session = {
        ...session,
        receivedBytes: 4,
        missingChunks: [1],
      };
      return Response.json(session);
    }
    if (path.endsWith('/chunks/1')) {
      assert.equal(init.headers['Content-Type'], 'application/octet-stream');
      if (failSecondChunk) {
        failSecondChunk = false;
        return new Response(JSON.stringify({ message: 'chunk failed' }), {
          status: 500,
        });
      }
      session = {
        ...session,
        receivedBytes: 8,
        missingChunks: [],
      };
      return Response.json(session);
    }
    if (path.endsWith('/complete')) {
      const completed = {
        ...session,
        status: 'completed',
        artifactId: 'artifact-1',
      };
      return Response.json({
        session: completed,
        media: {
          artifact: {
            id: 'artifact-1',
            sha256: 'a'.repeat(64),
            sizeBytes: 8,
            kind: 'video',
            mediaType: 'video/mp4',
          },
          link: {
            id: 'link-1',
            workId: 'work-1',
            artifactId: 'artifact-1',
            role: 'video',
            origin: 'upload',
            originRef: 'upload-session:upload-1',
            filename: 'clip.mp4',
            actorId: 'operator-1',
            metadata: {},
            createdAt: '2026-12-24T00:00:00.000Z',
          },
          reused: false,
          metadata: {},
        },
      });
    }
    throw new Error(`unexpected ${path}`);
  };
  const api = new ClipFlowApi(request);
  const file = {
    name: 'clip.mp4',
    size: bytes.length,
    slice(start, end) {
      return new Blob([bytes.slice(start, end)], {
        type: 'application/octet-stream',
      });
    },
  };
  let latest = null;
  const progress = [];
  await assert.rejects(
    () =>
      api.uploadFile('work-1', file, 'video', 'csrf-1', {
        onSession: (next) => {
          latest = next;
        },
        onProgress: (next) => progress.push(next.receivedBytes),
      }),
    /chunk failed/,
  );
  assert.equal(latest.receivedBytes, 4);
  assert.deepEqual(latest.missingChunks, [1]);
  assert.deepEqual(progress, [0, 4]);

  const completed = await api.uploadFile('work-1', file, 'video', 'csrf-1', {
    session: latest,
    onProgress: (next) => progress.push(next.receivedBytes),
  });
  assert.equal(completed.session.status, 'completed');
  assert.equal(completed.media.artifact.id, 'artifact-1');
  assert.deepEqual(progress, [0, 4, 4, 8]);
  assert.deepEqual(
    calls.map((call) => call.path),
    [
      '/api/v1/works/work-1/uploads',
      '/api/v1/works/work-1/uploads/upload-1/chunks/0',
      '/api/v1/works/work-1/uploads/upload-1/chunks/1',
      '/api/v1/works/work-1/uploads/upload-1/chunks/1',
      '/api/v1/works/work-1/uploads/upload-1/complete',
    ],
  );
});

test('background upload accepts a durable run and polls status by ID', async () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const session = {
    id: 'upload-bg',
    workId: 'work-1',
    direction: 'upload',
    filename: 'clip.mp4',
    role: 'video',
    sizeBytes: 4,
    chunkSizeBytes: 4,
    totalChunks: 1,
    receivedBytes: 4,
    missingChunks: [],
    status: 'uploading',
    artifactId: null,
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
  };
  let runReads = 0;
  const calls = [];
  const request = async (path, init) => {
    calls.push({ path, init });
    if (path.endsWith('/complete')) {
      assert.equal(init.headers.Prefer, 'respond-async');
      return Response.json(
        {
          runId: 'run-bg',
          stepId: 'step-bg',
          status: 'queued',
          statusUrl: '/api/v1/runs/run-bg',
        },
        { status: 202 },
      );
    }
    if (path === '/api/v1/runs/run-bg') {
      runReads += 1;
      return Response.json({
        id: 'run-bg',
        workId: 'work-1',
        operation: 'copy',
        status: runReads === 1 ? 'running' : 'succeeded',
        statusUrl: '/api/v1/runs/run-bg',
        steps: [
          {
            id: 'step-bg',
            status: runReads === 1 ? 'running' : 'succeeded',
            acceptedResultRef:
              runReads === 1 ? null : { id: 'artifact-bg', revision: 1 },
            latestAttempt: { failureCode: null },
          },
        ],
      });
    }
    throw new Error(`unexpected ${path}`);
  };
  const api = new ClipFlowApi(request);
  const file = {
    name: 'clip.mp4',
    size: bytes.length,
    slice(start, end) {
      return new Blob([bytes.slice(start, end)]);
    },
  };
  const result = await api.uploadFileBackground(
    'work-1',
    file,
    'video',
    'csrf-1',
    { session, pollIntervalMs: 1, timeoutMs: 1_000 },
  );
  assert.equal(result.accepted.runId, 'run-bg');
  assert.equal(result.run.status, 'succeeded');
  assert.equal(result.run.steps[0].acceptedResultRef.id, 'artifact-bg');
  assert.equal(runReads, 2);
  assert.deepEqual(
    calls.map((call) => call.path),
    [
      '/api/v1/works/work-1/uploads/upload-bg/complete',
      '/api/v1/runs/run-bg',
      '/api/v1/runs/run-bg',
    ],
  );
});

test('S3 import, clip run and artifact list keep explicit provenance', async () => {
  const calls = [];
  const request = async (path, init) => {
    calls.push({ path, init });
    if (path.endsWith('/imports/s3')) {
      assert.equal(JSON.parse(init.body).role, 'video');
      return Response.json({
        artifact: {
          id: 's3-artifact',
          sha256: 'b'.repeat(64),
          sizeBytes: 100,
          kind: 'video',
          mediaType: 'video/mp4',
        },
        link: {
          id: 'link-s3',
          workId: 'work-1',
          artifactId: 's3-artifact',
          role: 'video',
          origin: 's3',
          originRef: 's3://media/a.mp4#versionId=v1',
          filename: 'a.mp4',
          actorId: 'operator-1',
          metadata: {},
          createdAt: '2026-12-24T00:00:00.000Z',
        },
        reused: false,
        metadata: {},
        source: {
          bucket: 'media',
          key: 'a.mp4',
          versionId: 'v1',
          etag: 'etag-1',
          sizeBytes: 100,
          lastModified: null,
        },
      });
    }
    if (path.endsWith('/clips')) {
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'moonshotai/kimi-k3.1-pro');
      assert.equal(body.idempotencyKey, 'key-1');
      return Response.json({
        artifact: {
          id: 'clip-artifact',
          sha256: 'c'.repeat(64),
          sizeBytes: 50,
          kind: 'clip',
          mediaType: 'video/mp4',
        },
        link: {
          id: 'link-clip',
          workId: 'work-1',
          artifactId: 'clip-artifact',
          role: 'clip',
          origin: 'clipyyy',
          originRef: 'clipyyy:key:key-1',
          filename: 'clip-01.mp4',
          actorId: 'operator-1',
          metadata: {},
          createdAt: '2026-12-24T00:00:00.000Z',
        },
        reused: false,
        metadata: {},
        engine: { name: 'clipyyy', version: '0.1.0', revision: 'd'.repeat(40) },
        runId: 'run-1',
        requestedModel: 'moonshotai/kimi-k3.1-pro',
        model: 'moonshotai/kimi-k3.1-pro',
        provider: 'unknown',
        cost: { status: 'unknown' },
      });
    }
    if (path.endsWith('/artifacts'))
      return Response.json([{ artifact: { id: 's3-artifact' }, link: {} }]);
    throw new Error(`unexpected ${path}`);
  };
  const api = new ClipFlowApi(request);
  const s3 = await api.importS3(
    'work-1',
    { bucket: 'media', key: 'a.mp4', versionId: 'v1', role: 'video' },
    'csrf-1',
  );
  assert.equal(s3.source.versionId, 'v1');
  const clip = await api.runClip(
    'work-1',
    {
      sourceArtifactId: s3.artifact.id,
      model: 'moonshotai/kimi-k3.1-pro',
      idempotencyKey: 'key-1',
    },
    'csrf-1',
  );
  assert.equal(clip.engine.revision, 'd'.repeat(40));
  assert.equal(clip.cost.status, 'unknown');
  const artifacts = await api.listArtifacts('work-1');
  assert.equal(artifacts.length, 1);
  assert.equal(
    api.artifactContentUrl('clip-artifact', true),
    '/api/v1/artifacts/clip-artifact/content?download=1',
  );
  for (const call of calls.slice(0, 2))
    assert.equal(call.init.headers['X-CSRF-Token'], 'csrf-1');
});

test('upload helpers format sizes and progress', () => {
  assert.equal(formatBytes(0), '0 Б');
  assert.equal(formatBytes(1536), '1.50 КБ');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.00 МБ');
  assert.equal(
    uploadPercent({
      id: 'upload-1',
      workId: 'work-1',
      direction: 'upload',
      filename: 'a.mp4',
      role: 'video',
      sizeBytes: 100,
      chunkSizeBytes: 40,
      totalChunks: 3,
      receivedBytes: 40,
      missingChunks: [1, 2],
      status: 'uploading',
      artifactId: null,
      createdAt: '',
      updatedAt: '',
    }),
    40,
  );
});

test('manual render posts millisecond bounds and exposes an explicit download URL', async () => {
  const quality = {
    passed: true,
    observed: { durationMs: 30_000, videoCodec: 'h264' },
    findings: [
      { code: 'AUDIO_SILENT', severity: 'warning', message: 'audio is silent' },
    ],
  };
  const render = {
    artifact: { id: 'export/1' },
    profile: 'vertical-1080-v1',
    quality,
    reused: false,
  };
  const input = {
    sourceArtifactId: 'video-1',
    startMs: 10_000,
    endMs: 40_000,
    profile: 'vertical-1080-v1',
    captions: { transcriptId: 'transcript-1', revision: 3 },
    idempotencyKey: 'manual-1',
  };
  const api = new ClipFlowApi(async (path, init) => {
    assert.equal(path, '/api/v1/works/work%2F1/renders');
    assert.equal(init.method, 'POST');
    assert.equal(init.credentials, 'include');
    assert.equal(init.headers['X-CSRF-Token'], 'csrf');
    assert.deepEqual(JSON.parse(init.body), input);
    return Response.json(render, { status: 201 });
  });
  const result = await api.renderClip('work/1', input, 'csrf');
  assert.deepEqual(result, render);
  assert.equal(
    api.artifactContentUrl(result.artifact.id, true),
    '/api/v1/artifacts/export%2F1/content?download=1',
  );
});

test('background render accepts a durable run and polls its status by ID', async () => {
  const input = {
    sourceArtifactId: 'video-1',
    startMs: 0,
    endMs: 1_000,
    profile: 'vertical-360-preview',
    idempotencyKey: 'background-1',
  };
  const calls = [];
  let runReads = 0;
  let accepted;
  const api = new ClipFlowApi(async (path, init) => {
    calls.push({ path, init });
    if (path === '/api/v1/works/work-1/renders') {
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.Prefer, 'respond-async');
      assert.equal(init.headers['X-CSRF-Token'], 'csrf');
      assert.deepEqual(JSON.parse(init.body), input);
      return Response.json(
        {
          runId: 'run-render',
          stepId: 'step-render',
          status: 'queued',
          statusUrl: '/api/v1/runs/run-render',
        },
        { status: 202 },
      );
    }
    if (path === '/api/v1/runs/run-render') {
      runReads += 1;
      return Response.json({
        id: 'run-render',
        workId: 'work-1',
        operation: 'render',
        status: runReads === 1 ? 'running' : 'succeeded',
        statusUrl: '/api/v1/runs/run-render',
        steps: [
          {
            id: 'step-render',
            status: runReads === 1 ? 'running' : 'succeeded',
            acceptedResultRef:
              runReads === 1 ? null : { id: 'render-artifact', revision: 1 },
            latestAttempt: { failureCode: null },
          },
        ],
      });
    }
    throw new Error(`unexpected ${path}`);
  });

  const result = await api.renderClipBackground('work-1', input, 'csrf', {
    pollIntervalMs: 1,
    timeoutMs: 1_000,
    onAccepted: (value) => {
      accepted = value;
    },
  });

  assert.equal(accepted.runId, 'run-render');
  assert.equal(result.run.status, 'succeeded');
  assert.equal(result.run.steps[0].acceptedResultRef.id, 'render-artifact');
  assert.equal(runReads, 2);
  assert.deepEqual(
    calls.map((call) => call.path),
    [
      '/api/v1/works/work-1/renders',
      '/api/v1/runs/run-render',
      '/api/v1/runs/run-render',
    ],
  );
});

test('manual render surfaces a failed technical check', async () => {
  const quality = {
    passed: false,
    findings: [{ code: 'VIDEO_DURATION_MISMATCH', severity: 'error' }],
  };
  const api = new ClipFlowApi(async () =>
    Response.json({ code: 'QUALITY_CHECK_FAILED', quality }, { status: 422 }),
  );
  await assert.rejects(
    api.renderClip(
      'work-1',
      { sourceArtifactId: 'video-1', startMs: 0, endMs: 1000 },
      'csrf',
    ),
    { message: 'Экспорт не прошёл техническую проверку.', quality },
  );
});

test('default API client calls browser fetch with its global receiver', async ({
  mock,
}) => {
  mock.method(globalThis, 'fetch', function () {
    assert.equal(this, globalThis);
    return Response.json({ actorId: 'operator-1', csrfToken: 'csrf' });
  });
  assert.equal(
    (await new ClipFlowApi().session('token')).actorId,
    'operator-1',
  );
});

test('highlight client preserves revisions, CSRF and portable JSON', async () => {
  const scene = {
    id: 'scene-1',
    workId: 'work-1',
    revision: 2,
    sourceArtifactId: null,
    timeBase: 'source',
    unit: 'ms',
    sourceDurationMs: 180_000,
    startMs: 120_000,
    punchlineMs: 140_000,
    endMs: 165_000,
    leadMs: 500,
    draft: true,
    origin: 'manual',
    actorId: 'operator-1',
    createdAt: '2026-12-25T00:00:00.000Z',
  };
  const calls = [];
  const api = new ClipFlowApi(async (path, init) => {
    calls.push({ path, init });
    if (path.endsWith('/highlights/export'))
      return Response.json({ schemaVersion: 1 });
    if (path.endsWith('/highlights/import')) return Response.json([scene]);
    if (path.endsWith('/highlights/scene-1')) return Response.json(scene);
    if (path.endsWith('/highlights') && init.method === 'POST')
      return Response.json(scene);
    return Response.json([scene]);
  });
  await api.listHighlights('work-1');
  await api.createHighlight(
    'work-1',
    { sourceDurationMs: 180_000, startMs: 120_000, endMs: 165_000 },
    'csrf',
  );
  await api.updateHighlight('work-1', 'scene-1', 1, { endMs: 170_000 }, 'csrf');
  await api.exportHighlights('work-1');
  const manifest = {
    schemaVersion: 1,
    kind: 'highlights',
    timeBase: 'source',
    mediaRef: 'main',
    durationMs: 180_000,
    selections: [],
  };
  await api.importHighlights('work-1', manifest, 'csrf', 'video-1');
  assert.equal(calls[2].init.method, 'PATCH');
  assert.equal(calls[2].init.headers['X-CSRF-Token'], 'csrf');
  assert.deepEqual(JSON.parse(calls[2].init.body), {
    endMs: 170_000,
    expectedRevision: 1,
  });
  assert.deepEqual(JSON.parse(calls[4].init.body), {
    highlights: manifest,
    sourceArtifactId: 'video-1',
  });
});

test('highlight conflict exposes the server copy for safe recovery', async () => {
  const current = { id: 'scene-1', revision: 3 };
  const api = new ClipFlowApi(async () =>
    Response.json(
      {
        code: 'HIGHLIGHT_REVISION_CONFLICT',
        currentRevision: 3,
        current,
      },
      { status: 409 },
    ),
  );
  await assert.rejects(
    api.updateHighlight('work-1', 'scene-1', 2, { endMs: 10_000 }, 'csrf'),
    (error) =>
      error instanceof HighlightConflictError &&
      error.currentRevision === 3 &&
      error.current.id === 'scene-1',
  );
});

test('exact frame client exposes the server timestamp and image bytes', async () => {
  const image = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], {
    type: 'image/jpeg',
  });
  const api = new ClipFlowApi(async (path, init) => {
    assert.equal(
      path,
      '/api/v1/works/work-1/highlights/frames?sourceArtifactId=video-1&positionMs=1300&direction=next',
    );
    assert.equal(init.method, 'GET');
    return new Response(image, {
      headers: {
        'Content-Type': 'image/jpeg',
        'X-ClipFlow-Frame-Timestamp-Ms': '1400',
        'X-ClipFlow-Frame-Index': '3',
        'X-ClipFlow-Frame-Total': '5',
        'X-ClipFlow-Frame-Cached': 'true',
      },
    });
  });
  const frame = await api.getHighlightFrame('work-1', 'video-1', 1300, 'next');
  assert.equal(frame.timestampMs, 1400);
  assert.equal(frame.frameIndex, 3);
  assert.equal(frame.totalFrames, 5);
  assert.equal(frame.cached, true);
  assert.equal(frame.blob.size, 4);
});

const remoteSource = {
  sourceId: 'src-1',
  workId: 'work-1',
  revision: 1,
  inputKind: 'directFile',
  provider: 'generic-https',
  adapterVersion: '1',
  status: 'queued',
  role: 'video',
  urlFingerprint: 'f'.repeat(64),
  credentialExpiresAt: '2026-12-25T01:00:00.000Z',
  run: {
    runId: 'run-source-1',
    stepId: 'step-source-1',
    statusUrl: '/api/v1/runs/run-source-1',
  },
  progress: { bytesReceived: 10, totalBytes: 100, attemptNo: 1 },
  media: null,
  failure: null,
  allowedActions: ['replace_url', 'upload_local_file'],
};

test('remote source API sends idempotency and revision headers without media fallback', async () => {
  const calls = [];
  const request = async (path, init) => {
    calls.push({ path, init });
    if (path.endsWith('/sources') && init.method === 'POST')
      return Response.json(
        {
          sourceId: 'src-1',
          revision: 1,
          status: 'queued',
          runId: 'run-source-1',
          statusUrl: '/api/v1/runs/run-source-1',
        },
        { status: 202 },
      );
    if (path.endsWith('/sources/src-1/url'))
      return Response.json(
        {
          sourceId: 'src-1',
          revision: 2,
          status: 'queued',
          runId: 'run-source-2',
          statusUrl: '/api/v1/runs/run-source-2',
        },
        { status: 202 },
      );
    if (path.endsWith('/sources/src-1'))
      return Response.json({ ...remoteSource, revision: 2 });
    if (path.endsWith('/sources')) return Response.json([remoteSource]);
    throw new Error(`unexpected ${path}`);
  };
  const api = new ClipFlowApi(request);
  const abort = new AbortController();
  const created = await api.createSource(
    'work-1',
    {
      kind: 'directFile',
      url: 'https://cdn.example/episode.mp4?token=secret',
      role: 'video',
      filename: 'episode.mp4',
      idempotencyKey: 'source-key-1',
    },
    'csrf-1',
    abort.signal,
  );
  assert.equal(created.sourceId, 'src-1');
  assert.equal(calls[0].init.headers['Idempotency-Key'], 'source-key-1');
  assert.equal(calls[0].init.headers['X-CSRF-Token'], 'csrf-1');
  assert.equal(calls[0].init.signal, abort.signal);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    kind: 'directFile',
    url: 'https://cdn.example/episode.mp4?token=secret',
    role: 'video',
    filename: 'episode.mp4',
    idempotencyKey: 'source-key-1',
  });

  const listed = await api.listSources('work-1', abort.signal);
  assert.equal(listed[0].sourceId, 'src-1');
  const replaced = await api.replaceSourceUrl(
    'work-1',
    'src-1',
    1,
    {
      url: 'https://cdn.example/fresh.mp4?token=secret-2',
      idempotencyKey: 'replace-key-1',
    },
    'csrf-1',
    abort.signal,
  );
  assert.equal(replaced.sourceId, 'src-1');
  const replaceCall = calls[2];
  assert.equal(replaceCall.path, '/api/v1/works/work-1/sources/src-1/url');
  assert.equal(replaceCall.init.headers['If-Match'], '"1"');
  assert.equal(replaceCall.init.headers['Idempotency-Key'], 'replace-key-1');
  assert.equal(replaceCall.init.headers['X-CSRF-Token'], 'csrf-1');
  assert.equal(replaceCall.init.signal, abort.signal);
  assert.deepEqual(JSON.parse(replaceCall.init.body), {
    url: 'https://cdn.example/fresh.mp4?token=secret-2',
    expectedRevision: 1,
    idempotencyKey: 'replace-key-1',
  });

  const fetched = await api.getSource('work-1', 'src-1', abort.signal);
  assert.equal(fetched.progress.bytesReceived, 10);
  assert.deepEqual(fetched.allowedActions, [
    'replace_url',
    'upload_local_file',
  ]);
  assert.ok(calls.every((call) => call.path.startsWith('/api/v1/')));
  assert.ok(calls.every((call) => !call.path.includes('/artifacts/')));
});

test('source replacement surfaces 412 with the current card and keeps sourceId', async () => {
  const current = {
    ...remoteSource,
    revision: 7,
    status: 'expired',
    failure: {
      code: 'SOURCE_URL_EXPIRED',
      message: 'expired',
      retryable: false,
      actions: ['replace_url'],
    },
    allowedActions: ['replace_url'],
  };
  const api = new ClipFlowApi(async (path, init) => {
    assert.equal(path, '/api/v1/works/work-1/sources/src-1/url');
    assert.equal(init.method, 'POST');
    return Response.json(
      {
        code: 'SOURCE_REVISION_CONFLICT',
        currentRevision: 7,
        current,
      },
      { status: 412 },
    );
  });
  await assert.rejects(
    () =>
      api.replaceSourceUrl(
        'work-1',
        'src-1',
        6,
        {
          url: 'https://cdn.example/new.mp4',
          idempotencyKey: 'replace-conflict',
        },
        'csrf-1',
      ),
    (error) =>
      error instanceof SourceRevisionConflictError &&
      error instanceof ApiError &&
      error.status === 412 &&
      error.currentRevision === 7 &&
      error.current?.sourceId === 'src-1',
  );
});

test('preview API uses typed metadata, abort signals and bounded content URLs', async () => {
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
    cached: true,
    contentUrl: '/api/v1/works/work-1/previews/source-windows/prv-1/content',
  };
  const thumbnail = {
    previewId: 'thumb-1',
    positionMs: 140000,
    actualTimestampMs: 140000,
    sizeBytes: 12000,
    width: 320,
    height: 180,
    cached: false,
    mediaType: 'image/jpeg',
    contentUrl: '/api/v1/works/work-1/previews/thumbnails/thumb-1/content',
  };
  const calls = [];
  const request = async (path, init) => {
    calls.push({ path, init });
    if (path.endsWith('/previews/thumbnails'))
      return Response.json([thumbnail], { status: 201 });
    if (path.includes('/previews/frames?'))
      return new Response(new Blob([new Uint8Array([1, 2, 3])]), {
        headers: {
          'Content-Type': 'image/jpeg',
          'X-ClipFlow-Frame-Timestamp-Ms': '140000',
          'X-ClipFlow-Frame-Index': '8',
          'X-ClipFlow-Frame-Total': '20',
          'X-ClipFlow-Frame-Cached': 'true',
        },
      });
    if (path.endsWith('/previews/source-windows'))
      return Response.json(windowPreview);
    if (path.endsWith('/previews/source-windows/prv-1/content'))
      return new Response(new Blob([new Uint8Array([4, 5, 6, 7])]), {
        headers: { 'Content-Type': 'video/mp4' },
      });
    throw new Error(`unexpected ${path}`);
  };
  const api = new ClipFlowApi(request);
  const abort = new AbortController();
  const thumbnails = await api.createPreviewThumbnails(
    'work-1',
    {
      sourceArtifactId: 'video-1',
      positionsMs: [140000],
      profile: 'source-thumbnail-320',
    },
    'csrf-1',
    abort.signal,
  );
  assert.equal(thumbnails[0].actualTimestampMs, 140000);
  const frame = await api.getPreviewFrame(
    'work-1',
    'video-1',
    139000,
    'next',
    abort.signal,
  );
  assert.equal(frame.timestampMs, 140000);
  const prepared = await api.createSourceWindow(
    'work-1',
    {
      sourceArtifactId: 'video-1',
      startMs: 120000,
      endMs: 125000,
      profile: 'source-window-360p',
    },
    'csrf-1',
    abort.signal,
  );
  assert.equal(prepared.sizeBytes, 512000);
  const content = await api.getPreviewContent(
    'work-1',
    prepared.contentUrl,
    abort.signal,
  );
  assert.equal(content.size, 4);
  assert.ok(calls.every((call) => call.init.signal === abort.signal));
  assert.equal(calls[0].init.headers['X-CSRF-Token'], 'csrf-1');
  assert.equal(calls[2].init.headers['X-CSRF-Token'], 'csrf-1');
  assert.equal(
    calls[1].path,
    '/api/v1/works/work-1/previews/frames?sourceArtifactId=video-1&positionMs=139000&direction=next',
  );
  assert.ok(calls.every((call) => !call.path.includes('/artifacts/')));
});

test('preview content path rejects external URLs and original artifacts', () => {
  assert.equal(
    previewContentPath(
      'work-1',
      '/api/v1/works/work-1/previews/source-windows/prv-1/content',
    ),
    '/works/work-1/previews/source-windows/prv-1/content',
  );
  assert.throws(
    () =>
      previewContentPath(
        'work-1',
        'https://cdn.example/episode.mp4?token=secret',
      ),
    /ClipFlow API origin/,
  );
  assert.throws(
    () => previewContentPath('work-1', '/api/v1/artifacts/artifact-1/content'),
    /preview resource/,
  );
  assert.throws(
    () =>
      previewContentPath(
        'work-1',
        '/api/v1/works/work-1/previews/../../artifacts/artifact-1/content',
      ),
    /preview resource/,
  );
});

test('transcript client imports, edits, exports and recovers conflicts', async () => {
  const original = {
    id: 'transcript-1',
    revision: 1,
    audioArtifactId: 'audio-1',
    timeBase: 'source',
    segments: [{ startMs: 100, endMs: 900, text: 'Привет, мир!' }],
  };
  const updated = {
    ...original,
    revision: 2,
    segments: [
      { startMs: 100, endMs: 500, text: 'Привет,' },
      { startMs: 500, endMs: 900, text: 'мир!' },
    ],
  };
  const calls = [];
  const api = new ClipFlowApi(async (path, init) => {
    calls.push({ path, init });
    if (path.endsWith('/transcripts') && init.method === 'GET')
      return Response.json([original]);
    if (path.endsWith('/transcripts/import') && init.method === 'POST')
      return Response.json(original, { status: 201 });
    if (path.endsWith('/transcripts/transcript-1') && init.method === 'PATCH')
      return Response.json(updated);
    if (path.includes('/transcripts/transcript-1/export?'))
      return new Response('1\n00:00:00,100 --> 00:00:00,900\nПривет, мир!\n', {
        headers: {
          'Content-Disposition':
            "attachment; filename*=UTF-8''%D1%82%D0%B8%D1%82%D1%80%D1%8B.srt",
        },
      });
    throw new Error(`unexpected ${init.method} ${path}`);
  });

  assert.deepEqual(await api.listTranscripts('work/1'), [original]);
  assert.deepEqual(
    await api.importTranscript(
      'work/1',
      {
        format: 'srt',
        content: 'Привет, мир!',
        timeBase: 'source',
        audioArtifactId: 'audio-1',
      },
      'csrf-1',
    ),
    original,
  );
  assert.deepEqual(
    await api.updateTranscript(
      'work/1',
      'transcript-1',
      { expectedRevision: 1, segments: updated.segments },
      'csrf-1',
    ),
    updated,
  );
  const exported = await api.exportTranscript('work/1', 'transcript-1', 'srt', {
    revision: 1,
    startMs: 0,
    endMs: 1_000,
  });
  assert.equal(exported.filename, 'титры.srt');
  assert.match(exported.content, /Привет, мир!/);
  assert.equal(
    calls[2].path,
    '/api/v1/works/work%2F1/transcripts/transcript-1',
  );
  assert.equal(calls[2].init.headers['X-CSRF-Token'], 'csrf-1');
  assert.equal(
    calls[3].path,
    '/api/v1/works/work%2F1/transcripts/transcript-1/export?format=srt&revision=1&startMs=0&endMs=1000',
  );

  const conflicting = new ClipFlowApi(async () =>
    Response.json(
      {
        code: 'TRANSCRIPT_REVISION_CONFLICT',
        currentRevision: 3,
        current: { ...updated, revision: 3 },
      },
      { status: 409 },
    ),
  );
  await assert.rejects(
    conflicting.updateTranscript(
      'work-1',
      'transcript-1',
      { expectedRevision: 2, segments: updated.segments },
      'csrf-1',
    ),
    (error) =>
      error instanceof TranscriptConflictError &&
      error.currentRevision === 3 &&
      error.current.revision === 3,
  );
});

const clipSha256 = 'a'.repeat(64);
const clipPreviewId = '11111111-1111-4111-8111-111111111111';

function clipVersionFixture(overrides = {}) {
  return {
    id: 'version-1',
    workId: 'work-1',
    clipId: 'clip-1',
    revision: 2,
    linkId: 'link-1',
    artifactId: 'artifact-1',
    sha256: clipSha256,
    sizeBytes: 1536,
    filename: 'final.mp4',
    actorId: 'operator-1',
    provenance: {
      kind: 'external',
      author: 'Анна',
      source: 'Внешний редактор',
      changes: 'Исправлены титры',
    },
    reportId: 'report-1',
    quality: {
      passed: true,
      observed: { durationMs: 12_000, videoCodec: 'h264' },
      findings: [],
    },
    createdAt: '2026-12-27T10:00:00.000Z',
    review: null,
    ...overrides,
  };
}

function clipReviewFixture(overrides = {}) {
  return {
    id: 'review-1',
    versionId: 'version-1',
    artifactId: 'artifact-1',
    revision: 2,
    sha256: clipSha256,
    actorId: 'operator-1',
    decision: 'rejected',
    reason: 'Исправить титры',
    previewId: clipPreviewId,
    decidedAt: '2026-12-27T10:05:00.000Z',
    snapshot: {
      version: { id: 'version-1' },
      provenance: { kind: 'external' },
      render: {},
      captions: null,
    },
    ...overrides,
  };
}

test('clip library client lists, reads and reviews versions with CSRF', async () => {
  const calls = [];
  const version = clipVersionFixture();
  const review = clipReviewFixture();
  const api = new ClipFlowApi(async (path, init) => {
    calls.push({ path, init });
    if (path.includes('/clip-versions?query=')) return Response.json([version]);
    if (path.endsWith('/clip-versions/version%2F1') && init.method === 'GET')
      return Response.json(version);
    if (path.endsWith('/clip-versions/version-1/reviews')) {
      assert.equal(init.method, 'POST');
      assert.equal(init.headers['X-CSRF-Token'], 'csrf-review');
      return Response.json(review, { status: 201 });
    }
    throw new Error(`unexpected ${init.method} ${path}`);
  });

  const listed = await api.listClipVersions('work/1', ' Анна / клип ');
  assert.deepEqual(listed, [version]);
  const loaded = await api.getClipVersion('work/1', 'version/1');
  assert.equal(loaded.id, 'version-1');
  const reviewed = await api.reviewClipVersion(
    'work/1',
    'version-1',
    {
      decision: 'rejected',
      reason: 'Исправить титры',
      previewId: clipPreviewId,
    },
    'csrf-review',
  );
  assert.deepEqual(reviewed, review);

  assert.equal(
    calls[0].path,
    `/api/v1/works/work%2F1/clip-versions?query=${encodeURIComponent('Анна / клип')}`,
  );
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers['X-CSRF-Token'], undefined);
  assert.equal(
    calls[1].path,
    '/api/v1/works/work%2F1/clip-versions/version%2F1',
  );
  assert.equal(
    calls[2].path,
    '/api/v1/works/work%2F1/clip-versions/version-1/reviews',
  );
  assert.equal(calls[2].init.credentials, 'include');
  assert.deepEqual(JSON.parse(calls[2].init.body), {
    decision: 'rejected',
    reason: 'Исправить титры',
    previewId: clipPreviewId,
  });
});

test('clip preview returns checked MP4 and JPEG headers as blobs', async () => {
  const calls = [];
  const api = new ClipFlowApi(async (path, init) => {
    calls.push({ path, init });
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['X-CSRF-Token'], 'csrf-preview');
    if (path.endsWith('/preview')) {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: {
          'Content-Type': 'video/mp4',
          'X-Clip-Version': 'version-1',
          'X-Clip-Sha256': clipSha256,
          'X-Review-Preview': clipPreviewId,
        },
      });
    }
    if (path.endsWith('/preview?positionMs=1200')) {
      return new Response(new Uint8Array([4, 5]), {
        status: 200,
        headers: {
          'Content-Type': 'image/jpeg',
          'X-Clip-Version': 'version-1',
          'X-Clip-Sha256': clipSha256,
          'X-Frame-Time-Ms': '1190',
        },
      });
    }
    throw new Error(`unexpected ${path}`);
  });

  const video = await api.previewClipVersion('work-1', 'version-1', {
    csrfToken: 'csrf-preview',
    expectedSha256: clipSha256,
  });
  assert.equal(video.kind, 'video');
  assert.equal(video.versionId, 'version-1');
  assert.equal(video.sha256, clipSha256);
  assert.equal(video.previewId, clipPreviewId);
  assert.equal(video.frameTimeMs, null);
  assert.equal(video.mediaType, 'video/mp4');
  assert.deepEqual(
    Array.from(new Uint8Array(await video.blob.arrayBuffer())),
    [1, 2, 3],
  );
  assert.equal(
    verifiedReviewPreviewId({ id: 'version-1', sha256: clipSha256 }, video),
    clipPreviewId,
  );
  assert.equal(
    verifiedReviewPreviewId({ id: 'version-2', sha256: clipSha256 }, video),
    null,
  );
  assert.equal(
    verifiedReviewPreviewId({ id: 'version-1', sha256: 'b'.repeat(64) }, video),
    null,
  );

  const frame = await api.previewClipVersion('work-1', 'version-1', {
    csrfToken: 'csrf-preview',
    expectedSha256: clipSha256,
    positionMs: 1200,
  });
  assert.equal(frame.kind, 'frame');
  assert.equal(frame.previewId, null);
  assert.equal(frame.frameTimeMs, 1190);
  assert.equal(frame.mediaType, 'image/jpeg');
  assert.deepEqual(
    Array.from(new Uint8Array(await frame.blob.arrayBuffer())),
    [4, 5],
  );
  assert.equal(
    calls[0].path,
    '/api/v1/works/work-1/clip-versions/version-1/preview',
  );
  assert.equal(
    calls[1].path,
    '/api/v1/works/work-1/clip-versions/version-1/preview?positionMs=1200',
  );
  assert.ok(calls.every((call) => call.init.credentials === 'include'));
});

test('clip preview rejects mismatched binary headers and surfaces review errors', async () => {
  const invalidCases = [
    {
      name: 'version mismatch',
      positionMs: undefined,
      headers: {
        'Content-Type': 'video/mp4',
        'X-Clip-Version': 'version-other',
        'X-Clip-Sha256': clipSha256,
        'X-Review-Preview': clipPreviewId,
      },
      message: /другой версии/,
    },
    {
      name: 'sha mismatch',
      positionMs: undefined,
      headers: {
        'Content-Type': 'video/mp4',
        'X-Clip-Version': 'version-1',
        'X-Clip-Sha256': 'b'.repeat(64),
        'X-Review-Preview': clipPreviewId,
      },
      message: /не совпадает/,
    },
    {
      name: 'missing preview id',
      positionMs: undefined,
      headers: {
        'Content-Type': 'video/mp4',
        'X-Clip-Version': 'version-1',
        'X-Clip-Sha256': clipSha256,
      },
      message: /идентификатор просмотра/,
    },
    {
      name: 'missing frame time',
      positionMs: 10,
      headers: {
        'Content-Type': 'image/jpeg',
        'X-Clip-Version': 'version-1',
        'X-Clip-Sha256': clipSha256,
      },
      message: /метку кадра/,
    },
  ];

  for (const invalid of invalidCases) {
    const api = new ClipFlowApi(
      async () =>
        new Response(new Uint8Array([1]), {
          status: 200,
          headers: invalid.headers,
        }),
    );
    await assert.rejects(
      api.previewClipVersion('work-1', 'version-1', {
        csrfToken: 'csrf-preview',
        expectedSha256: clipSha256,
        positionMs: invalid.positionMs,
      }),
      (error) =>
        error instanceof ApiError &&
        error.code === 'INVALID_PREVIEW_RESPONSE' &&
        invalid.message.test(error.message),
      invalid.name,
    );
  }

  const conflictApi = new ClipFlowApi(async () =>
    Response.json({ message: 'REVIEW_CONFLICT' }, { status: 409 }),
  );
  await assert.rejects(
    conflictApi.reviewClipVersion(
      'work-1',
      'version-1',
      { decision: 'approved' },
      'csrf-review',
    ),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 409);
      assert.equal(error.code, 'REVIEW_CONFLICT');
      assert.match(clipLibraryErrorText(error), /уже сохранено/);
      return true;
    },
  );
});

test('clip version helpers keep newest versions first and show immutable states', () => {
  const older = clipVersionFixture({
    id: 'version-old',
    createdAt: '2026-12-26T10:00:00.000Z',
  });
  const waiting = clipVersionFixture({
    id: 'version-new',
    createdAt: '2026-12-27T10:00:00.000Z',
  });
  const approved = clipVersionFixture({
    id: 'version-approved',
    review: clipReviewFixture({ decision: 'approved', reason: null }),
  });
  const rejected = clipVersionFixture({
    id: 'version-rejected',
    review: clipReviewFixture(),
  });
  const invalid = clipVersionFixture({
    quality: {
      passed: false,
      observed: { durationMs: 12_000, videoCodec: 'h264' },
      findings: [
        { code: 'FULL_DECODE_FAILED', severity: 'error', message: 'bad' },
      ],
    },
  });

  assert.deepEqual(
    sortClipVersionsNewestFirst([older, waiting]).map((item) => item.id),
    ['version-new', 'version-old'],
  );
  assert.equal(clipVersionStatusLabel(waiting), 'Ожидает решения');
  assert.equal(clipVersionStatusLabel(approved), 'Одобрен');
  assert.equal(clipVersionStatusLabel(rejected), 'Возвращён');
  assert.equal(clipVersionStatusLabel(invalid), 'Проверка не пройдена');

  const preview = {
    versionId: 'version-new',
    sha256: clipSha256,
    previewId: clipPreviewId,
  };
  assert.deepEqual(
    buildClipReviewInput({
      version: waiting,
      decision: 'approved',
      reason: '   ',
      preview,
    }),
    { ok: true, input: { decision: 'approved', previewId: clipPreviewId } },
  );
  assert.deepEqual(
    buildClipReviewInput({
      version: waiting,
      decision: 'approved',
      reason: 'Проверено',
      preview: { ...preview, versionId: 'version-other' },
    }),
    {
      ok: false,
      error:
        'Сначала загрузите подтверждённый уменьшенный просмотр этой версии.',
    },
  );
  assert.deepEqual(
    buildClipReviewInput({
      version: waiting,
      decision: 'approved',
      reason: '',
      preview: null,
    }),
    {
      ok: false,
      error:
        'Сначала загрузите подтверждённый уменьшенный просмотр этой версии.',
    },
  );
  assert.deepEqual(
    buildClipReviewInput({
      version: waiting,
      decision: 'rejected',
      reason: 'Исправить титры',
      preview: null,
    }),
    {
      ok: true,
      input: { decision: 'rejected', reason: 'Исправить титры' },
    },
  );
  assert.deepEqual(
    buildClipReviewInput({
      version: waiting,
      decision: 'rejected',
      reason: '   ',
      preview: null,
    }),
    { ok: false, error: 'Для возврата укажите непустую причину.' },
  );
  assert.deepEqual(
    buildClipReviewInput({
      version: invalid,
      decision: 'approved',
      reason: '',
      preview: null,
    }),
    {
      ok: false,
      error: 'Одобрение недоступно: файл не прошёл техническую проверку.',
    },
  );
});
