import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClipFlowApi } from './api.ts';
import {
  recognitionAutomaticStartAvailable,
  recognitionExpenseLabel,
  recognitionMicrosLabel,
  recognitionOperationStateLabel,
  recognitionPriceLabel,
  recognitionProviderExplanation,
  recognitionReconciliationLabel,
} from './recognition.ts';

const estimatedPrice = {
  status: 'estimated',
  currency: 'USD',
  amount: '0.000108',
  amountMicros: '108',
  rateUsdPerMinute: '0.0043',
  rateMicrosPerMinute: '4300',
  basis: 'Deepgram Nova-3 pre-recorded Pay as you go',
  checkedAt: '2026-12-26',
  rounding: 'up-to-micro-unit',
};

const unavailablePlan = {
  workId: 'work-1',
  source: {
    artifactId: 'source-1',
    filename: 'episode.mp4',
    role: 'video',
    sha256: 'a'.repeat(64),
    durationMs: 120_000,
  },
  tracks: [],
  selectedTrack: {
    trackIndex: 0,
    streamIndex: 1,
    codec: 'aac',
    language: 'ru',
    channels: 2,
    sampleRate: 48_000,
    label: 'дорожка 0 · поток 1 · AAC · ru · 2 канала · 48 кГц',
  },
  scope: {
    mode: 'selection',
    startMs: 1_000,
    endMs: 2_500,
    durationMs: 1_500,
  },
  estimate: estimatedPrice,
  provider: {
    name: 'deepgram',
    model: 'nova-3',
    available: false,
    reason: 'PROVIDER_NOT_CONFIGURED',
  },
  manualImportAvailable: true,
  coverage: null,
};

test('formats an exact micro-unit estimate and an explicit unknown price', () => {
  const label = recognitionPriceLabel(estimatedPrice);
  assert.match(label, /^Оценка:/);
  assert.match(label, /USD 0\.000108/);
  assert.match(label, /0\.0043 USD\/мин/);
  assert.match(label, /2026-12-26/);
  assert.match(label, /до 0\.000001 USD/);
  assert.doesNotMatch(label, /0\.00 USD/);

  const unknown = recognitionPriceLabel({
    ...estimatedPrice,
    status: 'unknown',
    currency: null,
    amount: null,
    amountMicros: null,
    rateUsdPerMinute: null,
    rateMicrosPerMinute: null,
    rounding: null,
    reason: 'DURATION_UNAVAILABLE',
  });
  assert.match(unknown, /Цена не определена/);
  assert.match(unknown, /не считается нулём/);
  assert.doesNotMatch(unknown, /USD 0/);
});

test('disables automatic start and keeps the manual import explanation without a provider', () => {
  assert.equal(recognitionAutomaticStartAvailable(unavailablePlan), false);
  assert.equal(recognitionAutomaticStartAvailable(null), false);
  assert.equal(
    recognitionAutomaticStartAvailable({
      ...unavailablePlan,
      provider: { ...unavailablePlan.provider, available: true, reason: null },
    }),
    true,
  );
  const explanation = recognitionProviderExplanation(unavailablePlan);
  assert.match(explanation, /Deepgram не настроен/);
  assert.match(explanation, /автоматический платный запуск недоступен/);
  assert.match(explanation, /Ручной импорт SRT, VTT или JSON/);
});

test('formats operation state, reconciliation and ledger expense', () => {
  assert.equal(
    recognitionOperationStateLabel('uncertain'),
    'исход не определён',
  );
  assert.equal(recognitionReconciliationLabel('pending'), 'ожидает сверки');
  assert.equal(recognitionMicrosLabel('USD', '1234567'), 'USD 1.234567');
  assert.equal(recognitionMicrosLabel('USD', null), 'не определено');
  assert.equal(
    recognitionExpenseLabel({
      state: 'charged',
      currency: 'USD',
      estimateMicros: '108',
      reserveMicros: '108',
      actualMicros: '107',
    }),
    'USD 0.000107 · списано',
  );
  assert.equal(
    recognitionExpenseLabel({
      state: 'reserved',
      currency: 'USD',
      estimateMicros: '108',
      reserveMicros: '108',
      actualMicros: null,
    }),
    'USD 0.000108 · зарезервировано, списание не подтверждено',
  );
  assert.equal(
    recognitionExpenseLabel({
      state: 'released',
      currency: 'USD',
      estimateMicros: '108',
      reserveMicros: '108',
      actualMicros: '0',
    }),
    'USD 0.000000 · резерв освобождён, списание не подтверждено',
  );
  assert.match(
    recognitionExpenseLabel({
      state: 'unknown',
      currency: 'USD',
      estimateMicros: '108',
      reserveMicros: null,
      actualMicros: null,
    }),
    /расход не определён/,
  );
});

test('recognition API methods preserve scope query, CSRF and idempotency key', async () => {
  const calls = [];
  const request = async (path, init) => {
    calls.push({ path, init });
    return Response.json(
      path.includes('/recognition/plan')
        ? unavailablePlan
        : {
            kind: 'operation',
            created: true,
            dispatch: 'attempted',
            operation: {
              id: 'operation-1',
              actorId: 'operator-1',
              workId: 'work-1',
              pipelineStepId: null,
              pipelineAttemptId: null,
              requestKey: 'execution-1',
              provider: 'deepgram',
              model: 'nova-3',
              providerRequestId: null,
              state: 'prepared',
              reconciliationStatus: 'not_required',
              expense: {
                state: 'reserved',
                currency: 'USD',
                estimateMicros: '108',
                reserveMicros: '108',
                actualMicros: null,
              },
              error: null,
              resultRef: null,
              manualImportAvailable: true,
              createdAt: '2026-12-26T00:00:00.000Z',
              updatedAt: '2026-12-26T00:00:00.000Z',
              dispatchedAt: null,
              reconciledAt: null,
            },
          },
    );
  };
  const api = new ClipFlowApi(request);
  await api.getRecognitionPlan('work-1', {
    sourceArtifactId: 'source-1',
    mode: 'selection',
    trackIndex: 1,
    startMs: 1_000,
    endMs: 2_500,
  });
  await api.executeRecognition(
    'work-1',
    {
      sourceArtifactId: 'source-1',
      mode: 'selection',
      trackIndex: 1,
      startMs: 1_000,
      endMs: 2_500,
      budgetId: 'budget-1',
    },
    'csrf-1',
    'execution-1',
  );

  assert.equal(
    calls[0].path,
    '/api/v1/works/work-1/recognition/plan?sourceArtifactId=source-1&mode=selection&trackIndex=1&startMs=1000&endMs=2500',
  );
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.credentials, 'include');
  assert.equal(calls[1].path, '/api/v1/works/work-1/recognition/execute');
  assert.equal(calls[1].init.method, 'POST');
  assert.equal(calls[1].init.headers['X-CSRF-Token'], 'csrf-1');
  assert.equal(calls[1].init.headers['Idempotency-Key'], 'execution-1');
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    sourceArtifactId: 'source-1',
    mode: 'selection',
    trackIndex: 1,
    startMs: 1_000,
    endMs: 2_500,
    budgetId: 'budget-1',
  });
});
