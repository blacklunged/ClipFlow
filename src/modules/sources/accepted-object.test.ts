import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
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
});
