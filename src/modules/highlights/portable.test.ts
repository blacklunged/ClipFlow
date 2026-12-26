import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  HighlightCollectionError,
  parseHighlightCollection,
} from './portable.js';

const valid = () => ({
  schemaVersion: 1,
  kind: 'highlights',
  timeBase: 'source',
  mediaRef: 'main',
  durationMs: 180_000,
  selections: [
    {
      id: 'scene-1',
      startMs: 120_000,
      endMs: 165_000,
      punchlineMs: 140_000,
    },
  ],
});

describe('portable highlight collections', () => {
  it('opens the documented draft JSON without render inputs', () => {
    assert.deepEqual(parseHighlightCollection(valid()), {
      schemaVersion: 1,
      kind: 'highlights',
      timeBase: 'source',
      mediaRef: 'main',
      durationMs: 180_000,
      selections: [
        {
          id: 'scene-1',
          startMs: 120_000,
          endMs: 165_000,
          punchlineMs: 140_000,
          leadMs: 0,
        },
      ],
    });
  });

  it('accepts millisecond lead time and mixed source metadata', () => {
    const parsed = parseHighlightCollection({
      ...valid(),
      selections: [
        {
          id: 'scene-1',
          sourceArtifactId: 'video-2',
          durationMs: 60_000,
          startMs: 0,
          endMs: 60_000,
          punchlineMs: null,
          leadMs: 500,
        },
      ],
    });
    assert.equal(parsed.selections[0]?.durationMs, 60_000);
    assert.equal(parsed.selections[0]?.leadMs, 500);
  });

  it('rejects fractional time and unsafe local paths', () => {
    assert.throws(
      () =>
        parseHighlightCollection({
          ...valid(),
          selections: [{ ...valid().selections[0], startMs: 120_000.5 }],
        }),
      (error: unknown) =>
        error instanceof HighlightCollectionError &&
        error.field === 'selections.0.startMs',
    );
    assert.throws(
      () => parseHighlightCollection({ ...valid(), mediaRef: '/tmp/a.mp4' }),
      (error: unknown) =>
        error instanceof HighlightCollectionError && error.field === 'mediaRef',
    );
  });
});
