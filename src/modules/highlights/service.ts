import { randomUUID } from 'node:crypto';
import {
  type HighlightCollectionError,
  type PortableHighlightCollection,
  parseHighlightCollection,
} from './portable.js';
import { type ComparableCandidate, findCandidateMatch } from './dedupe.js';
import {
  HighlightIdConflictError,
  HighlightNotFoundError,
  type HighlightCandidateMetadata,
  type HighlightFramingBox,
  type HighlightFramingMap,
  type HighlightRepository,
  type HighlightRevisionInput,
  HighlightRevisionConflictError,
  type HighlightSentence,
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
  hookStartMs?: number | null;
  lastSentenceEndMs?: number | null;
  framing?: HighlightFramingMap | null;
}

export interface ClipCandidateAcceptanceInput {
  id: string;
  rank: number;
  startMs: number;
  hookStartMs: number;
  punchlineStartMs: number;
  lastSentenceEndMs: number;
  endMs: number;
  sentences: readonly HighlightSentence[];
  framing: HighlightFramingMap;
}

export interface RejectedClipCandidate {
  candidateId: string | null;
  field: string;
}

export interface ClipCandidateAcceptanceResult {
  accepted: HighlightScene[];
  rejected: RejectedClipCandidate[];
  duplicates: DuplicateClipCandidate[];
  boundaryMatches: BoundaryClipCandidateMatch[];
}

export interface DuplicateClipCandidate {
  candidateId: string;
  matchedHighlightId: string;
  textSimilarity: number;
  punchlineOverlap: number;
}

export interface BoundaryClipCandidateMatch extends DuplicateClipCandidate {
  acceptedHighlightId: string;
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

type ValidatedCandidateMetadata = Readonly<{
  hookStartMs: number;
  lastSentenceEndMs: number;
  sentences: HighlightSentence[];
  framing: HighlightFramingMap;
  candidateId: string;
  selectionRunId: string;
}>;

class CandidateValidationFailure extends Error {
  constructor(readonly field: string) {
    super(field);
  }
}

function candidateFailure(field: string): never {
  throw new CandidateValidationFailure(field);
}

function candidateInteger(value: unknown, field: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum)
    candidateFailure(field);
  return value as number;
}

function validateFramingMap(
  value: unknown,
  sourceDurationMs: number,
  expectedWidth: number | null,
  expectedHeight: number | null,
): HighlightFramingMap {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    candidateFailure('framing');
  const framing = value as Record<string, unknown>;
  if (
    framing.mode !== 'face' &&
    framing.mode !== 'center' &&
    framing.mode !== 'manual'
  )
    candidateFailure('framing.mode');
  const sourceWidth = candidateInteger(
    framing.sourceWidth,
    'framing.sourceWidth',
    1,
  );
  const sourceHeight = candidateInteger(
    framing.sourceHeight,
    'framing.sourceHeight',
    1,
  );
  if (
    (expectedWidth !== null && sourceWidth !== expectedWidth) ||
    (expectedHeight !== null && sourceHeight !== expectedHeight)
  )
    candidateFailure('framing.source');
  if (!Array.isArray(framing.boxes) || framing.boxes.length === 0)
    candidateFailure('framing.boxes');
  const boxes: HighlightFramingBox[] = [];
  let previousStart = -1;
  for (const [index, item] of framing.boxes.entries()) {
    const field = `framing.boxes.${index}`;
    if (item === null || typeof item !== 'object' || Array.isArray(item))
      candidateFailure(field);
    const value = item as Record<string, unknown>;
    const startMs = candidateInteger(value.startMs, `${field}.startMs`);
    const x = candidateInteger(value.x, `${field}.x`);
    const y = candidateInteger(value.y, `${field}.y`);
    const width = candidateInteger(value.width, `${field}.width`, 1);
    const height = candidateInteger(value.height, `${field}.height`, 1);
    if (
      startMs > sourceDurationMs ||
      startMs <= previousStart ||
      x + width > sourceWidth ||
      y + height > sourceHeight
    )
      candidateFailure(field);
    boxes.push({ startMs, x, y, width, height });
    previousStart = startMs;
  }
  return {
    mode: framing.mode,
    sourceWidth,
    sourceHeight,
    boxes,
  };
}

function validateCandidateMetadata(
  value: HighlightCandidateMetadata,
  sourceDurationMs: number,
  expectedWidth: number | null,
  expectedHeight: number | null,
): ValidatedCandidateMetadata {
  if (!value.candidateId?.trim()) candidateFailure('candidateId');
  if (!value.selectionRunId?.trim()) candidateFailure('selectionRunId');
  const hookStartMs = candidateInteger(value.hookStartMs, 'hookStartMs');
  const lastSentenceEndMs = candidateInteger(
    value.lastSentenceEndMs,
    'lastSentenceEndMs',
  );
  if (
    !Array.isArray(value.sentences) ||
    value.sentences.length === 0 ||
    lastSentenceEndMs > sourceDurationMs
  )
    candidateFailure('sentences');
  const sentences: HighlightSentence[] = [];
  let previousEnd = -1;
  for (const [index, sentence] of value.sentences.entries()) {
    const field = `sentences.${index}`;
    if (
      sentence === null ||
      typeof sentence !== 'object' ||
      Array.isArray(sentence)
    )
      candidateFailure(field);
    const startMs = candidateInteger(sentence.startMs, `${field}.startMs`);
    const endMs = candidateInteger(sentence.endMs, `${field}.endMs`);
    if (
      typeof sentence.text !== 'string' ||
      !sentence.text.trim() ||
      endMs <= startMs ||
      startMs < previousEnd ||
      endMs > sourceDurationMs
    )
      candidateFailure(field);
    sentences.push({ startMs, endMs, text: sentence.text.trim() });
    previousEnd = endMs;
  }
  if (hookStartMs >= lastSentenceEndMs) candidateFailure('hookStartMs');
  return {
    hookStartMs,
    lastSentenceEndMs,
    sentences,
    framing: validateFramingMap(
      value.framing,
      sourceDurationMs,
      expectedWidth,
      expectedHeight,
    ),
    candidateId: value.candidateId.trim(),
    selectionRunId: value.selectionRunId.trim(),
  };
}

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

  async acceptCandidates(
    workId: string,
    actorId: string,
    sourceArtifactId: string,
    candidates: readonly ClipCandidateAcceptanceInput[],
    selectionRunId: string,
  ): Promise<ClipCandidateAcceptanceResult> {
    await this.requireWork(workId, actorId);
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
    if (!selectionRunId.trim())
      throw new HighlightServiceError('INVALID_HIGHLIGHT', 'selectionRunId');

    const rejected: RejectedClipCandidate[] = [];
    const validated: Array<{
      input: HighlightRevisionInput;
      candidate: ComparableCandidate;
      candidateId: string;
    }> = [];
    for (const candidate of candidates) {
      const candidateId =
        typeof candidate.id === 'string' && candidate.id.trim()
          ? candidate.id.trim()
          : null;
      try {
        const startMs = candidateInteger(candidate.startMs, 'startMs');
        const endMs = candidateInteger(candidate.endMs, 'endMs');
        const punchlineMs = candidateInteger(
          candidate.punchlineStartMs,
          'punchlineStartMs',
        );
        validateHighlightBounds({
          sourceDurationMs: source.durationMs,
          startMs,
          punchlineMs,
          endMs,
          leadMs: 0,
        });
        const metadata = validateCandidateMetadata(
          {
            hookStartMs: candidate.hookStartMs,
            lastSentenceEndMs: candidate.lastSentenceEndMs,
            sentences: [...candidate.sentences],
            framing: candidate.framing,
            candidateId,
            selectionRunId,
          },
          source.durationMs,
          source.displayWidth,
          source.displayHeight,
        );
        if (
          metadata.hookStartMs < startMs ||
          metadata.hookStartMs >= punchlineMs ||
          metadata.lastSentenceEndMs < punchlineMs ||
          metadata.lastSentenceEndMs > endMs ||
          metadata.sentences.at(-1)?.endMs !== metadata.lastSentenceEndMs
        )
          candidateFailure('candidate');
        const input: HighlightRevisionInput = {
          id: this.newId(),
          workId,
          sourceArtifactId,
          sourceDurationMs: source.durationMs,
          startMs,
          punchlineMs,
          endMs,
          leadMs: 0,
          origin: 'clipyyy',
          actorId,
          timeBase: 'source',
          unit: 'ms',
          ...metadata,
        };
        validated.push({
          input,
          candidateId: metadata.candidateId,
          candidate: {
            candidateId: input.id,
            punchlineStartMs: punchlineMs,
            lastSentenceEndMs: metadata.lastSentenceEndMs,
            sentences: metadata.sentences,
          },
        });
      } catch (error) {
        rejected.push({
          candidateId,
          field:
            error instanceof CandidateValidationFailure ||
            error instanceof HighlightTimingError
              ? error.field
              : 'candidate',
        });
      }
    }
    const existing = (await this.repository.list(workId, actorId))
      .filter(
        (scene) =>
          scene.sourceArtifactId === sourceArtifactId &&
          scene.sentences.length > 0 &&
          scene.punchlineMs !== null &&
          scene.lastSentenceEndMs !== null,
      )
      .map<ComparableCandidate>((scene) => ({
        candidateId: scene.id,
        punchlineStartMs: scene.punchlineMs as number,
        lastSentenceEndMs: scene.lastSentenceEndMs as number,
        sentences: scene.sentences,
      }));
    const accepted: HighlightRevisionInput[] = [];
    const duplicates: DuplicateClipCandidate[] = [];
    const boundaryMatches: BoundaryClipCandidateMatch[] = [];
    const comparisonPool = [...existing];
    for (const item of validated) {
      const match = findCandidateMatch(item.candidate, comparisonPool);
      if (match?.kind === 'duplicate') {
        duplicates.push({
          candidateId: item.candidateId,
          matchedHighlightId: match.matchedCandidateId,
          textSimilarity: match.textSimilarity,
          punchlineOverlap: match.punchlineOverlap,
        });
        continue;
      }
      accepted.push(item.input);
      comparisonPool.push(item.candidate);
      if (match?.kind === 'boundary') {
        boundaryMatches.push({
          candidateId: item.candidateId,
          matchedHighlightId: match.matchedCandidateId,
          acceptedHighlightId: item.input.id,
          textSimilarity: match.textSimilarity,
          punchlineOverlap: match.punchlineOverlap,
        });
      }
    }
    return {
      accepted:
        accepted.length === 0
          ? []
          : await this.repository.createBatch(accepted),
      rejected,
      duplicates,
      boundaryMatches,
    };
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
    const nextFraming =
      input.framing === undefined ? current.framing : input.framing;
    const nextHookStartMs =
      input.hookStartMs === undefined ? current.hookStartMs : input.hookStartMs;
    const nextLastSentenceEndMs =
      input.lastSentenceEndMs === undefined
        ? current.lastSentenceEndMs
        : input.lastSentenceEndMs;
    const needsSourceGeometry =
      nextFraming !== null ||
      current.candidateId !== null ||
      current.origin === 'clipyyy';
    const sourceGeometry =
      needsSourceGeometry && prepared.sourceArtifactId !== null
        ? await this.sources.findVideo(
            workId,
            prepared.sourceArtifactId,
            actorId,
          )
        : undefined;
    let candidateMetadata: Partial<HighlightCandidateMetadata> | undefined;
    if (current.candidateId !== null || current.origin === 'clipyyy') {
      if (!sourceGeometry || !safePositiveInteger(sourceGeometry.durationMs))
        throw new HighlightServiceError(
          'SOURCE_DURATION_UNAVAILABLE',
          'sourceArtifactId',
        );
      try {
        const metadata = validateCandidateMetadata(
          {
            hookStartMs: nextHookStartMs,
            lastSentenceEndMs: nextLastSentenceEndMs,
            sentences: current.sentences,
            framing: nextFraming,
            candidateId: current.candidateId,
            selectionRunId: current.selectionRunId,
          },
          sourceGeometry.durationMs,
          sourceGeometry.displayWidth,
          sourceGeometry.displayHeight,
        );
        if (
          metadata.hookStartMs < changed.bounds.startMs ||
          changed.bounds.punchlineMs === null ||
          metadata.hookStartMs >= changed.bounds.punchlineMs ||
          metadata.lastSentenceEndMs < changed.bounds.punchlineMs ||
          metadata.lastSentenceEndMs > changed.bounds.endMs
        )
          candidateFailure('candidate');
        candidateMetadata = metadata;
      } catch (error) {
        if (error instanceof CandidateValidationFailure)
          throw new HighlightServiceError('INVALID_HIGHLIGHT', error.field);
        throw error;
      }
    } else if (input.framing !== undefined) {
      if (
        input.framing !== null &&
        (!sourceGeometry || !safePositiveInteger(sourceGeometry.durationMs))
      )
        throw new HighlightServiceError(
          'SOURCE_DURATION_UNAVAILABLE',
          'sourceArtifactId',
        );
      try {
        const framing = input.framing
          ? validateFramingMap(
              input.framing,
              sourceGeometry?.durationMs as number,
              sourceGeometry?.displayWidth ?? null,
              sourceGeometry?.displayHeight ?? null,
            )
          : null;
        candidateMetadata = { framing };
      } catch (error) {
        if (error instanceof CandidateValidationFailure)
          throw new HighlightServiceError('INVALID_HIGHLIGHT', error.field);
        throw error;
      }
    }
    try {
      return await this.repository.append(
        {
          id: current.id,
          workId,
          ...prepared,
          timeBase: 'source',
          unit: 'ms',
          origin: current.origin,
          actorId,
          ...(candidateMetadata ?? {}),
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
