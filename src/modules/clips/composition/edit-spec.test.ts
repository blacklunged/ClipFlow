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
