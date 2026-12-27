import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildTranscriptCacheKey,
  lookupTranscriptCoverage,
  TRANSCRIPT_CACHE_KEY_VERSION,
  TranscriptCoverageError,
  type TranscriptAsrIdentity,
  type TranscriptAsrParameterValue,
  type TranscriptCacheIdentity,
  type TranscriptCacheRecord,
} from './cache-coverage.js';

const SOURCE_SHA256 = 'a'.repeat(64);

function identity(): TranscriptCacheIdentity {
  return {
    sourceArtifactId: 'source-video-1',
    sourceSha256: SOURCE_SHA256,
    audioRef: 'source-track-0',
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
  };
}

function record(
  id: string,
  cacheKey: string,
  coverage: readonly { startMs: number; endMs: number }[],
  resultState: TranscriptCacheRecord['resultState'] = 'complete',
): TranscriptCacheRecord {
  return { id, cacheKey, coverage, resultState };
}

function assertCoverageError(
  operation: () => unknown,
  code: TranscriptCoverageError['code'],
  field: string,
): void {
  assert.throws(operation, (error: unknown) => {
    assert.ok(error instanceof TranscriptCoverageError);
    assert.equal(error.code, code);
    assert.equal(error.field, field);
    return true;
  });
}

test('cache key is canonical and excludes scene and presentation choices', () => {
  const base = identity();
  const firstScene = {
    ...base,
    bannerId: 'banner-a',
    editSelection: { startMs: 1_000, endMs: 4_000 },
    estimatedCostMicros: 12_500,
    uiTheme: 'dark',
  };
  const secondScene = {
    ...base,
    asr: {
      ...base.asr,
      options: {
        mip_opt_out: true,
        utt_split: 0.8,
        utterances: true,
        smart_format: true,
      },
    },
    bannerId: 'banner-b',
    editSelection: { startMs: 500, endMs: 9_000 },
    estimatedCostMicros: 99_000,
    uiTheme: 'light',
  };

  const firstKey = buildTranscriptCacheKey(firstScene);
  assert.match(firstKey, /^[a-f0-9]{64}$/);
  assert.equal(TRANSCRIPT_CACHE_KEY_VERSION, 'transcript-cache-key-v1');
  assert.equal(firstKey, buildTranscriptCacheKey(secondScene));

  const cached = record('cached-scene', firstKey, [
    { startMs: 0, endMs: 2_000 },
  ]);
  for (const scene of [firstScene, secondScene]) {
    const result = lookupTranscriptCoverage({
      identity: scene,
      intervals: [{ startMs: 0, endMs: 2_000 }],
      records: [cached],
    });
    assert.equal(result.cacheHit, true);
    assert.deepEqual(result.missingIntervals, []);
  }
});

test('cache key changes for every source, track, language and ASR identity field', () => {
  const base = identity();
  const baseKey = buildTranscriptCacheKey(base);
  const changedIdentities: TranscriptCacheIdentity[] = [
    { ...base, sourceArtifactId: 'source-video-2' },
    { ...base, sourceSha256: 'b'.repeat(64) },
    { ...base, audioRef: 'source-track-0-reencoded' },
    { ...base, trackIndex: 1 },
    { ...base, streamIndex: 2 },
    { ...base, language: 'en' },
    { ...base, contractVersion: 'deepgram-contract-v2' },
    { ...base, normalizationVersion: 'deepgram-normalization-v2' },
    {
      ...base,
      asr: { ...base.asr, provider: 'other-provider' },
    },
    {
      ...base,
      asr: { ...base.asr, endpoint: 'https://eu.example.test/v1/listen' },
    },
    {
      ...base,
      asr: { ...base.asr, model: 'nova-3-general' },
    },
    {
      ...base,
      asr: {
        ...base.asr,
        options: { ...base.asr.options, smart_format: false },
      },
    },
  ];

  for (const changed of changedIdentities)
    assert.notEqual(buildTranscriptCacheKey(changed), baseKey);
});

test('scene expansion returns only newly missing intervals and full repeat reuses the cache', () => {
  const base = identity();
  const cacheKey = buildTranscriptCacheKey(base);
  const firstRecord = record('asr-1', cacheKey, [{ startMs: 0, endMs: 1_200 }]);

  const initial = lookupTranscriptCoverage({
    identity: base,
    intervals: [{ startMs: 0, endMs: 2_000 }],
    records: [firstRecord],
  });
  assert.equal(initial.cacheHit, true);
  assert.deepEqual(initial.requestedIntervals, [{ startMs: 0, endMs: 2_000 }]);
  assert.deepEqual(initial.coveredIntervals, [{ startMs: 0, endMs: 1_200 }]);
  assert.deepEqual(initial.missingIntervals, [
    { startMs: 1_200, endMs: 2_000 },
  ]);
  assert.deepEqual(initial.matchingRecords, [firstRecord]);

  const addedRange = record('asr-2', cacheKey, [
    { startMs: 1_200, endMs: 2_000 },
  ]);
  const expanded = lookupTranscriptCoverage({
    identity: base,
    intervals: [{ startMs: 0, endMs: 3_000 }],
    records: [firstRecord, addedRange],
  });
  assert.equal(expanded.cacheHit, true);
  assert.deepEqual(expanded.coveredIntervals, [{ startMs: 0, endMs: 2_000 }]);
  assert.deepEqual(expanded.missingIntervals, [
    { startMs: 2_000, endMs: 3_000 },
  ]);

  const finalRange = record('asr-3', cacheKey, [
    { startMs: 2_000, endMs: 3_000 },
  ]);
  const complete = lookupTranscriptCoverage({
    identity: base,
    intervals: [{ startMs: 0, endMs: 3_000 }],
    records: [finalRange, firstRecord, addedRange],
  });
  assert.equal(complete.cacheHit, true);
  assert.deepEqual(complete.coveredIntervals, [{ startMs: 0, endMs: 3_000 }]);
  assert.deepEqual(complete.missingIntervals, []);
  assert.deepEqual(
    complete.matchingRecords.map((item) => item.id),
    ['asr-1', 'asr-2', 'asr-3'],
  );
});

test('requested and cached intervals merge across adjacency and overlap', () => {
  const base = identity();
  const cacheKey = buildTranscriptCacheKey(base);
  const result = lookupTranscriptCoverage({
    identity: base,
    intervals: [
      { startMs: 1_000, endMs: 2_000 },
      { startMs: 0, endMs: 1_000 },
      { startMs: 400, endMs: 1_200 },
    ],
    records: [
      record('asr-a', cacheKey, [
        { startMs: 1_000, endMs: 1_500 },
        { startMs: 0, endMs: 500 },
      ]),
      record('asr-b', cacheKey, [{ startMs: 500, endMs: 1_000 }]),
    ],
  });

  assert.deepEqual(result.requestedIntervals, [{ startMs: 0, endMs: 2_000 }]);
  assert.deepEqual(result.coveredIntervals, [{ startMs: 0, endMs: 1_500 }]);
  assert.deepEqual(result.missingIntervals, [{ startMs: 1_500, endMs: 2_000 }]);
});

test('records from another track, audio reference or source are excluded', () => {
  const base = identity();
  const oldKey = buildTranscriptCacheKey(base);
  const oldRecord = record('old-track', oldKey, [{ startMs: 0, endMs: 5_000 }]);
  const changedIdentities: TranscriptCacheIdentity[] = [
    { ...base, trackIndex: 1 },
    { ...base, streamIndex: 3 },
    { ...base, audioRef: 'standalone-audio-2' },
    { ...base, sourceArtifactId: 'source-video-2' },
    { ...base, language: 'en' },
  ];

  for (const changed of changedIdentities) {
    const result = lookupTranscriptCoverage({
      identity: changed,
      intervals: [{ startMs: 0, endMs: 1_000 }],
      records: [oldRecord],
    });
    assert.equal(result.cacheHit, false);
    assert.deepEqual(result.matchingRecords, []);
    assert.deepEqual(result.coveredIntervals, []);
    assert.deepEqual(result.missingIntervals, [{ startMs: 0, endMs: 1_000 }]);
  }
});

test('empty ASR results remain cache hits and are distinct from absent records', () => {
  const base = identity();
  const cacheKey = buildTranscriptCacheKey(base);
  const noCoverage = record('empty-coverage', cacheKey, [], 'empty');
  const emptyCoverageResult = lookupTranscriptCoverage({
    identity: base,
    intervals: [{ startMs: 0, endMs: 1_000 }],
    records: [noCoverage],
  });

  assert.equal(emptyCoverageResult.cacheHit, true);
  assert.deepEqual(emptyCoverageResult.matchingRecords, [noCoverage]);
  assert.deepEqual(emptyCoverageResult.coveredIntervals, []);
  assert.deepEqual(emptyCoverageResult.missingIntervals, [
    { startMs: 0, endMs: 1_000 },
  ]);

  const silentRange = record(
    'silent-range',
    cacheKey,
    [{ startMs: 0, endMs: 1_000 }],
    'empty',
  );
  const silentResult = lookupTranscriptCoverage({
    identity: base,
    intervals: [{ startMs: 0, endMs: 2_000 }],
    records: [silentRange],
  });
  assert.equal(silentResult.cacheHit, true);
  assert.deepEqual(silentResult.coveredIntervals, [
    { startMs: 0, endMs: 1_000 },
  ]);
  assert.deepEqual(silentResult.missingIntervals, [
    { startMs: 1_000, endMs: 2_000 },
  ]);

  const noCache = lookupTranscriptCoverage({
    identity: base,
    intervals: [],
    records: [],
  });
  assert.equal(noCache.cacheHit, false);
  assert.deepEqual(noCache.matchingRecords, []);
  assert.deepEqual(noCache.missingIntervals, []);
});

test('invalid cache identity and ASR parameters return structured errors', () => {
  const base = identity();
  assertCoverageError(
    () => buildTranscriptCacheKey({ ...base, sourceSha256: 'not-a-sha256' }),
    'INVALID_CACHE_IDENTITY',
    'sourceSha256',
  );
  assertCoverageError(
    () => buildTranscriptCacheKey({ ...base, trackIndex: -1 }),
    'INVALID_CACHE_IDENTITY',
    'trackIndex',
  );
  assertCoverageError(
    () => buildTranscriptCacheKey({ ...base, streamIndex: 1.5 }),
    'INVALID_CACHE_IDENTITY',
    'streamIndex',
  );
  assertCoverageError(
    () => buildTranscriptCacheKey({ ...base, language: ' ' }),
    'INVALID_CACHE_IDENTITY',
    'language',
  );
  assertCoverageError(
    () =>
      buildTranscriptCacheKey({
        ...base,
        asr: {
          ...base.asr,
          options: { ...base.asr.options, utt_split: Number.NaN },
        },
      }),
    'INVALID_CACHE_IDENTITY',
    'asr.options.utt_split',
  );

  const cyclic: Record<string, TranscriptAsrParameterValue> = {};
  cyclic.self = cyclic;
  const cyclicAsr: TranscriptAsrIdentity = {
    ...base.asr,
    options: cyclic,
  };
  assertCoverageError(
    () => buildTranscriptCacheKey({ ...base, asr: cyclicAsr }),
    'INVALID_CACHE_IDENTITY',
    'asr.options.self',
  );
});

test('credential-like endpoint, audio reference and options are rejected', () => {
  const base = identity();
  const invalidIdentities: Array<[TranscriptCacheIdentity, string]> = [
    [
      {
        ...base,
        asr: {
          ...base.asr,
          endpoint: 'https://api.deepgram.com/v1/listen?token=value',
        },
      },
      'asr.endpoint',
    ],
    [
      {
        ...base,
        asr: {
          ...base.asr,
          endpoint: 'https://user:password@api.deepgram.com/v1/listen',
        },
      },
      'asr.endpoint',
    ],
    [{ ...base, audioRef: 'source-track-0?access_key=value' }, 'audioRef'],
    [
      {
        ...base,
        asr: {
          ...base.asr,
          options: { ...base.asr.options, accessToken: 'value' },
        },
      },
      'asr.options.accessToken',
    ],
    [
      {
        ...base,
        asr: {
          ...base.asr,
          options: { ...base.asr.options, headers: 'Bearer value' },
        },
      },
      'asr.options.headers',
    ],
    [
      {
        ...base,
        asr: {
          ...base.asr,
          options: { ...base.asr.options, header: 'Token value' },
        },
      },
      'asr.options.header',
    ],
    [
      {
        ...base,
        asr: {
          ...base.asr,
          options: {
            ...base.asr.options,
            headers: { 'X-Auth-Key': 'secret-value' },
          },
        },
      },
      'asr.options.headers.X-Auth-Key',
    ],
    [
      {
        ...base,
        asr: {
          ...base.asr,
          options: { ...base.asr.options, debug: 'token=secret-value' },
        },
      },
      'asr.options.debug',
    ],
    [
      {
        ...base,
        asr: {
          ...base.asr,
          options: {
            ...base.asr.options,
            headers: ['X-Auth-Key: secret-value'],
          },
        },
      },
      'asr.options.headers.0',
    ],
    [
      {
        ...base,
        asr: {
          ...base.asr,
          options: { ...base.asr.options, debug: 'api-key:secret-value' },
        },
      },
      'asr.options.debug',
    ],
  ];

  for (const [invalidIdentity, field] of invalidIdentities) {
    assert.throws(
      () => buildTranscriptCacheKey(invalidIdentity),
      (error: unknown) => {
        assert.ok(error instanceof TranscriptCoverageError);
        assert.equal(error.code, 'INVALID_CACHE_IDENTITY');
        assert.equal(error.field, field);
        assert.equal(error.message.includes('secret-value'), false);
        return true;
      },
    );
  }
});

test('ordinary monkey and tokenizer parameters remain valid', () => {
  const base = identity();
  const safeIdentity: TranscriptCacheIdentity = {
    ...base,
    audioRef: 'source-track-0?monkey=banana&model=nova-3',
    asr: {
      ...base.asr,
      endpoint:
        'https://api.deepgram.com/v1/listen?model=nova-3&tokenizer=sentencepiece',
      options: {
        ...base.asr.options,
        monkey: 'banana',
        monkeyMode: 'curious',
        tokenizer: 'sentencepiece',
        debug: 'monkey:value model=nova-3',
        headers: { 'X-Monkey': 'banana', 'X-Trace-Id': 'trace-1' },
      },
    },
  };

  assert.doesNotThrow(() => buildTranscriptCacheKey(safeIdentity));
});

test('invalid requested and cached time ranges return structured errors', () => {
  const base = identity();
  const cacheKey = buildTranscriptCacheKey(base);

  assertCoverageError(
    () =>
      lookupTranscriptCoverage({
        identity: base,
        intervals: [{ startMs: -1, endMs: 1_000 }],
        records: [],
      }),
    'INVALID_COVERAGE_REQUEST',
    'intervals.0.startMs',
  );
  assertCoverageError(
    () =>
      lookupTranscriptCoverage({
        identity: base,
        intervals: [{ startMs: 0, endMs: 1_000.5 }],
        records: [],
      }),
    'INVALID_COVERAGE_REQUEST',
    'intervals.0.endMs',
  );
  assertCoverageError(
    () =>
      lookupTranscriptCoverage({
        identity: base,
        intervals: [{ startMs: 1_000, endMs: 1_000 }],
        records: [],
      }),
    'INVALID_COVERAGE_REQUEST',
    'intervals.0',
  );
  assertCoverageError(
    () =>
      lookupTranscriptCoverage({
        identity: base,
        intervals: 'invalid' as never,
        records: [],
      }),
    'INVALID_COVERAGE_REQUEST',
    'intervals',
  );
  assertCoverageError(
    () =>
      lookupTranscriptCoverage({
        identity: base,
        intervals: [{ startMs: 0, endMs: 1_000 }],
        records: [
          record('bad-range', cacheKey, [{ startMs: 500, endMs: 500 }]),
        ],
      }),
    'INVALID_CACHE_RECORD',
    'records.0.coverage.0',
  );
  assertCoverageError(
    () =>
      lookupTranscriptCoverage({
        identity: base,
        intervals: [{ startMs: 0, endMs: 1_000 }],
        records: [
          {
            ...record('bad-state', cacheKey, []),
            resultState: 'unknown',
          } as never,
        ],
      }),
    'INVALID_CACHE_RECORD',
    'records.0.resultState',
  );
});
