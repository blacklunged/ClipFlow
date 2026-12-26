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
