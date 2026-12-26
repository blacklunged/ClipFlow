import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AcceptedObject } from '../sources/accepted-object.js';
import type { ArtifactWithLink } from '../sources/work-artifacts.js';
import {
  LOCAL_ASR_COST,
  parseRecognitionExecuteBody,
  parseRecognitionScopeQuery,
  type RecognitionOperationPayload,
  type RecognitionOperationsPort,
  RecognitionScopeError,
  type RecognitionScopeRequest,
  RecognitionScopeService,
  type RecognitionScopeSnapshot,
} from './recognition-scope.js';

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
  readonly planInputs: RecognitionScopeSnapshot[] = [];
  providerAvailable = false;

  async coverage(_workId: string, snapshot: RecognitionScopeSnapshot) {
    this.planInputs.push(snapshot);
    return {
      cacheKey: 'cache-key-1',
      cacheHit: false,
      requestedIntervals: [snapshot.interval],
      coveredIntervals: [],
      missingIntervals: [snapshot.interval],
      matchingRecordIds: [],
    };
  }

  async enqueue(_workId: string, _actorId: string, key: string) {
    return { created: true, operation: operationView(key) };
  }

  async get(_workId: string, _actorId: string, operationId: string) {
    return operationView(operationId);
  }

  async cancel(_workId: string, _actorId: string, operationId: string) {
    return { ...operationView(operationId), status: 'cancelled' as const };
  }

  async unavailableReason() {
    return this.providerAvailable ? null : 'ASR_MODEL_UNAVAILABLE';
  }
}

function operationView(id: string): RecognitionOperationPayload {
  return {
    id,
    status: 'queued',
    error: null,
    resultRef: null,
    resultState: null,
    conflictCount: 0,
    resources: null,
    directCost: LOCAL_ASR_COST,
    amortizedCost: 'unknown',
    manualImportAvailable: true,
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

test('plans a full release with the chosen track and offline Whisper settings', async () => {
  const { recognition, service, request } = setup(multiTrackSource());
  const plan = await service.plan(request({ trackIndex: 1 }));
  assert.equal(plan.source.filename, 'episode.mp4');
  assert.equal(plan.selectedTrack.streamIndex, 3);
  assert.equal(plan.scope.durationMs, 120_000);
  assert.deepEqual(plan.directCost, { currency: 'USD', amountMicros: '0' });
  assert.equal(plan.amortizedCost, 'unknown');
  assert.deepEqual(plan.provider, {
    name: 'clipyyy',
    model: 'small',
    language: 'ru',
    available: false,
    reason: 'ASR_MODEL_UNAVAILABLE',
  });
  assert.equal(plan.manualImportAvailable, true);
  assert.equal(
    recognition.planInputs[0].identity.asr.endpoint,
    'clipyyy.transcribe',
  );
  assert.equal(
    recognition.planInputs[0].identity.asr.options.sampleRateHz,
    16_000,
  );
});

test('plans only the selected source range', async () => {
  const { service, request } = setup(multiTrackSource(), true);
  const plan = await service.plan(
    request({
      mode: 'selection',
      streamIndex: 1,
      startMs: 120,
      endMs: 900,
    }),
  );
  assert.equal(plan.provider.available, true);
  assert.equal(plan.selectedTrack.trackIndex, 0);
  assert.equal(plan.scope.durationMs, 780);
  assert.deepEqual(plan.coverage?.missingIntervals, [
    { startMs: 120, endMs: 900 },
  ]);
});

test('reports unknown duration while keeping direct provider cost zero', async () => {
  const source = multiTrackSource();
  const probe = source.link.metadata.probe as Record<string, unknown>;
  delete probe.durationMs;
  const { recognition, service, request } = setup(source);
  const plan = await service.plan(request());
  assert.equal(plan.scope.durationMs, null);
  assert.equal(plan.coverage, null);
  assert.equal(plan.directCost.amountMicros, '0');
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
    }),
    {
      selection: { sourceArtifactId: 'source-1', mode: 'full' },
    },
  );
  assert.throws(
    () =>
      parseRecognitionExecuteBody({
        sourceArtifactId: 'source-1',
        mode: 'full',
        provider: 'fake',
      }),
    (error: unknown) =>
      error instanceof RecognitionScopeError &&
      error.code === 'INVALID_RECOGNITION_SCOPE',
  );
});

test('enqueues a snapshot without a budget and exposes the operation ID', async () => {
  const { service, request } = setup(multiTrackSource(), true);
  const result = await service.execute({
    ...request(),
    idempotencyKey: 'run-1',
  });
  assert.equal(result.operation.id, 'run-1');
  assert.equal(result.operation.status, 'queued');
  assert.equal(result.operation.directCost.amountMicros, '0');
});
