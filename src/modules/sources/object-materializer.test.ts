import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type {
  ByteRange,
  MaterializedObject,
  ObjectHead,
  ObjectRef,
  ObjectStorage,
  PutObjectRequest,
} from '../../contracts/object-storage.js';
import { ObjectStorageError } from '../../contracts/object-storage.js';
import type { AcceptedObject } from './accepted-object.js';
import { MaterializedWorkArtifactRepository } from './materialized-work-artifacts.js';
import { CachedObjectMaterializer } from './object-materializer.js';

class MemoryObjectStorage implements ObjectStorage {
  readonly materializations: string[] = [];

  constructor(private readonly directory: string) {}

  async put(_request: PutObjectRequest): Promise<ObjectRef> {
    throw new Error('unused');
  }

  async head(ref: ObjectRef): Promise<ObjectHead> {
    return { ref, mediaType: null, lastModified: null };
  }

  async *openRange(
    _ref: ObjectRef,
    _range: ByteRange,
  ): AsyncIterable<Uint8Array> {
    yield* [] as Uint8Array[];
    throw new Error('unused');
  }

  async materialize(
    ref: ObjectRef,
    options: { directory: string; filename?: string },
  ): Promise<MaterializedObject> {
    const path = join(options.directory, options.filename ?? ref.id);
    this.materializations.push(path);
    await writeFile(path, `bytes:${ref.sha256}`);
    return { ref, path, cleanup: () => rm(path, { force: true }) };
  }

  async remove(): Promise<void> {}
}

const remoteArtifact: AcceptedObject = {
  id: 'artifact-1',
  storageKey: 'artifacts/artifact-1',
  backend: 's3',
  versionId: 'v1',
  etag: 'etag',
  sizeBytes: 71,
  sha256: 'a'.repeat(64),
};

describe('cached object materializer', () => {
  it('leaves local artifacts in place and materializes remote artifacts once', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-materializer-'));
    try {
      const storage = new MemoryObjectStorage(root);
      const cache = new CachedObjectMaterializer(storage, root, {
        now: () => 1000,
        availableBytes: async () => Number.MAX_SAFE_INTEGER,
      });
      const local = { ...remoteArtifact, backend: 'local' as const };
      assert.equal(await cache.materialize(local), local.storageKey);
      const [first, second] = await Promise.all([
        cache.materialize(remoteArtifact),
        cache.materialize(remoteArtifact),
      ]);
      assert.equal(first, second);
      assert.equal(storage.materializations.length, 1);
      assert.equal(
        await readFile(first, 'utf8'),
        `bytes:${remoteArtifact.sha256}`,
      );
      assert.deepEqual(cache.metrics(), {
        attempts: 1,
        failures: 0,
        bytes: remoteArtifact.sizeBytes,
        totalMaterializeMs: 0,
        activeCopies: 1,
        cleanupFailures: 0,
      });
      await cache.release(remoteArtifact);
      await assert.rejects(() => readFile(first));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects materialization before downloading when the disk reserve is insufficient', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-materializer-space-'));
    try {
      const storage = new MemoryObjectStorage(root);
      const cache = new CachedObjectMaterializer(storage, root, {
        minFreeDiskBytes: 1024,
        availableBytes: async () => 100,
      });
      await assert.rejects(
        () => cache.materialize(remoteArtifact),
        (error: unknown) =>
          error instanceof ObjectStorageError && error.code === 'UNAVAILABLE',
      );
      assert.equal(storage.materializations.length, 0);
      assert.deepEqual(cache.metrics(), {
        attempts: 1,
        failures: 1,
        bytes: 0,
        totalMaterializeMs: 0,
        activeCopies: 0,
        cleanupFailures: 0,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('materialized work artifact repository', () => {
  it('localizes every artifact returned to a media consumer', async () => {
    const value = {
      artifact: remoteArtifact,
      link: {
        id: 'link-1',
        workId: 'work-1',
        artifactId: 'artifact-1',
        role: 'video' as const,
        origin: 'upload' as const,
        originRef: null,
        filename: 'source.mp4',
        actorId: 'operator',
        metadata: {},
        createdAt: '2026-12-29T00:00:00.000Z',
      },
    };
    const inner = {
      findByOrigin: async () => value,
      create: async () => value,
      list: async () => [value],
      get: async () => value,
      findByArtifact: async () => value,
    };
    const repository = new MaterializedWorkArtifactRepository(inner, {
      materialize: async () => '/working/source.mp4',
    });
    const result = await repository.get('work-1', 'link-1', 'operator');
    assert.equal(result?.artifact.storageKey, '/working/source.mp4');
    assert.equal(result?.artifact.sha256, remoteArtifact.sha256);
  });
});
