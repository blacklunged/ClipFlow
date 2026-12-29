import assert from 'node:assert/strict';
import test from 'node:test';
import { candidateRenderInput } from './candidates.ts';
import {
  copyCompositionVariant,
  createCompositionGuideVisibility,
  toggleCompositionGuide,
  updateCompositionLayout,
} from './composition.ts';

test('copying a layout variant isolates its geometry, background, and caption reference', () => {
  const original = {
    id: 'original',
    name: 'Основной',
    selected: true,
    captions: { transcriptId: 'transcript-1', revision: 3 },
    layout: {
      kind: 'circle',
      centerX: 0.5,
      centerY: 0.5,
      sizeByWidth: 0.7,
      focusX: 0.4,
      focusY: 0.6,
      zoom: 1.2,
      background: { kind: 'solid', color: '#112233' },
    },
  };

  const copy = copyCompositionVariant(original, 'copy');
  const edited = updateCompositionLayout([original, copy], 'copy', (layout) =>
    layout.kind === 'circle'
      ? {
          ...layout,
          focusX: 0.9,
          background: { kind: 'solid', color: '#ABCDEF' },
        }
      : layout,
  );

  assert.notEqual(copy.layout, original.layout);
  assert.notEqual(copy.layout.background, original.layout.background);
  assert.notEqual(copy.captions, original.captions);
  assert.equal(copy.selected, false);
  assert.equal(edited[0].layout.focusX, 0.4);
  assert.equal(edited[0].layout.background.color, '#112233');
  assert.equal(edited[1].layout.focusX, 0.9);
  assert.equal(edited[1].layout.background.color, '#ABCDEF');
});

test('editor guide toggles stay separate from an export layout', () => {
  const layout = {
    kind: 'cover',
    focusX: 0.5,
    focusY: 0.5,
    zoom: 1,
  };
  const guides = createCompositionGuideVisibility();
  const updatedGuides = toggleCompositionGuide(
    toggleCompositionGuide(guides, 'sides'),
    'bottom',
  );

  assert.deepEqual(updatedGuides, { sides: true, top: false, bottom: true });
  assert.deepEqual(layout, {
    kind: 'cover',
    focusX: 0.5,
    focusY: 0.5,
    zoom: 1,
  });
  assert.equal(Object.hasOwn(layout, 'guides'), false);
});

test('fixed episode crop ignores saved face movements and keeps the scene bounds', () => {
  const framing = {
    mode: 'face',
    sourceWidth: 640,
    sourceHeight: 360,
    boxes: [
      { startMs: 1000, x: 110, y: 0, width: 202, height: 360 },
      { startMs: 3500, x: 285, y: 0, width: 202, height: 360 },
    ],
  };
  const scene = {
    sourceArtifactId: 'video-1',
    startMs: 1000,
    endMs: 8600,
    framing,
  };
  const options = {
    profile: 'vertical-1080-v1',
    layout: { kind: 'cover', focusX: 0.5, focusY: 0.5, zoom: 1 },
    captions: null,
    captionStyle: null,
  };
  const fixed = candidateRenderInput(scene, {
    ...options,
    useSceneFraming: false,
  });
  assert.equal(fixed.layout, options.layout);
  assert.equal(fixed.startMs, 1000);
  assert.equal(fixed.endMs, 8600);
  assert.equal(fixed.framing, undefined);
  assert.deepEqual(candidateRenderInput(scene, options).framing, framing);
});
