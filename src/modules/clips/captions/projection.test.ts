import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTranscriptImport } from '../../transcription/importers.js';
import { formatSrt, projectCaptionRange } from './projection.js';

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
