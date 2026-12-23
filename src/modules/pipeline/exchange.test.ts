import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  ArtifactRegistry,
  AcceptedObject,
} from '../sources/accepted-object.js';
import { ExchangeError, WorkExchange } from './exchange.js';
import type { ManualResult, WorkView } from './work.js';
import type { WorkRepository } from './work.js';

const checksum = '0'.repeat(64);
const accepted: AcceptedObject = {
  id: 'artifact-1',
  sha256: checksum,
  sizeBytes: 1,
  storageKey: '/private/data',
};

class MemoryWorks {
  private readonly works = new Map<string, WorkView>();

  async create(id: string, title: string, ownerId: string): Promise<WorkView> {
    const view = { id, title, ownerId, revision: 1, results: [] };
    this.works.set(id, view);
    return view;
  }

  async get(id: string, actorId: string): Promise<WorkView | null> {
    const view = this.works.get(id);
    return view?.ownerId === actorId ? view : null;
  }

  async addManualResult(
    id: string,
    actorId: string,
    revision: number,
    result: ManualResult,
  ): Promise<number> {
    const view = await this.get(id, actorId);
    assert.ok(view);
    assert.equal(view.revision, revision);
    view.results.push(result);
    view.revision += 1;
    return view.revision;
  }

  async createWithResults(
    id: string,
    title: string,
    actorId: string,
    results: ManualResult[],
  ): Promise<WorkView> {
    const view = await this.create(id, title, actorId);
    for (const result of results)
      await this.addManualResult(id, actorId, view.revision, result);
    return view;
  }
}

function fixture() {
  const registry: ArtifactRegistry = {
    get: async (id) => (id === accepted.id ? accepted : undefined),
    insert: async () => {
      throw new Error('not used');
    },
  };
  const source = new MemoryWorks();
  const destination = new MemoryWorks();
  const result: ManualResult = {
    id: 'artifact-1',
    revision: 1,
    kind: 'artifact',
    schemaVersion: 1,
    actorId: 'operator-1',
    inputRefs: [],
    validationStatus: 'accepted',
    payload: {
      schemaVersion: 1,
      kind: 'artifact',
      id: 'artifact-1',
      mediaType: 'video/mp4',
      sizeBytes: 1,
      sha256: checksum,
    },
  };
  const scene: ManualResult = {
    id: 'highlight-1',
    revision: 1,
    kind: 'highlight',
    schemaVersion: 1,
    actorId: 'operator-1',
    validationStatus: 'accepted',
    inputRefs: [
      {
        kind: 'artifact',
        id: 'artifact-1',
        checksum: { algorithm: 'sha256', hex: checksum },
      },
    ],
    payload: {
      schemaVersion: 1,
      kind: 'highlight',
      workId: 'work-1',
      highlight: {
        id: 'highlight-1',
        revision: 1,
        sourceArtifactId: 'artifact-1',
        timeBase: 'source',
        unit: 'ms',
        sourceDurationMs: 180000,
        startMs: 120000,
        punchlineMs: 140000,
        endMs: 165000,
      },
      inputRefs: [
        {
          kind: 'artifact',
          id: 'artifact-1',
          checksum: { algorithm: 'sha256', hex: checksum },
        },
      ],
      origin: 'manual',
      actorId: 'operator-1',
      createdAt: '2026-12-22T12:00:00Z',
      validationStatus: 'accepted',
    },
  };
  return { registry, source, destination, result, scene };
}

test('exports and imports a versioned work without local storage keys', async () => {
  const { registry, source, destination, result, scene } = fixture();
  await source.create('work-1', 'Scene', 'operator-1');
  await source.addManualResult('work-1', 'operator-1', 1, result);
  await source.addManualResult('work-1', 'operator-1', 2, scene);
  const manifest = await new WorkExchange(
    source as unknown as WorkRepository,
    registry,
  ).export('work-1', 'operator-1');
  assert.equal(manifest.work.revision, 3);
  assert.equal(
    (manifest.results[1].payload.highlight as Record<string, unknown>).startMs,
    120000,
  );
  assert.equal(JSON.stringify(manifest).includes('/private/data'), false);
  const imported = await new WorkExchange(
    destination as unknown as WorkRepository,
    registry,
  ).import(manifest, 'operator-1');
  assert.equal(imported.revision, 3);
  assert.deepEqual(imported.results, [result, scene]);
});

test('rejects local paths and substituted objects before creating a work', async () => {
  const { registry, source, destination, result } = fixture();
  await source.create('work-1', 'Scene', 'operator-1');
  await source.addManualResult('work-1', 'operator-1', 1, result);
  const manifest = await new WorkExchange(
    source as unknown as WorkRepository,
    registry,
  ).export('work-1', 'operator-1');
  const exchange = new WorkExchange(
    destination as unknown as WorkRepository,
    registry,
  );
  await assert.rejects(
    exchange.import(
      { ...manifest, work: { ...manifest.work, title: '/tmp/scene.mp4' } },
      'operator-1',
    ),
    (error: unknown) =>
      error instanceof ExchangeError && error.code === 'LOCAL_PATH',
  );
  const altered = structuredClone(manifest);
  altered.results[0].artifactRefs[0].sha256 = 'f'.repeat(64);
  await assert.rejects(
    exchange.import(altered, 'operator-1'),
    (error: unknown) =>
      error instanceof ExchangeError && error.code === 'ARTIFACT_MISMATCH',
  );
  assert.equal(await destination.get('work-1', 'operator-1'), null);
});
