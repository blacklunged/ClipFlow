import type { ObjectMaterializer } from './object-materializer.js';
import type {
  ArtifactWithLink,
  CreateWorkArtifact,
  MediaOrigin,
  WorkArtifactRepository,
} from './work-artifacts.js';

export class MaterializedWorkArtifactRepository
  implements WorkArtifactRepository
{
  constructor(
    private readonly inner: WorkArtifactRepository & {
      findByArtifact?(
        artifactId: string,
        actorId: string,
      ): Promise<ArtifactWithLink | undefined>;
    },
    private readonly materializer: ObjectMaterializer,
  ) {}

  private async localize(
    value: ArtifactWithLink,
    signal?: AbortSignal,
  ): Promise<ArtifactWithLink> {
    const path = await this.materializer.materialize(value.artifact, signal);
    return {
      ...value,
      artifact: { ...value.artifact, storageKey: path },
    };
  }

  async findByOrigin(
    workId: string,
    origin: MediaOrigin,
    originRef: string,
  ): Promise<ArtifactWithLink | undefined> {
    const value = await this.inner.findByOrigin(workId, origin, originRef);
    return value ? this.localize(value) : undefined;
  }

  async create(input: CreateWorkArtifact): Promise<ArtifactWithLink> {
    return this.localize(await this.inner.create(input));
  }

  async list(workId: string, actorId: string): Promise<ArtifactWithLink[]> {
    const values = await this.inner.list(workId, actorId);
    return Promise.all(values.map((value) => this.localize(value)));
  }

  async get(
    workId: string,
    linkId: string,
    actorId: string,
  ): Promise<ArtifactWithLink | undefined> {
    const value = await this.inner.get(workId, linkId, actorId);
    return value ? this.localize(value) : undefined;
  }

  async findByArtifact(
    artifactId: string,
    actorId: string,
  ): Promise<ArtifactWithLink | undefined> {
    if (!this.inner.findByArtifact)
      throw new Error('FIND_BY_ARTIFACT_UNSUPPORTED');
    return this.inner.findByArtifact(artifactId, actorId);
  }
}
