import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTranscriptImport } from '../../transcription/importers.js';
import {
  formatSrt,
  projectCaptionRange,
  projectCaptionRangeWithWords,
} from './projection.js';

import { buildSpeechRanges } from './speech-ranges.js';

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

test('source dialogue follows complete word timings and keeps a whole cue when words are incomplete', () => {
  const cues = [
    { startMs: 200, endMs: 2500, text: 'Один два' },
    { startMs: 4000, endMs: 4600, text: 'Три четыре' },
  ];
  assert.deepEqual(
    buildSpeechRanges(
      cues,
      [
        {
          cueIndex: 0,
          words: [
            { startMs: 250, endMs: 600, text: 'Один' },
            { startMs: 2100, endMs: 2400, text: 'два' },
          ],
        },
        {
          cueIndex: 1,
          words: [{ startMs: 4300, endMs: 4500, text: 'четыре' }],
        },
      ],
      { startMs: 200, endMs: 4600 },
    ),
    [
      { startMs: 200, endMs: 830 },
      { startMs: 1950, endMs: 2630 },
      { startMs: 3850, endMs: 4600 },
    ],
  );
});
