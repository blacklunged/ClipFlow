import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  LocalAcceptedObjects,
  type AcceptedObject,
  type ArtifactRegistry,
} from './accepted-object.js';
import {
  ChunkedUploadService,
  UploadError,
  safeFilename,
  type UploadChunkRecord,
  type UploadSessionRecord,
  type UploadSessionRepository,
} from './chunked-upload.js';
import { MediaIntake, type MediaDescriptor } from './media-intake.js';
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
    const linked: ArtifactWithLink = {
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
    this.values.set(input.id, linked);
    return linked;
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

class MemorySessions implements UploadSessionRepository {
  readonly values = new Map<string, UploadSessionRecord>();
  async create(session: UploadSessionRecord): Promise<void> {
    this.values.set(session.id, structuredClone(session));
  }
  async getForActor(
    id: string,
    actorId: string,
  ): Promise<UploadSessionRecord | undefined> {
    const value = this.values.get(id);
    return value?.actorId === actorId ? structuredClone(value) : undefined;
  }
  async addChunk(
    sessionId: string,
    chunk: UploadChunkRecord,
  ): Promise<{ chunk: UploadChunkRecord; duplicate: boolean }> {
    const session = this.values.get(sessionId);
    if (!session) throw new Error('session missing');
    const existing = session.chunks.find((item) => item.index === chunk.index);
    if (existing) return { chunk: existing, duplicate: true };
    session.chunks.push({ ...chunk });
    return { chunk, duplicate: false };
  }
  async markCompleted(
    sessionId: string,
    artifactId: string,
  ): Promise<UploadSessionRecord> {
    const session = this.values.get(sessionId);
    if (!session) throw new UploadError('NOT_FOUND');
    session.status = 'completed';
    session.artifactId = artifactId;
    return structuredClone(session);
  }
}

const validator = {
  async validate(): Promise<MediaDescriptor> {
    return { kind: 'video', mediaType: 'video/mp4', metadata: { ok: true } };
  },
};

async function withService(
  run: (context: {
    service: ChunkedUploadService;
    sessions: MemorySessions;
    root: string;
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-upload-'));
  try {
    const registry = new MemoryRegistry();
    const links = new MemoryLinks(registry);
    const sessions = new MemorySessions();
    const objects = new LocalAcceptedObjects(join(root, 'objects'), registry);
    const intake = new MediaIntake(validator, objects, links);
    const service = new ChunkedUploadService(
      sessions,
      { hasWork: async () => true },
      links,
      intake,
      join(root, 'staging'),
      join(root, 'uploads'),
      { maxUploadBytes: 10, chunkSizeBytes: 4 },
    );
    await run({ service, sessions, root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function* bytes(value: string): AsyncGenerator<Uint8Array> {
  yield Buffer.from(value);
}

describe('chunked upload', () => {
  it('resumes missing chunks after service restart and completes idempotently', async () => {
    await withService(async ({ service, sessions, root }) => {
      const created = await service.create({
        workId: 'work-1',
        actorId: 'operator-1',
        filename: 'C:\\fakepath\\source.mp4',
        role: 'video',
        sizeBytes: 10,
      });
      assert.equal(created.filename, 'source.mp4');
      assert.equal(created.totalChunks, 3);

      await service.putChunk(created.id, 'operator-1', 0, bytes('abcd'));
      await service.putChunk(created.id, 'operator-1', 2, bytes('ij'));
      await assert.rejects(
        () => service.complete(created.id, 'operator-1'),
        (error: unknown) =>
          error instanceof UploadError &&
          error.code === 'INCOMPLETE' &&
          JSON.stringify(error.details.missingChunks) === '[1]',
      );

      const registry = new MemoryRegistry();
      const links = new MemoryLinks(registry);
      const reopened = new ChunkedUploadService(
        sessions,
        { hasWork: async () => true },
        links,
        new MediaIntake(
          validator,
          new LocalAcceptedObjects(join(root, 'objects'), registry),
          links,
        ),
        join(root, 'staging'),
        join(root, 'uploads'),
        { maxUploadBytes: 10, chunkSizeBytes: 4 },
      );
      const resumed = await reopened.get(created.id, 'operator-1');
      assert.deepEqual(resumed.missingChunks, [1]);
      await reopened.putChunk(created.id, 'operator-1', 1, bytes('efgh'));
      const first = await reopened.complete(created.id, 'operator-1');
      assert.equal(first.session.status, 'completed');
      assert.equal(first.media.reused, false);
      assert.equal(first.media.link.originRef, `upload-session:${created.id}`);
      assert.equal(links.values.size, 1);

      const repeated = await reopened.complete(created.id, 'operator-1');
      assert.equal(repeated.media.reused, true);
      assert.equal(repeated.media.artifact.id, first.media.artifact.id);
      assert.equal(links.values.size, 1);
      await assert.rejects(() => readdir(join(root, 'uploads', created.id)), {
        code: 'ENOENT',
      });
    });
  });

  it('stops oversized sessions and chunks before acceptance', async () => {
    await withService(async ({ service }) => {
      await assert.rejects(
        () =>
          service.create({
            workId: 'work-1',
            actorId: 'operator-1',
            filename: 'too.mp4',
            role: 'video',
            sizeBytes: 11,
          }),
        (error: unknown) =>
          error instanceof UploadError && error.code === 'LIMIT_EXCEEDED',
      );
      const session = await service.create({
        workId: 'work-1',
        actorId: 'operator-1',
        filename: 'part.mp4',
        role: 'video',
        sizeBytes: 8,
      });
      await assert.rejects(
        () =>
          service.putChunk(session.id, 'operator-1', 0, bytes('abcdefgh'), {
            declaredSizeBytes: 8,
          }),
        (error: unknown) =>
          error instanceof UploadError && error.code === 'LIMIT_EXCEEDED',
      );
      await assert.rejects(
        () =>
          service.putChunk(session.id, 'operator-1', 0, bytes('abcdef'), {}),
        (error: unknown) =>
          error instanceof UploadError && error.code === 'CHUNK_SIZE_MISMATCH',
      );
    });
  });

  it('rejects changed bytes for an already accepted chunk without a checksum', async () => {
    await withService(async ({ service }) => {
      const session = await service.create({
        workId: 'work-1',
        actorId: 'operator-1',
        filename: 'part.mp4',
        role: 'video',
        sizeBytes: 4,
      });
      await service.putChunk(session.id, 'operator-1', 0, bytes('abcd'));
      const same = await service.putChunk(
        session.id,
        'operator-1',
        0,
        bytes('abcd'),
      );
      assert.equal(same.receivedBytes, 4);
      await assert.rejects(
        () => service.putChunk(session.id, 'operator-1', 0, bytes('wxyz')),
        (error: unknown) =>
          error instanceof UploadError && error.code === 'CONFLICT',
      );
      assert.equal(
        (await service.get(session.id, 'operator-1')).receivedBytes,
        4,
      );
    });
  });

  it('sanitizes filenames and rejects path traversal names', () => {
    assert.equal(safeFilename('folder/video.mp4'), 'video.mp4');
    assert.throws(() => safeFilename('..'), UploadError);
    assert.throws(() => safeFilename('bad\nname.mp4'), UploadError);
  });
});
