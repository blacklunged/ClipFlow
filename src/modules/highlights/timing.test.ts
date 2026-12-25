import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyHighlightBoundaryChange,
  calculateHighlightTiming,
  HighlightTimingError,
} from './timing.js';

describe('highlight timing', () => {
  it('computes the break point and optional lead time', () => {
    assert.deepEqual(
      calculateHighlightTiming({
        sourceDurationMs: 180_000,
        startMs: 120_000,
        punchlineMs: 140_000,
        endMs: 165_000,
        leadMs: 500,
      }),
      {
        baseDurationMs: 45_000,
        leadMs: 500,
        breakMs: 19_500,
        insertionAllowed: true,
        insertionBlockReason: null,
      },
    );
  });

  it('allows a scene without a punchline but blocks insertion', () => {
    assert.deepEqual(
      calculateHighlightTiming({
        sourceDurationMs: 60_000,
        startMs: 10_000,
        punchlineMs: null,
        endMs: 40_000,
      }),
      {
        baseDurationMs: 30_000,
        leadMs: 0,
        breakMs: null,
        insertionAllowed: false,
        insertionBlockReason: 'PUNCHLINE_REQUIRED',
      },
    );
  });

  it('blocks insertion when lead time consumes the whole build-up', () => {
    assert.deepEqual(
      calculateHighlightTiming({
        sourceDurationMs: 180_000,
        startMs: 120_000,
        punchlineMs: 140_000,
        endMs: 165_000,
        leadMs: 20_000,
      }),
      {
        baseDurationMs: 45_000,
        leadMs: 20_000,
        breakMs: 0,
        insertionAllowed: false,
        insertionBlockReason: 'NON_POSITIVE_BREAK',
      },
    );
  });

  it('highlights a punchline lost after moving the start boundary', () => {
    const changed = applyHighlightBoundaryChange(
      {
        sourceDurationMs: 180_000,
        startMs: 120_000,
        punchlineMs: 140_000,
        endMs: 165_000,
        leadMs: 0,
      },
      { startMs: 140_000 },
    );
    assert.equal(changed.lostPunchlineMs, 140_000);
    assert.equal(changed.bounds.punchlineMs, null);
    assert.equal(changed.bounds.startMs, 140_000);
  });

  it('rejects fractional and out-of-range values', () => {
    for (const [field, value] of [
      [
        'startMs',
        {
          sourceDurationMs: 60_000,
          startMs: 0.5,
          punchlineMs: null,
          endMs: 10_000,
        },
      ],
      [
        'punchlineMs',
        {
          sourceDurationMs: 60_000,
          startMs: 0,
          punchlineMs: 10_000,
          endMs: 10_000,
        },
      ],
      [
        'sourceDurationMs',
        {
          sourceDurationMs: 60_000,
          startMs: 0,
          punchlineMs: null,
          endMs: 60_001,
        },
      ],
    ] as const) {
      assert.throws(
        () => calculateHighlightTiming(value),
        (error: unknown) =>
          error instanceof HighlightTimingError && error.field === field,
      );
    }
  });
});
