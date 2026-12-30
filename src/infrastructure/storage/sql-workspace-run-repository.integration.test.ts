import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import postgres from 'postgres';
import { SqlWorkspaceRunRepository } from './sql-workspace-run-repository.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

async function applyMigration(
  db: ReturnType<typeof postgres>,
  path: string,
): Promise<void> {
  await db.unsafe(await readFile(path, 'utf8'));
}

describe('SQL workspace run repository', { skip: !databaseUrl }, () => {
  it('persists run snapshots and scene edits across repository instances', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL required');
    const admin = postgres(databaseUrl);
    const name = `clipflow_workspace_${randomUUID().replaceAll('-', '')}`;
    const testUrl = new URL(databaseUrl);
    testUrl.pathname = `/${name}`;
    let db: ReturnType<typeof postgres> | undefined;
    try {
      await admin`create database ${admin(name)}`;
      db = postgres(testUrl.toString());
      await applyMigration(db, 'migrations/0001_works_artifacts.sql');
      await applyMigration(db, 'migrations/0003_work_artifacts.sql');
      await applyMigration(db, 'migrations/0006_pipeline_runs.sql');
      await applyMigration(db, 'migrations/0017_clip_versions.sql');
      await applyMigration(db, 'migrations/0031_workspace_runs.sql');
      await applyMigration(db, 'migrations/0034_workspace_recognition.sql');

      const actorId = 'operator-workspace';
      const sourceWorkId = 'source-work';
      const sourceArtifactId = 'source-artifact';
      await db`
        INSERT INTO works (id, owner_id, title)
        VALUES (${sourceWorkId}, ${actorId}, 'Episode one')`;
      await db`
        INSERT INTO artifacts
          (id, kind, schema_version, storage_key, sha256, size_bytes,
           media_type, validation_status)
        VALUES
          (${sourceArtifactId}, 'artifact', 1, 'source-object', ${'a'.repeat(64)},
           100, 'video/mp4', 'accepted')`;

      const initialSettings = {
        workspace: {
          title: 'Series preset',
          autoRender: false,
          sceneCount: 5,
          minDurationMs: 15_000,
          maxDurationMs: 60_000,
          layout: {
            kind: 'cover',
            centerX: 0.5,
            centerY: 0.5,
            sizeByWidth: 0.8,
            focusX: 0.5,
            focusY: 0.5,
            zoom: 1,
          },
          captionStyle: null,
          insertAtMs: null,
        },
        layers: [],
        captions: { enabled: false, styleId: null },
      };
      const repository = new SqlWorkspaceRunRepository(db);
      const created = await repository.create({
        actorId,
        sourceWorkId,
        sourceArtifactId,
        presetWorkId: sourceWorkId,
        presetId: 'series-story-scene-v1',
        presetVersion: 1,
        presetSnapshot: {
          id: 'series-story-scene-v1',
          version: 1,
          fingerprint: 'b'.repeat(64),
          preset: {
            id: 'series-story-scene-v1',
            version: 1,
            processingPresetId: 'series-story-scene-v1',
            processingPresetVersion: 1,
          },
        },
        processingSnapshot: { mode: 'story-scene' },
        settings: initialSettings,
        autoRender: false,
        status: 'ready',
        initialScenes: [{ startMs: 10_000, endMs: 45_000, selected: true }],
      });
      const initial = await repository.detail(created.id, actorId);
      assert.ok(initial);
      const scene = initial.scenes[0];
      assert.ok(scene);
      assert.equal(scene.startMs, 10_000);

      assert.equal(
        await repository.updateScene(created.id, actorId, scene.id, {
          startMs: 12_000,
          endMs: 42_000,
          selected: false,
          title: 'Edited scene',
          overrides: { settings: initialSettings.workspace },
        }),
        true,
      );
      const reopened = new SqlWorkspaceRunRepository(db);
      const saved = await reopened.detail(created.id, actorId);
      assert.ok(saved);
      assert.equal(
        saved.run.settings.workspace && typeof saved.run.settings.workspace,
        'object',
      );
      assert.equal(saved.scenes[0]?.startMs, 12_000);
      assert.equal(saved.scenes[0]?.endMs, 42_000);
      assert.equal(saved.scenes[0]?.selected, false);
      assert.equal(saved.scenes[0]?.title, 'Edited scene');
      assert.equal(
        await reopened.get(created.id, 'another-operator'),
        undefined,
      );

      const direct = await reopened.create({
        actorId,
        sourceWorkId,
        sourceArtifactId,
        presetWorkId: sourceWorkId,
        presetId: 'funny-direct-v1',
        presetVersion: 1,
        presetSnapshot: {
          id: 'funny-direct-v1',
          version: 1,
          fingerprint: 'c'.repeat(64),
          preset: { id: 'funny-direct-v1' },
        },
        processingSnapshot: { mode: 'direct', transcript: null },
        settings: initialSettings,
        autoRender: false,
        status: 'recognizing',
        initialScenes: [{ startMs: 0, endMs: 100, selected: true }],
      });
      assert.equal(
        await reopened.setDirectTranscript(direct.id, actorId, {
          transcriptId: 'transcript-direct',
          revision: 1,
        }),
        true,
      );
      const resumedDirect = await reopened.get(direct.id, actorId);
      assert.equal(resumedDirect?.status, 'ready');
      assert.deepEqual(resumedDirect?.processingSnapshot.transcript, {
        transcriptId: 'transcript-direct',
        revision: 1,
      });
      assert.equal(
        await reopened.requireDirectRecognition(direct.id, actorId),
        false,
      );
      const needsDirectRecognition = await reopened.create({
        actorId,
        sourceWorkId,
        sourceArtifactId,
        presetWorkId: sourceWorkId,
        presetId: 'funny-direct-v1',
        presetVersion: 1,
        presetSnapshot: {
          id: 'funny-direct-v1',
          version: 1,
          fingerprint: 'd'.repeat(64),
          preset: { id: 'funny-direct-v1' },
        },
        processingSnapshot: { mode: 'direct', transcript: null },
        settings: initialSettings,
        autoRender: false,
        status: 'ready',
        initialScenes: [{ startMs: 0, endMs: 100, selected: true }],
      });
      assert.equal(
        await reopened.requireDirectRecognition(
          needsDirectRecognition.id,
          actorId,
        ),
        true,
      );
      const recognitionAgain = await reopened.get(
        needsDirectRecognition.id,
        actorId,
      );
      assert.equal(recognitionAgain?.status, 'recognizing');
      assert.equal(
        recognitionAgain?.recognitionGeneration,
        (needsDirectRecognition.recognitionGeneration ?? 0) + 1,
      );
    } finally {
      await db?.end();
      await admin`drop database if exists ${admin(name)} with (force)`;
      await admin.end();
    }
  });
});
