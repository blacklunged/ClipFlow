import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { ByteRange } from '../../contracts/object-storage.js';
import type { StagedObject } from './stage-object.js';

export interface AcceptedObject {
  id: string;
  /** Opaque object key. For the local backend it is a path inside the storage root. */
  storageKey: string;
  backend?: 'local' | 's3';
  versionId?: string | null;
  etag?: string | null;
  sizeBytes: number;
  sha256: string;
  kind?: string;
  mediaType?: string;
}

export interface ArtifactRegistry {
  get(id: string): Promise<AcceptedObject | undefined>;
  insert(value: AcceptedObject): Promise<void>;
  findByContent?(
    sha256: string,
    sizeBytes: number,
  ): Promise<AcceptedObject | undefined>;
}

export interface CommitDescriptor {
  kind?: string;
  mediaType?: string;
}

export class ObjectError extends Error {
  constructor(readonly code: 'NOT_FOUND' | 'EXPIRED' | 'CONFLICT') {
    super(code);
  }
}

/** Local object adapter. The staging and accepted directories must share a filesystem. */
export class LocalAcceptedObjects {
  private readonly grants = new Map<
    string,
    { id: string; expiresAt: number }
  >();

  constructor(
    private readonly directory: string,
    private readonly registry: ArtifactRegistry,
    private readonly now: () => number = Date.now,
  ) {}

  async commit(
    staged: StagedObject,
    descriptor: CommitDescriptor = {},
  ): Promise<AcceptedObject> {
    const previous = await this.registry.get(staged.id);
    if (previous) {
      this.assertSame(previous, staged);
      await this.removeTemp(staged.tempPath);
      return previous;
    }
    const existingContent = await this.registry.findByContent?.(
      staged.sha256,
      staged.sizeBytes,
    );
    if (existingContent) {
      await this.removeTemp(staged.tempPath);
      return existingContent;
    }
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const storageKey = join(this.directory, staged.id);
    const value = {
      id: staged.id,
      storageKey,
      backend: 'local' as const,
      versionId: null,
      etag: null,
      sizeBytes: staged.sizeBytes,
      sha256: staged.sha256,
      ...descriptor,
    };
    try {
      // link is exclusive: an existing accepted object can never be overwritten.
      await link(staged.tempPath, storageKey);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const concurrent = await this.registry.get(staged.id);
      if (!concurrent) throw new ObjectError('CONFLICT');
      this.assertSame(concurrent, staged);
      return concurrent;
    }
    try {
      await this.registry.insert(value);
      await this.removeTemp(staged.tempPath);
      return value;
    } catch (error) {
      const concurrent = await this.registry.get(staged.id);
      if (concurrent) {
        this.assertSame(concurrent, staged);
        return concurrent;
      }
      await unlink(storageKey);
      throw error;
    }
  }

  async grant(id: string, ttlMs: number): Promise<string> {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0)
      throw new RangeError('ttlMs must be a positive safe integer');
    const value = await this.registry.get(id);
    if (!value) throw new ObjectError('NOT_FOUND');
    await stat(value.storageKey);
    const token = randomUUID();
    this.grants.set(token, { id, expiresAt: this.now() + ttlMs });
    return token;
  }

  async open(
    token: string,
    range?: ByteRange,
  ): Promise<ReturnType<typeof createReadStream>> {
    const grant = this.grants.get(token);
    if (!grant) throw new ObjectError('NOT_FOUND');
    if (this.now() >= grant.expiresAt) {
      this.grants.delete(token);
      throw new ObjectError('EXPIRED');
    }
    const value = await this.registry.get(grant.id);
    if (!value) throw new ObjectError('NOT_FOUND');
    await stat(value.storageKey);
    return createReadStream(
      value.storageKey,
      range && {
        start: range.startBytes,
        end: range.endBytes,
      },
    );
  }

  private assertSame(value: AcceptedObject, staged: StagedObject): void {
    if (value.sha256 !== staged.sha256 || value.sizeBytes !== staged.sizeBytes)
      throw new ObjectError('CONFLICT');
  }

  private async removeTemp(tempPath: string): Promise<void> {
    await unlink(tempPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}
