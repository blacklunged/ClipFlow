import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  LocalAcceptedObjects,
  type AcceptedObject,
  type ArtifactRegistry,
} from './accepted-object.js';
import { MediaIntake, type MediaDescriptor } from './media-intake.js';
import {
  S3ImportError,
  S3MediaImporter,
  S3SourceError,
  normalizeEtag,
  type S3ObjectInfo,
  type S3ObjectRead,
  type S3ObjectSource,
} from './s3-import.js';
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
      const existing = await this.findByOrigin(
        input.workId,
        input.origin,
        input.originRef,
      );
      if (existing) throw new DuplicateWorkArtifactError();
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
    this.values.set(input.id, value);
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

async function withImporter(
  source: S3ObjectSource,
  run: (context: {
    importer: S3MediaImporter;
    links: MemoryLinks;
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-s3-'));
  try {
    const registry = new MemoryRegistry();
    const links = new MemoryLinks(registry);
    const intake = new MediaIntake(
      validator,
      new LocalAcceptedObjects(join(root, 'objects'), registry),
      links,
    );
    const importer = new S3MediaImporter(
      source,
      { hasWork: async () => true },
      links,
      intake,
      join(root, 'staging'),
      1024,
    );
    await run({ importer, links });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function objectSource(bytes: Buffer): S3ObjectSource & { opens: number } {
  const info: S3ObjectInfo = {
    bucket: 'media',
    key: 'sources/interview.mp4',
    versionId: 'v1',
    etag: '"etag-1"',
    sizeBytes: bytes.length,
    lastModified: '2026-12-24T00:00:00Z',
  };
  return {
    opens: 0,
    async head() {
      return info;
    },
    async open(): Promise<S3ObjectRead> {
      this.opens += 1;
      return {
        ...info,
        body: (async function* () {
          yield bytes;
        })(),
      };
    },
  };
}

describe('S3 media import', () => {
  it('imports an existing version and reuses a repeated import', async () => {
    const bytes = Buffer.from('s3 object bytes');
    const source = objectSource(bytes);
    await withImporter(source, async ({ importer, links }) => {
      const first = await importer.import({
        workId: 'work-1',
        actorId: 'operator-1',
        bucket: 'media',
        key: 'sources/interview.mp4',
        versionId: 'v1',
        expectedEtag: 'etag-1',
        role: 'video',
      });
      assert.equal(first.artifact.sizeBytes, bytes.length);
      assert.equal(first.link.origin, 's3');
      assert.equal(first.link.filename, 'interview.mp4');
      assert.equal(first.source.versionId, 'v1');
      assert.deepEqual(first.metadata.s3, {
        bucket: 'media',
        key: 'sources/interview.mp4',
        versionId: 'v1',
        etag: '"etag-1"',
        lastModified: '2026-12-24T00:00:00Z',
      });

      const repeated = await importer.import({
        workId: 'work-1',
        actorId: 'operator-1',
        bucket: 'media',
        key: 'sources/interview.mp4',
        versionId: 'v1',
        role: 'video',
      });
      assert.equal(repeated.reused, true);
      assert.equal(repeated.artifact.id, first.artifact.id);
      assert.equal(source.opens, 1);
      assert.equal(links.values.size, 1);
    });
  });

  it('detects a substituted version or ETag before downloading', async () => {
    const bytes = Buffer.from('v2 bytes');
    const source: S3ObjectSource & { opens: number } = {
      opens: 0,
      head: async () => ({
        bucket: 'media',
        key: 'sources/interview.mp4',
        versionId: 'v2',
        etag: 'etag-2',
        sizeBytes: bytes.length,
        lastModified: null,
      }),
      open: async () => {
        source.opens += 1;
        throw new Error('unexpected open');
      },
    };
    await withImporter(source, async ({ importer }) => {
      await assert.rejects(
        () =>
          importer.import({
            workId: 'work-1',
            actorId: 'operator-1',
            bucket: 'media',
            key: 'sources/interview.mp4',
            versionId: 'v1',
            role: 'video',
          }),
        (error: unknown) =>
          error instanceof S3ImportError && error.code === 'VERSION_MISMATCH',
      );
      await assert.rejects(
        () =>
          importer.import({
            workId: 'work-1',
            actorId: 'operator-1',
            bucket: 'media',
            key: 'sources/interview.mp4',
            expectedEtag: 'different',
            role: 'video',
          }),
        (error: unknown) =>
          error instanceof S3ImportError && error.code === 'VERSION_MISMATCH',
      );
      assert.equal(source.opens, 0);
    });
  });

  it('propagates unavailable keys and catches a changed object during open', async () => {
    const missing: S3ObjectSource = {
      head: async () => {
        throw new S3SourceError('NOT_FOUND');
      },
      open: async () => {
        throw new S3SourceError('NOT_FOUND');
      },
    };
    await withImporter(missing, async ({ importer }) => {
      await assert.rejects(
        () =>
          importer.import({
            workId: 'work-1',
            actorId: 'operator-1',
            bucket: 'media',
            key: 'missing.mp4',
            role: 'video',
          }),
        (error: unknown) =>
          error instanceof S3SourceError && error.code === 'NOT_FOUND',
      );
    });

    const bytes = Buffer.from('changed');
    const race: S3ObjectSource = {
      head: async () => ({
        bucket: 'media',
        key: 'race.mp4',
        versionId: 'v1',
        etag: 'etag-1',
        sizeBytes: bytes.length,
        lastModified: null,
      }),
      open: async () => ({
        bucket: 'media',
        key: 'race.mp4',
        versionId: 'v2',
        etag: 'etag-2',
        sizeBytes: bytes.length,
        lastModified: null,
        body: (async function* () {
          yield bytes;
        })(),
      }),
    };
    await withImporter(race, async ({ importer }) => {
      await assert.rejects(
        () =>
          importer.import({
            workId: 'work-1',
            actorId: 'operator-1',
            bucket: 'media',
            key: 'race.mp4',
            role: 'video',
          }),
        (error: unknown) =>
          error instanceof S3ImportError && error.code === 'VERSION_MISMATCH',
      );
    });
  });

  it('normalizes quoted ETags and rejects oversized objects', async () => {
    assert.equal(normalizeEtag('W/"abc"'), 'abc');
    const source = objectSource(Buffer.alloc(2048));
    await withImporter(source, async ({ importer }) => {
      await assert.rejects(
        () =>
          importer.import({
            workId: 'work-1',
            actorId: 'operator-1',
            bucket: 'media',
            key: 'large.mp4',
            role: 'video',
          }),
        (error: unknown) =>
          error instanceof S3ImportError && error.code === 'LIMIT_EXCEEDED',
      );
    });
  });
});
