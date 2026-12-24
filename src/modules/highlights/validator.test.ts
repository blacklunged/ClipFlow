import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  HighlightValidationError,
  validateHighlightRange,
} from './validator.js';

describe('highlight range validation', () => {
  it('accepts half-open boundary ranges', () => {
    assert.deepEqual(
      validateHighlightRange({ startMs: 0, endMs: 60000 }, 60000),
      {
        startMs: 0,
        endMs: 60000,
      },
    );
    assert.deepEqual(
      validateHighlightRange({ startMs: 10000, endMs: 40000 }, 60000),
      {
        startMs: 10000,
        endMs: 40000,
      },
    );
  });

  for (const [name, value, field] of [
    ['negative start', { startMs: -1, endMs: 10 }, 'clip.startMs'],
    ['empty range', { startMs: 10, endMs: 10 }, 'clip.endMs'],
    ['reversed range', { startMs: 11, endMs: 10 }, 'clip.endMs'],
    ['past duration', { startMs: 0, endMs: 60001 }, 'clip.endMs'],
    ['fractional start', { startMs: 0.5, endMs: 10 }, 'clip.startMs'],
    [
      'unsafe end',
      { startMs: 0, endMs: Number.MAX_SAFE_INTEGER + 1 },
      'clip.endMs',
    ],
  ] as const) {
    it(`rejects ${name}`, () => {
      assert.throws(
        () => validateHighlightRange(value, 60000, 'clip'),
        (error: unknown) =>
          error instanceof HighlightValidationError && error.field === field,
      );
    });
  }
});
