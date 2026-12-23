import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import postgres from 'postgres';
import { RevisionConflict, WorkRepository } from './work.js';

test('manual result survives a new repository and stale revision conflicts', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const db = postgres(process.env.TEST_DATABASE_URL as string);
  try {
    const repository = new WorkRepository(db);
    const id = `work-${randomUUID()}`;
    const resultId = `artifact-${randomUUID()}`;
    await repository.create(id, 'First', 'operator-1');
    assert.equal(await repository.get(id, 'other-operator'), null);
    const result = {
      id: resultId,
      revision: 1,
      kind: 'artifact',
      schemaVersion: 1,
      actorId: 'operator-1',
      inputRefs: [],
      validationStatus: 'accepted' as const,
      payload: {
        schemaVersion: 1,
        kind: 'artifact',
        id: resultId,
        mediaType: 'video/mp4',
        sizeBytes: 0,
        sha256: '0'.repeat(64),
      },
    };
    assert.equal(
      await repository.addManualResult(id, 'operator-1', 1, result),
      2,
    );
    const afterRestart = new WorkRepository(db);
    const view = await afterRestart.get(id, 'operator-1');
    assert.equal(view?.revision, 2);
    assert.equal(view?.results[0]?.actorId, 'operator-1');
    assert.deepEqual(view?.results[0]?.inputRefs, []);
    assert.equal(view?.results[0]?.validationStatus, 'accepted');
    assert.equal(
      await afterRestart.hasArtifactReference('operator-1', resultId),
      true,
    );
    assert.equal(
      await afterRestart.hasArtifactReference('other-operator', resultId),
      false,
    );
    const staleId = `artifact-${randomUUID()}`;
    await assert.rejects(
      repository.addManualResult(id, 'operator-1', 1, {
        ...result,
        id: staleId,
        payload: { ...result.payload, id: staleId },
      }),
      RevisionConflict,
    );
    assert.equal((await repository.get(id, 'operator-1'))?.results.length, 1);
  } finally {
    await db.end();
  }
});
