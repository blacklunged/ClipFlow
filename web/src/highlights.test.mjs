import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  formatTimecodeMs,
  isEditableTarget,
  markerKeyAction,
  parseHighlightDraft,
  parseTimecodeMs,
  previewHighlightTiming,
  sceneCoordinates,
  sceneWindow,
} from './highlights.ts';

test('millisecond fields keep millisecond precision', () => {
  assert.equal(parseTimecodeMs('120000'), 120_000);
  assert.equal(parseTimecodeMs('02:00.005'), 120_005);
  assert.equal(parseTimecodeMs('1:02:03.040'), 3_723_040);
  assert.equal(parseTimecodeMs('120.5'), null);
  assert.equal(formatTimecodeMs(120_005), '02:00.005');
});

test('I/M/O shortcuts are ignored while typing in editable fields', () => {
  assert.equal(markerKeyAction('i'), 'start');
  assert.equal(markerKeyAction('M'), 'punchline');
  assert.equal(markerKeyAction('o'), 'end');
  assert.equal(markerKeyAction('x'), null);
  assert.equal(isEditableTarget({ tagName: 'INPUT' }), true);
  assert.equal(isEditableTarget({ tagName: 'textarea' }), true);
  assert.equal(isEditableTarget({ isContentEditable: true }), true);
  assert.equal(isEditableTarget({ tagName: 'VIDEO' }), false);
});

test('timing preview computes P and blocks a non-positive break', () => {
  assert.deepEqual(
    previewHighlightTiming({
      startMs: 120_000,
      punchlineMs: 140_000,
      endMs: 165_000,
      leadMs: 500,
    }),
    {
      baseDurationMs: 45_000,
      breakMs: 19_500,
      insertionAllowed: true,
      reason: null,
    },
  );
  assert.equal(
    previewHighlightTiming({
      startMs: 120_000,
      punchlineMs: 140_000,
      endMs: 165_000,
      leadMs: 20_000,
    })?.insertionAllowed,
    false,
  );
});

test('changing the scene window preserves absolute punchline time', () => {
  const scene = {
    sourceDurationMs: 180_000,
    startMs: 120_000,
    punchlineMs: 140_000,
    endMs: 165_000,
  };
  const before = sceneWindow(scene, 'before');
  const sceneRange = sceneWindow(scene, 'scene');
  const punchline = sceneWindow(scene, 'punchline');
  assert.equal(scene.punchlineMs, 140_000);
  assert.deepEqual(sceneCoordinates(scene, before, 140_000), {
    sourceMs: 140_000,
    windowMs: 25_000,
    resultMs: 20_000,
  });
  assert.equal(sceneCoordinates(scene, sceneRange, 140_000).windowMs, 20_000);
  assert.equal(sceneCoordinates(scene, punchline, 140_000).windowMs, 5_000);
});

test('unsaved highlight draft survives serialization during an interruption', () => {
  const draft = {
    sourceArtifactId: '',
    sourceDurationMs: '180000',
    startMs: '120000',
    punchlineMs: '140000',
    endMs: '165000',
    leadMs: '500',
  };
  assert.deepEqual(parseHighlightDraft(JSON.stringify(draft)), draft);
  assert.equal(parseHighlightDraft('{'), null);
});
