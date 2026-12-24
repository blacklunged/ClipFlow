import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { stageObject, StageError } from './stage-object.js';

async function withTemp<T>(run: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-stage-'));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe('stageObject', () => {
  it('writes chunks and returns the measured size and checksum', async () => {
    await withTemp(async (directory) => {
      const bytes = Buffer.from('Короткий тест', 'utf8');
      async function* chunks(): AsyncGenerator<Uint8Array> {
        yield bytes.subarray(0, 3);
        yield bytes.subarray(3, 8);
        yield bytes.subarray(8);
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const staged = await stageObject(chunks(), directory, {
        expectedSizeBytes: bytes.length,
        expectedSha256: sha256,
      });
      assert.equal(staged.status, 'staged');
      assert.equal(staged.sizeBytes, bytes.length);
      assert.equal(staged.sha256, sha256);
      assert.deepEqual(await readFile(staged.tempPath), bytes);
    });
  });

  it('removes partial bytes when the source fails', async () => {
    await withTemp(async (directory) => {
      async function* broken(): AsyncGenerator<Uint8Array> {
        yield Buffer.from('partial');
        throw new Error('connection lost');
      }
      await assert.rejects(stageObject(broken(), directory), /connection lost/);
      assert.deepEqual(await readdir(directory), []);
    });
  });

  it('removes partial bytes on abort and checksum mismatch', async () => {
    await withTemp(async (directory) => {
      const controller = new AbortController();
      async function* interrupted(): AsyncGenerator<Uint8Array> {
        yield Buffer.from('first');
        controller.abort();
        yield Buffer.from('second');
      }
      await assert.rejects(
        stageObject(interrupted(), directory, { signal: controller.signal }),
        (error: unknown) =>
          error instanceof StageError && error.code === 'ABORTED',
      );
      await assert.rejects(
        stageObject(
          (async function* () {
            yield Buffer.from('x');
          })(),
          directory,
          { expectedSizeBytes: 2 },
        ),
        (error: unknown) =>
          error instanceof StageError && error.code === 'SIZE_MISMATCH',
      );
      await assert.rejects(
        stageObject(
          (async function* () {
            yield Buffer.from('too long');
          })(),
          directory,
          { maxSizeBytes: 3 },
        ),
        (error: unknown) =>
          error instanceof StageError && error.code === 'SIZE_MISMATCH',
      );
      await assert.rejects(
        stageObject(
          (async function* () {
            yield Buffer.from('x');
          })(),
          directory,
          { expectedSha256: '0'.repeat(64) },
        ),
        (error: unknown) =>
          error instanceof StageError && error.code === 'CHECKSUM_MISMATCH',
      );
      assert.deepEqual(await readdir(directory), []);
    });
  });
});
