import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  LocalAcceptedObjects,
  type AcceptedObject,
  type ArtifactRegistry,
} from './accepted-object.js';
import {
  CLIPYYY_REVISION,
  ClipEngineError,
  ClipProductionError,
  ClipProductionService,
  FALLBACK_CLIP_MODEL,
  PRIMARY_CLIP_MODEL,
  type ClipEngine,
  type ClipEngineRequest,
  type ClipEngineResult,
} from './clip-production.js';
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
  async validate(_path: string, role: string): Promise<MediaDescriptor> {
    return {
      kind: role === 'clip' ? 'clip' : role,
      mediaType: 'video/mp4',
      metadata: { probeVersion: 1 },
    };
  },
};

async function sourceArtifact(
  registry: MemoryRegistry,
  links: MemoryLinks,
  root: string,
  id = 'source-artifact',
  filename = 'source.mp4',
): Promise<string> {
  const bytes = Buffer.from('source bytes');
  const path = join(root, filename);
  await writeFile(path, bytes);
  await registry.insert({
    id,
    storageKey: path,
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    kind: 'video',
    mediaType: 'video/mp4',
  });
  await links.create({
    id: 'source-link',
    workId: 'work-1',
    artifactId: id,
    role: 'video',
    origin: 'upload',
    originRef: `origin-${id}`,
    filename,
    actorId: 'operator-1',
    metadata: {},
  });
  return id;
}

function fakeEngine(
  run: (request: ClipEngineRequest) => Promise<ClipEngineResult>,
): ClipEngine & { requests: ClipEngineRequest[] } {
  const requests: ClipEngineRequest[] = [];
  return {
    requests,
    async produce(request) {
      requests.push(request);
      return run(request);
    },
  };
}

async function writeClip(
  request: ClipEngineRequest,
  content: string,
  model = request.model,
): Promise<ClipEngineResult> {
  const output = join(request.jobDirectory, 'output');
  await mkdir(output, { recursive: true });
  const file = join(output, 'clip-01.mp4');
  await writeFile(file, content);
  return {
    engine: { name: 'clipyyy', version: '0.1.0', revision: CLIPYYY_REVISION },
    runId: `run-${content}`,
    requestedModel: request.model,
    model,
    provider: 'unknown',
    cost: { status: 'unknown' },
    clips: [
      {
        filePath: file,
        title: 'Сцена',
        postTitle: 'Заголовок',
        caption: 'Описание',
        hashtags: ['#сцена'],
        startMs: 1000,
        endMs: 6000,
        durationMs: 5000,
      },
    ],
  };
}

async function withProduction(
  engine: ClipEngine,
  run: (context: {
    service: ClipProductionService;
    links: MemoryLinks;
    registry: MemoryRegistry;
    sourceArtifactId: string;
    root: string;
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-clip-'));
  try {
    const registry = new MemoryRegistry();
    const links = new MemoryLinks(registry);
    const sourceArtifactId = await sourceArtifact(registry, links, root);
    const intake = new MediaIntake(
      validator,
      new LocalAcceptedObjects(join(root, 'objects'), registry),
      links,
    );
    const service = new ClipProductionService(
      engine,
      { hasWork: async () => true },
      links,
      intake,
      join(root, 'staging'),
      join(root, 'jobs'),
      join(root, 'models'),
    );
    await run({ service, links, registry, sourceArtifactId, root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe('clip production service', () => {
  it('stores engine output as a clip artifact with boundaries and cost status', async () => {
    const engine = fakeEngine((request) => writeClip(request, 'first clip'));
    await withProduction(
      engine,
      async ({ service, links, sourceArtifactId, root }) => {
        const result = await service.produce({
          workId: 'work-1',
          actorId: 'operator-1',
          sourceArtifactId,
        });
        assert.equal(result.link.role, 'clip');
        assert.equal(result.link.origin, 'clipyyy');
        assert.equal(result.artifact.kind, 'clip');
        assert.equal(engine.requests[0]?.model, PRIMARY_CLIP_MODEL);
        assert.equal(result.engine.revision, CLIPYYY_REVISION);
        assert.equal(result.provider, 'unknown');
        assert.deepEqual(result.cost, { status: 'unknown' });
        assert.equal(result.link.metadata.title, 'Сцена');
        assert.deepEqual(result.link.metadata.boundaries, {
          startMs: 1000,
          endMs: 6000,
          durationMs: 5000,
        });
        assert.equal(links.values.size, 2);
        const jobs = await readdir(join(root, 'jobs')).catch(() => []);
        assert.deepEqual(jobs, []);
      },
    );
  });

  it('reuses an idempotent key and never overwrites accepted output on retry', async () => {
    let sequence = 0;
    const engine = fakeEngine(async (request) => {
      sequence += 1;
      return writeClip(request, `clip-${sequence}`);
    });
    await withProduction(
      engine,
      async ({ service, links, registry, root, sourceArtifactId }) => {
        const first = await service.produce({
          workId: 'work-1',
          actorId: 'operator-1',
          sourceArtifactId,
          idempotencyKey: 'request-1',
        });
        const repeated = await service.produce({
          workId: 'work-1',
          actorId: 'operator-1',
          sourceArtifactId,
          idempotencyKey: 'request-1',
        });
        assert.equal(repeated.reused, true);
        assert.equal(repeated.artifact.id, first.artifact.id);
        assert.equal(engine.requests.length, 1);

        const second = await service.produce({
          workId: 'work-1',
          actorId: 'operator-1',
          sourceArtifactId,
        });
        assert.notEqual(second.artifact.id, first.artifact.id);
        assert.equal(links.values.size, 3);

        const otherSource = await sourceArtifact(
          registry,
          links,
          root,
          'source-artifact-2',
          'source-2.mp4',
        );
        await assert.rejects(
          () =>
            service.produce({
              workId: 'work-1',
              actorId: 'operator-1',
              sourceArtifactId: otherSource,
              idempotencyKey: 'request-1',
            }),
          (error: unknown) =>
            error instanceof ClipProductionError &&
            error.code === 'IDEMPOTENCY_CONFLICT',
        );
      },
    );
  });

  it('rejects non-video sources before invoking the engine', async () => {
    const engine = fakeEngine((request) => writeClip(request, 'unexpected'));
    await withProduction(engine, async ({ registry, links, root }) => {
      const audio = Buffer.from('audio bytes');
      const path = join(root, 'voice.wav');
      await writeFile(path, audio);
      await registry.insert({
        id: 'audio-artifact',
        storageKey: path,
        sizeBytes: audio.length,
        sha256: createHash('sha256').update(audio).digest('hex'),
        kind: 'audio',
        mediaType: 'audio/wav',
      });
      await links.create({
        id: 'audio-link',
        workId: 'work-1',
        artifactId: 'audio-artifact',
        role: 'audio',
        origin: 'upload',
        originRef: 'audio-1',
        filename: 'voice.wav',
        actorId: 'operator-1',
        metadata: {},
      });
      await assert.rejects(
        () =>
          new ClipProductionService(
            engine,
            { hasWork: async () => true },
            links,
            {} as never,
            root,
            root,
            root,
          ).produce({
            workId: 'work-1',
            actorId: 'operator-1',
            sourceArtifactId: 'audio-artifact',
          }),
        (error: unknown) =>
          error instanceof ClipProductionError &&
          error.code === 'INVALID_SOURCE',
      );
      assert.equal(engine.requests.length, 0);
    });
  });

  it('rejects forbidden models and uses only an explicitly allowed fallback', async () => {
    let calls = 0;
    const engine = fakeEngine(async (request) => {
      calls += 1;
      if (request.model === PRIMARY_CLIP_MODEL)
        throw new ClipEngineError('FAILED', 'model unavailable');
      return writeClip(request, 'fallback clip');
    });
    await withProduction(engine, async ({ service, sourceArtifactId }) => {
      await assert.rejects(
        () =>
          service.produce({
            workId: 'work-1',
            actorId: 'operator-1',
            sourceArtifactId,
            model: 'google/gemini-3.8-flash',
          }),
        (error: unknown) =>
          error instanceof ClipProductionError &&
          error.code === 'FORBIDDEN_MODEL',
      );
      const result = await service.produce({
        workId: 'work-1',
        actorId: 'operator-1',
        sourceArtifactId,
        fallbackModel: FALLBACK_CLIP_MODEL,
      });
      assert.equal(calls, 2);
      assert.equal(result.requestedModel, PRIMARY_CLIP_MODEL);
      assert.equal(result.model, FALLBACK_CLIP_MODEL);
      assert.deepEqual(
        engine.requests.map((request) => request.model),
        [PRIMARY_CLIP_MODEL, FALLBACK_CLIP_MODEL],
      );
    });
  });
});
