import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type {
  ByteRange,
  MaterializeOptions,
  MaterializedObject,
  ObjectHead,
  ObjectRef,
  ObjectStorage,
  PutObjectRequest,
} from '../../contracts/object-storage.js';
import { ObjectStorageError } from '../../contracts/object-storage.js';
import type { AcceptedObject, ArtifactRegistry } from './accepted-object.js';
import { ObjectStoreCommitter } from './object-store-committer.js';
import { stageObject } from './stage-object.js';

class MemoryStore implements ObjectStorage {
  readonly objects = new Map<string, { bytes: Buffer; ref: ObjectRef }>();

  async put(request: PutObjectRequest): Promise<ObjectRef> {
    const chunks: Buffer[] = [];
    const hash = createHash('sha256');
    for await (const chunk of request.body) {
      chunks.push(Buffer.from(chunk));
      hash.update(chunk);
    }
    const bytes = Buffer.concat(chunks);
    const sha256 = hash.digest('hex');
    if (request.sha256 && request.sha256 !== sha256)
      throw new ObjectStorageError('CHECKSUM_MISMATCH');
    const ref: ObjectRef = {
      id: request.id,
      backend: 's3',
      key: request.key ?? `objects/${request.id}`,
      versionId: 'v1',
      etag: `"${sha256.slice(0, 8)}"`,
      sizeBytes: bytes.byteLength,
      sha256,
    };
    this.objects.set(ref.key, { bytes, ref });
    return ref;
  }

  async head(ref: ObjectRef): Promise<ObjectHead> {
    const stored = this.objects.get(ref.key);
    if (!stored) throw new ObjectStorageError('NOT_FOUND');
    return { ref: stored.ref, mediaType: null, lastModified: null };
  }

  async *openRange(
    ref: ObjectRef,
    range: ByteRange,
  ): AsyncIterable<Uint8Array> {
    const stored = this.objects.get(ref.key);
    if (!stored) throw new ObjectStorageError('NOT_FOUND');
    yield stored.bytes.subarray(range.startBytes, range.endBytes + 1);
  }

  async materialize(
    ref: ObjectRef,
    options: MaterializeOptions,
  ): Promise<MaterializedObject> {
    const stored = this.objects.get(ref.key);
    if (!stored) throw new ObjectStorageError('NOT_FOUND');
    const path = join(options.directory, options.filename ?? ref.id);
    await writeFile(path, stored.bytes);
    return { ref, path, cleanup: async () => undefined };
  }

  async remove(ref: ObjectRef): Promise<void> {
    this.objects.delete(ref.key);
  }
}

class MemoryRegistry implements ArtifactRegistry {
  private readonly values = new Map<string, AcceptedObject>();

  async get(id: string): Promise<AcceptedObject | undefined> {
    return this.values.get(id);
  }

  async insert(value: AcceptedObject): Promise<void> {
    this.values.set(value.id, value);
  }

  async findByContent(
    sha256: string,
    sizeBytes: number,
  ): Promise<AcceptedObject | undefined> {
    for (const value of this.values.values())
      if (value.sha256 === sha256 && value.sizeBytes === sizeBytes)
        return value;
    return undefined;
  }
}

async function* chunks(...parts: Uint8Array[]): AsyncIterable<Uint8Array> {
  for (const part of parts) yield part;
}

const dirs: string[] = [];

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

describe('object store committer', () => {
  it('uploads a staged file and records the pinned object reference', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clipflow-commit-'));
    dirs.push(dir);
    const store = new MemoryStore();
    const registry = new MemoryRegistry();
    const committer = new ObjectStoreCommitter(store, registry);
    const payload = Buffer.from('accepted bytes');
    const staged = await stageObject(chunks(payload), dir);
    const value = await committer.commit(staged, {
      kind: 'video',
      mediaType: 'video/mp4',
    });
    assert.equal(value.backend, 's3');
    assert.equal(value.storageKey, `objects/${staged.id}`);
    assert.equal(value.versionId, 'v1');
    assert.equal(value.sha256, staged.sha256);
    assert.equal(value.mediaType, 'video/mp4');
    await assert.rejects(() => stat(staged.tempPath));
  });

  it('reuses an existing content match without uploading again', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clipflow-commit-'));
    dirs.push(dir);
    const store = new MemoryStore();
    const registry = new MemoryRegistry();
    const committer = new ObjectStoreCommitter(store, registry);
    const payload = Buffer.from('deduplicated content');
    const first = await stageObject(chunks(payload), dir);
    const accepted = await committer.commit(first, { mediaType: 'video/mp4' });
    const second = await stageObject(chunks(payload), dir);
    const reused = await committer.commit(second, { mediaType: 'video/mp4' });
    assert.equal(reused.id, accepted.id);
    assert.equal(store.objects.size, 1);
    await assert.rejects(() => stat(second.tempPath));
  });
});
