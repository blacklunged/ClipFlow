import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TranscriptionError } from './errors.js';
import { parseTranscriptImport } from './importers.js';

const cue = { startMs: 120_000, endMs: 122_000, text: 'Привет, мир!' };

test('SRT, VTT and JSON import the same timed cue', () => {
  const srt = '1\n00:02:00,000 --> 00:02:02,000\nПривет, мир!\n';
  const vtt =
    'WEBVTT\n\n00:02:00.000 --> 00:02:02.000 align:center\nПривет, мир!\n';
  const json = JSON.stringify({ segments: [cue] });
  assert.deepEqual(parseTranscriptImport('srt', srt, { timeBase: 'source' }), [
    cue,
  ]);
  assert.deepEqual(parseTranscriptImport('vtt', vtt, { timeBase: 'source' }), [
    cue,
  ]);
  assert.deepEqual(
    parseTranscriptImport('json', json, { timeBase: 'source' }),
    [cue],
  );
});

test('fragment scale offset is applied once and source scale forbids it', () => {
  const srt = '1\n00:00:00,500 --> 00:00:01,500\nРеплика\n';
  assert.deepEqual(
    parseTranscriptImport('srt', srt, {
      timeBase: 'fragment',
      fragmentStartMs: 120_000,
    }),
    [{ startMs: 120_500, endMs: 121_500, text: 'Реплика' }],
  );
  assert.throws(
    () =>
      parseTranscriptImport('srt', srt, {
        timeBase: 'source',
        fragmentStartMs: 120_000,
      }),
    (error: unknown) =>
      error instanceof TranscriptionError &&
      error.code === 'INVALID_IMPORT_REQUEST',
  );
});

test('plain and malformed text is not accepted as timed subtitles', () => {
  for (const [format, content] of [
    ['srt', 'Просто текст без времени'],
    ['vtt', 'WEBVTT\n\nПросто текст без времени'],
    ['json', JSON.stringify({ text: 'Просто текст без времени' })],
  ] as const) {
    assert.throws(
      () => parseTranscriptImport(format, content, { timeBase: 'source' }),
      (error: unknown) =>
        error instanceof TranscriptionError && error.code === 'UNTIMED_TEXT',
    );
  }
});

test('overlapping or reversed cues are rejected', () => {
  assert.throws(
    () =>
      parseTranscriptImport(
        'json',
        JSON.stringify({
          segments: [
            { startMs: 100, endMs: 300, text: 'One' },
            { startMs: 200, endMs: 400, text: 'Two' },
          ],
        }),
        { timeBase: 'source' },
      ),
    (error: unknown) =>
      error instanceof TranscriptionError &&
      error.code === 'INVALID_TIME_RANGE',
  );
  assert.throws(
    () =>
      parseTranscriptImport(
        'json',
        JSON.stringify({
          segments: [{ startMs: 300, endMs: 300, text: 'Empty' }],
        }),
        { timeBase: 'source' },
      ),
    (error: unknown) =>
      error instanceof TranscriptionError &&
      error.code === 'INVALID_TIME_RANGE',
  );
});
