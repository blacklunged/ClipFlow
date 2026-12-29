import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import postgres from 'postgres';
import { artifactStorageConfig } from '../config.js';
import { createArtifactStorageRuntime } from '../infrastructure/storage/artifact-storage-runtime.js';
import { S3ObjectClient } from '../infrastructure/storage/s3-object-client.js';
import { SqlArtifactRegistry } from '../infrastructure/storage/sql-artifact-registry.js';
import { stageObject } from '../modules/sources/stage-object.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const endpoint = process.env.CLIPFLOW_S3_ENDPOINT;
const bucket = process.env.CLIPFLOW_ARTIFACT_BUCKET;
const accessKeyId = process.env.CLIPFLOW_S3_ACCESS_KEY_ID;
const secretAccessKey = process.env.CLIPFLOW_S3_SECRET_ACCESS_KEY;

describe('S3 artifact storage runtime', {
  skip:
    !databaseUrl || !endpoint || !bucket || !accessKeyId || !secretAccessKey,
}, () => {
  it('survives runtime recreation and keeps only the pinned object reference in SQL', async () => {
    if (
      !databaseUrl ||
      !endpoint ||
      !bucket ||
      !accessKeyId ||
      !secretAccessKey
    )
      throw new Error('database and S3 settings required');
    const root = await mkdtemp(join(tmpdir(), 'clipflow-object-runtime-'));
    const db = postgres(databaseUrl);
    const client = new S3ObjectClient({
      endpoint,
      region: process.env.CLIPFLOW_S3_REGION ?? 'us-east-1',
      accessKeyId,
      secretAccessKey,
      forcePathStyle: true,
    });
    const bytes = Buffer.from(`object-runtime-${Date.now()}`);
    try {
      await client.createBucket(bucket);
      await client.enableVersioning(bucket);
      const staged = await stageObject(
        (async function* () {
          yield bytes;
        })(),
        join(root, 'staging'),
      );
      const config = artifactStorageConfig({
        ...process.env,
        CLIPFLOW_ARTIFACT_STORAGE_BACKEND: 's3',
        CLIPFLOW_ARTIFACT_BUCKET: bucket,
      });
      const registry = new SqlArtifactRegistry(db, 'video', 'video/mp4');
      const first = createArtifactStorageRuntime({
        config,
        registry,
        artifactDirectory: join(root, 'local-artifacts'),
        materializedDirectory: join(root, 'materialized-first'),
      });
      const accepted = await first.committer.commit(staged, {
        kind: 'video',
        mediaType: 'video/mp4',
      });
      assert.equal(accepted.backend, 's3');
      assert.ok(accepted.versionId);
      assert.equal(accepted.storageKey.includes(root), false);
      await first.close();

      const stored = await registry.get(accepted.id);
      assert.equal(stored?.backend, 's3');
      assert.equal(stored?.storageKey, accepted.storageKey);
      const second = createArtifactStorageRuntime({
        config,
        registry,
        artifactDirectory: join(root, 'local-artifacts'),
        materializedDirectory: join(root, 'materialized-second'),
      });
      const path = await second.materializer.materialize(stored);
      const reopened = await readFile(path);
      assert.deepEqual(reopened, bytes);
      const streamed = [];
      for await (const chunk of await second.contentReader.open(stored))
        streamed.push(Buffer.from(chunk));
      assert.deepEqual(Buffer.concat(streamed), bytes);
      await second.close();
      await db`delete from artifacts where id = ${accepted.id}`;
    } finally {
      await db.end();
      await rm(root, { recursive: true, force: true });
    }
  });
});
