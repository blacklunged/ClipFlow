import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import type {
  ByteRange,
  MaterializeOptions,
  MaterializedObject,
  ObjectHead,
  ObjectRef,
  ObjectStorage,
  PutObjectRequest,
} from '../../contracts/object-storage.js';
import {
  ObjectStorageError,
  objectKeyFor,
} from '../../contracts/object-storage.js';
import {
  type ArtifactStorageMigrationStore,
  LocalObjectMigrator,
  type LocalMigrationRecord,
  type MigrationAuditRecord,
} from './local-object-migration.js';

interface MemoryArtifact extends LocalMigrationRecord {
  readonly bytes: Buffer;
}

class MemoryMigrationStore implements ArtifactStorageMigrationStore {
  readonly local = new Map<string, LocalMigrationRecord>();
  readonly migrated = new Map<string, MigrationAuditRecord>();

  async listLocal(
    limit: number,
    afterId: string | null,
  ): Promise<LocalMigrationRecord[]> {
    return [...this.local.values()]
      .filter((value) => afterId === null || value.id > afterId)
      .sort((left, right) => (left.id < right.id ? -1 : 1))
      .slice(0, limit);
  }

  async markMigrated(
    record: LocalMigrationRecord,
    ref: ObjectRef,
  ): Promise<boolean> {
    const current = this.local.get(record.id);
    if (!current) return false;
    this.local.delete(record.id);
    this.migrated.set(record.id, {
      artifactId: record.id,
      fromKey: record.storageKey,
      toRef: ref,
    });
    return true;
  }

  async listMigrated(
    limit: number,
    afterId: string | null,
  ): Promise<MigrationAuditRecord[]> {
    return [...this.migrated.values()]
      .filter((value) => afterId === null || value.artifactId > afterId)
      .sort((left, right) => (left.artifactId < right.artifactId ? -1 : 1))
      .slice(0, limit);
  }

  async markReverted(artifactId: string): Promise<boolean> {
    const audit = this.migrated.get(artifactId);
    if (!audit) return false;
    this.migrated.delete(artifactId);
    this.local.set(artifactId, {
      id: artifactId,
      storageKey: audit.fromKey,
      mediaType: 'application/octet-stream',
      sizeBytes: audit.toRef.sizeBytes,
      sha256: audit.toRef.sha256,
    });
    return true;
  }
}

class MemoryObjectStore implements ObjectStorage {
  readonly objects = new Map<string, { ref: ObjectRef; bytes: Buffer }>();
  putCount = 0;
  removeCount = 0;

  async put(request: PutObjectRequest): Promise<ObjectRef> {
    this.putCount += 1;
    const hash = createHash('sha256');
    const chunks: Buffer[] = [];
    for await (const chunk of request.body) {
      hash.update(chunk);
      chunks.push(Buffer.from(chunk));
    }
    const bytes = Buffer.concat(chunks);
    const sha256 = hash.digest('hex');
    if (
      request.sizeBytes !== undefined &&
      request.sizeBytes !== bytes.byteLength
    )
      throw new ObjectStorageError('SIZE_MISMATCH');
    if (request.sha256 !== undefined && request.sha256 !== sha256)
      throw new ObjectStorageError('CHECKSUM_MISMATCH');
    const existing = this.objects.get(request.key ?? '');
    const versionId = String((existing ? 1 : 0) + 1);
    const ref: ObjectRef = {
      id: request.id,
      backend: 's3',
      key: request.key ?? objectKeyFor('artifacts', request.id),
      versionId,
      etag: `"etag-${versionId}"`,
      sizeBytes: bytes.byteLength,
      sha256,
    };
    this.objects.set(ref.key, { ref, bytes });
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
    _options: MaterializeOptions,
  ): Promise<MaterializedObject> {
    return { ref, path: ref.key, cleanup: async () => {} };
  }

  async remove(): Promise<void> {
    this.removeCount += 1;
  }
}

function seed(id: string, value: string): MemoryArtifact {
  const bytes = Buffer.from(value);
  return {
    id,
    storageKey: `/local/${id}`,
    mediaType: 'video/mp4',
    sizeBytes: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes,
  };
}

function migrator(
  records: MemoryArtifact[],
  store: MemoryObjectStore,
  repository = new MemoryMigrationStore(),
): { migrator: LocalObjectMigrator; repository: MemoryMigrationStore } {
  const byId = new Map(records.map((record) => [record.id, record]));
  for (const record of records)
    repository.local.set(record.id, {
      id: record.id,
      storageKey: record.storageKey,
      mediaType: record.mediaType,
      sizeBytes: record.sizeBytes,
      sha256: record.sha256,
    });
  return {
    repository,
    migrator: new LocalObjectMigrator(
      store,
      repository,
      'artifacts',
      (record) =>
        (async function* () {
          yield byId.get(record.id)?.bytes ?? Buffer.alloc(0);
        })(),
    ),
  };
}

describe('local object migration', () => {
  it('migrates each local artifact once and keeps bytes addressable', async () => {
    const store = new MemoryObjectStore();
    const { migrator: migrate, repository } = migrator(
      [seed('artifact-a', 'alpha'), seed('artifact-b', 'beta')],
      store,
    );
    const first = await migrate.migrate();
    assert.equal(first.migrated, 2);
    assert.equal(first.failed.length, 0);
    assert.equal(store.putCount, 2);
    assert.equal(repository.local.size, 0);
    assert.equal(repository.migrated.size, 2);
    for (const ref of first.refs) {
      assert.equal(ref.backend, 's3');
      assert.equal(
        store.objects.get(ref.key)?.bytes.toString(),
        ref.id === 'artifact-a' ? 'alpha' : 'beta',
      );
    }

    const second = await migrate.migrate();
    assert.equal(second.migrated, 0);
    assert.equal(store.putCount, 2);
    assert.equal(store.objects.size, 2);
  });

  it('reuses an existing object instead of creating a second version', async () => {
    const store = new MemoryObjectStore();
    const record = seed('artifact-resume', 'resume');
    const key = objectKeyFor('artifacts', record.id);
    await store.put({
      id: record.id,
      key,
      mediaType: 'video/mp4',
      sha256: record.sha256,
      sizeBytes: record.sizeBytes,
      body: (async function* () {
        yield record.bytes;
      })(),
    });
    assert.equal(store.putCount, 1);

    const { migrator: migrate } = migrator([record], store);
    const report = await migrate.migrate();
    assert.equal(report.migrated, 1);
    assert.equal(store.putCount, 1);
    assert.equal(store.objects.get(key)?.ref.versionId, '1');
  });

  it('refuses to adopt an existing key whose bytes were substituted', async () => {
    const store = new MemoryObjectStore();
    const record = seed('artifact-existing-wrong', 'local!');
    const key = objectKeyFor('artifacts', record.id);
    await store.put({
      id: record.id,
      key,
      mediaType: 'video/mp4',
      sha256: createHash('sha256').update('other!').digest('hex'),
      sizeBytes: 6,
      body: (async function* () {
        yield Buffer.from('other!');
      })(),
    });
    const { migrator: migrate, repository } = migrator([record], store);
    const report = await migrate.migrate();
    assert.equal(report.migrated, 0);
    assert.deepEqual(report.failed, [
      { id: record.id, code: 'CHECKSUM_MISMATCH' },
    ]);
    assert.equal(repository.local.has(record.id), true);
    assert.equal(store.objects.get(key)?.bytes.toString(), 'other!');
  });

  it('keeps the row local and reports a failure on checksum mismatch', async () => {
    const store = new MemoryObjectStore();
    const good = seed('artifact-bad', 'payload');
    const record: MemoryArtifact = { ...good, sha256: 'a'.repeat(64) };
    const { migrator: migrate, repository } = migrator([record], store);
    const report = await migrate.migrate();
    assert.equal(report.migrated, 0);
    assert.deepEqual(report.failed, [
      { id: 'artifact-bad', code: 'CHECKSUM_MISMATCH' },
    ]);
    assert.equal(repository.local.has('artifact-bad'), true);
    assert.equal(store.objects.size, 0);
  });

  it('rolls the pointer back to local without deleting accepted bytes', async () => {
    const store = new MemoryObjectStore();
    const { migrator: migrate, repository } = migrator(
      [seed('artifact-c', 'gamma')],
      store,
    );
    await migrate.migrate();
    const ref = [...repository.migrated.values()][0].toRef;
    assert.ok(store.objects.has(ref.key));

    const rollback = await migrate.rollback();
    assert.equal(rollback.reverted, 1);
    assert.equal(repository.migrated.size, 0);
    assert.equal(
      repository.local.get('artifact-c')?.storageKey,
      '/local/artifact-c',
    );
    assert.equal(store.objects.has(ref.key), true);
    assert.equal(store.removeCount, 0);
  });
});
