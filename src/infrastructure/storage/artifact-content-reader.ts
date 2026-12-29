import type {
  ByteRange,
  ObjectStorage,
} from '../../contracts/object-storage.js';
import type {
  AcceptedObject,
  LocalAcceptedObjects,
} from '../../modules/sources/accepted-object.js';
import { objectRefFor } from '../../modules/sources/object-materializer.js';

export interface ArtifactContentReader {
  openRange(
    artifact: AcceptedObject,
    range: ByteRange,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<Uint8Array>>;
  open(
    artifact: AcceptedObject,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<Uint8Array>>;
}

export class LocalArtifactContentReader implements ArtifactContentReader {
  constructor(
    private readonly objects: Pick<LocalAcceptedObjects, 'grant' | 'open'>,
  ) {}

  async open(artifact: AcceptedObject): Promise<AsyncIterable<Uint8Array>> {
    const grant = await this.objects.grant(artifact.id, 60_000);
    return this.objects.open(grant);
  }

  async openRange(
    artifact: AcceptedObject,
    range: ByteRange,
  ): Promise<AsyncIterable<Uint8Array>> {
    const grant = await this.objects.grant(artifact.id, 60_000);
    return this.objects.open(grant, range);
  }
}

async function* emptyBytes(): AsyncGenerator<Uint8Array> {
  // A zero-byte artifact has no valid HTTP range representation.
}

export class S3ArtifactContentReader implements ArtifactContentReader {
  constructor(private readonly storage: ObjectStorage) {}

  async open(
    artifact: AcceptedObject,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<Uint8Array>> {
    if (artifact.sizeBytes === 0) return emptyBytes();
    return this.openRange(
      artifact,
      { startBytes: 0, endBytes: artifact.sizeBytes - 1 },
      signal,
    );
  }

  async openRange(
    artifact: AcceptedObject,
    range: ByteRange,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<Uint8Array>> {
    return this.storage.openRange(objectRefFor(artifact), range, signal);
  }
}

export class RoutingArtifactContentReader implements ArtifactContentReader {
  constructor(
    private readonly local: ArtifactContentReader,
    private readonly remote: ArtifactContentReader,
  ) {}

  async openRange(
    artifact: AcceptedObject,
    range: ByteRange,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<Uint8Array>> {
    const reader = artifact.backend === 's3' ? this.remote : this.local;
    return reader.openRange(artifact, range, signal);
  }

  async open(
    artifact: AcceptedObject,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<Uint8Array>> {
    return (artifact.backend ?? 'local') === 's3'
      ? this.remote.open(artifact, signal)
      : this.local.open(artifact, signal);
  }
}
