import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import postgres from 'postgres';
import type { ArtifactRegistry } from '../sources/accepted-object.js';
import { WorkExchange, type WorkManifest } from './exchange.js';
import { WorkRepository } from './work.js';

test('duplicate result ID rolls back the imported work', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const db = postgres(process.env.TEST_DATABASE_URL as string);
  try {
    const works = new WorkRepository(db);
    const resultId = `artifact-${randomUUID()}`;
    const sourceId = `work-${randomUUID()}`;
    const targetId = `work-${randomUUID()}`;
    const checksum = '0'.repeat(64);
    const payload = {
      schemaVersion: 1,
      kind: 'artifact',
      id: resultId,
      mediaType: 'video/mp4',
      sizeBytes: 1,
      sha256: checksum,
    };
    const result = {
      id: resultId,
      revision: 1,
      kind: 'artifact',
      schemaVersion: 1,
      actorId: 'operator-1',
      inputRefs: [],
      validationStatus: 'accepted' as const,
      payload,
    };
    await works.create(sourceId, 'Source', 'operator-1');
    await works.addManualResult(sourceId, 'operator-1', 1, result);
    const registry: ArtifactRegistry = {
      get: async (id) =>
        id === resultId
          ? { id, sha256: checksum, sizeBytes: 1, storageKey: '/private/data' }
          : undefined,
      insert: async () => {
        throw new Error('not used');
      },
    };
    const manifest: WorkManifest = {
      schemaVersion: 1,
      work: {
        id: targetId,
        title: 'Target',
        revision: 2,
        ownerId: 'operator-1',
      },
      results: [
        {
          ...result,
          origin: 'manual',
          artifactRefs: [{ id: resultId, sha256: checksum, sizeBytes: 1 }],
        },
      ],
    };
    await assert.rejects(
      new WorkExchange(works, registry).import(manifest, 'operator-1'),
      (error: unknown) => (error as { code?: string }).code === '23505',
    );
    assert.equal(await works.get(targetId, 'operator-1'), null);
  } finally {
    await db.end();
  }
});
