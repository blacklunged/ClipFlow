import { randomUUID } from 'node:crypto';
import {
  type HighlightCollectionError,
  type PortableHighlightCollection,
  parseHighlightCollection,
} from './portable.js';
import {
  HighlightIdConflictError,
  HighlightNotFoundError,
  type HighlightRepository,
  HighlightRevisionConflictError,
  type HighlightScene,
  type HighlightSourceCatalog,
  type HighlightWorkAccess,
} from './repository.js';
import {
  applyHighlightBoundaryChange,
  HighlightTimingError,
  validateHighlightBounds,
} from './timing.js';

export type HighlightServiceErrorCode =
  | 'WORK_NOT_FOUND'
  | 'HIGHLIGHT_NOT_FOUND'
  | 'NO_HIGHLIGHTS'
  | 'SOURCE_NOT_FOUND'
  | 'SOURCE_DURATION_UNAVAILABLE'
  | 'HIGHLIGHT_EXCEEDS_SOURCE_DURATION'
  | 'HIGHLIGHT_REVISION_CONFLICT'
  | 'INVALID_HIGHLIGHT'
  | 'INVALID_HIGHLIGHT_COLLECTION';

export class HighlightServiceError extends Error {
  constructor(
    readonly code: HighlightServiceErrorCode,
    readonly field?: string,
  ) {
    super(code);
  }
}

export class HighlightRevisionConflict extends HighlightServiceError {
  constructor(
    readonly currentRevision: number,
    readonly current: HighlightScene,
  ) {
    super('HIGHLIGHT_REVISION_CONFLICT', 'expectedRevision');
    this.name = 'HighlightRevisionConflict';
  }
}

export interface CreateHighlightInput {
  sourceArtifactId?: string | null;
  sourceDurationMs?: number;
  startMs: number;
  punchlineMs?: number | null;
  endMs: number;
  leadMs?: number;
}

export interface UpdateHighlightInput {
  sourceArtifactId?: string | null;
  sourceDurationMs?: number;
  startMs?: number;
  punchlineMs?: number | null;
  endMs?: number;
  leadMs?: number;
}

export interface ImportHighlightOptions {
  sourceArtifactId?: string | null;
}

type PreparedHighlight = Readonly<{
  sourceArtifactId: string | null;
  sourceDurationMs: number;
  startMs: number;
  punchlineMs: number | null;
  endMs: number;
  leadMs: number;
}>;

function safePositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

export class HighlightService {
  constructor(
    private readonly repository: HighlightRepository,
    private readonly works: HighlightWorkAccess,
    private readonly sources: HighlightSourceCatalog,
    private readonly newId: () => string = () => `highlight-${randomUUID()}`,
  ) {}

  async list(workId: string, actorId: string): Promise<HighlightScene[]> {
    await this.requireWork(workId, actorId);
    return this.repository.list(workId, actorId);
  }

  async create(
    workId: string,
    actorId: string,
    input: CreateHighlightInput,
  ): Promise<HighlightScene> {
    await this.requireWork(workId, actorId);
    const prepared = await this.prepare(
      workId,
      actorId,
      input.sourceArtifactId ?? null,
      input.sourceDurationMs,
      input.startMs,
      input.punchlineMs ?? null,
      input.endMs,
      input.leadMs ?? 0,
    );
    return this.repository.create({
      id: this.newId(),
      workId,
      ...prepared,
      timeBase: 'source',
      unit: 'ms',
      origin: 'manual',
      actorId,
    });
  }

  async update(
    workId: string,
    highlightId: string,
    actorId: string,
    expectedRevision: number,
    input: UpdateHighlightInput,
  ): Promise<HighlightScene> {
    await this.requireWork(workId, actorId);
    if (!safePositiveInteger(expectedRevision))
      throw new HighlightServiceError('INVALID_HIGHLIGHT', 'expectedRevision');
    const current = await this.repository.findLatest(
      workId,
      highlightId,
      actorId,
    );
    if (!current)
      throw new HighlightServiceError('HIGHLIGHT_NOT_FOUND', 'highlightId');
    if (current.revision !== expectedRevision)
      throw new HighlightRevisionConflict(current.revision, current);
    const changed = applyHighlightBoundaryChange(
      {
        sourceDurationMs: current.sourceDurationMs,
        startMs: current.startMs,
        punchlineMs: current.punchlineMs,
        endMs: current.endMs,
        leadMs: current.leadMs,
      },
      {
        startMs: input.startMs,
        punchlineMs: input.punchlineMs,
        endMs: input.endMs,
        leadMs: input.leadMs,
      },
    );
    const prepared = await this.prepare(
      workId,
      actorId,
      input.sourceArtifactId === undefined
        ? current.sourceArtifactId
        : input.sourceArtifactId,
      input.sourceDurationMs ?? current.sourceDurationMs,
      changed.bounds.startMs,
      changed.bounds.punchlineMs,
      changed.bounds.endMs,
      changed.bounds.leadMs,
    );
    try {
      return await this.repository.append(
        {
          id: current.id,
          workId,
          ...prepared,
          timeBase: 'source',
          unit: 'ms',
          origin: 'manual',
          actorId,
        },
        expectedRevision,
      );
    } catch (error) {
      if (error instanceof HighlightNotFoundError)
        throw new HighlightServiceError('HIGHLIGHT_NOT_FOUND', 'highlightId');
      if (error instanceof HighlightRevisionConflictError) {
        const latest = await this.repository.findLatest(
          workId,
          highlightId,
          actorId,
        );
        if (latest)
          throw new HighlightRevisionConflict(latest.revision, latest);
      }
      throw error;
    }
  }

  async exportCollection(
    workId: string,
    actorId: string,
  ): Promise<PortableHighlightCollection> {
    const scenes = await this.list(workId, actorId);
    if (scenes.length === 0)
      throw new HighlightServiceError('NO_HIGHLIGHTS', 'selections');
    const first = scenes[0] as HighlightScene;
    const commonSource = scenes.every(
      (scene) => scene.sourceArtifactId === first.sourceArtifactId,
    )
      ? first.sourceArtifactId
      : null;
    const commonDuration = scenes.every(
      (scene) => scene.sourceDurationMs === first.sourceDurationMs,
    )
      ? first.sourceDurationMs
      : Math.max(...scenes.map((scene) => scene.sourceDurationMs));
    const manifest = {
      schemaVersion: 1 as const,
      kind: 'highlights' as const,
      timeBase: 'source' as const,
      mediaRef: commonSource ?? 'main',
      durationMs: commonDuration,
      selections: scenes.map((scene) => ({
        id: scene.id,
        startMs: scene.startMs,
        endMs: scene.endMs,
        punchlineMs: scene.punchlineMs,
        leadMs: scene.leadMs,
        ...(scene.sourceArtifactId === commonSource
          ? {}
          : { sourceArtifactId: scene.sourceArtifactId }),
        ...(scene.sourceDurationMs === commonDuration
          ? {}
          : { durationMs: scene.sourceDurationMs }),
      })),
    };
    return parseHighlightCollection(manifest);
  }

  async importCollection(
    workId: string,
    actorId: string,
    value: unknown,
    options: ImportHighlightOptions = {},
  ): Promise<HighlightScene[]> {
    await this.requireWork(workId, actorId);
    let manifest: PortableHighlightCollection;
    try {
      manifest = parseHighlightCollection(value);
    } catch (error) {
      if (error instanceof Error && error.name === 'HighlightCollectionError')
        throw new HighlightServiceError(
          'INVALID_HIGHLIGHT_COLLECTION',
          (error as HighlightCollectionError).field,
        );
      throw error;
    }
    const imported: HighlightScene[] = [];
    for (const [index, selection] of manifest.selections.entries()) {
      const candidate =
        selection.sourceArtifactId !== undefined
          ? selection.sourceArtifactId
          : options.sourceArtifactId !== undefined
            ? options.sourceArtifactId
            : manifest.mediaRef && manifest.mediaRef !== 'main'
              ? manifest.mediaRef
              : null;
      const explicit = options.sourceArtifactId !== undefined;
      const prepared = await this.prepareImported(
        workId,
        actorId,
        candidate,
        selection.durationMs ?? manifest.durationMs,
        selection.startMs,
        selection.punchlineMs,
        selection.endMs,
        selection.leadMs,
        explicit,
        `selections.${index}`,
      );
      let id = selection.id ?? this.newId();
      let created: HighlightScene | undefined;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          created = await this.repository.create({
            id,
            workId,
            ...prepared,
            timeBase: 'source',
            unit: 'ms',
            origin: 'import',
            actorId,
          });
          break;
        } catch (error) {
          if (!(error instanceof HighlightIdConflictError) || attempt > 0)
            throw error;
          id = this.newId();
        }
      }
      if (!created) throw new HighlightServiceError('INVALID_HIGHLIGHT', 'id');
      imported.push(created);
    }
    return imported;
  }

  private async requireWork(workId: string, actorId: string): Promise<void> {
    if (!(await this.works.hasWork(workId, actorId)))
      throw new HighlightServiceError('WORK_NOT_FOUND');
  }

  private async prepare(
    workId: string,
    actorId: string,
    sourceArtifactId: string | null,
    requestedDurationMs: number | undefined,
    startMs: number,
    punchlineMs: number | null,
    endMs: number,
    leadMs: number,
  ): Promise<PreparedHighlight> {
    let resolvedSourceId: string | null = null;
    let sourceDurationMs: number;
    if (sourceArtifactId !== null) {
      if (typeof sourceArtifactId !== 'string' || !sourceArtifactId.trim())
        throw new HighlightServiceError(
          'INVALID_HIGHLIGHT',
          'sourceArtifactId',
        );
      const source = await this.sources.findVideo(
        workId,
        sourceArtifactId,
        actorId,
      );
      if (!source)
        throw new HighlightServiceError('SOURCE_NOT_FOUND', 'sourceArtifactId');
      if (!safePositiveInteger(source.durationMs))
        throw new HighlightServiceError(
          'SOURCE_DURATION_UNAVAILABLE',
          'sourceArtifactId',
        );
      resolvedSourceId = source.id;
      sourceDurationMs = source.durationMs;
    } else {
      if (!safePositiveInteger(requestedDurationMs))
        throw new HighlightServiceError(
          'INVALID_HIGHLIGHT',
          'sourceDurationMs',
        );
      sourceDurationMs = requestedDurationMs;
    }
    if (Number.isSafeInteger(endMs) && endMs > sourceDurationMs)
      throw new HighlightServiceError(
        'HIGHLIGHT_EXCEEDS_SOURCE_DURATION',
        'endMs',
      );
    try {
      const bounds = validateHighlightBounds({
        sourceDurationMs,
        startMs,
        punchlineMs,
        endMs,
        leadMs,
      });
      return { sourceArtifactId: resolvedSourceId, ...bounds };
    } catch (error) {
      if (error instanceof HighlightTimingError)
        throw new HighlightServiceError('INVALID_HIGHLIGHT', error.field);
      throw error;
    }
  }

  private async prepareImported(
    workId: string,
    actorId: string,
    sourceArtifactId: string | null,
    fallbackDurationMs: number,
    startMs: number,
    punchlineMs: number | null,
    endMs: number,
    leadMs: number,
    explicitSource: boolean,
    field: string,
  ): Promise<PreparedHighlight> {
    if (sourceArtifactId !== null) {
      const source = await this.sources.findVideo(
        workId,
        sourceArtifactId,
        actorId,
      );
      if (!source) {
        if (explicitSource)
          throw new HighlightServiceError('SOURCE_NOT_FOUND', field);
        return this.prepare(
          workId,
          actorId,
          null,
          fallbackDurationMs,
          startMs,
          punchlineMs,
          endMs,
          leadMs,
        );
      }
      if (!safePositiveInteger(source.durationMs)) {
        if (explicitSource)
          throw new HighlightServiceError('SOURCE_DURATION_UNAVAILABLE', field);
        return this.prepare(
          workId,
          actorId,
          null,
          fallbackDurationMs,
          startMs,
          punchlineMs,
          endMs,
          leadMs,
        );
      }
      return this.prepare(
        workId,
        actorId,
        source.id,
        source.durationMs,
        startMs,
        punchlineMs,
        endMs,
        leadMs,
      );
    }
    return this.prepare(
      workId,
      actorId,
      null,
      fallbackDurationMs,
      startMs,
      punchlineMs,
      endMs,
      leadMs,
    );
  }
}
