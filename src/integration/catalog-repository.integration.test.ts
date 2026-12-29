import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import postgres from 'postgres';
import { SqlArtifactTagRepository } from '../infrastructure/storage/sql-artifact-tag-repository.js';
import { SqlRenderBatchRepository } from '../infrastructure/storage/sql-render-batch-repository.js';
import { SqlRenderPresetRepository } from '../infrastructure/storage/sql-render-preset-repository.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

describe('catalog SQL repositories', { skip: !databaseUrl }, () => {
  it('persists tags, immutable preset versions and idempotent batches', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL required');
    const admin = postgres(databaseUrl);
    const name = `clipflow_catalog_${randomUUID().replaceAll('-', '')}`;
    const url = new URL(databaseUrl);
    url.pathname = `/${name}`;
    let db: ReturnType<typeof postgres> | undefined;
    try {
      await admin`create database ${admin(name)}`;
      db = postgres(url.toString());
      for (const file of [
        'migrations/0001_works_artifacts.sql',
        'migrations/0003_work_artifacts.sql',
        'migrations/0029_catalog_presets_batches.sql',
      ])
        await db.unsafe(await readFile(file, 'utf8'));
      const artifactId = `artifact-${randomUUID()}`;
      const sha256 = createHash('sha256')
        .update('catalog-source')
        .digest('hex');
      await db`insert into works (id, owner_id, title)
               values ('catalog-work', 'operator-1', 'Catalog')`;
      await db`insert into artifacts
               (id, kind, schema_version, storage_key, sha256, size_bytes,
                media_type, validation_status)
               values (${artifactId}, 'video', 1, ${`objects/${artifactId}`},
                       ${sha256}, 13, 'video/mp4', 'accepted')`;
      await db`insert into work_artifacts
               (id, work_id, artifact_id, role, origin, actor_id, filename,
                metadata)
               values ('catalog-link', 'catalog-work', ${artifactId}, 'video',
                       'upload', 'operator-1', 'source.mp4', '{}'::jsonb)`;

      const tags = new SqlArtifactTagRepository(db);
      const tag = {
        namespace: 'content-kind',
        value: 'funny',
        source: 'operator' as const,
        createdBy: 'operator-1',
        createdAt: '2026-12-29T10:00:00.000Z',
        confidence: null,
      };
      const saved = await tags.save({
        workId: 'catalog-work',
        actorId: 'operator-1',
        artifactId,
        tag,
      });
      assert.equal(saved.reused, false);
      assert.equal(
        (
          await tags.save({
            workId: 'catalog-work',
            actorId: 'operator-1',
            artifactId,
            tag,
          })
        ).reused,
        true,
      );
      assert.equal(
        (
          await tags.list({
            workId: 'catalog-work',
            actorId: 'operator-1',
            artifactId,
          })
        ).length,
        1,
      );

      const presets = new SqlRenderPresetRepository(db);
      const draft = {
        id: 'preset-1',
        processingPresetId: 'funny-direct-v1' as const,
        processingPresetVersion: 1,
        renderProfile: 'youtube-shorts-pass-through-v1',
        layers: [],
        captions: { enabled: false, styleId: null },
        audioMix: null,
      };
      const first = await presets.createVersion({
        workId: 'catalog-work',
        actorId: 'operator-1',
        preset: draft,
      });
      assert.equal(first.reused, false);
      assert.equal(first.snapshot.version, 1);
      assert.equal(
        (
          await presets.createVersion({
            workId: 'catalog-work',
            actorId: 'operator-1',
            preset: draft,
          })
        ).reused,
        true,
      );
      const second = await presets.createVersion({
        workId: 'catalog-work',
        actorId: 'operator-1',
        preset: {
          ...draft,
          captions: { enabled: true, styleId: 'ru-default-v1' },
        },
      });
      assert.equal(second.snapshot.version, 2);
      assert.equal(
        (await presets.get('catalog-work', 'operator-1', 'preset-1', 1))
          ?.version,
        1,
      );

      const batches = new SqlRenderBatchRepository(db);
      const inputs = [{ artifactId, sha256, role: 'source' as const }];
      const created = await batches.create({
        workId: 'catalog-work',
        actorId: 'operator-1',
        presetId: 'preset-1',
        presetVersion: 1,
        inputs,
      });
      assert.equal(created.reused, false);
      const repeated = await batches.create({
        workId: 'catalog-work',
        actorId: 'operator-1',
        presetId: 'preset-1',
        presetVersion: 1,
        inputs,
      });
      assert.equal(repeated.reused, true);
      assert.equal(repeated.batch.id, created.batch.id);
      assert.equal(
        repeated.batch.items[0]?.requestKey,
        created.batch.items[0]?.requestKey,
      );
    } finally {
      if (db) await db.end();
      await admin`drop database if exists ${admin(name)} with (force)`;
      await admin.end();
    }
  });
});
