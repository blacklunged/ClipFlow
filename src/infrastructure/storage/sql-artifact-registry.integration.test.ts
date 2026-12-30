import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { createReadStream } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import postgres from 'postgres';
import { LocalAcceptedObjects } from '../../modules/sources/accepted-object.js';
import { stageObject } from '../../modules/sources/stage-object.js';
import { SqlArtifactRegistry } from './sql-artifact-registry.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

async function contents(
  stream: ReturnType<typeof createReadStream>,
): Promise<string> {
  let value = '';
  for await (const chunk of stream) value += chunk.toString();
  return value;
}

describe('SQL backed accepted objects', { skip: !databaseUrl }, () => {
  it('survives registry reconnection and expires only the grant', async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL required');
    const root = await mkdtemp(join(tmpdir(), 'clipflow-objects-sql-'));
    const admin = postgres(databaseUrl);
    const name = `clipflow_test_${randomUUID().replaceAll('-', '')}`;
    const testUrl = new URL(databaseUrl);
    testUrl.pathname = `/${name}`;
    let db: ReturnType<typeof postgres> | undefined;
    try {
      await admin`create database ${admin(name)}`;
      db = postgres(testUrl.toString());
      const migrations = (await readdir('migrations'))
        .filter((file) => /^\d{4}_.*\.sql$/.test(file))
        .sort();
      for (const migration of migrations)
        await db.unsafe(await readFile(join('migrations', migration), 'utf8'));
      const staged = await stageObject(
        (async function* () {
          yield Buffer.from('persistent object');
        })(),
        join(root, 'staging'),
      );
      let now = 100;
      const registry = new SqlArtifactRegistry(db, 'video', 'video/mp4');
      const store = new LocalAcceptedObjects(
        join(root, 'objects'),
        registry,
        () => now,
      );
      const accepted = await store.commit(staged, {
        kind: 'video',
        mediaType: 'video/mp4',
      });
      assert.deepEqual(
        await store.commit(staged, { kind: 'video', mediaType: 'video/mp4' }),
        accepted,
      );
      await db.end();
      db = postgres(testUrl.toString());
      const reopened = new LocalAcceptedObjects(
        join(root, 'objects'),
        new SqlArtifactRegistry(db, 'video', 'video/mp4'),
        () => now,
      );
      assert.deepEqual(await reopened.commit(staged), accepted);
      const token = await reopened.grant(accepted.id, 50);
      assert.equal(
        await contents(await reopened.open(token)),
        'persistent object',
      );
      now = 150;
      await assert.rejects(() => reopened.open(token), { code: 'EXPIRED' });
      assert.equal(
        await contents(
          await reopened.open(await reopened.grant(accepted.id, 50)),
        ),
        'persistent object',
      );
    } finally {
      if (db) await db.end();
      await admin`drop database if exists ${admin(name)} with (force)`;
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  });
});
