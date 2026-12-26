import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decodeFrameIndex,
  encodeFrameIndex,
  FrameIndexError,
  FrameTimelineAccumulator,
  selectIndexedFrame,
  selectThumbnailFrame,
} from './frame-index.js';

test('streams VFR timestamp lines into a sorted unique binary index', () => {
  const accumulator = new FrameTimelineAccumulator();
  for (const line of [
    '0.000000',
    'H.26[45] User Data Unregistered SEI message',
    '0.900000',
    '0.900000',
    '1.300000',
  ]) {
    const match = /^\s*(-?\d+(?:\.\d+)?)/.exec(line);
    if (match) accumulator.addSeconds(Number(match[1]));
  }
  const index = accumulator.finish();
  assert.deepEqual(index, {
    firstRawTimestampUs: 0,
    timestampsMs: [0, 900, 1300],
  });
  assert.deepEqual(decodeFrameIndex(encodeFrameIndex(index)), index);
});

test('selects exact previous, next and thumbnail frames without rounding', () => {
  const index = {
    firstRawTimestampUs: 0,
    timestampsMs: [0, 900, 1300, 1900],
  };
  assert.deepEqual(selectIndexedFrame(index, 900, 'previous'), {
    frameIndex: 0,
    timestampMs: 0,
    rawTimestampUs: 0,
  });
  assert.deepEqual(selectIndexedFrame(index, 900, 'next'), {
    frameIndex: 2,
    timestampMs: 1300,
    rawTimestampUs: 1_300_000,
  });
  assert.equal(selectIndexedFrame(index, 0, 'previous'), null);
  assert.equal(selectIndexedFrame(index, 1900, 'next'), null);
  assert.equal(selectThumbnailFrame(index, 1000)?.timestampMs, 1300);
  assert.equal(selectThumbnailFrame(index, 2500)?.timestampMs, 1900);
});

test('rejects an index above the configured frame bound', () => {
  const accumulator = new FrameTimelineAccumulator(2);
  accumulator.addSeconds(0);
  accumulator.addSeconds(0.9);
  assert.throws(
    () => accumulator.addSeconds(1.3),
    (error: unknown) =>
      error instanceof FrameIndexError &&
      error.code === 'FRAME_INDEX_LIMIT_EXCEEDED',
  );
});
