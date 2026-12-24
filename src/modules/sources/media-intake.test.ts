import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  LocalAcceptedObjects,
  type AcceptedObject,
  type ArtifactRegistry,
} from './accepted-object.js';
import {
  MediaIntake,
  MediaIntakeError,
  type MediaDescriptor,
} from './media-intake.js';
import { stageObject } from './stage-object.js';
import type {
  ArtifactWithLink,
  CreateWorkArtifact,
  MediaOrigin,
  WorkArtifactRepository,
} from './work-artifacts.js';
import { DuplicateWorkArtifactError } from './work-artifacts.js';

class MemoryRegistry implements ArtifactRegistry {
  readonly values = new Map<string, AcceptedObject>();
  async get(id: string): Promise<AcceptedObject | undefined> {
    return this.values.get(id);
  }
  async findByContent(
    sha256: string,
    sizeBytes: number,
  ): Promise<AcceptedObject | undefined> {
    return [...this.values.values()].find(
      (value) => value.sha256 === sha256 && value.sizeBytes === sizeBytes,
    );
  }
  async insert(value: AcceptedObject): Promise<void> {
    if (this.values.has(value.id)) throw new Error('duplicate');
    this.values.set(value.id, value);
  }
}

class MemoryLinks implements WorkArtifactRepository {
  readonly values = new Map<string, ArtifactWithLink>();
  constructor(private readonly registry: MemoryRegistry) {}
  async findByOrigin(
    workId: string,
    origin: MediaOrigin,
    originRef: string,
  ): Promise<ArtifactWithLink | undefined> {
    return [...this.values.values()].find(
      (value) =>
        value.link.workId === workId &&
        value.link.origin === origin &&
        value.link.originRef === originRef,
    );
  }
  async create(input: CreateWorkArtifact): Promise<ArtifactWithLink> {
    if (input.originRef) {
      const duplicate = await this.findByOrigin(
        input.workId,
        input.origin,
        input.originRef,
      );
      if (duplicate) throw new DuplicateWorkArtifactError();
    }
    const artifact = this.registry.values.get(input.artifactId);
    if (!artifact) throw new Error('artifact missing');
    const value: ArtifactWithLink = {
      artifact,
      link: {
        id: input.id,
        workId: input.workId,
        artifactId: input.artifactId,
        role: input.role,
        origin: input.origin,
        originRef: input.originRef,
        filename: input.filename,
        actorId: input.actorId,
        metadata: input.metadata,
        createdAt: '2026-12-24T00:00:00Z',
      },
    };
    this.values.set(value.link.id, value);
    return value;
  }
  async list(workId: string, actorId: string): Promise<ArtifactWithLink[]> {
    return [...this.values.values()].filter(
      (value) => value.link.workId === workId && value.link.actorId === actorId,
    );
  }
  async get(
    workId: string,
    linkId: string,
    actorId: string,
  ): Promise<ArtifactWithLink | undefined> {
    const value = this.values.get(linkId);
    return value?.link.workId === workId && value.link.actorId === actorId
      ? value
      : undefined;
  }
}

const validator = {
  async validate(): Promise<MediaDescriptor> {
    return {
      kind: 'video',
      mediaType: 'video/mp4',
      metadata: { probeVersion: 1 },
    };
  },
};

describe('shared media intake', () => {
  it('accepts the same file from stream and path, reuses bytes, and keeps both origins', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-intake-'));
    try {
      const bytes = Buffer.from('same media bytes');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const filePath = join(root, 'source.bin');
      await writeFile(filePath, bytes);
      const registry = new MemoryRegistry();
      const links = new MemoryLinks(registry);
      const objects = new LocalAcceptedObjects(join(root, 'objects'), registry);
      let sequence = 0;
      const intake = new MediaIntake(validator, objects, links, () => {
        sequence += 1;
        return `link-${sequence}`;
      });

      const streamed = await stageObject(
        (async function* () {
          yield bytes.subarray(0, 5);
          yield bytes.subarray(5);
        })(),
        join(root, 'staging'),
      );
      const first = await intake.accept({
        workId: 'work-1',
        actorId: 'operator-1',
        role: 'video',
        origin: 'upload',
        originRef: 'upload-1',
        filename: 'upload.mp4',
        staged: streamed,
      });
      const fileStaged = await stageObject(
        (async function* () {
          yield await readFile(filePath);
        })(),
        join(root, 'staging'),
      );
      const second = await intake.accept({
        workId: 'work-1',
        actorId: 'operator-1',
        role: 'video',
        origin: 's3',
        originRef: 'bucket/key.mp4@v1',
        filename: 'key.mp4',
        staged: fileStaged,
      });
      assert.equal(first.artifact.id, second.artifact.id);
      assert.equal(first.artifact.sha256, sha256);
      assert.equal(first.artifact.mediaType, 'video/mp4');
      assert.equal(registry.values.size, 1);
      assert.equal(links.values.size, 2);
      assert.deepEqual(
        [...links.values.values()].map((value) => value.link.origin).sort(),
        ['s3', 'upload'],
      );

      const repeatStaged = await stageObject(
        (async function* () {
          yield bytes;
        })(),
        join(root, 'staging'),
      );
      const repeated = await intake.accept({
        workId: 'work-1',
        actorId: 'operator-1',
        role: 'video',
        origin: 'upload',
        originRef: 'upload-1',
        filename: 'upload.mp4',
        staged: repeatStaged,
      });
      assert.equal(repeated.reused, true);
      assert.equal(repeated.link.id, first.link.id);
      assert.equal(links.values.size, 2);

      const conflicting = await stageObject(
        (async function* () {
          yield Buffer.from('changed bytes');
        })(),
        join(root, 'staging'),
      );
      await assert.rejects(
        () =>
          intake.accept({
            workId: 'work-1',
            actorId: 'operator-1',
            role: 'video',
            origin: 'upload',
            originRef: 'upload-1',
            filename: 'upload.mp4',
            staged: conflicting,
          }),
        (error: unknown) =>
          error instanceof MediaIntakeError &&
          error.code === 'IDEMPOTENCY_CONFLICT',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
