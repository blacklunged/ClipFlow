import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TranscriptSegment } from '../../transcription/importers.js';
import { findBannerCaptionOverlap } from './banner-overlap.js';
import { resolveCaptionStyle } from './caption-fonts.js';

const cue = (
  startMs: number,
  endMs: number,
  text: string,
): TranscriptSegment => ({
  startMs,
  endMs,
  text,
});

test('finds a one-line caption collision only during the half-open active interval', () => {
  const captions = [cue(1_000, 2_000, 'Привет')];
  const rect = { x: 510, y: 1_600, width: 80, height: 100 };

  assert.equal(
    findBannerCaptionOverlap(rect, { startMs: 0, endMs: 1_000 }, captions),
    undefined,
  );
  const conflict = findBannerCaptionOverlap(
    rect,
    { startMs: 1_500, endMs: 2_500 },
    captions,
  );

  assert.ok(conflict);
  assert.deepEqual(
    [conflict.startMs, conflict.endMs, conflict.cueIndex],
    [1_500, 2_000, 0],
  );
  assert.ok(conflict.captionRect.width > 0);
  assert.ok(conflict.suggestedRect);
  assert.notDeepEqual(conflict.suggestedRect, rect);
});

test('tests each wrapped line and suggests a position clear of every active cue', () => {
  const captions = [
    cue(0, 1_000, 'Коротко'),
    cue(1_000, 2_000, 'Очень длинная русская фраза для переноса'),
  ];
  const rect = { x: 500, y: 1_500, width: 100, height: 240 };
  const conflict = findBannerCaptionOverlap(
    rect,
    { startMs: 0, endMs: 2_000 },
    captions,
  );

  assert.ok(conflict);
  assert.equal(conflict.cueIndex, 0);
  assert.ok(conflict.suggestedRect);
  for (const activeCue of captions) {
    const result = findBannerCaptionOverlap(
      conflict.suggestedRect,
      { startMs: activeCue.startMs, endMs: activeCue.endMs },
      [activeCue],
    );
    assert.equal(result, undefined);
  }
});

test('reports null when no banner position can avoid all active caption lines', () => {
  const captions = [cue(0, 1_000, 'Одна строка')];
  const conflict = findBannerCaptionOverlap(
    { x: 0, y: 0, width: 1_080, height: 1_920 },
    { startMs: 0, endMs: 1_000 },
    captions,
  );

  assert.ok(conflict);
  assert.equal(conflict.suggestedRect, null);
});

test('uses half-open cue intervals and supports distinct banner rectangles', () => {
  const captions = [cue(500, 1_000, 'Первая')];
  assert.equal(
    findBannerCaptionOverlap(
      { x: 510, y: 1_600, width: 80, height: 100 },
      { startMs: 1_000, endMs: 1_500 },
      captions,
    ),
    undefined,
  );
  assert.equal(
    findBannerCaptionOverlap(
      { x: 0, y: 0, width: 80, height: 100 },
      { startMs: 500, endMs: 1_000 },
      captions,
    ),
    undefined,
  );
});

test('checks the rendered subtitle interval after ASS centisecond rounding', () => {
  const conflict = findBannerCaptionOverlap(
    { x: 510, y: 1_600, width: 80, height: 100 },
    { startMs: 0, endMs: 501 },
    [cue(501, 601, 'Текст')],
  );
  assert.ok(conflict);
  assert.equal(conflict.startMs, 500);
  assert.equal(conflict.endMs, 501);
});

test('uses the selected caption font size for collision geometry', () => {
  const cue = { startMs: 0, endMs: 1_000, text: 'Кириллица' };
  const rect = { x: 0, y: 0, width: 1_080, height: 1_920 };
  const normal = findBannerCaptionOverlap(rect, { startMs: 0, endMs: 1_000 }, [
    cue,
  ]);
  const large = findBannerCaptionOverlap(
    rect,
    { startMs: 0, endMs: 1_000 },
    [cue],
    resolveCaptionStyle({ fontSize: 96 }),
  );
  assert.ok(normal && large);
  assert.ok(large.captionRect.height > normal.captionRect.height);
});

test('checks a positioned word only while it is displayed', () => {
  const captions = [cue(0, 1000, 'Привет мир')];
  const words = [[cue(100, 250, 'Привет'), cue(700, 880, 'мир')]];
  const style = resolveCaptionStyle({
    anchorX: 0,
    anchorY: 0,
    singleWord: true,
  });
  const rect = { x: 80, y: 80, width: 100, height: 85 };
  assert.equal(
    findBannerCaptionOverlap(
      rect,
      { startMs: 250, endMs: 700 },
      captions,
      style,
      words,
    ),
    undefined,
  );
  const conflict = findBannerCaptionOverlap(
    rect,
    { startMs: 100, endMs: 150 },
    captions,
    style,
    words,
  );
  assert.equal(conflict?.startMs, 100);
  assert.equal(conflict?.endMs, 150);
});
