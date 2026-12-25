import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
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
  sourceStatusLabel,
} from './remote-source.ts';
import {
  absoluteSourceMs,
  localWindowMs,
  SourceWindowController,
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

test('bounded preview issues no media request before explicit actions and reuses cached data', async () => {
  let createCalls = 0;
  let contentCalls = 0;
  const createdUrls = [];
  const revokedUrls = [];
  const controller = new SourceWindowController(
    {
      async create(input, signal) {
        createCalls += 1;
        assert.ok(signal instanceof AbortSignal);
        assert.deepEqual(input, boundedWindowInput);
        return windowPreview;
      },
      async loadContent(preview, signal) {
        contentCalls += 1;
        assert.equal(preview.previewId, 'prv-1');
        assert.ok(signal instanceof AbortSignal);
        return new Blob([new Uint8Array([1, 2, 3, 4])], {
          type: 'video/mp4',
        });
      },
    },
    {
      createObjectUrl: (blob) => {
        const url = `blob:test-${createdUrls.length + 1}-${blob.size}`;
        createdUrls.push(url);
        return url;
      },
      revokeObjectUrl: (url) => revokedUrls.push(url),
    },
  );

  assert.equal(createCalls, 0);
  assert.equal(contentCalls, 0);
  assert.equal(createdUrls.length, 0);

  const firstPrepare = await controller.prepare(boundedWindowInput);
  assert.equal(firstPrepare.applied, true);
  assert.equal(firstPrepare.reused, false);
  assert.equal(createCalls, 1);
  assert.equal(contentCalls, 0);
  assert.equal(firstPrepare.preview.actual.startMs, 120000);
  assert.equal(firstPrepare.preview.offsetMs, 120000);
  assert.equal(firstPrepare.preview.sizeBytes, 512000);
  assert.equal(sourceWindowHasAudio(firstPrepare.preview), true);
  assert.match(sourceWindowQualityText(firstPrepare.preview), /640×360/);
  assert.match(sourceWindowQualityText(firstPrepare.preview), /400 кбит\/с/);
  assert.match(sourceWindowQualityText(firstPrepare.preview), /96 кбит\/с/);

  const firstContent = await controller.loadContent(
    firstPrepare.key,
    firstPrepare.preview,
  );
  assert.equal(firstContent.applied, true);
  assert.equal(firstContent.reused, false);
  assert.equal(contentCalls, 1);
  assert.deepEqual(createdUrls, ['blob:test-1-4']);

  const repeatedPrepare = await controller.prepare(boundedWindowInput);
  assert.equal(repeatedPrepare.applied, true);
  assert.equal(repeatedPrepare.reused, true);
  assert.equal(repeatedPrepare.preview.cached, true);
  assert.equal(createCalls, 1);

  const repeatedContent = await controller.loadContent(
    repeatedPrepare.key,
    repeatedPrepare.preview,
  );
  assert.equal(repeatedContent.applied, true);
  assert.equal(repeatedContent.reused, true);
  assert.equal(contentCalls, 1);
  assert.deepEqual(createdUrls, ['blob:test-1-4', 'blob:test-2-4']);
  assert.ok(revokedUrls.includes('blob:test-1-4'));

  controller.dispose();
  assert.ok(revokedUrls.includes('blob:test-2-4'));
});

test('stale preview responses and content requests are aborted and ignored', async () => {
  let firstSignal;
  let contentSignal;
  let resolveFirst;
  let resolveContent;
  const secondPreview = {
    ...windowPreview,
    previewId: 'prv-2',
    actual: { startMs: 120000, endMs: 165000 },
    durationMs: 45000,
  };
  let createCalls = 0;
  const controller = new SourceWindowController(
    {
      create(input, signal) {
        createCalls += 1;
        if (createCalls === 1) {
          firstSignal = signal;
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        assert.equal(input.endMs, 165000);
        return Promise.resolve(secondPreview);
      },
      loadContent(_preview, signal) {
        contentSignal = signal;
        return new Promise((resolve) => {
          resolveContent = resolve;
        });
      },
    },
    {
      createObjectUrl: () => 'blob:must-not-be-created',
      revokeObjectUrl: () => {},
    },
  );

  const first = controller.prepare(boundedWindowInput);
  const secondInput = {
    ...boundedWindowInput,
    endMs: 165000,
  };
  const second = await controller.prepare(secondInput);
  assert.equal(firstSignal.aborted, true);
  assert.equal(second.applied, true);
  assert.equal(second.preview.previewId, 'prv-2');
  resolveFirst(windowPreview);
  assert.deepEqual(await first, { applied: false });

  const content = controller.loadContent(second.key, second.preview);
  const replacement = await controller.prepare({
    ...secondInput,
    startMs: 130000,
  });
  assert.equal(replacement.applied, true);
  assert.equal(contentSignal.aborted, true);
  resolveContent(new Blob([new Uint8Array([9])]));
  assert.deepEqual(await content, { applied: false });
  controller.dispose();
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

test('window offsets preserve absolute source M and editor never loads the original artifact', () => {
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
  assert.match(editorSource, /sourceWindow && sourceWindowContentUrl/);
  assert.match(editorSource, /formatBytes\(sourceWindow\.sizeBytes\)/);
  assert.match(editorSource, /sourceWindow\.offsetMs/);
  assert.match(editorSource, /sourceWindowQualityText\(sourceWindow\)/);
  assert.equal(
    editorSource.match(/onClick=\{\(\) => void prepareSourceWindow/g)?.length,
    4,
  );
});
