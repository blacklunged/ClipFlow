import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  HighlightFrameError,
  HighlightFrameService,
  selectFrameIndex,
} from './frames.js';

describe('highlight frame selection', () => {
  const timestamps = [0, 900, 1300, 1400, 2000];

  it('steps strictly between exact VFR frame timestamps', () => {
    assert.equal(selectFrameIndex(timestamps, 900, 'previous'), 0);
    assert.equal(selectFrameIndex(timestamps, 900, 'next'), 2);
    assert.equal(selectFrameIndex(timestamps, 1300, 'previous'), 1);
    assert.equal(selectFrameIndex(timestamps, 1300, 'next'), 3);
    assert.equal(selectFrameIndex(timestamps, 0, 'previous'), null);
    assert.equal(selectFrameIndex(timestamps, 2000, 'next'), null);
  });

  it('uses the adjacent original frame when the cursor is between frames', () => {
    assert.equal(selectFrameIndex(timestamps, 1000, 'previous'), 1);
    assert.equal(selectFrameIndex(timestamps, 1000, 'next'), 2);
  });

  it('requires work ownership and an accepted video source', async () => {
    const service = new HighlightFrameService(
      {
        extract: async () => {
          throw new Error('not called');
        },
      },
      { hasWork: async () => true },
      { findVideo: async () => undefined },
    );
    await assert.rejects(
      service.frame('work-1', 'operator-1', 'video-1', 0, 'next'),
      (error: unknown) =>
        error instanceof HighlightFrameError &&
        error.code === 'SOURCE_NOT_FOUND',
    );
  });
});
