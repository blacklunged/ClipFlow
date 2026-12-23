import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  LocalAcceptedObjects,
  ObjectError,
  type AcceptedObject,
  type ArtifactRegistry,
} from './accepted-object.js';
import { stageObject } from './stage-object.js';

class MemoryRegistry implements ArtifactRegistry {
  readonly values = new Map<string, AcceptedObject>();
  async get(id: string): Promise<AcceptedObject | undefined> {
    return this.values.get(id);
  }
  async insert(value: AcceptedObject): Promise<void> {
    if (this.values.has(value.id)) throw new Error('duplicate');
    this.values.set(value.id, value);
  }
}

async function bytes(stream: NodeJS.ReadableStream): Promise<string> {
  let value = '';
  for await (const chunk of stream) value += chunk.toString();
  return value;
}

describe('accepted local objects', () => {
  it('commits once, returns the same ID on repeat, and expires only the grant', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-objects-'));
    try {
      const staged = await stageObject(
        (async function* () {
          yield Buffer.from('part-');
          yield Buffer.from('two');
        })(),
        join(root, 'staging'),
      );
      const registry = new MemoryRegistry();
      let now = 1000;
      const store = new LocalAcceptedObjects(
        join(root, 'objects'),
        registry,
        () => now,
      );
      const accepted = await store.commit(staged);
      assert.equal(accepted.id, staged.id);
      assert.deepEqual(await store.commit(staged), accepted);
      assert.equal(registry.values.size, 1);
      const grant = await store.grant(accepted.id, 100);
      assert.equal(await bytes(await store.open(grant)), 'part-two');
      now = 1100;
      await assert.rejects(
        () => store.open(grant),
        (error: unknown) =>
          error instanceof ObjectError && error.code === 'EXPIRED',
      );
      const next = await store.grant(accepted.id, 100);
      assert.equal(await bytes(await store.open(next)), 'part-two');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('never overwrites accepted bytes during concurrent commits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-objects-'));
    try {
      const staged = await stageObject(
        (async function* () {
          yield Buffer.from('original');
        })(),
        join(root, 'staging'),
      );
      const registry = new MemoryRegistry();
      const storeA = new LocalAcceptedObjects(join(root, 'objects'), registry);
      const storeB = new LocalAcceptedObjects(join(root, 'objects'), registry);
      const results = await Promise.allSettled([
        storeA.commit(staged),
        storeB.commit(staged),
      ]);
      assert.equal(
        results.filter((result) => result.status === 'fulfilled').length >= 1,
        true,
      );
      assert.equal(registry.values.size, 1);
      assert.equal(
        await readFile(join(root, 'objects', staged.id), 'utf8'),
        'original',
      );
      const conflict = { ...staged, sha256: 'f'.repeat(64) };
      await assert.rejects(
        () => storeA.commit(conflict),
        (error: unknown) =>
          error instanceof ObjectError && error.code === 'CONFLICT',
      );
      assert.equal(
        await readFile(join(root, 'objects', staged.id), 'utf8'),
        'original',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps staged bytes for retry when registry insert fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-objects-'));
    try {
      const staged = await stageObject(
        (async function* () {
          yield Buffer.from('retry');
        })(),
        join(root, 'staging'),
      );
      const failing: ArtifactRegistry = {
        get: async () => undefined,
        insert: async () => {
          throw new Error('database unavailable');
        },
      };
      const store = new LocalAcceptedObjects(join(root, 'objects'), failing);
      await assert.rejects(() => store.commit(staged), /database unavailable/);
      await stat(staged.tempPath);
      await assert.rejects(() => stat(join(root, 'objects', staged.id)));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
