import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AcceptedObject } from '../sources/accepted-object.js';
import type { ArtifactWithLink } from '../sources/work-artifacts.js';
import { DEEPGRAM_PRICING } from './deepgram-contract.js';
import {
  estimateRecognitionPrice,
  parseRecognitionExecuteBody,
  parseRecognitionScopeQuery,
  type RecognitionOperationsPort,
  RecognitionScopeError,
  type RecognitionScopeRequest,
  RecognitionScopeService,
} from './recognition-scope.js';
import type {
  ExecuteRecognitionCommand,
  RecognitionExecutionResult,
  RecognitionOperationView,
  RecognitionPlan,
  RecognitionPlanInput,
} from './recognition-types.js';

const artifact: AcceptedObject = {
  id: 'source-1',
  storageKey: '/fixtures/source.mp4',
  sizeBytes: 1024,
  sha256: 'a'.repeat(64),
  kind: 'video',
  mediaType: 'video/mp4',
};

function mediaSource(
  metadata: Record<string, unknown>,
  overrides: Partial<ArtifactWithLink['link']> = {},
): ArtifactWithLink {
  return {
    artifact,
    link: {
      id: 'link-1',
      workId: 'work-1',
      artifactId: artifact.id,
      role: 'video',
      origin: 'upload',
      originRef: null,
      filename: 'episode.mp4',
      actorId: 'operator-1',
      metadata,
      createdAt: '2026-12-26T00:00:00.000Z',
      ...overrides,
    },
  };
}

function multiTrackSource(): ArtifactWithLink {
  return mediaSource({
    probe: {
      durationMs: 120_000,
      streams: [
        { index: 0, kind: 'video', codec: 'h264' },
        {
          index: 1,
          kind: 'audio',
          codec: 'aac',
          language: 'eng',
          channels: 2,
          sampleRate: 48_000,
        },
        {
          index: 3,
          kind: 'audio',
          codec: 'opus',
          language: 'rus',
          channels: 1,
          sampleRate: 16_000,
        },
      ],
    },
  });
}

class RecordingRecognition implements RecognitionOperationsPort {
  readonly planInputs: RecognitionPlanInput[] = [];
  providerAvailable = false;

  async plan(input: RecognitionPlanInput): Promise<RecognitionPlan> {
    this.planInputs.push(input);
    return {
      cacheKey: 'cache-key-1',
      cacheHit: false,
      requestedIntervals: input.intervals,
      coveredIntervals: [],
      missingIntervals: input.intervals,
      matchingRecordIds: [],
      estimate: input.estimate,
      providerConfigured: this.providerAvailable,
      manualImportAvailable: input.workId !== undefined,
    };
  }

  async execute(
    command: ExecuteRecognitionCommand,
  ): Promise<RecognitionExecutionResult> {
    return {
      kind: 'operation',
      created: true,
      dispatch: 'attempted',
      operation: operationView(command),
    };
  }

  async get(operationId: string): Promise<RecognitionOperationView> {
    return operationView({ id: operationId });
  }

  async reconcile(operationId: string): Promise<RecognitionOperationView> {
    return operationView({ id: operationId });
  }

  isProviderAvailable(): boolean {
    return this.providerAvailable;
  }
}

function operationView(
  input: Partial<ExecuteRecognitionCommand> & { id?: string },
): RecognitionOperationView {
  return {
    id: input.id ?? 'operation-1',
    actorId: input.actorId ?? 'operator-1',
    workId: input.workId ?? 'work-1',
    pipelineStepId: null,
    pipelineAttemptId: null,
    requestKey: input.idempotencyKey ?? 'execution-1',
    provider: 'deepgram',
    model: 'nova-3',
    providerRequestId: 'provider-1',
    state: 'succeeded',
    reconciliationStatus: 'pending',
    expense: {
      state: 'reserved',
      currency: input.estimate?.currency ?? 'USD',
      estimateMicros: input.estimate?.amountMicros ?? 108n,
      reserveMicros: input.estimate?.amountMicros ?? 108n,
      actualMicros: null,
    },
    error: null,
    resultRef: { transcriptId: 'transcript-1', revision: 1 },
    manualImportAvailable: true,
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    dispatchedAt: '2026-12-26T00:00:01.000Z',
    reconciledAt: null,
  };
}

function setup(source: ArtifactWithLink, providerAvailable = false) {
  const recognition = new RecordingRecognition();
  recognition.providerAvailable = providerAvailable;
  const service = new RecognitionScopeService({
    works: { get: async (id, actorId) => ({ id, ownerId: actorId }) as never },
    links: { list: async () => [source] },
    recognition,
  });
  const request = (
    overrides: Partial<RecognitionScopeRequest> = {},
  ): RecognitionScopeRequest => ({
    workId: 'work-1',
    actorId: 'operator-1',
    sourceArtifactId: artifact.id,
    mode: 'full',
    ...overrides,
  });
  return { recognition, service, request };
}

test('plans the full release with explicit track selection and a micro-precise estimate', async () => {
  const { recognition, service, request } = setup(multiTrackSource());
  const plan = await service.plan(request({ trackIndex: 1 }));

  assert.equal(plan.source.filename, 'episode.mp4');
  assert.equal(plan.tracks.length, 2);
  assert.deepEqual(plan.selectedTrack, {
    trackIndex: 1,
    streamIndex: 3,
    codec: 'opus',
    language: 'rus',
    channels: 1,
    sampleRate: 16_000,
    label: 'дорожка 1 · поток 3 · OPUS · rus · 1 канал · 16 кГц',
  });
  assert.deepEqual(plan.scope, {
    mode: 'full',
    startMs: 0,
    endMs: 120_000,
    durationMs: 120_000,
  });
  assert.equal(plan.estimate.status, 'estimated');
  assert.equal(plan.estimate.currency, 'USD');
  assert.equal(plan.estimate.amount, '0.008600');
  assert.equal(plan.estimate.amountMicros, '8600');
  assert.equal(plan.provider.available, false);
  assert.equal(plan.manualImportAvailable, true);
  assert.equal(recognition.planInputs[0]?.identity.trackIndex, 1);
  assert.equal(recognition.planInputs[0]?.identity.streamIndex, 3);
});

test('plans a bounded selection and keeps the price at micro-unit precision', async () => {
  const { recognition, service, request } = setup(multiTrackSource());
  const plan = await service.plan(
    request({ mode: 'selection', startMs: 1_000, endMs: 2_500 }),
  );

  assert.deepEqual(plan.scope, {
    mode: 'selection',
    startMs: 1_000,
    endMs: 2_500,
    durationMs: 1_500,
  });
  assert.equal(plan.estimate.status, 'estimated');
  assert.equal(plan.estimate.amount, '0.000108');
  assert.equal(plan.estimate.amountMicros, '108');
  assert.equal(plan.estimate.rounding, 'up-to-micro-unit');
  assert.deepEqual(recognition.planInputs[0]?.intervals, [
    { startMs: 1_000, endMs: 2_500 },
  ]);
});

test('reports unknown duration and price without substituting zero', async () => {
  const source = multiTrackSource();
  source.link.metadata = {
    probe: {
      durationMs: null,
      streams: [{ index: 1, kind: 'audio', codec: 'aac' }],
    },
  };
  const { recognition, service, request } = setup(source);
  const plan = await service.plan(request());

  assert.equal(plan.scope.durationMs, null);
  assert.equal(plan.estimate.status, 'unknown');
  assert.equal(plan.estimate.currency, null);
  assert.equal(plan.estimate.amount, null);
  assert.equal(plan.estimate.amountMicros, null);
  assert.equal(plan.estimate.reason, 'DURATION_UNAVAILABLE');
  assert.equal(plan.provider.available, false);
  assert.equal(plan.coverage, null);
  assert.equal(recognition.planInputs.length, 0);
});

test('recognizes extracted audio metadata as a selectable source track', async () => {
  const source = mediaSource(
    {
      durationMs: 4_000,
      language: 'ru',
      track: {
        trackIndex: 2,
        streamIndex: 5,
        codec: 'aac',
        language: null,
        channels: 2,
        sampleRate: 44_100,
      },
    },
    {
      role: 'audio',
      origin: 'extractedAudio',
      filename: 'audio-2.wav',
    },
  );
  const { service, request } = setup(source);
  const plan = await service.plan(request());

  assert.equal(plan.source.role, 'audio');
  assert.equal(plan.tracks.length, 1);
  assert.equal(plan.selectedTrack.trackIndex, 2);
  assert.equal(plan.selectedTrack.streamIndex, 5);
  assert.equal(plan.selectedTrack.language, 'ru');
  assert.equal(plan.scope.durationMs, 4_000);
});

test('rejects missing, fractional, negative, reversed and out-of-source bounds', async () => {
  const { service, request } = setup(multiTrackSource());
  const invalidSelections = [
    { mode: 'selection' as const, startMs: 0 },
    { mode: 'selection' as const, endMs: 1_000 },
    { mode: 'selection' as const, startMs: 1.5, endMs: 2_000 },
    { mode: 'selection' as const, startMs: -1, endMs: 2_000 },
    { mode: 'selection' as const, startMs: 2_000, endMs: 2_000 },
    { mode: 'selection' as const, startMs: 2_000, endMs: 1_000 },
    { mode: 'selection' as const, startMs: 0, endMs: 120_001 },
    { mode: 'full' as const, startMs: 0, endMs: 1_000 },
  ];

  for (const selection of invalidSelections) {
    await assert.rejects(
      service.plan(request(selection)),
      (error: unknown) =>
        error instanceof RecognitionScopeError &&
        error.code === 'INVALID_RANGE',
    );
  }
});

test('rejects invalid and missing audio track selections', async () => {
  const { service, request } = setup(multiTrackSource());
  const invalidSelections = [
    { trackIndex: -1 },
    { trackIndex: 1.25 },
    { streamIndex: -2 },
    { trackIndex: 0, streamIndex: 3 },
    { trackIndex: 9 },
  ];

  for (const selection of invalidSelections) {
    await assert.rejects(service.plan(request(selection)), (error: unknown) => {
      return (
        error instanceof RecognitionScopeError &&
        ['INVALID_TRACK_SELECTION', 'AUDIO_TRACK_NOT_FOUND'].includes(
          error.code,
        )
      );
    });
  }

  const noAudio = mediaSource({
    durationMs: 5_000,
    streams: [{ index: 0, kind: 'video', codec: 'h264' }],
  });
  const noAudioSetup = setup(noAudio);
  await assert.rejects(
    noAudioSetup.service.plan(noAudioSetup.request()),
    (error: unknown) =>
      error instanceof RecognitionScopeError &&
      error.code === 'AUDIO_TRACK_NOT_FOUND',
  );
});

test('validates HTTP query and execute body strictly', () => {
  assert.deepEqual(
    parseRecognitionScopeQuery({
      sourceArtifactId: 'source-1',
      mode: 'selection',
      trackIndex: '1',
      startMs: '100',
      endMs: '200',
    }),
    {
      sourceArtifactId: 'source-1',
      mode: 'selection',
      trackIndex: 1,
      startMs: 100,
      endMs: 200,
    },
  );
  assert.throws(
    () =>
      parseRecognitionScopeQuery({
        sourceArtifactId: 'source-1',
        mode: 'selection',
        startMs: '-1',
        endMs: '200',
      }),
    (error: unknown) =>
      error instanceof RecognitionScopeError && error.code === 'INVALID_RANGE',
  );
  assert.throws(
    () =>
      parseRecognitionScopeQuery({
        sourceArtifactId: 'source-1',
        mode: 'full',
        extra: 'x',
      }),
    (error: unknown) =>
      error instanceof RecognitionScopeError &&
      error.code === 'INVALID_RECOGNITION_SCOPE',
  );
  assert.deepEqual(
    parseRecognitionExecuteBody({
      sourceArtifactId: 'source-1',
      mode: 'full',
      budgetId: 'budget-1',
    }),
    {
      selection: { sourceArtifactId: 'source-1', mode: 'full' },
      budgetId: 'budget-1',
    },
  );
  assert.throws(
    () =>
      parseRecognitionExecuteBody({
        sourceArtifactId: 'source-1',
        mode: 'full',
        budgetId: 'budget-1',
        provider: 'fake',
      }),
    (error: unknown) =>
      error instanceof RecognitionScopeError &&
      error.code === 'INVALID_RECOGNITION_SCOPE',
  );
});

test('computes price with the fixed contract rate and serializes operation money', async () => {
  const price = estimateRecognitionPrice({
    provider: 'deepgram',
    model: 'nova-3',
    language: 'ru',
    durationMs: 1_000,
  });
  assert.equal(price.money?.amountMicros, 72n);
  assert.equal(price.estimate.status, 'estimated');
  assert.equal(price.estimate.amount, '0.000072');
  assert.equal(price.estimate.rateUsdPerMinute, '0.0043');
  assert.equal(price.estimate.checkedAt, DEEPGRAM_PRICING.checkedAt);

  const unsupported = estimateRecognitionPrice({
    provider: 'deepgram',
    model: 'nova-3',
    language: 'en',
    durationMs: 1_000,
  });
  assert.equal(unsupported.estimate.status, 'unknown');
  assert.equal(unsupported.money, null);

  const { service, request } = setup(multiTrackSource(), true);
  const executed = await service.execute({
    ...request({ mode: 'selection', startMs: 1_000, endMs: 2_500 }),
    budgetId: 'budget-1',
    idempotencyKey: 'execution-1',
  });
  assert.equal(executed.kind, 'operation');
  if (executed.kind === 'operation') {
    assert.equal(executed.operation.expense.estimateMicros, '108');
    assert.equal(executed.operation.expense.reserveMicros, '108');
  }
});
