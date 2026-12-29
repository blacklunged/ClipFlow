import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { ArtifactStorageConfig } from '../../config.js';
import {
  type ObjectStorage,
  ObjectStorageError,
} from '../../contracts/object-storage.js';
import {
  type AcceptedObject,
  type ArtifactRegistry,
  LocalAcceptedObjects,
} from '../../modules/sources/accepted-object.js';
import { cleanupStaleMaterializedCopies } from '../../modules/sources/materialized-copy-maintenance.js';
import type { AcceptedObjectCommitter } from '../../modules/sources/media-intake.js';
import type {
  MaterializedCopyMetrics,
  ObjectMaterializer,
} from '../../modules/sources/object-materializer.js';
import {
  CachedObjectMaterializer,
  objectRefFor,
} from '../../modules/sources/object-materializer.js';
import { ObjectStoreCommitter } from '../../modules/sources/object-store-committer.js';
import {
  type ArtifactContentReader,
  LocalArtifactContentReader,
  RoutingArtifactContentReader,
  S3ArtifactContentReader,
} from './artifact-content-reader.js';
import { S3ObjectStore } from './s3-object-store.js';

export interface ArtifactStorageRuntime {
  committerFor(registry: ArtifactRegistry): AcceptedObjectCommitter;
  committer: AcceptedObjectCommitter;
  materializer: ObjectMaterializer;
  contentReader: ArtifactContentReader;
  remove(artifact: AcceptedObject): Promise<void>;
  cleanupStale(): Promise<{
    readonly removedDirectories: number;
    readonly skippedActive: number;
    readonly skippedUnsafe: number;
    readonly failures: readonly {
      readonly path: string;
      readonly code: string;
    }[];
  }>;
  materializationMetrics(): MaterializedCopyMetrics | null;
  close(): Promise<void>;
}

export function s3ObjectStoreFromConfig(
  config: Extract<ArtifactStorageConfig, { backend: 's3' }>,
): S3ObjectStore {
  return new S3ObjectStore({
    endpoint: config.endpoint,
    region: config.region,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    ...(config.sessionToken ? { sessionToken: config.sessionToken } : {}),
    bucket: config.bucket,
    prefix: config.prefix,
    forcePathStyle: config.forcePathStyle,
    timeoutMs: config.timeoutMs,
    partSizeBytes: config.partSizeBytes,
    maxRetries: config.maxRetries,
  });
}

class LocalObjectMaterializer implements ObjectMaterializer {
  async materialize(artifact: AcceptedObject): Promise<string> {
    return artifact.storageKey;
  }
}

async function removeLocalArtifact(
  directory: string,
  artifact: AcceptedObject,
) {
  if (
    !/^[a-zA-Z0-9._-]{1,128}$/.test(artifact.id) ||
    artifact.id === '.' ||
    artifact.id === '..' ||
    resolve(artifact.storageKey) !== resolve(directory, artifact.id)
  )
    throw new ObjectStorageError('INVALID_REQUEST', 'local artifact path');
  await rm(artifact.storageKey, { force: true });
}

export function createArtifactStorageRuntime(input: {
  config: ArtifactStorageConfig;
  registry: ArtifactRegistry;
  artifactDirectory: string;
  materializedDirectory: string;
  minFreeDiskBytes?: number;
  staleAfterMs?: number;
}): ArtifactStorageRuntime {
  if (input.config.backend === 'local') {
    const local = (registry: ArtifactRegistry) =>
      new LocalAcceptedObjects(input.artifactDirectory, registry);
    const objects = local(input.registry);
    return {
      committerFor: local,
      committer: objects,
      materializer: new LocalObjectMaterializer(),
      contentReader: new LocalArtifactContentReader(objects),
      remove: async (artifact) => {
        if (artifact.backend === 's3')
          throw new ObjectStorageError(
            'UNAVAILABLE',
            'S3 storage is not configured',
          );
        await removeLocalArtifact(input.artifactDirectory, artifact);
      },
      cleanupStale: async () => ({
        removedDirectories: 0,
        skippedActive: 0,
        skippedUnsafe: 0,
        failures: [],
      }),
      materializationMetrics: () => null,
      close: async () => {},
    };
  }
  const storage: ObjectStorage = s3ObjectStoreFromConfig(input.config);
  const processDirectory = join(
    input.materializedDirectory,
    `process-${process.pid}`,
  );
  const materializer = new CachedObjectMaterializer(storage, processDirectory, {
    ...(input.minFreeDiskBytes !== undefined
      ? { minFreeDiskBytes: input.minFreeDiskBytes }
      : {}),
  });
  const committerFor = (registry: ArtifactRegistry) =>
    new ObjectStoreCommitter(storage, registry);
  const localObjects = new LocalAcceptedObjects(
    input.artifactDirectory,
    input.registry,
  );
  let prepared = false;
  return {
    committerFor,
    committer: committerFor(input.registry),
    materializer,
    contentReader: new RoutingArtifactContentReader(
      new LocalArtifactContentReader(localObjects),
      new S3ArtifactContentReader(storage),
    ),
    remove: async (artifact) => {
      if (artifact.backend !== 's3') {
        await removeLocalArtifact(input.artifactDirectory, artifact);
        return;
      }
      try {
        await storage.remove(objectRefFor(artifact));
      } catch (error) {
        if (
          !(error instanceof ObjectStorageError && error.code === 'NOT_FOUND')
        )
          throw error;
      }
    },
    cleanupStale: async () => {
      const report = await cleanupStaleMaterializedCopies(
        input.materializedDirectory,
        {
          currentDirectory: processDirectory,
          ...(input.staleAfterMs !== undefined
            ? { staleAfterMs: input.staleAfterMs }
            : {}),
        },
      );
      if (!prepared) {
        await rm(processDirectory, { recursive: true, force: true });
        prepared = true;
      }
      return report;
    },
    materializationMetrics: () => materializer.metrics(),
    close: async () => {
      await materializer.clear();
      await rm(processDirectory, { recursive: true, force: true });
    },
  };
}
