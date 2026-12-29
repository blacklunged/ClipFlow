import { createReadStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import type { ObjectStorage } from '../../contracts/object-storage.js';
import {
  type AcceptedObject,
  type ArtifactRegistry,
  type CommitDescriptor,
  ObjectError,
} from './accepted-object.js';
import type { StagedObject } from './stage-object.js';

async function* readFileChunks(path: string): AsyncIterable<Uint8Array> {
  for await (const chunk of createReadStream(path)) yield chunk as Uint8Array;
}

async function removeTemp(tempPath: string): Promise<void> {
  await unlink(tempPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

/**
 * Commits a staged local file into an ObjectStorage port and records the pinned
 * object reference. The local staged file is removed once the object is durable.
 */
export class ObjectStoreCommitter {
  constructor(
    private readonly store: ObjectStorage,
    private readonly registry: ArtifactRegistry,
  ) {}

  async commit(
    staged: StagedObject,
    descriptor: CommitDescriptor = {},
  ): Promise<AcceptedObject> {
    const previous = await this.registry.get(staged.id);
    if (previous) {
      this.assertSame(previous, staged);
      await removeTemp(staged.tempPath);
      return previous;
    }
    const existingContent = await this.registry.findByContent?.(
      staged.sha256,
      staged.sizeBytes,
    );
    if (existingContent) {
      await removeTemp(staged.tempPath);
      return existingContent;
    }
    const ref = await this.store.put({
      id: staged.id,
      mediaType: descriptor.mediaType ?? 'application/octet-stream',
      body: readFileChunks(staged.tempPath),
      sha256: staged.sha256,
      sizeBytes: staged.sizeBytes,
    });
    const value: AcceptedObject = {
      id: staged.id,
      storageKey: ref.key,
      backend: ref.backend,
      versionId: ref.versionId,
      etag: ref.etag,
      sizeBytes: ref.sizeBytes,
      sha256: ref.sha256,
      ...descriptor,
    };
    try {
      await this.registry.insert(value);
    } catch (error) {
      const concurrent = await this.registry.get(staged.id);
      if (concurrent) {
        this.assertSame(concurrent, staged);
        await removeTemp(staged.tempPath);
        return concurrent;
      }
      throw error;
    }
    await removeTemp(staged.tempPath);
    return value;
  }

  private assertSame(value: AcceptedObject, staged: StagedObject): void {
    if (value.sha256 !== staged.sha256 || value.sizeBytes !== staged.sizeBytes)
      throw new ObjectError('CONFLICT');
  }
}
