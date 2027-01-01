import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import {
  type EpisodeSelectionOptions,
  isEpisodeSelectionModel,
  MAX_EPISODE_SELECTION_CRITERIA_LENGTH,
} from '../../contracts/episode-selection.js';
import type { HighlightScene } from '../highlights/repository.js';
import type { HighlightService } from '../highlights/service.js';
import {
  getRecipe,
  isRecipeId,
  type RecipeId,
  recipePromptFingerprint,
} from '../recipes/recipes.js';
import type { ClipCandidate } from '../sources/clip-production.js';
import {
  displayVideoGeometry,
  type NormalizedMediaProbe,
  primaryVideo,
} from '../sources/media-probe.js';
import type { WorkArtifactRepository } from '../sources/work-artifacts.js';
import type { TranscriptSegment } from '../transcription/importers.js';
import type { TranscriptionService } from '../transcription/service.js';
import type { PipelineRunService } from './run.js';
import { EPISODE_SELECTION_STAGE } from './step-state.js';
import {
  PipelineExecutionError,
  type PipelineStepExecutionContext,
} from './worker-runner.js';

interface EpisodeSelection {
  kind: 'episode-selection-v1';
  sourceArtifactId: string;
  transcriptId: string;
  revision: number;
  genre: 'series' | 'standup';
  recipeId?: RecipeId;
  recipePromptFingerprint?: string;
  framing?: 'center' | 'face';
  count: number;
  minSeconds: number;
  maxSeconds: number;
  selectionOptions?: EpisodeSelectionOptions;
}

export interface EpisodeSelectionMedia {
  sourcePath: string;
  durationMs: number;
  streamIndex: number;
  width: number;
  height: number;
  segments: readonly TranscriptSegment[];
}

export interface EpisodeSceneEngine {
  select(
    input: EpisodeSelectionMedia &
      Pick<
        EpisodeSelection,
        | 'genre'
        | 'framing'
        | 'count'
        | 'minSeconds'
        | 'maxSeconds'
        | 'selectionOptions'
      > & {
        recipeId?: RecipeId;
        recipePromptFingerprint?: string;
      },
    signal: AbortSignal,
  ): Promise<ClipCandidate[]>;
}

export interface EpisodeSelectionCompletion {
  selectionCompleted(
    pipelineRunId: string,
    workId: string,
    actorId: string,
    selected: readonly HighlightScene[],
  ): Promise<boolean>;
}

export class EpisodeSelectionError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function parseEpisodeSelectionOptions(
  value: unknown,
): EpisodeSelectionOptions | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new EpisodeSelectionError('INVALID_EPISODE_SELECTION_OPTIONS');
  const { model, criteria } = value as Record<string, unknown>;
  if (
    Object.keys(value).some((key) => key !== 'model' && key !== 'criteria') ||
    (model !== undefined && !isEpisodeSelectionModel(model)) ||
    (criteria !== undefined &&
      (typeof criteria !== 'string' ||
        criteria.length > MAX_EPISODE_SELECTION_CRITERIA_LENGTH ||
        criteria.includes('\u0000')))
  )
    throw new EpisodeSelectionError('INVALID_EPISODE_SELECTION_OPTIONS');
  const text = typeof criteria === 'string' ? criteria.trim() : '';
  return {
    ...(isEpisodeSelectionModel(model) ? { model } : {}),
    ...(text ? { criteria: text } : {}),
  };
}

function parse(value: unknown): EpisodeSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new EpisodeSelectionError('INVALID_EPISODE_SELECTION');
  const {
    sourceArtifactId,
    transcriptId,
    revision,
    genre,
    recipeId,
    recipePromptFingerprint,
    framing,
    count,
    minSeconds,
    maxSeconds,
    selectionOptions: rawSelectionOptions,
  } = value as Record<string, unknown>;
  if (
    typeof sourceArtifactId !== 'string' ||
    !sourceArtifactId.trim() ||
    typeof transcriptId !== 'string' ||
    !transcriptId.trim() ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    (genre !== 'series' && genre !== 'standup') ||
    (recipeId !== undefined && !isRecipeId(recipeId)) ||
    (recipePromptFingerprint !== undefined &&
      (typeof recipePromptFingerprint !== 'string' ||
        !/^[a-f0-9]{64}$/.test(recipePromptFingerprint))) ||
    (recipeId !== undefined && recipePromptFingerprint === undefined) ||
    (recipeId === undefined && recipePromptFingerprint !== undefined) ||
    (framing !== undefined && framing !== 'center' && framing !== 'face') ||
    typeof count !== 'number' ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > 10 ||
    typeof minSeconds !== 'number' ||
    !Number.isSafeInteger(minSeconds) ||
    minSeconds < 5 ||
    typeof maxSeconds !== 'number' ||
    !Number.isSafeInteger(maxSeconds) ||
    maxSeconds > 180 ||
    maxSeconds < minSeconds + 5
  )
    throw new EpisodeSelectionError('INVALID_EPISODE_SELECTION');
  const selectionOptions = parseEpisodeSelectionOptions(rawSelectionOptions);
  return {
    kind: 'episode-selection-v1',
    sourceArtifactId,
    transcriptId,
    revision,
    genre,
    ...(recipeId ? { recipeId } : {}),
    ...(recipePromptFingerprint ? { recipePromptFingerprint } : {}),
    ...(framing ? { framing } : {}),
    count,
    minSeconds,
    maxSeconds,
    ...(selectionOptions ? { selectionOptions } : {}),
  };
}

export class EpisodeSelectionInputs {
  constructor(
    private readonly links: Pick<WorkArtifactRepository, 'list'>,
    private readonly transcripts: Pick<TranscriptionService, 'get'>,
  ) {}

  async load(
    workId: string,
    actorId: string,
    request: EpisodeSelection,
  ): Promise<EpisodeSelectionMedia> {
    const link = (await this.links.list(workId, actorId)).find(
      ({ artifact, link }) =>
        artifact.id === request.sourceArtifactId && link.role === 'video',
    );
    if (!link) throw new EpisodeSelectionError('EPISODE_SOURCE_NOT_FOUND');
    const probe = link.link.metadata.probe as NormalizedMediaProbe | undefined;
    const video = primaryVideo(probe);
    const geometry = video && displayVideoGeometry(video);
    const durationMs = probe?.durationMs;
    if (
      !video ||
      !geometry ||
      !durationMs ||
      durationMs < request.minSeconds * 1000
    )
      throw new EpisodeSelectionError('INVALID_EPISODE_DURATION');
    const transcript = await this.transcripts.get(
      workId,
      actorId,
      request.transcriptId,
      request.revision,
    );
    if (
      transcript.audioArtifactId !== link.artifact.id ||
      !transcript.segments.length
    )
      throw new EpisodeSelectionError('INVALID_EPISODE_TRANSCRIPT');
    return {
      sourcePath: link.artifact.storageKey,
      durationMs,
      streamIndex: video.index,
      width: geometry.width,
      height: geometry.height,
      segments: transcript.segments,
    };
  }
}

export class BackgroundEpisodeSelectionService {
  constructor(
    private readonly runs: Pick<PipelineRunService, 'create'>,
    private readonly inputs: EpisodeSelectionInputs,
  ) {}

  async enqueue(
    workId: string,
    actorId: string,
    value: unknown,
    requestKey: string | undefined,
  ) {
    if (!requestKey || !/^[a-zA-Z0-9_-]{1,128}$/.test(requestKey))
      throw new EpisodeSelectionError('INVALID_EPISODE_REQUEST_KEY');
    const request = parse(value);
    await this.inputs.load(workId, actorId, request);
    const { run, stepId } = await this.runs.create({
      workId,
      initiatorId: actorId,
      operation: EPISODE_SELECTION_STAGE,
      stage: EPISODE_SELECTION_STAGE,
      requestKey,
      requestFingerprint: createHash('sha256')
        .update(JSON.stringify(request))
        .digest('hex'),
      requestPayload: { ...request },
      inputRefs: [{ id: request.sourceArtifactId, revision: 1 }],
    });
    return {
      runId: run.id,
      stepId,
      statusUrl: run.statusUrl,
      status: run.status,
    };
  }
}

export class BackgroundEpisodeSelectionHandler {
  constructor(
    private readonly db: Sql,
    private readonly inputs: EpisodeSelectionInputs,
    private readonly engine: EpisodeSceneEngine,
    private readonly highlights: Pick<
      HighlightService,
      'acceptCandidates' | 'list'
    >,
    private readonly completion?: EpisodeSelectionCompletion,
  ) {}

  async execute({ stepId, signal }: PipelineStepExecutionContext) {
    const [run] = await this.db<
      {
        id: string;
        work_id: string;
        initiator_id: string;
        request_payload: unknown;
      }[]
    >`
      SELECT r.id, r.work_id, r.initiator_id, r.request_payload
      FROM pipeline_steps s JOIN pipeline_runs r ON r.id = s.run_id
      WHERE s.id = ${stepId}
    `;
    if (!run)
      throw new PipelineExecutionError({
        category: 'permanent',
        code: 'EPISODE_RUN_NOT_FOUND',
      });
    try {
      const request = parse(run.request_payload);
      if (
        request.recipeId &&
        request.recipePromptFingerprint !==
          recipePromptFingerprint(getRecipe(request.recipeId))
      )
        throw new EpisodeSelectionError('EPISODE_RECIPE_VERSION_MISMATCH');
      const media = await this.inputs.load(
        run.work_id,
        run.initiator_id,
        request,
      );
      const alreadySaved = (
        await this.highlights.list(run.work_id, run.initiator_id)
      ).find(({ selectionRunId }) => selectionRunId === run.id);
      if (alreadySaved) {
        const selected = (
          await this.highlights.list(run.work_id, run.initiator_id)
        ).filter(({ selectionRunId }) => selectionRunId === run.id);
        await this.completion?.selectionCompleted(
          run.id,
          run.work_id,
          run.initiator_id,
          selected,
        );
        return { id: alreadySaved.id, revision: alreadySaved.revision };
      }
      const candidates = await this.engine.select(
        { ...media, ...request },
        signal,
      );
      signal.throwIfAborted();
      const selected = await this.highlights.acceptCandidates(
        run.work_id,
        run.initiator_id,
        request.sourceArtifactId,
        candidates,
        run.id,
      );
      const reusedIds = new Set(
        selected.duplicates.map(({ matchedHighlightId }) => matchedHighlightId),
      );
      const reused =
        this.completion && reusedIds.size
          ? (await this.highlights.list(run.work_id, run.initiator_id)).filter(
              ({ id }) =>
                reusedIds.has(id) &&
                !selected.accepted.some((scene) => scene.id === id),
            )
          : [];
      const scenes = [...selected.accepted, ...reused];
      const associated =
        scenes.length > 0 &&
        (await this.completion?.selectionCompleted(
          run.id,
          run.work_id,
          run.initiator_id,
          scenes,
        ));
      const first =
        selected.accepted[0] ?? (associated ? reused[0] : undefined);
      if (!first)
        throw new EpisodeSelectionError(
          selected.duplicates.length
            ? 'EPISODE_SCENES_ALREADY_SAVED'
            : 'EPISODE_SCENES_EMPTY',
        );
      return { id: first.id, revision: first.revision };
    } catch (error) {
      if (signal.aborted) throw error;
      throw new PipelineExecutionError({
        category: 'validation',
        code:
          error instanceof EpisodeSelectionError
            ? error.code
            : 'EPISODE_SELECTION_FAILED',
      });
    }
  }
}
