import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Sql } from 'postgres';
import type { NormalizedClipyyyChunk } from '../../modules/transcription/clipyyy-normalization.js';
import { CLIPYYY_NORMALIZATION_VERSION } from '../../modules/transcription/clipyyy-normalization.js';
import { CLIPYYY_ASR_IDENTITY } from '../../modules/transcription/clipyyy-profile.js';
import { SqlCaptionWords } from './sql-caption-words.js';

const interval = { startMs: 10_000, endMs: 11_000 };
const identity = {
  sourceArtifactId: 'video-1',
  sourceSha256: 'a'.repeat(64),
  audioRef: 'video-1:stream-0',
  trackIndex: 0,
  streamIndex: 0,
  language: 'ru',
  contractVersion: 'clipyyy-transcript-v1',
  normalizationVersion: CLIPYYY_NORMALIZATION_VERSION,
  asr: CLIPYYY_ASR_IDENTITY,
};
const cue = { startMs: 10_000, endMs: 10_800, text: 'Проверенный текст.' };
const chunk: NormalizedClipyyyChunk = {
  coverage: interval,
  words: [
    { startMs: 10_100, endMs: 10_400, text: 'Проверенный' },
    { startMs: 10_500, endMs: 10_800, text: 'текст.' },
  ],
  segments: [cue],
};

function adapter() {
  const run = {
    request_payload: {
      kind: 'clipyyy-transcript-v1',
      snapshot: { identity, interval },
    },
    status: 'succeeded',
    accepted_result_ref: { id: 'transcript-run-1', revision: 1 },
  };
  const db = ((strings: TemplateStringsArray) => {
    const statement = strings.join(' ');
    if (statement.includes('FROM pipeline_runs')) return [run];
    if (statement.includes('FROM transcript_cache_chunks'))
      return [{ payload: chunk }];
    return [];
  }) as unknown as Sql;
  return new SqlCaptionWords(db);
}

test('loads exact word timings for the unchanged succeeded A09 revision', async () => {
  const result = await adapter().load({
    workId: 'work-1',
    actorId: 'operator-1',
    transcriptId: 'transcript-run-1',
    revision: 1,
    audioArtifactId: 'video-1',
    cues: [cue],
  });
  assert.deepEqual(result, [
    {
      cueIndex: 0,
      words: [
        { startMs: 10_100, endMs: 10_400, text: 'Проверенный' },
        { startMs: 10_500, endMs: 10_800, text: 'текст.' },
      ],
    },
  ]);
});

test('rejects changed cue text and a modified transcript revision', async () => {
  const port = adapter();
  assert.deepEqual(
    await port.load({
      workId: 'work-1',
      actorId: 'operator-1',
      transcriptId: 'transcript-run-1',
      revision: 1,
      audioArtifactId: 'video-1',
      cues: [{ ...cue, text: 'Изменённый текст.' }],
    }),
    [],
  );
  assert.deepEqual(
    await port.load({
      workId: 'work-1',
      actorId: 'operator-1',
      transcriptId: 'transcript-run-1',
      revision: 2,
      audioArtifactId: 'video-1',
      cues: [cue],
    }),
    [],
  );
});

test('rejects ambiguous overlapping word timings', async () => {
  const overlappingChunk: NormalizedClipyyyChunk = {
    ...chunk,
    words: [
      { startMs: 10_100, endMs: 10_600, text: 'Проверенный' },
      { startMs: 10_500, endMs: 10_800, text: 'текст.' },
    ],
  };
  const db = ((strings: TemplateStringsArray) => {
    if (strings.join(' ').includes('FROM pipeline_runs'))
      return [
        {
          request_payload: {
            kind: 'clipyyy-transcript-v1',
            snapshot: { identity, interval },
          },
          status: 'succeeded',
          accepted_result_ref: { id: 'transcript-run-1', revision: 1 },
        },
      ];
    return [{ payload: overlappingChunk }];
  }) as unknown as Sql;
  assert.deepEqual(
    await new SqlCaptionWords(db).load({
      workId: 'work-1',
      actorId: 'operator-1',
      transcriptId: 'transcript-run-1',
      revision: 1,
      audioArtifactId: 'video-1',
      cues: [cue],
    }),
    [],
  );
});

test('keeps proofs for a matched cue when another cue has no word coverage', async () => {
  const secondCue = { startMs: 10_850, endMs: 10_950, text: 'Без слов.' };
  const partialWordChunk: NormalizedClipyyyChunk = {
    ...chunk,
    segments: [cue, secondCue],
  };
  const db = ((strings: TemplateStringsArray) => {
    if (strings.join(' ').includes('FROM pipeline_runs'))
      return [
        {
          request_payload: {
            kind: 'clipyyy-transcript-v1',
            snapshot: { identity, interval },
          },
          status: 'succeeded',
          accepted_result_ref: { id: 'transcript-run-1', revision: 1 },
        },
      ];
    return [{ payload: partialWordChunk }];
  }) as unknown as Sql;
  assert.deepEqual(
    await new SqlCaptionWords(db).load({
      workId: 'work-1',
      actorId: 'operator-1',
      transcriptId: 'transcript-run-1',
      revision: 1,
      audioArtifactId: 'video-1',
      cues: [cue, secondCue],
    }),
    [
      {
        cueIndex: 0,
        words: [
          { startMs: 10_100, endMs: 10_400, text: 'Проверенный' },
          { startMs: 10_500, endMs: 10_800, text: 'текст.' },
        ],
      },
    ],
  );
});
