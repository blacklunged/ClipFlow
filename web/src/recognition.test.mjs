import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClipFlowApi } from './api.ts';
import {
  recognitionAutomaticStartAvailable,
  recognitionCanCancel,
  recognitionOperationStateLabel,
  recognitionProviderExplanation,
  recognitionResultStateLabel,
} from './recognition.ts';

const plan = {
  workId: 'work-1',
  source: {
    artifactId: 'source-1',
    filename: 'episode.mp4',
    role: 'video',
    sha256: 'a'.repeat(64),
    durationMs: 120000,
  },
  tracks: [],
  selectedTrack: {
    trackIndex: 0,
    streamIndex: 1,
    codec: 'aac',
    language: 'ru',
    channels: 2,
    sampleRate: 48000,
    label: 'дорожка 0 · AAC · ru',
  },
  scope: null,
  provider: {
    name: 'clipyyy',
    model: 'small',
    language: 'ru',
    available: true,
    reason: null,
  },
  directCost: { currency: 'USD', amountMicros: '0' },
  amortizedCost: 'unknown',
  manualImportAvailable: true,
  coverage: { cacheHit: false },
};

test('describes clipyyy Whisper availability and operation states', () => {
  assert.equal(recognitionAutomaticStartAvailable(plan), true);
  assert.equal(
    recognitionAutomaticStartAvailable({ ...plan, coverage: null }),
    false,
  );
  const offline = { ...plan, provider: { ...plan.provider, available: false } };
  assert.equal(recognitionAutomaticStartAvailable(offline), false);
  assert.equal(
    recognitionAutomaticStartAvailable({
      ...offline,
      coverage: { cacheHit: true },
    }),
    true,
  );
  assert.match(recognitionProviderExplanation(plan), /Whisper small/);
  assert.equal(recognitionOperationStateLabel('queued'), 'в очереди');
  assert.equal(recognitionOperationStateLabel('failed'), 'ошибка');
  assert.equal(recognitionCanCancel('running'), true);
  assert.equal(recognitionCanCancel('succeeded'), false);
  assert.match(recognitionResultStateLabel('empty'), /Речь не обнаружена/);
  assert.match(recognitionResultStateLabel('partial'), /Частичное/);
});

test('recognition API uses selection only, idempotency key, operation polling and cancel', async () => {
  const calls = [];
  const operation = {
    id: 'operation-1',
    status: 'queued',
    resultRef: null,
    error: null,
    resultState: null,
    conflictCount: 0,
    resources: null,
    directCost: { currency: 'USD', amountMicros: '0' },
    amortizedCost: 'unknown',
    manualImportAvailable: true,
  };
  const request = async (path, init) => {
    calls.push({ path, init });
    return Response.json(
      path.endsWith('/plan')
        ? plan
        : path.endsWith('/execute')
          ? { created: true, operation }
          : operation,
    );
  };
  const api = new ClipFlowApi(request);
  const selection = {
    sourceArtifactId: 'source-1',
    mode: 'selection',
    trackIndex: 1,
    startMs: 1000,
    endMs: 2500,
  };
  await api.getRecognitionPlan('work-1', selection);
  await api.executeRecognition('work-1', selection, 'csrf-1', 'execution-1');
  await api.getRecognitionOperation('work-1', 'operation-1');
  await api.cancelRecognition('work-1', 'operation-1', 'csrf-1');

  assert.equal(
    calls[0].path,
    '/api/v1/works/work-1/recognition/plan?sourceArtifactId=source-1&mode=selection&trackIndex=1&startMs=1000&endMs=2500',
  );
  assert.deepEqual(JSON.parse(calls[1].init.body), selection);
  assert.equal(calls[1].init.headers['Idempotency-Key'], 'execution-1');
  assert.equal(calls[1].init.headers['X-CSRF-Token'], 'csrf-1');
  assert.equal(
    calls[2].path,
    '/api/v1/works/work-1/recognition/operations/operation-1',
  );
  assert.equal(
    calls[3].path,
    '/api/v1/works/work-1/recognition/operations/operation-1/cancel',
  );
});
