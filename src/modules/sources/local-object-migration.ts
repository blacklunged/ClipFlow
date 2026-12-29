import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type {
  ObjectRef,
  ObjectStorage,
} from '../../contracts/object-storage.js';
import {
  ObjectStorageError,
  objectKeyFor,
} from '../../contracts/object-storage.js';

/** An accepted artifact that still points at bytes on the local filesystem. */
export interface LocalMigrationRecord {
  readonly id: string;
  readonly storageKey: string;
  readonly mediaType: string | null;
  readonly sizeBytes: number;
  readonly sha256: string;
}

/**
 * Pointer swap recorded for a migrated artifact. Reverting uses `fromKey` so the
 * original local path is known without trusting a reconstructed filesystem path.
 */
export interface MigrationAuditRecord {
  readonly artifactId: string;
  readonly fromKey: string;
  readonly toRef: ObjectRef;
}

export interface MigrationFailure {
  readonly id: string;
  readonly code: string;
}

export interface MigrationReport {
  readonly migrated: number;
  readonly reused: number;
  readonly failed: readonly MigrationFailure[];
  readonly refs: readonly ObjectRef[];
}

export interface RollbackReport {
  readonly reverted: number;
  readonly failed: readonly MigrationFailure[];
}

/**
 * Persistence boundary for the migration workflow. Implementations must apply the
 * pointer swap conditionally so a concurrent or repeated run cannot overwrite a
 * second time, and must never delete the accepted bytes of either store.
 */
export interface ArtifactStorageMigrationStore {
  listLocal(
    limit: number,
    afterId: string | null,
  ): Promise<LocalMigrationRecord[]>;
  /** Returns false when the row is no longer a local accepted artifact. */
  markMigrated(record: LocalMigrationRecord, ref: ObjectRef): Promise<boolean>;
  listMigrated(
    limit: number,
    afterId: string | null,
  ): Promise<MigrationAuditRecord[]>;
  /** Moves the pointer back to local. The S3 object is left in place. */
  markReverted(artifactId: string): Promise<boolean>;
}

export interface MigrateOptions {
  readonly batchSize?: number;
  readonly signal?: AbortSignal;
}

async function* readLocalFile(path: string): AsyncIterable<Uint8Array> {
  for await (const chunk of createReadStream(path)) yield chunk as Uint8Array;
}

function errorCode(error: unknown): string {
  if (error instanceof ObjectStorageError) return error.code;
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  return 'ERROR';
}

function requireBatchSize(value: number | undefined): number {
  const batchSize = value ?? 50;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000)
    throw new RangeError('batchSize must be an integer from 1 to 1000');
  return batchSize;
}

/**
 * Copies accepted local artifacts into object storage and swaps the database
 * pointer. Writes use the artifact id as the object key, so a repeated run reuses
 * the same object, and accepted bytes are never deleted from either store.
 */
export class LocalObjectMigrator {
  constructor(
    private readonly store: ObjectStorage,
    private readonly repository: ArtifactStorageMigrationStore,
    private readonly prefix: string,
    private readonly openBytes: (
      record: LocalMigrationRecord,
    ) => AsyncIterable<Uint8Array> = (record) =>
      readLocalFile(record.storageKey),
  ) {
    if (prefix.trim().length === 0)
      throw new RangeError('prefix must be non-empty');
  }

  async migrate(options: MigrateOptions = {}): Promise<MigrationReport> {
    const limit = requireBatchSize(options.batchSize);
    let migrated = 0;
    let reused = 0;
    const failed: MigrationFailure[] = [];
    const refs: ObjectRef[] = [];
    let cursor: string | null = null;
    while (true) {
      const batch = await this.repository.listLocal(limit, cursor);
      if (batch.length === 0) break;
      for (const record of batch) {
        cursor = record.id;
        if (options.signal?.aborted) return { migrated, reused, failed, refs };
        try {
          const ref = await this.copy(record, options.signal);
          const swapped = await this.repository.markMigrated(record, ref);
          if (swapped) migrated += 1;
          else reused += 1;
          refs.push(ref);
        } catch (error) {
          failed.push({ id: record.id, code: errorCode(error) });
        }
      }
    }
    return { migrated, reused, failed, refs };
  }

  /**
   * Reverts the pointer to the recorded local key. Neither the local file nor the
   * S3 object is removed, so a rollback never destroys accepted bytes.
   */
  async rollback(options: MigrateOptions = {}): Promise<RollbackReport> {
    const limit = requireBatchSize(options.batchSize);
    let reverted = 0;
    const failed: MigrationFailure[] = [];
    let cursor: string | null = null;
    while (true) {
      const batch = await this.repository.listMigrated(limit, cursor);
      if (batch.length === 0) break;
      for (const record of batch) {
        cursor = record.artifactId;
        if (options.signal?.aborted) return { reverted, failed };
        try {
          if (await this.repository.markReverted(record.artifactId))
            reverted += 1;
        } catch (error) {
          failed.push({ id: record.artifactId, code: errorCode(error) });
        }
      }
    }
    return { reverted, failed };
  }

  private async copy(
    record: LocalMigrationRecord,
    signal: AbortSignal | undefined,
  ): Promise<ObjectRef> {
    const key = objectKeyFor(this.prefix, record.id);
    const probe: ObjectRef = {
      id: record.id,
      backend: 's3',
      key,
      versionId: null,
      etag: null,
      sizeBytes: record.sizeBytes,
      sha256: record.sha256,
    };
    // A crash between put and pointer swap can leave the object behind. Reusing
    // the same key keeps a repeated migration from creating a second version.
    try {
      const existing = await this.store.head(probe, signal);
      if (existing.ref.sizeBytes !== record.sizeBytes)
        throw new ObjectStorageError(
          'VERSION_MISMATCH',
          'existing object size differs',
        );
      const hash = createHash('sha256');
      let bytesRead = 0;
      if (record.sizeBytes > 0) {
        for await (const chunk of this.store.openRange(
          existing.ref,
          { startBytes: 0, endBytes: record.sizeBytes - 1 },
          signal,
        )) {
          bytesRead += chunk.byteLength;
          hash.update(chunk);
        }
      }
      if (
        bytesRead !== record.sizeBytes ||
        hash.digest('hex') !== record.sha256
      )
        throw new ObjectStorageError(
          'CHECKSUM_MISMATCH',
          'existing object differs from local artifact',
        );
      return {
        ...existing.ref,
        sha256: record.sha256,
        sizeBytes: record.sizeBytes,
      };
    } catch (error) {
      if (!(error instanceof ObjectStorageError) || error.code !== 'NOT_FOUND')
        throw error;
    }
    return this.store.put({
      id: record.id,
      key,
      mediaType: record.mediaType ?? 'application/octet-stream',
      body: this.openBytes(record),
      sha256: record.sha256,
      sizeBytes: record.sizeBytes,
      ...(signal ? { signal } : {}),
    });
  }
}
