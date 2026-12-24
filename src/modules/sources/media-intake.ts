import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import type { AcceptedObject } from './accepted-object.js';
import type { StagedObject } from './stage-object.js';
import {
  DuplicateWorkArtifactError,
  type ArtifactWithLink,
  type MediaOrigin,
  type MediaRole,
  type WorkArtifactRepository,
} from './work-artifacts.js';

export interface MediaDescriptor {
  kind: string;
  mediaType: string;
  metadata: Record<string, unknown>;
}

export interface MediaValidator {
  validate(
    filePath: string,
    role: MediaRole,
    signal?: AbortSignal,
  ): Promise<MediaDescriptor>;
}

export interface AcceptedObjectCommitter {
  commit(
    staged: StagedObject,
    descriptor: { kind: string; mediaType: string },
  ): Promise<AcceptedObject>;
}

export class MediaIntakeError extends Error {
  constructor(readonly code: 'IDEMPOTENCY_CONFLICT' | 'INVALID_ORIGIN_REF') {
    super(code);
  }
}

export interface AcceptMediaInput {
  workId: string;
  actorId: string;
  role: MediaRole;
  origin: MediaOrigin;
  originRef?: string;
  filename: string;
  staged: StagedObject;
  metadata?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface AcceptedMedia extends ArtifactWithLink {
  readonly reused: boolean;
  readonly metadata: Record<string, unknown>;
}

/** Accepts bytes from any source through one validation and provenance path. */
export class MediaIntake {
  constructor(
    private readonly validator: MediaValidator,
    private readonly objects: AcceptedObjectCommitter,
    private readonly links: WorkArtifactRepository,
    private readonly newLinkId: () => string = () => `link-${randomUUID()}`,
  ) {}

  async accept(input: AcceptMediaInput): Promise<AcceptedMedia> {
    const originRef = input.originRef?.trim() || null;
    if (input.originRef !== undefined && originRef === null)
      throw new MediaIntakeError('INVALID_ORIGIN_REF');
    if (originRef) {
      const prior = await this.links.findByOrigin(
        input.workId,
        input.origin,
        originRef,
      );
      if (prior) {
        this.assertSame(prior.artifact, input.staged);
        return { ...prior, reused: true, metadata: prior.link.metadata };
      }
    }

    let descriptor: MediaDescriptor;
    try {
      descriptor = await this.validator.validate(
        input.staged.tempPath,
        input.role,
        input.signal,
      );
    } catch (error) {
      await unlink(input.staged.tempPath).catch(() => undefined);
      throw error;
    }

    const artifact = await this.objects.commit(input.staged, {
      kind: descriptor.kind,
      mediaType: descriptor.mediaType,
    });
    const metadata = {
      ...descriptor.metadata,
      ...input.metadata,
      role: input.role,
      origin: input.origin,
      filename: input.filename,
    };
    try {
      const linked = await this.links.create({
        id: this.newLinkId(),
        workId: input.workId,
        artifactId: artifact.id,
        role: input.role,
        origin: input.origin,
        originRef,
        filename: input.filename,
        actorId: input.actorId,
        metadata,
      });
      return { ...linked, reused: false, metadata };
    } catch (error) {
      if (!(error instanceof DuplicateWorkArtifactError) || !originRef)
        throw error;
      const prior = await this.links.findByOrigin(
        input.workId,
        input.origin,
        originRef,
      );
      if (!prior) throw error;
      this.assertSame(prior.artifact, input.staged);
      return { ...prior, reused: true, metadata: prior.link.metadata };
    }
  }

  private assertSame(artifact: AcceptedObject, staged: StagedObject): void {
    if (
      artifact.sha256 !== staged.sha256 ||
      artifact.sizeBytes !== staged.sizeBytes
    )
      throw new MediaIntakeError('IDEMPOTENCY_CONFLICT');
  }
}
