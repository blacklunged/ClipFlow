import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import postgres from 'postgres';
import { MediaCatalogError, MediaCatalogService } from './media-catalog.js';

test('media catalog lists owner media and links reusable material without copying bytes', {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const db = postgres(process.env.TEST_DATABASE_URL as string);
  const actorId = `media-catalog-${randomUUID()}`;
  const workId = `work-${randomUUID()}`;
  const secondWorkId = `work-${randomUUID()}`;
  const foreignWorkId = `work-${randomUUID()}`;
  const artifactId = `artifact-${randomUUID()}`;
  try {
    await db`insert into works (id, owner_id, title) values
      (${workId}, ${actorId}, 'media source'),
      (${secondWorkId}, ${actorId}, 'render destination'),
      (${foreignWorkId}, 'someone-else', 'foreign work')`;
    await db`insert into artifacts
      (id, kind, schema_version, storage_key, sha256, size_bytes, media_type, validation_status)
      values (${artifactId}, 'artifact', 1, ${`storage-${artifactId}`}, ${'a'.repeat(64)}, 8192, 'image/png', 'accepted')`;
    await db`insert into work_artifacts
      (id, work_id, artifact_id, role, origin, filename, actor_id, metadata)
      values (${`link-${randomUUID()}`}, ${workId}, ${artifactId}, 'image', 'upload', 'background.png', ${actorId}, ${db.json({ catalogKind: 'material', materialRole: 'background', width: 1280, height: 720 })})`;

    const catalog = new MediaCatalogService(db);
    const listed = await catalog.list({
      actorId,
      kind: 'material',
      role: 'background',
    });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.artifact.id, artifactId);
    assert.equal(
      listed[0]?.thumbnailUrl,
      `/api/v1/media/${encodeURIComponent(artifactId)}/thumbnail`,
    );
    assert.deepEqual([listed[0]?.width, listed[0]?.height], [1280, 720]);

    const first = await catalog.linkToWork({
      actorId,
      workId: secondWorkId,
      artifactId,
      catalogKind: 'material',
      materialRole: 'background',
    });
    const repeated = await catalog.linkToWork({
      actorId,
      workId: secondWorkId,
      artifactId,
      catalogKind: 'material',
      materialRole: 'background',
    });
    assert.equal(first.link.id, repeated.link.id);
    assert.equal(first.artifact.storageKey, repeated.artifact.storageKey);
    assert.equal(
      (await catalog.get(actorId, artifactId))?.artifact.sha256,
      'a'.repeat(64),
    );
    assert.equal(await catalog.get('someone-else', artifactId), null);
    await assert.rejects(
      catalog.linkToWork({
        actorId: 'someone-else',
        workId: foreignWorkId,
        artifactId,
      }),
      MediaCatalogError,
    );
  } finally {
    await db`delete from work_artifacts where work_id in (${workId}, ${secondWorkId}, ${foreignWorkId})`;
    await db`delete from artifacts where id = ${artifactId}`;
    await db`delete from works where id in (${workId}, ${secondWorkId}, ${foreignWorkId})`;
    await db.end();
  }
});
