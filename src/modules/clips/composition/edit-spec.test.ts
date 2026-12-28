import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EditSpecValidationError,
  validateEditSpecSnapshot,
} from './edit-spec.js';
import {
  CompositionLayoutError,
  createDefaultLayout,
  resolveLayoutWindow,
  validateCompositionLayout,
} from './layout.js';
import { resolveCaptionStyle } from '../captions/caption-fonts.js';

const sha256 = '0'.repeat(64);
const spec = () => ({
  schemaVersion: 1,
  kind: 'editSpec',
  id: 'edit-1',
  highlightRef: { id: 'highlight-1', revision: 1 },
  sourceArtifactId: 'source-1',
  outputDurationMs: 1000,
  profileRef: 'vertical-1080-v1',
  inputFiles: [{ id: 'source-1', sha256, sizeBytes: 10 }],
  timeMap: [
    {
      inputFileId: 'source-1',
      sourceStartMs: 50,
      sourceEndMs: 1050,
      outputStartMs: 0,
      outputEndMs: 1000,
    },
  ],
  effects: [],
});

test('creates an immutable edit snapshot', () => {
  const input = spec();
  const snapshot = validateEditSpecSnapshot(input);
  input.inputFiles[0].id = 'changed';
  assert.equal(
    (snapshot.inputFiles as Array<Record<string, unknown>>)[0].id,
    'source-1',
  );
  assert.throws(
    () =>
      (((snapshot.inputFiles as unknown[])[0] as Record<string, unknown>).id =
        'changed'),
    TypeError,
  );
});

test('rejects unsupported effects and incoherent maps by field', () => {
  assert.throws(
    () =>
      validateEditSpecSnapshot({ ...spec(), effects: [{ kind: 'unknown' }] }),
    (error: unknown) =>
      error instanceof EditSpecValidationError &&
      error.field === 'editSpec.effects.0.kind',
  );
  assert.throws(
    () =>
      validateEditSpecSnapshot({
        ...spec(),
        timeMap: [{ ...spec().timeMap[0], outputEndMs: 999 }],
      }),
    (error: unknown) =>
      error instanceof EditSpecValidationError &&
      error.field === 'editSpec.timeMap.0',
  );
});

test('binds the banner effect to a fixed input and recomputes its output interval', () => {
  const input = {
    ...spec(),
    inputFiles: [
      ...spec().inputFiles,
      { id: 'banner-1', sha256, sizeBytes: 8 },
    ],
    effects: [
      {
        kind: 'banner',
        settings: {
          material: { kind: 'png', artifactId: 'banner-1' },
          rect: { x: 0, y: 0, width: 120, height: 80 },
          timing: { mode: 'beforePunchline', durationMs: 200 },
          punchlineMs: 600,
        },
        interval: { startMs: 350, endMs: 550 },
      },
    ],
  };
  assert.deepEqual(validateEditSpecSnapshot(input).effects, input.effects);
  assert.throws(
    () => validateEditSpecSnapshot({ ...input, inputFiles: spec().inputFiles }),
    (error: unknown) =>
      error instanceof EditSpecValidationError &&
      error.field === 'editSpec.effects.0.settings.material.artifactId',
  );
  input.effects[0].interval.endMs = 551;
  assert.throws(
    () => validateEditSpecSnapshot(input),
    (error: unknown) =>
      error instanceof EditSpecValidationError &&
      error.field === 'editSpec.effects.0.interval',
  );
});

test('keeps one validated framing map in the render recipe', () => {
  const framing = {
    mode: 'face',
    sourceWidth: 1920,
    sourceHeight: 1080,
    boxes: [
      { startMs: 0, x: 500, y: 0, width: 608, height: 1080 },
      { startMs: 500, x: 900, y: 0, width: 608, height: 1080 },
    ],
  };
  assert.deepEqual(
    validateEditSpecSnapshot({
      ...spec(),
      effects: [{ kind: 'crop', framing }],
    }).effects,
    [{ kind: 'crop', framing }],
  );
  assert.throws(
    () =>
      validateEditSpecSnapshot({
        ...spec(),
        effects: [
          { kind: 'crop', framing },
          { kind: 'crop', framing },
        ],
      }),
    (error: unknown) =>
      error instanceof EditSpecValidationError &&
      error.field === 'editSpec.effects.1',
  );
});

test('binds the resolved caption font provenance into the snapshot', () => {
  const style = resolveCaptionStyle({
    fontId: 'lato',
    fontSize: 72,
    wordHighlight: true,
  });
  const input = {
    ...spec(),
    effects: [
      {
        kind: 'captions',
        transcriptId: 'transcript-1',
        revision: 2,
        style,
      },
    ],
  };
  assert.deepEqual(validateEditSpecSnapshot(input).effects, input.effects);
  assert.throws(
    () =>
      validateEditSpecSnapshot({
        ...input,
        effects: [
          {
            ...input.effects[0],
            style: { ...style, sha256: '0'.repeat(64) },
          },
        ],
      }),
    (error: unknown) =>
      error instanceof EditSpecValidationError &&
      error.field === 'editSpec.effects.0.style',
  );
});

test('binds an insert snapshot to its three computed occurrences', () => {
  const settings = {
    artifactId: 'source-1',
    startMs: 2000,
    endMs: 2400,
    punchlineMs: 600,
    leadMs: 50,
    audio: 'source',
    captions: 'off',
  };
  const timeMap = [
    {
      ...spec().timeMap[0],
      occurrence: 0,
      role: 'main',
      sourceEndMs: 550,
      outputEndMs: 500,
    },
    {
      inputFileId: 'source-1',
      occurrence: 1,
      role: 'insert',
      sourceStartMs: 2000,
      sourceEndMs: 2400,
      outputStartMs: 500,
      outputEndMs: 900,
    },
    {
      ...spec().timeMap[0],
      occurrence: 2,
      role: 'main',
      sourceStartMs: 550,
      outputStartMs: 900,
      outputEndMs: 1400,
    },
  ];
  const input = {
    ...spec(),
    outputDurationMs: 1400,
    timeMap,
    effects: [
      { kind: 'insert', settings, cutSourceMs: 550, punchlineOutputMs: 950 },
    ],
  };
  assert.deepEqual(validateEditSpecSnapshot(input).timeMap, timeMap);
  const shifted = timeMap.map((item, index) =>
    index === 1 ? { ...item, sourceStartMs: 2001, sourceEndMs: 2401 } : item,
  );
  assert.throws(
    () => validateEditSpecSnapshot({ ...input, timeMap: shifted }),
    { field: 'editSpec.timeMap.1' },
  );
});

test('resolves square geometry on full and scaled 9:16 profiles', () => {
  const layout = createDefaultLayout('square');
  assert.deepEqual(resolveLayoutWindow(layout, 1080, 1920), {
    x: 90,
    y: 360,
    width: 900,
    height: 900,
  });
  assert.equal(1920 - (360 + 900), 660);
  assert.deepEqual(resolveLayoutWindow(layout, 360, 640), {
    x: 30,
    y: 120,
    width: 300,
    height: 300,
  });
});

test('rejects normalized and physical window overflow', () => {
  assert.throws(
    () =>
      validateCompositionLayout({
        kind: 'square',
        centerX: 0.5,
        centerY: 0.9,
        sizeByWidth: 5 / 6,
        focusX: 0.5,
        focusY: 0.5,
        zoom: 1,
        background: { kind: 'blur' },
      }),
    (error: unknown) =>
      error instanceof CompositionLayoutError && error.field === 'window',
  );
  assert.throws(
    () =>
      resolveLayoutWindow(
        {
          kind: 'square',
          centerX: 0.5,
          centerY: 0.046875,
          sizeByWidth: 1 / 6,
          focusX: 0.5,
          focusY: 0.5,
          zoom: 1,
          background: { kind: 'blur' },
        },
        1080,
        1800,
      ),
    (error: unknown) =>
      error instanceof CompositionLayoutError && error.field === 'window',
  );
});

test('clamps only even-pixel rounding at a flush canvas edge', () => {
  const layout = {
    ...createDefaultLayout('contain'),
    centerX: 180.5 / 360,
    centerY: 0.5,
    widthByWidth: 359 / 360,
    heightByHeight: 1,
  };
  assert.deepEqual(resolveLayoutWindow(layout, 360, 640), {
    x: 0,
    y: 0,
    width: 360,
    height: 640,
  });
});

test('accepts a fractional square flush with the canvas corner', () => {
  const sizeByWidth = 0.01;
  const layout = {
    ...createDefaultLayout('square'),
    centerX: sizeByWidth / 2,
    centerY: (sizeByWidth * (9 / 16)) / 2,
    sizeByWidth,
  };
  assert.deepEqual(resolveLayoutWindow(layout, 1080, 1920), {
    x: 0,
    y: 0,
    width: 10,
    height: 10,
  });
});

test('validates and canonicalizes optional layout in an immutable snapshot', () => {
  const input = {
    ...spec(),
    layout: {
      kind: 'square',
      centerX: 0.5,
      centerY: 0.421875,
      sizeByWidth: 5 / 6,
      focusX: 0.5,
      focusY: 0.5,
      zoom: 1,
      background: { kind: 'solid', color: '#abcdef' },
    },
  };
  const snapshot = validateEditSpecSnapshot(input);
  input.layout.background.color = '#000000';
  assert.equal(
    (snapshot.layout as { background: { color: string } }).background.color,
    '#ABCDEF',
  );
  assert.throws(
    () =>
      validateEditSpecSnapshot({
        ...spec(),
        layout: { ...createDefaultLayout('cover'), zoom: 4.1 },
      }),
    (error: unknown) =>
      error instanceof EditSpecValidationError &&
      error.field === 'editSpec.layout.zoom',
  );
  assert.throws(
    () => validateEditSpecSnapshot({ ...spec(), layout: null }),
    (error: unknown) =>
      error instanceof EditSpecValidationError &&
      error.field === 'editSpec.layout',
  );
  assert.equal(validateEditSpecSnapshot(spec()).id, 'edit-1');
});

test('binds image and video backgrounds to accepted input files', () => {
  const backgroundSha = 'a'.repeat(64);
  const imageLayout = validateCompositionLayout({
    ...createDefaultLayout('contain'),
    background: {
      kind: 'image',
      artifactId: 'background-1',
      sha256: backgroundSha.toUpperCase(),
      fit: 'contain',
      focusX: 0.25,
      focusY: 0.75,
    },
  });
  if (imageLayout.kind === 'cover') assert.fail('expected contain layout');
  assert.deepEqual(imageLayout.background, {
    kind: 'image',
    artifactId: 'background-1',
    sha256: backgroundSha,
    fit: 'contain',
    focusX: 0.25,
    focusY: 0.75,
  });

  const videoLayout = {
    ...createDefaultLayout('square'),
    background: {
      kind: 'video' as const,
      artifactId: 'background-video-1',
      sha256: backgroundSha,
      fit: 'cover' as const,
      focusX: 0.5,
      focusY: 0.5,
      startMs: 1250,
      loop: false,
    },
  };
  const inputFiles = [
    ...spec().inputFiles,
    { id: 'background-1', sha256: backgroundSha, sizeBytes: 20 },
    { id: 'background-video-1', sha256: backgroundSha, sizeBytes: 30 },
  ];
  const snapshot = validateEditSpecSnapshot({
    ...spec(),
    inputFiles,
    layout: videoLayout,
  });
  assert.deepEqual(snapshot.layout, videoLayout);
  assert.throws(
    () =>
      validateEditSpecSnapshot({
        ...spec(),
        inputFiles: spec().inputFiles,
        layout: videoLayout,
      }),
    (error: unknown) =>
      error instanceof EditSpecValidationError &&
      error.field === 'editSpec.layout.background.artifactId',
  );
  assert.throws(
    () =>
      validateEditSpecSnapshot({
        ...spec(),
        inputFiles: [
          ...spec().inputFiles,
          { id: 'background-video-1', sha256: 'b'.repeat(64), sizeBytes: 30 },
        ],
        layout: videoLayout,
      }),
    (error: unknown) =>
      error instanceof EditSpecValidationError &&
      error.field === 'editSpec.layout.background.sha256',
  );
});

test('rejects invalid image and video background settings', () => {
  assert.throws(
    () =>
      validateCompositionLayout({
        ...createDefaultLayout('contain'),
        background: {
          kind: 'image',
          artifactId: 'background-1',
          sha256: 'a'.repeat(64),
          fit: 'stretch',
          focusX: 0.5,
          focusY: 0.5,
        },
      }),
    (error: unknown) =>
      error instanceof CompositionLayoutError &&
      error.field === 'background.fit',
  );
  assert.throws(
    () =>
      validateCompositionLayout({
        ...createDefaultLayout('contain'),
        background: {
          kind: 'video',
          artifactId: 'background-1',
          sha256: 'a'.repeat(64),
          fit: 'cover',
          focusX: 0.5,
          focusY: 0.5,
          startMs: -1,
          loop: true,
        },
      }),
    (error: unknown) =>
      error instanceof CompositionLayoutError &&
      error.field === 'background.startMs',
  );
});
