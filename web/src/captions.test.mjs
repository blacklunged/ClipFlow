import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  captionSceneSeek,
  findCaptionMatches,
  mergeTranscriptSegments,
  parseEditableTranscript,
  splitTranscriptSegment,
} from './captions.ts';

test('caption editor parses, splits and merges timed segments', () => {
  const parsed = parseEditableTranscript([
    { start: '120000', end: '122000', text: 'Привет, мир!' },
  ]);
  assert.deepEqual(parsed, [
    { startMs: 120_000, endMs: 122_000, text: 'Привет, мир!' },
  ]);
  const [first, second] = splitTranscriptSegment(parsed[0]);
  assert.deepEqual(first, {
    startMs: 120_000,
    endMs: 121_000,
    text: 'Привет,',
  });
  assert.deepEqual(second, {
    startMs: 121_000,
    endMs: 122_000,
    text: 'мир!',
  });
  assert.deepEqual(mergeTranscriptSegments(first, second), parsed[0]);
});

test('caption editor rejects overlapping times and empty text', () => {
  assert.throws(
    () =>
      parseEditableTranscript([
        { start: '0', end: '300', text: 'One' },
        { start: '200', end: '400', text: 'Two' },
      ]),
    /пересекаются/,
  );
  assert.throws(
    () => parseEditableTranscript([{ start: '0', end: '10', text: ' ' }]),
    /текст пуст/,
  );
});

test('word search returns exact segment time without guessed word offsets', () => {
  const matches = findCaptionMatches(
    [
      {
        id: 'transcript-1',
        revision: 2,
        audioArtifactId: 'video-1',
        timeBase: 'source',
        segments: [
          { startMs: 120_000, endMs: 122_000, text: 'Привет, мир!' },
          { startMs: 130_000, endMs: 132_000, text: 'Другой мир' },
        ],
      },
    ],
    'мир',
  );
  assert.equal(matches.length, 2);
  assert.equal(matches[0]?.startMs, 120_000);
  assert.equal(matches[0]?.segmentIndex, 0);
  assert.equal('wordOffset' in (matches[0] ?? {}), false);
  assert.deepEqual(captionSceneSeek(matches[0], 7), {
    requestId: 7,
    sourceArtifactId: 'video-1',
    startMs: 120_000,
  });
});
