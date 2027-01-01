import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTranscriptImport } from '../../transcription/importers.js';
import {
  formatSrt,
  projectCaptionRange,
  projectCaptionRangeWithWords,
} from './projection.js';

const segments = [
  { startMs: 118_000, endMs: 121_000, text: 'Край начала' },
  { startMs: 130_000, endMs: 132_000, text: 'Середина' },
  { startMs: 140_000, endMs: 141_000, text: '   ' },
  { startMs: 164_000, endMs: 167_000, text: 'Край конца' },
  { startMs: 165_000, endMs: 170_000, text: 'После сцены' },
];

test('projects half-open captions and clamps each scene edge once', () => {
  assert.deepEqual(
    projectCaptionRange(segments, { startMs: 120_000, endMs: 165_000 }),
    [
      { startMs: 0, endMs: 1_000, text: 'Край начала' },
      { startMs: 10_000, endMs: 12_000, text: 'Середина' },
      { startMs: 44_000, endMs: 45_000, text: 'Край конца' },
    ],
  );
});

test('exported SRT is read back without changing projected timing or text', () => {
  const projected = projectCaptionRange(segments, {
    startMs: 120_000,
    endMs: 165_000,
  });
  const srt = formatSrt(projected);
  assert.match(srt, /00:00:00,000 --> 00:00:01,000/);
  assert.deepEqual(
    parseTranscriptImport('srt', srt, { timeBase: 'source' }),
    projected,
  );
});

test('keeps trusted word times only for fully covered unedited cues', () => {
  const trusted = [
    {
      cueIndex: 1,
      words: [{ startMs: 130_000, endMs: 130_700, text: 'Середина' }],
    },
  ];
  const projected = projectCaptionRangeWithWords(
    segments,
    { startMs: 120_000, endMs: 165_000 },
    trusted,
  );
  assert.deepEqual(projected.cueWords, [
    undefined,
    [{ startMs: 10_000, endMs: 10_700, text: 'Середина' }],
    undefined,
  ]);
  const partial = projectCaptionRangeWithWords(
    segments,
    { startMs: 120_500, endMs: 165_000 },
    trusted,
  );
  assert.equal(partial.cueWords[0], undefined);
  assert.deepEqual(partial.cueWords[1], [
    { startMs: 9_500, endMs: 10_200, text: 'Середина' },
  ]);
});

test('projects only overlapping words in one word mode, clipping both scene edges', () => {
  const projected = projectCaptionRangeWithWords(
    [{ startMs: 10, endMs: 200, text: 'Раз два три' }],
    { startMs: 60, endMs: 150 },
    [
      {
        cueIndex: 0,
        words: [
          { startMs: 15, endMs: 40, text: 'Раз' },
          { startMs: 45, endMs: 80, text: 'два' },
          { startMs: 110, endMs: 190, text: 'три' },
        ],
      },
    ],
    true,
  );
  assert.deepEqual(projected.cues, [
    { startMs: 0, endMs: 90, text: 'два три' },
  ]);
  assert.deepEqual(projected.cueWords, [
    [
      { startMs: 0, endMs: 20, text: 'два' },
      { startMs: 50, endMs: 90, text: 'три' },
    ],
  ]);
});
