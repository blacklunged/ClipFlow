import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import postgres from 'postgres';
import { artifactStorageConfig } from '../config.js';
import { S3ObjectClient } from '../infrastructure/storage/s3-object-client.js';
import { s3ObjectStoreFromConfig } from '../infrastructure/storage/artifact-storage-runtime.js';
import { SqlArtifactStorageMigrationStore } from '../infrastructure/storage/sql-artifact-storage-migration.js';
import { LocalObjectMigrator } from '../modules/sources/local-object-migration.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const endpoint = process.env.CLIPFLOW_S3_ENDPOINT;
const bucket = process.env.CLIPFLOW_ARTIFACT_BUCKET;
const accessKeyId = process.env.CLIPFLOW_S3_ACCESS_KEY_ID;
const secretAccessKey = process.env.CLIPFLOW_S3_SECRET_ACCESS_KEY;

async function applyMigrations(
  sql: ReturnType<typeof postgres>,
  files: string[],
): Promise<void> {
  for (const file of files) {
    const migration = await readFile(file, 'utf8');
    for (const statement of migration
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)) {
      await sql.unsafe(statement);
    }
  }
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe('artifact storage migration', {
  skip:
    !databaseUrl || !endpoint || !bucket || !accessKeyId || !secretAccessKey,
}, () => {
  it('moves local artifacts to S3 idempotently and reverts without deleting bytes', async () => {
    if (
      !databaseUrl ||
      !endpoint ||
      !bucket ||
      !accessKeyId ||
      !secretAccessKey
    )
      throw new Error('database and S3 settings required');
    const root = await mkdtemp(join(tmpdir(), 'clipflow-migration-'));
    const admin = postgres(databaseUrl);
    const name = `clipflow_test_${randomUUID().replaceAll('-', '')}`;
    const testUrl = new URL(databaseUrl);
    testUrl.pathname = `/${name}`;
    let sql: ReturnType<typeof postgres> | undefined;
    const artifactId = `migration-${randomUUID()}`;
    const payload = Buffer.from(`artifact-migration-${Date.now()}`);
    const localPath = join(root, 'local-artifact.bin');
    await writeFile(localPath, payload);
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const client = new S3ObjectClient({
      endpoint,
      region: process.env.CLIPFLOW_S3_REGION ?? 'us-east-1',
      accessKeyId,
      secretAccessKey,
      forcePathStyle: true,
    });
    try {
      await client.createBucket(bucket);
      await client.enableVersioning(bucket);
      await admin`create database ${admin(name)}`;
      sql = postgres(testUrl.toString());
      await applyMigrations(sql, [
        'migrations/0001_works_artifacts.sql',
        'migrations/0022_object_ref_columns.sql',
        'migrations/0024_artifact_storage_migration.sql',
      ]);
      await sql`
        insert into artifacts
          (id, kind, schema_version, storage_key, sha256, size_bytes, media_type, validation_status)
        values
          (${artifactId}, 'video', 1, ${localPath}, ${sha256},
           ${payload.byteLength}, 'application/octet-stream', 'accepted')
      `;
      const config = artifactStorageConfig({
        ...process.env,
        CLIPFLOW_ARTIFACT_STORAGE_BACKEND: 's3',
        CLIPFLOW_ARTIFACT_BUCKET: bucket,
      });
      if (config.backend !== 's3') throw new Error('s3 config required');
      const store = s3ObjectStoreFromConfig(config);
      const migrator = new LocalObjectMigrator(
        store,
        new SqlArtifactStorageMigrationStore(sql),
        config.prefix,
      );

      const first = await migrator.migrate();
      assert.equal(first.migrated, 1);
      assert.equal(first.failed.length, 0);
      const migrated = await sql<
        {
          storageBackend: string;
          storageKey: string;
          storageVersion: string | null;
        }[]
      >`
        select storage_backend as "storageBackend", storage_key as "storageKey",
               storage_version as "storageVersion"
        from artifacts where id = ${artifactId}
      `;
      const row = migrated[0];
      assert.equal(row.storageBackend, 's3');
      assert.equal(row.storageKey, `${config.prefix}/${artifactId}`);
      assert.ok(row.storageVersion);
      const objectKey = row.storageKey;
      const versionId = row.storageVersion;
      const stored = await client.open({ bucket, key: objectKey });
      assert.deepEqual(await collect(stored.body), payload);

      const second = await migrator.migrate();
      assert.equal(second.migrated, 0);
      const afterSecond = await sql<
        { storageVersion: string | null }[]
      >`select storage_version as "storageVersion" from artifacts where id = ${artifactId}`;
      assert.equal(afterSecond[0].storageVersion, versionId);

      const rollback = await migrator.rollback();
      assert.equal(rollback.reverted, 1);
      const reverted = await sql<
        { storageBackend: string; storageKey: string }[]
      >`
        select storage_backend as "storageBackend", storage_key as "storageKey"
        from artifacts where id = ${artifactId}
      `;
      assert.equal(reverted[0].storageBackend, 'local');
      assert.equal(reverted[0].storageKey, localPath);
      assert.deepEqual(await readFile(localPath), payload);
      const stillThere = await client.open({
        bucket,
        key: objectKey,
        ...(versionId ? { versionId } : {}),
      });
      assert.deepEqual(await collect(stillThere.body), payload);
      const audit = await sql<{ revertedAt: string | null }[]>`
        select reverted_at as "revertedAt" from artifact_storage_migrations
        where artifact_id = ${artifactId}
      `;
      assert.ok(audit[0].revertedAt);
    } finally {
      if (sql) {
        await sql`delete from artifact_storage_migrations where artifact_id = ${artifactId}`.catch(
          () => undefined,
        );
        await sql`delete from artifacts where id = ${artifactId}`.catch(
          () => undefined,
        );
        await sql.end();
      }
      await admin`drop database if exists ${admin(name)} with (force)`;
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  });
});
