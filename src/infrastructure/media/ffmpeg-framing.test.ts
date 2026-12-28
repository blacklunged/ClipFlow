import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFramingFilter } from './ffmpeg-framing.js';

test('builds a clamped source-time crop trajectory', () => {
  const filter = buildFramingFilter(
    'main',
    'framed',
    {
      mode: 'face',
      sourceWidth: 1920,
      sourceHeight: 1080,
      boxes: [
        { startMs: 10_000, x: 500, y: 0, width: 608, height: 1080 },
        { startMs: 15_000, x: 900, y: 0, width: 608, height: 1080 },
      ],
    },
    10_000,
  );
  assert.match(filter, /^\[main\]crop=w=608:h=1080/);
  assert.match(filter, /if\(lt\(t,5\.000\)/);
  assert.match(filter, /max\(0,min\(iw-608/);
  assert.match(filter, /setsar=1\[framed\]$/);
});
