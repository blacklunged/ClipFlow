import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertSameObject,
  isValidObjectKey,
  normalizeByteRange,
  ObjectStorageError,
  objectKeyFor,
  type ObjectHead,
  type ObjectRef,
  validateObjectRef,
} from './object-storage.js';

const sha256 = 'a'.repeat(64);

function ref(overrides: Partial<ObjectRef> = {}): ObjectRef {
  return {
    id: 'artifact-1',
    backend: 's3',
    key: 'objects/artifact-1',
    versionId: 'v1',
    etag: '"etag-1"',
    sizeBytes: 1024,
    sha256,
    ...overrides,
  };
}

describe('object storage contract', () => {
  it('builds deterministic keys from the object id', () => {
    assert.equal(objectKeyFor('objects', 'artifact-1'), 'objects/artifact-1');
    assert.equal(objectKeyFor('/objects/', '9c1f-2'), 'objects/9c1f-2');
  });

  it('rejects invalid key prefixes and ids', () => {
    for (const prefix of ['', ' ', 'a//b', '../x']) {
      assert.throws(
        () => objectKeyFor(prefix, 'artifact-1'),
        (error: unknown) =>
          error instanceof ObjectStorageError &&
          error.code === 'INVALID_REQUEST',
      );
    }
    for (const id of ['', ' leading', 'a/b', 'ключ']) {
      assert.throws(
        () => objectKeyFor('objects', id),
        (error: unknown) =>
          error instanceof ObjectStorageError &&
          error.code === 'INVALID_REQUEST',
      );
    }
  });

  it('accepts well-formed keys and rejects traversal segments', () => {
    assert.equal(isValidObjectKey('objects/aa/bb.mp4'), true);
    assert.equal(isValidObjectKey('/objects/x'), false);
    assert.equal(isValidObjectKey('objects//x'), false);
    assert.equal(isValidObjectKey('objects/../x'), false);
    assert.equal(isValidObjectKey('objects/'), false);
  });

  it('validates object references', () => {
    assert.equal(validateObjectRef(ref()).id, 'artifact-1');
    assert.throws(
      () => validateObjectRef(ref({ backend: 'ftp' as never })),
      (error: unknown) =>
        error instanceof ObjectStorageError && error.code === 'INVALID_REQUEST',
    );
    assert.throws(
      () => validateObjectRef(ref({ sha256: 'XYZ' })),
      (error: unknown) =>
        error instanceof ObjectStorageError && error.code === 'INVALID_REQUEST',
    );
    assert.throws(
      () => validateObjectRef(ref({ sizeBytes: -1 })),
      (error: unknown) =>
        error instanceof ObjectStorageError && error.code === 'INVALID_REQUEST',
    );
  });

  it('normalizes inclusive byte ranges', () => {
    assert.deepEqual(normalizeByteRange({ startBytes: 0, endBytes: 9 }, 10), {
      startBytes: 0,
      endBytes: 9,
    });
    for (const range of [
      { startBytes: 5, endBytes: 4 },
      { startBytes: 0, endBytes: 10 },
      { startBytes: 0, endBytes: 0 },
    ]) {
      assert.throws(
        () => normalizeByteRange(range, range.endBytes === 0 ? 0 : 10),
        (error: unknown) =>
          error instanceof ObjectStorageError && error.code === 'RANGE_INVALID',
      );
    }
  });

  it('detects a changed pinned object', () => {
    const pinned = ref();
    const head: ObjectHead = {
      ref: pinned,
      mediaType: 'video/mp4',
      lastModified: '2026-01-01T00:00:00.000Z',
    };
    assert.doesNotThrow(() => assertSameObject(head, pinned));
    assert.throws(
      () =>
        assertSameObject({ ...head, ref: ref({ sizeBytes: 2048 }) }, pinned),
      (error: unknown) =>
        error instanceof ObjectStorageError &&
        error.code === 'VERSION_MISMATCH',
    );
    assert.throws(
      () =>
        assertSameObject({ ...head, ref: ref({ versionId: 'v2' }) }, pinned),
      (error: unknown) =>
        error instanceof ObjectStorageError &&
        error.code === 'VERSION_MISMATCH',
    );
  });
});
