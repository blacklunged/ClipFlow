import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  ObjectRef,
  ObjectStorage,
} from '../../contracts/object-storage.js';
import type { AcceptedObject } from '../../modules/sources/accepted-object.js';
import { S3ArtifactContentReader } from './artifact-content-reader.js';

const artifact: AcceptedObject = {
  id: 'artifact-1',
  storageKey: 'artifacts/artifact-1',
  backend: 's3',
  versionId: 'v1',
  etag: 'etag',
  sizeBytes: 4,
  sha256: 'b'.repeat(64),
};

describe('S3 artifact content reader', () => {
  it('streams the pinned byte range and represents an empty object explicitly', async () => {
    const storage: ObjectStorage = {
      put: async (_request) => {
        throw new Error('unused');
      },
      head: async (ref) => ({ ref, mediaType: null, lastModified: null }),
      async *openRange(_ref: ObjectRef, range) {
        assert.deepEqual(range, { startBytes: 0, endBytes: 3 });
        yield new Uint8Array([1, 2, 3, 4]);
      },
      materialize: async () => {
        throw new Error('unused');
      },
      remove: async () => {},
    };
    const reader = new S3ArtifactContentReader(storage);
    const chunks = [];
    for await (const chunk of await reader.open(artifact)) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), Buffer.from([1, 2, 3, 4]));
    const empty = [];
    for await (const chunk of await reader.open({ ...artifact, sizeBytes: 0 }))
      empty.push(chunk);
    assert.deepEqual(empty, []);
  });
});
