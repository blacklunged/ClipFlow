import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EditSpecValidationError,
  validateEditSpecSnapshot,
} from './edit-spec.js';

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
