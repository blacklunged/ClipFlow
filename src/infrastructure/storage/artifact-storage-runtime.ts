import { join } from 'node:path';
import type { ArtifactStorageConfig } from '../../config.js';
import type { ObjectStorage } from '../../contracts/object-storage.js';
import {
  type AcceptedObject,
  type ArtifactRegistry,
  LocalAcceptedObjects,
} from '../../modules/sources/accepted-object.js';
import type { AcceptedObjectCommitter } from '../../modules/sources/media-intake.js';
import type { ObjectMaterializer } from '../../modules/sources/object-materializer.js';
import { CachedObjectMaterializer } from '../../modules/sources/object-materializer.js';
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

export function createArtifactStorageRuntime(input: {
  config: ArtifactStorageConfig;
  registry: ArtifactRegistry;
  artifactDirectory: string;
  materializedDirectory: string;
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
      close: async () => {},
    };
  }
  const storage: ObjectStorage = s3ObjectStoreFromConfig(input.config);
  const materializer = new CachedObjectMaterializer(
    storage,
    join(input.materializedDirectory, `process-${process.pid}`),
  );
  const committerFor = (registry: ArtifactRegistry) =>
    new ObjectStoreCommitter(storage, registry);
  const localObjects = new LocalAcceptedObjects(
    input.artifactDirectory,
    input.registry,
  );
  return {
    committerFor,
    committer: committerFor(input.registry),
    materializer,
    contentReader: new RoutingArtifactContentReader(
      new LocalArtifactContentReader(localObjects),
      new S3ArtifactContentReader(storage),
    ),
    close: () => materializer.clear(),
  };
}
