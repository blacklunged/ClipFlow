import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  HighlightIdConflictError,
  HighlightRevisionConflictError,
  type HighlightRepository,
  type HighlightRevisionInput,
  type HighlightScene,
  type HighlightSourceCatalog,
  type HighlightWorkAccess,
} from './repository.js';
import {
  HighlightRevisionConflict,
  HighlightService,
  HighlightServiceError,
} from './service.js';

class MemoryHighlights implements HighlightRepository {
  readonly scenes = new Map<string, HighlightScene[]>();

  async list(_workId: string, _actorId: string): Promise<HighlightScene[]> {
    return [...this.scenes.values()]
      .map((revisions) => revisions.at(-1) as HighlightScene)
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  async findLatest(
    _workId: string,
    highlightId: string,
  ): Promise<HighlightScene | undefined> {
    return this.scenes.get(highlightId)?.at(-1);
  }

  async create(input: HighlightRevisionInput): Promise<HighlightScene> {
    if (this.scenes.has(input.id)) throw new HighlightIdConflictError();
    const scene: HighlightScene = {
      ...input,
      revision: 1,
      draft: input.sourceArtifactId === null,
      createdAt: '2026-12-25T10:00:00Z',
    };
    this.scenes.set(input.id, [scene]);
    return scene;
  }

  async append(
    input: HighlightRevisionInput,
    expectedRevision: number,
  ): Promise<HighlightScene> {
    const revisions = this.scenes.get(input.id);
    if (!revisions) throw new Error('not found');
    const current = revisions.at(-1) as HighlightScene;
    if (current.revision !== expectedRevision)
      throw new HighlightRevisionConflictError(current.revision);
    const scene: HighlightScene = {
      ...input,
      revision: expectedRevision + 1,
      draft: input.sourceArtifactId === null,
      createdAt: '2026-12-25T10:00:00Z',
    };
    revisions.push(scene);
    return scene;
  }
}

const works: HighlightWorkAccess = { hasWork: async () => true };

function sourceCatalog(durationMs = 60_000): HighlightSourceCatalog {
  return {
    findVideo: async (_workId, artifactId) =>
      artifactId === 'video-1'
        ? {
            id: 'video-1',
            sha256: '0'.repeat(64),
            storageKey: '/private/video-1',
            durationMs,
            startTimeMs: 0,
          }
        : undefined,
  };
}

function service(
  repository = new MemoryHighlights(),
  catalog = sourceCatalog(),
) {
  let next = 0;
  return {
    repository,
    value: new HighlightService(repository, works, catalog, () => {
      next += 1;
      return `highlight-${next}`;
    }),
  };
}

describe('highlight service', () => {
  it('creates multiple scenes, updates revisions and rejects stale edits', async () => {
    const { value } = service();
    const first = await value.create('work-1', 'operator-1', {
      sourceArtifactId: 'video-1',
      startMs: 10_000,
      punchlineMs: 20_000,
      endMs: 30_000,
      leadMs: 500,
    });
    const second = await value.create('work-1', 'operator-1', {
      sourceArtifactId: 'video-1',
      startMs: 30_000,
      punchlineMs: null,
      endMs: 50_000,
    });
    assert.equal(first.revision, 1);
    assert.equal(first.leadMs, 500);
    assert.equal(second.id, 'highlight-2');
    const updated = await value.update(
      'work-1',
      first.id,
      'operator-1',
      first.revision,
      { endMs: 35_000 },
    );
    assert.equal(updated.revision, 2);
    assert.equal(updated.endMs, 35_000);
    await assert.rejects(
      value.update('work-1', first.id, 'operator-1', 1, { endMs: 40_000 }),
      (error: unknown) =>
        error instanceof HighlightRevisionConflict &&
        error.currentRevision === 2,
    );
  });

  it('stops binding a draft when its bounds exceed the short recording', async () => {
    const { value } = service(new MemoryHighlights(), sourceCatalog(5_000));
    const draft = await value.create('work-1', 'operator-1', {
      sourceDurationMs: 180_000,
      startMs: 120_000,
      punchlineMs: 140_000,
      endMs: 165_000,
    });
    assert.equal(draft.draft, true);
    await assert.rejects(
      value.update('work-1', draft.id, 'operator-1', 1, {
        sourceArtifactId: 'video-1',
      }),
      (error: unknown) =>
        error instanceof HighlightServiceError &&
        error.code === 'HIGHLIGHT_EXCEEDS_SOURCE_DURATION',
    );
  });

  it('clears a punchline when moving the start boundary past it', async () => {
    const { value } = service();
    const scene = await value.create('work-1', 'operator-1', {
      sourceArtifactId: 'video-1',
      startMs: 10_000,
      punchlineMs: 20_000,
      endMs: 30_000,
    });
    const updated = await value.update(
      'work-1',
      scene.id,
      'operator-1',
      scene.revision,
      { startMs: 20_000 },
    );
    assert.equal(updated.startMs, 20_000);
    assert.equal(updated.punchlineMs, null);
  });

  it('exports and reimports draft JSON without a render', async () => {
    const { value } = service();
    await value.create('work-1', 'operator-1', {
      sourceDurationMs: 180_000,
      startMs: 120_000,
      punchlineMs: 140_000,
      endMs: 165_000,
    });
    const manifest = await value.exportCollection('work-1', 'operator-1');
    assert.equal(manifest.kind, 'highlights');
    assert.equal(manifest.mediaRef, 'main');
    const imported = await value.importCollection(
      'work-1',
      'operator-1',
      manifest,
    );
    assert.equal(imported.length, 1);
    assert.equal(imported[0]?.draft, true);
    assert.equal(imported[0]?.origin, 'import');
  });

  it('saves an imported scene as a copy when its ID already exists', async () => {
    const { value } = service();
    await value.create('work-1', 'operator-1', {
      sourceDurationMs: 60_000,
      startMs: 0,
      endMs: 10_000,
      punchlineMs: null,
    });
    const imported = await value.importCollection('work-1', 'operator-1', {
      schemaVersion: 1,
      kind: 'highlights',
      timeBase: 'source',
      mediaRef: 'main',
      durationMs: 60_000,
      selections: [{ id: 'highlight-1', startMs: 10_000, endMs: 20_000 }],
    });
    assert.equal(imported[0]?.id, 'highlight-2');
  });
});
