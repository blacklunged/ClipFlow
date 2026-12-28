import assert from 'node:assert/strict';
import { test } from 'node:test';
import { framingBoxAt, parseFramingMap } from './framing.js';

const framing = {
  mode: 'face' as const,
  sourceWidth: 1920,
  sourceHeight: 1080,
  boxes: [
    { startMs: 10_000, x: 500, y: 0, width: 608, height: 1080 },
    { startMs: 15_000, x: 900, y: 0, width: 608, height: 1080 },
  ],
};

test('validates framing against source duration and geometry', () => {
  assert.deepEqual(parseFramingMap(framing), framing);
  assert.throws(
    () =>
      parseFramingMap(framing, {
        durationMs: 14_000,
        sourceWidth: 1920,
        sourceHeight: 1080,
      }),
    /INVALID_FRAMING: boxes\.1\.startMs/,
  );
  assert.throws(
    () => parseFramingMap({ ...framing, sourceWidth: 1280 }),
    /INVALID_FRAMING/,
  );
});

test('selects the latest framing box not later than the source time', () => {
  assert.equal(framingBoxAt(framing, 9_000), framing.boxes[0]);
  assert.equal(framingBoxAt(framing, 12_000), framing.boxes[0]);
  assert.equal(framingBoxAt(framing, 15_000), framing.boxes[1]);
});
