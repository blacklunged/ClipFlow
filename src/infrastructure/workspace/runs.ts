import { createHash, randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import { CatalogValidationError } from '../../modules/catalog/errors.js';
import { getProcessingPreset } from '../../modules/catalog/processing-presets.js';
import {
  PASS_THROUGH_RENDER_PROFILE,
  parseRenderPreset,
  type RenderLayerRef,
  type RenderPreset,
  type RenderPresetSnapshot,
  renderPresetForcesRender,
} from '../../modules/catalog/render-preset.js';
import {
  DEFAULT_WORKSPACE_SETTINGS,
  parseWorkspacePresetSettings,
  type WorkspacePresetSettings,
} from '../../modules/catalog/workspace-preset-settings.js';
import { workspaceRenderOptions } from '../../modules/catalog/workspace-render.js';
import {
  DirectClipError,
  type DirectClipService,
} from '../../modules/clips/direct/direct-clip.js';
import { RENDER_PROFILES } from '../../modules/clips/render/clip-renderer.js';
import type { HighlightScene } from '../../modules/highlights/repository.js';
import {
  type BackgroundEpisodeSelectionService,
  EpisodeSelectionError,
  parseEpisodeSelectionOptions,
} from '../../modules/pipeline/background-episode-selection.js';
import type { BackgroundRenderService } from '../../modules/pipeline/background-render.js';
import {
  PipelineStepStateService,
  PipelineStepTransitionError,
} from '../../modules/pipeline/step-state.js';
import type { WorkRepository } from '../../modules/pipeline/work.js';
import {
  getRecipe,
  recipePromptFingerprint,
} from '../../modules/recipes/recipes.js';
import type { MediaCatalogService } from '../../modules/sources/media-catalog.js';
import {
  type NormalizedMediaProbe,
  videoTimelineEndMs,
} from '../../modules/sources/media-probe.js';
import type { WorkArtifactRepository } from '../../modules/sources/work-artifacts.js';
import type { TranscriptionService } from '../../modules/transcription/service.js';
import type { SqlRenderPresetRepository } from '../storage/sql-render-preset-repository.js';
import {
  SqlWorkspaceRunRepository,
  type WorkspaceRunRow,
  type WorkspaceRunSceneRow,
  type WorkspaceSceneInput,
} from '../storage/sql-workspace-run-repository.js';

export class WorkspaceRunError extends Error {
  constructor(
    readonly code: string,
    readonly field?: string,
  ) {
    super(code);
  }
}

import { playbackFilters } from './render-effects.js';

export type WorkspaceSceneOverrides = {
  settings?: Partial<WorkspacePresetSettings>;
  layers?: readonly RenderLayerRef[];
  captions?: RenderPreset['captions'];
  audioMix?: RenderPreset['audioMix'];
  renderProfile?: RenderPreset['renderProfile'];
};

export interface CreateWorkspaceRunInput {
  sourceWorkId: string;
  sourceArtifactId: string;
  presetWorkId: string;
  presetId: string;
  presetVersion: number;
  settings?: Partial<WorkspacePresetSettings>;
  layers?: readonly RenderLayerRef[];
  transcript?: { transcriptId: string; revision: number };
}

interface ResolvedRunSettings {
  workspace: WorkspacePresetSettings;
  layers: readonly RenderLayerRef[];
  captions: RenderPreset['captions'];
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new WorkspaceRunError('INVALID_REQUEST', field);
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0)
    throw new WorkspaceRunError('INVALID_REQUEST', field);
  return value.trim();
}

function positiveInt(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1)
    throw new WorkspaceRunError('INVALID_REQUEST', field);
  return value as number;
}

function validateSelectionRange({
  sceneCount,
  minDurationMs,
  maxDurationMs,
}: Pick<
  WorkspacePresetSettings,
  'sceneCount' | 'minDurationMs' | 'maxDurationMs'
>) {
  if (
    sceneCount > 10 ||
    minDurationMs % 1000 !== 0 ||
    maxDurationMs % 1000 !== 0 ||
    minDurationMs < 5000 ||
    maxDurationMs > 180_000 ||
    maxDurationMs < minDurationMs + 5000
  )
    throw new WorkspaceRunError('INVALID_SELECTION_RANGE', 'settings');
}

function settingsPatch(value: unknown): Partial<WorkspacePresetSettings> {
  if (value === undefined) return {};
  const raw = object(value, 'settings');
  const allowed = [
    'title',
    'autoRender',
    'varyVideo',
    'playback',
    'sceneCount',
    'minDurationMs',
    'maxDurationMs',
    'layout',
    'captionStyle',
    'insertAtMs',
    'insertKeyColor',
    'insertRect',
    'insertFreezeBlur',
    'bannerRect',
    'bannerKeyColor',
  ];
  const unexpected = Object.keys(raw).find((key) => !allowed.includes(key));
  if (unexpected)
    throw new WorkspaceRunError('INVALID_REQUEST', `settings.${unexpected}`);
  return raw as Partial<WorkspacePresetSettings>;
}

function mergeSettings(
  base: WorkspacePresetSettings,
  patch: Partial<WorkspacePresetSettings>,
  fallbackTitle: string,
): WorkspacePresetSettings {
  return parseWorkspacePresetSettings({
    ...base,
    ...patch,
    title: patch.title ?? (base.title || fallbackTitle),
    layout: patch.layout ? { ...base.layout, ...patch.layout } : base.layout,
  });
}

function parseLayers(
  value: unknown,
  current: readonly RenderLayerRef[],
  preset: RenderPreset,
): readonly RenderLayerRef[] {
  if (value === undefined) return current;
  if (!Array.isArray(value))
    throw new WorkspaceRunError('INVALID_REQUEST', 'layers');
  try {
    return parseRenderPreset({ ...preset, layers: value }).layers;
  } catch (error) {
    throw new WorkspaceRunError(
      'INVALID_REQUEST',
      error instanceof CatalogValidationError ? error.field : 'layers',
    );
  }
}

function settingsFrom(value: unknown): ResolvedRunSettings {
  const raw = object(value, 'settings');
  const workspace = parseWorkspacePresetSettings(raw.workspace);
  if (!Array.isArray(raw.layers))
    throw new WorkspaceRunError('INVALID_RUN_SETTINGS');
  if (
    !raw.captions ||
    typeof raw.captions !== 'object' ||
    Array.isArray(raw.captions)
  )
    throw new WorkspaceRunError('INVALID_RUN_SETTINGS');
  return {
    workspace,
    layers: raw.layers as RenderLayerRef[],
    captions: raw.captions as RenderPreset['captions'],
  };
}

function sceneOverrides(value: unknown): WorkspaceSceneOverrides {
  if (value === undefined) return {};
  const raw = object(value, 'overrides');
  const unexpected = Object.keys(raw).find(
    (key) =>
      !['settings', 'layers', 'captions', 'audioMix', 'renderProfile'].includes(
        key,
      ),
  );
  if (unexpected)
    throw new WorkspaceRunError('INVALID_REQUEST', `overrides.${unexpected}`);
  const settings = settingsPatch(raw.settings);
  return {
    ...(raw.settings === undefined ? {} : { settings }),
    ...(raw.layers === undefined
      ? {}
      : { layers: raw.layers as RenderLayerRef[] }),
    ...(raw.captions === undefined
      ? {}
      : { captions: raw.captions as RenderPreset['captions'] }),
    ...(raw.audioMix === undefined
      ? {}
      : { audioMix: raw.audioMix as RenderPreset['audioMix'] }),
    ...(raw.renderProfile === undefined
      ? {}
      : { renderProfile: raw.renderProfile as RenderPreset['renderProfile'] }),
  };
}

export function workspaceProcessingSnapshot(preset: RenderPreset) {
  const definition = getProcessingPreset(
    preset.processingPresetId,
    preset.processingPresetVersion,
  );
  const recipe =
    definition.mode === 'direct' ? null : getRecipe(preset.processingPresetId);
  return {
    presetId: definition.presetId,
    version: definition.version,
    mode: definition.mode,
    pausePolicy: definition.pausePolicy,
    candidateRange: definition.candidateRange,
    recipe: recipe
      ? {
          recipeId: recipe.recipeId,
          presetVersion: recipe.presetVersion,
          promptFingerprint: recipePromptFingerprint(recipe),
          pausePolicy: recipe.pausePolicy,
          thresholds: recipe.thresholds,
          responseSchema: recipe.responseSchema,
        }
      : null,
  };
}

export function workspaceDirectUsesPassThrough(
  preset: RenderPreset,
  workspace: WorkspacePresetSettings,
  layers: readonly RenderLayerRef[],
  captions: RenderPreset['captions'],
): boolean {
  return !renderPresetForcesRender({
    ...preset,
    workspace,
    layers,
    captions,
  });
}

function parseProbe(
  link: Awaited<ReturnType<WorkArtifactRepository['list']>>[number],
) {
  const probe = link.link.metadata.probe;
  if (!probe || typeof probe !== 'object' || Array.isArray(probe))
    return undefined;
  return probe as { durationMs?: unknown };
}

function sceneInput(highlight: HighlightScene): WorkspaceSceneInput {
  return {
    sourceHighlightId: highlight.id,
    sourceHighlightRevision: highlight.revision,
    startMs: highlight.startMs,
    endMs: highlight.endMs,
    title:
      highlight.sentences
        .map(({ text: sentence }) => sentence)
        .join(' ')
        .slice(0, 120) || null,
    selected: true,
  };
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export class WorkspaceRunsService {
  private readonly repository: SqlWorkspaceRunRepository;

  constructor(
    private readonly db: Sql,
    private readonly works: Pick<WorkRepository, 'hasWork'>,
    private readonly artifacts: Pick<WorkArtifactRepository, 'list'>,
    private readonly presetRepository: Pick<SqlRenderPresetRepository, 'get'>,
    private readonly mediaCatalog: Pick<MediaCatalogService, 'linkToWork'>,
    private readonly episodeSelections: Pick<
      BackgroundEpisodeSelectionService,
      'enqueue'
    >,
    private readonly backgroundRenders: Pick<
      BackgroundRenderService,
      'enqueue'
    >,
    private readonly directClips: Pick<DirectClipService, 'register'>,
    private readonly transcripts: Pick<
      TranscriptionService,
      'list' | 'hasUntimedWords'
    >,
  ) {
    this.repository = new SqlWorkspaceRunRepository(db);
  }

  async list(actorId: string, limit = 50, sourceArtifactId?: string) {
    return (await this.repository.list(actorId, limit, sourceArtifactId)).map(
      (run) => this.summary(run),
    );
  }

  async get(runId: string, actorId: string) {
    const detail = await this.repository.detail(runId, actorId);
    if (!detail) throw new WorkspaceRunError('NOT_FOUND');
    await this.repository.refreshStatus(runId);
    const refreshed = await this.repository.detail(runId, actorId);
    const run = refreshed?.run ?? detail.run;
    const scenes = refreshed?.scenes ?? detail.scenes;
    const [recognition, selection] = await Promise.all([
      run.recognitionRunId
        ? this.repository.pipelineStatus(run.recognitionRunId, actorId)
        : undefined,
      run.selectionRunId
        ? this.repository.pipelineStatus(run.selectionRunId, actorId)
        : undefined,
    ]);
    const operationStatus = (status: string | undefined, fallback: string) => {
      if (status === 'succeeded') return 'completed';
      if (status === 'cancelled')
        return run.status === 'stopped' ? 'stopped' : 'failed';
      return status ?? fallback;
    };
    const recognitionStopped = run.recognitionErrorCode === 'ASR_STOPPED';
    const recognitionError = recognitionStopped
      ? null
      : run.recognitionErrorCode;
    return {
      run: this.summary(run),
      presetSnapshot: run.presetSnapshot,
      settings: run.settings,
      selectionOptions: parseEpisodeSelectionOptions(
        run.processingSnapshot.selectionOptions,
      ),
      canReselect: this.reselectionTranscript(run) !== undefined,
      errorCode:
        scenes.find((scene) => scene.status === 'failed')?.errorCode ??
        recognitionError ??
        selection?.errorCode ??
        null,
      scenes: scenes.map((scene) => this.sceneView(scene)),
      operations: [
        ...(run.recognitionRunId ||
        run.recognitionErrorCode ||
        run.status === 'recognizing'
          ? [
              {
                operationId: 'recognition',
                kind: 'recognition',
                runId: run.recognitionRunId,
                status: recognitionStopped
                  ? 'stopped'
                  : recognitionError
                    ? 'failed'
                    : operationStatus(
                        recognition?.status,
                        run.status === 'recognizing' ? 'queued' : 'completed',
                      ),
                errorCode: recognitionError ?? recognition?.errorCode ?? null,
              },
            ]
          : []),
        ...(run.selectionRunId || run.status === 'selecting'
          ? [
              {
                operationId: 'selection',
                kind: 'selection',
                runId: run.selectionRunId,
                status: operationStatus(
                  selection?.status,
                  run.status === 'selecting' ? 'queued' : 'completed',
                ),
                errorCode: selection?.errorCode ?? null,
              },
            ]
          : []),
        ...scenes
          .filter((scene) => scene.renderRunId || scene.status === 'failed')
          .map((scene) => ({
            operationId: scene.id,
            kind: 'render',
            sceneId: scene.id,
            runId: scene.renderRunId,
            status: scene.status,
            artifactId: scene.artifactId,
            versionId: scene.versionId,
            errorCode: scene.errorCode,
          })),
      ],
    };
  }

  async create(actorId: string, input: unknown) {
    const body = object(input, 'body');
    const sourceWorkId = text(body.sourceWorkId, 'sourceWorkId');
    const sourceArtifactId = text(body.sourceArtifactId, 'sourceArtifactId');
    const presetWorkId = text(body.presetWorkId, 'presetWorkId');
    const presetId = text(body.presetId, 'presetId');
    const presetVersion = positiveInt(body.presetVersion, 'presetVersion');
    if (!(await this.works.hasWork(sourceWorkId, actorId)))
      throw new WorkspaceRunError('SOURCE_WORK_NOT_FOUND');
    const presetSnapshot = await this.presetRepository.get(
      presetWorkId,
      actorId,
      presetId,
      presetVersion,
    );
    if (!presetSnapshot) throw new WorkspaceRunError('PRESET_NOT_FOUND');
    const source = (await this.artifacts.list(sourceWorkId, actorId)).find(
      ({ artifact, link }) =>
        artifact.id === sourceArtifactId && link.role === 'video',
    );
    if (!source) throw new WorkspaceRunError('SOURCE_NOT_FOUND');
    const probe = parseProbe(source);
    const durationMs = probe?.durationMs;
    if (!Number.isSafeInteger(durationMs) || (durationMs as number) <= 0)
      throw new WorkspaceRunError('SOURCE_DURATION_UNAVAILABLE');

    const preset = presetSnapshot.preset;
    const requestedSettings = settingsPatch(body.settings);
    const merged = mergeSettings(
      preset.workspace ?? DEFAULT_WORKSPACE_SETTINGS,
      requestedSettings,
      presetId,
    );
    const layers = parseLayers(body.layers, preset.layers, preset);
    const captions = this.parseCaptions(body.captions, preset.captions);
    const resolved = { workspace: merged, layers, captions };
    const definition = getProcessingPreset(
      preset.processingPresetId,
      preset.processingPresetVersion,
    );
    const direct = definition.mode === 'direct';
    let selectionOptions: ReturnType<typeof parseEpisodeSelectionOptions>;
    try {
      selectionOptions = direct
        ? undefined
        : parseEpisodeSelectionOptions(body.selectionOptions);
    } catch (error) {
      if (error instanceof EpisodeSelectionError)
        throw new WorkspaceRunError(error.code, 'selectionOptions');
      throw error;
    }
    if (
      (direct &&
        preset.renderProfile !== PASS_THROUGH_RENDER_PROFILE &&
        preset.renderProfile !== 'vertical-1080-v1') ||
      (!direct && !Object.hasOwn(RENDER_PROFILES, preset.renderProfile))
    )
      throw new WorkspaceRunError(
        'UNSUPPORTED_RENDER_PROFILE',
        'renderProfile',
      );
    const transcript = body.transcript;
    if (transcript !== undefined) {
      if (
        !transcript ||
        typeof transcript !== 'object' ||
        Array.isArray(transcript) ||
        typeof (transcript as Record<string, unknown>).transcriptId !==
          'string' ||
        !(
          (transcript as Record<string, unknown>).transcriptId as string
        ).trim() ||
        !Number.isSafeInteger(
          (transcript as Record<string, unknown>).revision,
        ) ||
        ((transcript as Record<string, unknown>).revision as number) < 1
      )
        throw new WorkspaceRunError('TRANSCRIPT_REQUIRED', 'transcript');
    }
    if (!direct) validateSelectionRange(merged);

    const needsDirectRecognition =
      direct && captions.enabled && transcript === undefined;

    await this.linkMaterials(actorId, sourceWorkId, layers);
    if (preset.audioMix?.music) {
      await this.mediaCatalog.linkToWork({
        actorId,
        workId: sourceWorkId,
        artifactId: preset.audioMix.music.artifactId,
        role: 'audio',
        catalogKind: 'material',
        materialRole: 'audio',
      });
    }

    const selectionRequestKey = direct ? null : undefined;
    const run = await this.repository.create({
      actorId,
      sourceWorkId,
      sourceArtifactId,
      presetWorkId,
      presetId,
      presetVersion,
      presetSnapshot: presetSnapshot as unknown as Record<string, unknown>,
      processingSnapshot: {
        ...workspaceProcessingSnapshot(preset),
        ...(selectionOptions ? { selectionOptions } : {}),
        transcript: transcript
          ? {
              transcriptId: (transcript as Record<string, unknown>)
                .transcriptId,
              revision: (transcript as Record<string, unknown>).revision,
            }
          : null,
      },
      settings: resolved as unknown as Record<string, unknown>,
      selectionRequestKey,
      autoRender: merged.autoRender,
      status: direct
        ? needsDirectRecognition
          ? 'recognizing'
          : 'ready'
        : transcript
          ? 'selecting'
          : 'recognizing',
      initialScenes: direct
        ? [{ startMs: 0, endMs: durationMs as number, selected: true }]
        : [],
    });

    if (!direct && transcript)
      await this.startEpisodeSelection(
        run,
        actorId,
        text(
          (transcript as Record<string, unknown>).transcriptId,
          'transcript.transcriptId',
        ),
        positiveInt(
          (transcript as Record<string, unknown>).revision,
          'transcript.revision',
        ),
      );
    if (direct && merged.autoRender && !needsDirectRecognition)
      await this.renderSelected(actorId, run.id);
    return this.get(run.id, actorId);
  }

  async resumeAfterRecognition(
    runId: string,
    actorId: string,
    transcriptId: string,
    revision: number,
  ): Promise<void> {
    const run = await this.repository.get(runId, actorId);
    if (!run) throw new WorkspaceRunError('NOT_FOUND');
    if (run.status !== 'recognizing' && run.status !== 'selecting') return;
    if (run.selectionRunId) return;
    if (
      run.processingSnapshot.mode === 'direct' ||
      run.processingSnapshot.reusedFromRunId
    ) {
      await this.repository.setDirectTranscript(runId, actorId, {
        transcriptId: text(transcriptId, 'transcriptId'),
        revision: positiveInt(revision, 'revision'),
      });
      if (run.autoRender) await this.renderSelected(actorId, runId);
      return;
    }
    await this.startEpisodeSelection(
      run,
      actorId,
      text(transcriptId, 'transcriptId'),
      positiveInt(revision, 'revision'),
    );
  }

  async applyPreset(actorId: string, runId: string, input: unknown) {
    const body = object(input, 'body');
    const presetWorkId = text(body.presetWorkId, 'presetWorkId');
    const presetId = text(body.presetId, 'presetId');
    const presetVersion = positiveInt(body.presetVersion, 'presetVersion');
    const detail = await this.repository.detail(runId, actorId);
    if (!detail) throw new WorkspaceRunError('NOT_FOUND');
    if (
      !detail.scenes.length ||
      detail.run.status === 'recognizing' ||
      detail.run.status === 'selecting'
    )
      throw new WorkspaceRunError('SCENES_NOT_READY');
    const snapshot = await this.presetRepository.get(
      presetWorkId,
      actorId,
      presetId,
      presetVersion,
    );
    if (!snapshot) throw new WorkspaceRunError('PRESET_NOT_FOUND');
    const { preset } = snapshot;
    if (
      preset.renderProfile !== PASS_THROUGH_RENDER_PROFILE &&
      !Object.hasOwn(RENDER_PROFILES, preset.renderProfile)
    )
      throw new WorkspaceRunError(
        'UNSUPPORTED_RENDER_PROFILE',
        'renderProfile',
      );
    const { sourceWorkId, sourceArtifactId, processingSnapshot } = detail.run;
    let transcript = processingSnapshot.transcript;
    if (!transcript && preset.captions.enabled) {
      const existing = (
        await this.transcripts.list(sourceWorkId, actorId)
      ).find(({ audioArtifactId }) => audioArtifactId === sourceArtifactId);
      if (existing)
        transcript = { transcriptId: existing.id, revision: existing.revision };
    }
    await this.linkMaterials(actorId, sourceWorkId, preset.layers);
    if (preset.audioMix?.music) {
      await this.mediaCatalog.linkToWork({
        actorId,
        workId: sourceWorkId,
        artifactId: preset.audioMix.music.artifactId,
        role: 'audio',
        catalogKind: 'material',
        materialRole: 'audio',
      });
    }
    const created = await this.repository.create({
      actorId,
      sourceWorkId,
      sourceArtifactId,
      presetWorkId,
      presetId,
      presetVersion,
      presetSnapshot: snapshot as unknown as Record<string, unknown>,
      processingSnapshot: {
        ...processingSnapshot,
        transcript: transcript ?? null,
        reusedFromRunId: runId,
      },
      settings: {
        workspace: {
          ...mergeSettings(
            preset.workspace ?? DEFAULT_WORKSPACE_SETTINGS,
            {},
            presetId,
          ),
          autoRender: false,
        },
        layers: preset.layers,
        captions: preset.captions,
      },
      status: preset.captions.enabled && !transcript ? 'recognizing' : 'ready',
      autoRender: false,
      initialScenes: detail.scenes.map(
        ({
          startMs,
          endMs,
          title,
          selected,
          sourceHighlightId,
          sourceHighlightRevision,
        }) => ({
          startMs,
          endMs,
          title,
          selected,
          sourceHighlightId,
          sourceHighlightRevision,
        }),
      ),
    });
    return this.get(created.id, actorId);
  }

  async reselectScenes(actorId: string, runId: string, input: unknown) {
    const body = object(input, 'body');
    const run = await this.repository.get(runId, actorId);
    if (!run) throw new WorkspaceRunError('NOT_FOUND');
    const transcript = this.reselectionTranscript(run);
    if (!transcript)
      throw new WorkspaceRunError('TRANSCRIPT_REQUIRED', 'transcript');
    const settings = settingsFrom(run.settings);
    const selection = {
      sceneCount: positiveInt(body.sceneCount, 'sceneCount'),
      minDurationMs: positiveInt(body.minDurationMs, 'minDurationMs'),
      maxDurationMs: positiveInt(body.maxDurationMs, 'maxDurationMs'),
    };
    validateSelectionRange(selection);
    return this.create(actorId, {
      sourceWorkId: run.sourceWorkId,
      sourceArtifactId: run.sourceArtifactId,
      presetWorkId: run.presetWorkId,
      presetId: run.presetId,
      presetVersion: run.presetVersion,
      settings: {
        ...settings.workspace,
        ...selection,
        autoRender: false,
      },
      captions: settings.captions,
      layers: settings.layers,
      transcript,
      selectionOptions:
        body.selectionOptions ?? run.processingSnapshot.selectionOptions,
    });
  }

  private reselectionTranscript(run: WorkspaceRunRow) {
    const { processingPresetId, processingPresetVersion } =
      this.snapshot(run).preset;
    if (
      getProcessingPreset(processingPresetId, processingPresetVersion).mode ===
      'direct'
    )
      return undefined;
    const transcript = run.processingSnapshot.transcript as
      | { transcriptId?: unknown; revision?: unknown }
      | null
      | undefined;
    if (
      typeof transcript?.transcriptId !== 'string' ||
      !transcript.transcriptId ||
      typeof transcript.revision !== 'number' ||
      !Number.isSafeInteger(transcript.revision) ||
      transcript.revision < 1
    )
      return undefined;
    return {
      transcriptId: transcript.transcriptId,
      revision: transcript.revision,
    };
  }

  private async startEpisodeSelection(
    run: WorkspaceRunRow,
    actorId: string,
    transcriptId: string,
    revision: number,
  ): Promise<void> {
    const snapshot = this.snapshot(run);
    const settings = settingsFrom(run.settings).workspace;
    const recipe = getRecipe(snapshot.preset.processingPresetId);
    const genre =
      recipe.recipeId === 'standup-highlights-v1' ? 'standup' : 'series';
    const selectionOptions = parseEpisodeSelectionOptions(
      run.processingSnapshot.selectionOptions,
    );
    const accepted = await this.episodeSelections.enqueue(
      run.sourceWorkId,
      actorId,
      {
        sourceArtifactId: run.sourceArtifactId,
        transcriptId,
        revision,
        genre,
        recipeId: recipe.recipeId,
        recipePromptFingerprint: recipePromptFingerprint(recipe),
        framing: 'center',
        count: Math.min(settings.sceneCount, 10),
        minSeconds: settings.minDurationMs / 1000,
        maxSeconds: settings.maxDurationMs / 1000,
        ...(selectionOptions ? { selectionOptions } : {}),
      },
      run.selectionRequestKey ?? `workspace-selection-${run.id}`,
    );
    await this.repository.setSelectionRun(run.id, actorId, accepted.runId, {
      transcriptId,
      revision,
    });
  }

  async patchScenes(actorId: string, runId: string, input: unknown) {
    const body = object(input, 'body');
    const allowed = ['settings', 'layers', 'captions', 'scenes'];
    const unexpected = Object.keys(body).find((key) => !allowed.includes(key));
    if (unexpected) throw new WorkspaceRunError('INVALID_REQUEST', unexpected);
    if (
      body.scenes !== undefined &&
      (!Array.isArray(body.scenes) || body.scenes.length === 0)
    )
      throw new WorkspaceRunError('INVALID_REQUEST', 'scenes');
    const detail = await this.repository.detail(runId, actorId);
    if (!detail) throw new WorkspaceRunError('NOT_FOUND');
    const snapshot = this.snapshot(detail.run);
    let runSettings = settingsFrom(detail.run.settings);
    if (
      body.settings !== undefined ||
      body.layers !== undefined ||
      body.captions !== undefined
    ) {
      const workspace =
        body.settings === undefined
          ? runSettings.workspace
          : mergeSettings(
              runSettings.workspace,
              settingsPatch(body.settings),
              snapshot.preset.id,
            );
      const layers = parseLayers(
        body.layers,
        runSettings.layers,
        snapshot.preset,
      );
      const captions = this.parseCaptions(body.captions, runSettings.captions);
      runSettings = { workspace, layers, captions };
      await this.linkMaterials(actorId, detail.run.sourceWorkId, layers);
      const renderSettingsChanged =
        body.layers !== undefined ||
        body.captions !== undefined ||
        (body.settings !== undefined &&
          [
            'layout',
            'captionStyle',
            'insertAtMs',
            'insertKeyColor',
            'insertRect',
            'insertFreezeBlur',
            'bannerRect',
            'bannerKeyColor',
          ].some((field) =>
            Object.hasOwn(body.settings as Record<string, unknown>, field),
          ));
      if (
        !(await this.repository.updateSettings(
          runId,
          actorId,
          runSettings as unknown as Record<string, unknown>,
          renderSettingsChanged,
        ))
      )
        throw new WorkspaceRunError('RUN_NOT_EDITABLE');
    }
    const parsed: Array<{
      id: string;
      patch: Parameters<SqlWorkspaceRunRepository['updateScene']>[3];
    }> = [];
    const seen = new Set<string>();
    for (const [index, raw] of ((body.scenes ?? []) as unknown[]).entries()) {
      const sceneBody = object(raw, `scenes.${index}`);
      const sceneId = text(sceneBody.id, `scenes.${index}.id`);
      if (seen.has(sceneId))
        throw new WorkspaceRunError('DUPLICATE_SCENE', `scenes.${index}.id`);
      seen.add(sceneId);
      const current = detail.scenes.find((item) => item.id === sceneId);
      if (!current) throw new WorkspaceRunError('SCENE_NOT_FOUND');
      const allowed = [
        'id',
        'selected',
        'startMs',
        'endMs',
        'title',
        'overrides',
      ];
      const unexpected = Object.keys(sceneBody).find(
        (key) => !allowed.includes(key),
      );
      if (unexpected)
        throw new WorkspaceRunError(
          'INVALID_REQUEST',
          `scenes.${index}.${unexpected}`,
        );
      const startMs = sceneBody.startMs ?? current.startMs;
      const endMs = sceneBody.endMs ?? current.endMs;
      if (
        !Number.isSafeInteger(startMs) ||
        !Number.isSafeInteger(endMs) ||
        (startMs as number) < 0 ||
        (endMs as number) <= (startMs as number)
      )
        throw new WorkspaceRunError('INVALID_SCENE_RANGE', `scenes.${index}`);
      const sourceLink = (
        await this.artifacts.list(detail.run.sourceWorkId, actorId)
      ).find(({ artifact }) => artifact.id === detail.run.sourceArtifactId);
      const sourceProbe = sourceLink ? parseProbe(sourceLink) : undefined;
      if (
        typeof sourceProbe?.durationMs === 'number' &&
        (endMs as number) > sourceProbe.durationMs
      )
        throw new WorkspaceRunError(
          'INVALID_SCENE_RANGE',
          `scenes.${index}.endMs`,
        );
      if (
        sceneBody.selected !== undefined &&
        typeof sceneBody.selected !== 'boolean'
      )
        throw new WorkspaceRunError(
          'INVALID_REQUEST',
          `scenes.${index}.selected`,
        );
      if (
        sceneBody.title !== undefined &&
        sceneBody.title !== null &&
        (typeof sceneBody.title !== 'string' || sceneBody.title.length > 120)
      )
        throw new WorkspaceRunError('INVALID_REQUEST', `scenes.${index}.title`);
      const patchOverrides =
        sceneBody.overrides === undefined
          ? undefined
          : sceneOverrides(sceneBody.overrides);
      const effectiveOverrides =
        patchOverrides && Object.keys(patchOverrides).length
          ? this.resolveOverrides(snapshot.preset, runSettings, patchOverrides)
          : undefined;
      if (effectiveOverrides) {
        await this.linkMaterials(
          actorId,
          detail.run.sourceWorkId,
          effectiveOverrides.layers,
        );
        if (effectiveOverrides.audioMix?.music) {
          await this.mediaCatalog.linkToWork({
            actorId,
            workId: detail.run.sourceWorkId,
            artifactId: effectiveOverrides.audioMix.music.artifactId,
            role: 'audio',
            catalogKind: 'material',
            materialRole: 'audio',
          });
        }
      }
      const overrides = effectiveOverrides
        ? {
            settings: effectiveOverrides.workspace,
            layers: effectiveOverrides.layers,
            captions: effectiveOverrides.captions,
            ...(patchOverrides?.audioMix !== undefined
              ? { audioMix: effectiveOverrides.audioMix }
              : {}),
            ...(patchOverrides?.renderProfile !== undefined
              ? { renderProfile: effectiveOverrides.renderProfile }
              : {}),
          }
        : patchOverrides;
      parsed.push({
        id: sceneId,
        patch: {
          ...(sceneBody.selected === undefined
            ? {}
            : { selected: sceneBody.selected as boolean }),
          ...(sceneBody.startMs === undefined
            ? {}
            : { startMs: startMs as number }),
          ...(sceneBody.endMs === undefined ? {} : { endMs: endMs as number }),
          ...(sceneBody.title === undefined
            ? {}
            : { title: sceneBody.title as string | null }),
          ...(overrides === undefined
            ? {}
            : { overrides: overrides as unknown as Record<string, unknown> }),
        },
      });
    }
    if (!(await this.repository.updateScenes(runId, actorId, parsed)))
      throw new WorkspaceRunError('SCENE_NOT_EDITABLE');
    const transcript = detail.run.processingSnapshot.transcript as
      | { transcriptId: string; revision: number }
      | null
      | undefined;
    const directNeedsTranscript =
      (detail.run.processingSnapshot.mode === 'direct' ||
        detail.run.processingSnapshot.reusedFromRunId) &&
      !transcript &&
      (runSettings.captions.enabled ||
        detail.scenes.some((scene) => {
          const patch = parsed.find((item) => item.id === scene.id)?.patch;
          const overrides = patch?.overrides ?? scene.overrides;
          return this.resolveOverrides(snapshot.preset, runSettings, overrides)
            .captions.enabled;
        }));
    if (
      directNeedsTranscript &&
      !(await this.repository.requireDirectRecognition(runId, actorId))
    )
      throw new WorkspaceRunError('RUN_NOT_EDITABLE');
    await this.repository.refreshStatus(runId);
    return this.get(runId, actorId);
  }

  async renderSelected(actorId: string, runId: string, sceneIds?: unknown) {
    const detail = await this.repository.detail(runId, actorId);
    if (!detail) throw new WorkspaceRunError('NOT_FOUND');
    if (
      detail.run.status === 'selecting' ||
      detail.run.status === 'recognizing'
    )
      throw new WorkspaceRunError('SCENES_NOT_READY');
    const selectedIds =
      sceneIds === undefined
        ? detail.scenes
            .filter((scene) => scene.selected)
            .map((scene) => scene.id)
        : Array.isArray(sceneIds)
          ? sceneIds.map((id) => text(id, 'sceneIds'))
          : (() => {
              throw new WorkspaceRunError('INVALID_REQUEST', 'sceneIds');
            })();
    if (selectedIds.length === 0)
      throw new WorkspaceRunError('NO_SELECTED_SCENES');
    const results = [];
    for (const sceneId of selectedIds) {
      const scene = detail.scenes.find((item) => item.id === sceneId);
      if (!scene?.selected) throw new WorkspaceRunError('SCENE_NOT_SELECTED');
      if (scene.status === 'completed') {
        results.push({
          sceneId,
          status: 'completed',
          artifactId: scene.artifactId,
        });
        continue;
      }
      if (
        (scene.status === 'queued' && scene.renderRunId) ||
        scene.status === 'rendering'
      ) {
        results.push({
          sceneId,
          status: scene.status,
          runId: scene.renderRunId,
        });
        continue;
      }
      try {
        const direct = this.usesDirectRegistration(detail.run, scene);
        results.push(
          direct
            ? await this.registerDirectScene(
                actorId,
                detail.run,
                scene,
                scene.status === 'failed',
              )
            : await this.enqueueScene(
                actorId,
                detail.run,
                scene,
                scene.status === 'failed',
              ),
        );
      } catch (error) {
        const failed = await this.repository.scene(runId, actorId, sceneId);
        if (failed?.status !== 'failed') throw error;
        results.push({
          sceneId,
          status: 'failed',
          errorCode: failed.errorCode,
        });
      }
    }
    return { runId, items: results };
  }

  async cancelRender(actorId: string, runId: string, sceneId: string) {
    return this.db.begin(async (tx) => {
      const [lock] = await tx<{ acquired: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${sceneId}, 0)) AS acquired`;
      if (!lock?.acquired) throw new WorkspaceRunError('SCENE_NOT_RENDERABLE');
      const scene = await this.repository.scene(runId, actorId, sceneId);
      if (!scene) throw new WorkspaceRunError('SCENE_NOT_FOUND');
      if (scene.status !== 'queued' && scene.status !== 'rendering')
        throw new WorkspaceRunError('SCENE_NOT_RENDERABLE');
      const steps = await this.db<{ id: string }[]>`
        SELECT ps.id FROM pipeline_steps ps
        JOIN pipeline_runs pr ON pr.id = ps.run_id
        WHERE ps.stage = 'render' AND pr.initiator_id = ${actorId}
          AND (pr.id = ${scene.renderRunId} OR (
            ${scene.renderRunId}::text IS NULL
            AND pr.request_payload->>'workspaceRunId' = ${runId}
            AND pr.request_payload->>'workspaceRunSceneId' = ${sceneId}
            AND ps.status IN ('pending', 'queued', 'running', 'waiting_manual', 'waiting_review')
          ))`;
      const state = new PipelineStepStateService(this.db);
      try {
        for (const step of steps) await state.cancel(step.id);
      } catch (error) {
        if (error instanceof PipelineStepTransitionError)
          throw new WorkspaceRunError('SCENE_NOT_RENDERABLE');
        throw error;
      }
      if (
        !scene.renderRunId &&
        !(await this.repository.cancelUnattachedRender(scene, actorId))
      )
        throw new WorkspaceRunError('SCENE_NOT_RENDERABLE');
      await this.repository.refreshStatus(runId);
      return this.get(runId, actorId);
    });
  }

  async retryScene(actorId: string, runId: string, sceneId: string) {
    const detail = await this.repository.detail(runId, actorId);
    if (!detail) throw new WorkspaceRunError('NOT_FOUND');
    const scene = detail.scenes.find((item) => item.id === sceneId);
    if (!scene) throw new WorkspaceRunError('SCENE_NOT_FOUND');
    if (scene.status !== 'failed')
      throw new WorkspaceRunError('SCENE_NOT_FAILED');
    return this.usesDirectRegistration(detail.run, scene)
      ? this.registerDirectScene(actorId, detail.run, scene, true)
      : this.enqueueScene(actorId, detail.run, scene, true);
  }

  async retryOperation(actorId: string, runId: string, operationId: string) {
    const run = await this.repository.get(runId, actorId);
    if (!run) throw new WorkspaceRunError('NOT_FOUND');
    if (operationId === 'recognition') {
      if (!(await this.repository.retryRecognition(runId, actorId)))
        throw new WorkspaceRunError('OPERATION_NOT_RETRYABLE');
      return this.get(runId, actorId);
    }
    if (operationId === 'selection') {
      if (!run.selectionRunId)
        throw new WorkspaceRunError('OPERATION_NOT_RETRYABLE');
      const selectionStatus = await this.repository.pipelineStatus(
        run.selectionRunId,
        actorId,
      );
      if (
        !selectionStatus ||
        !['failed', 'cancelled'].includes(selectionStatus.status)
      )
        throw new WorkspaceRunError('OPERATION_NOT_RETRYABLE');
      const transcript = run.processingSnapshot.transcript as
        | { transcriptId: string; revision: number }
        | null
        | undefined;
      if (
        !transcript?.transcriptId ||
        !Number.isSafeInteger(transcript.revision)
      )
        throw new WorkspaceRunError('TRANSCRIPT_REQUIRED');
      const requestKey = `workspace-selection-${run.id}-${randomUUID()}`;
      if (!(await this.repository.retrySelection(runId, actorId, requestKey)))
        throw new WorkspaceRunError('OPERATION_NOT_RETRYABLE');
      const retryRun = await this.repository.get(runId, actorId);
      if (!retryRun) throw new WorkspaceRunError('NOT_FOUND');
      await this.startEpisodeSelection(
        retryRun,
        actorId,
        transcript.transcriptId,
        transcript.revision,
      );
      return this.get(runId, actorId);
    }
    return this.retryScene(actorId, runId, operationId);
  }

  async previewInput(actorId: string, runId: string, sceneId: string) {
    const detail = await this.repository.detail(runId, actorId);
    if (!detail) throw new WorkspaceRunError('NOT_FOUND');
    const scene = detail.scenes.find((item) => item.id === sceneId);
    if (!scene) throw new WorkspaceRunError('SCENE_NOT_FOUND');
    return {
      workId: detail.run.sourceWorkId,
      sourceArtifactId: detail.run.sourceArtifactId,
      startMs: scene.startMs,
      endMs: scene.endMs,
    };
  }

  async previewScene(
    actorId: string,
    runId: string,
    sceneId: string,
    draft?: unknown,
  ) {
    const detail = await this.repository.detail(runId, actorId);
    if (!detail) throw new WorkspaceRunError('NOT_FOUND');
    const scene = detail.scenes.find((item) => item.id === sceneId);
    if (!scene) throw new WorkspaceRunError('SCENE_NOT_FOUND');
    const request = draft === undefined ? {} : object(draft, 'body');
    const startMs = request.startMs ?? scene.startMs;
    const endMs = request.endMs ?? scene.endMs;
    if (
      typeof startMs !== 'number' ||
      typeof endMs !== 'number' ||
      !Number.isSafeInteger(startMs) ||
      !Number.isSafeInteger(endMs) ||
      startMs < 0 ||
      endMs <= startMs
    )
      throw new WorkspaceRunError('INVALID_SCENE_RANGE');
    const snapshot = this.snapshot(detail.run);
    const runSettings = settingsFrom(detail.run.settings);
    const override = this.resolveOverrides(
      snapshot.preset,
      runSettings,
      request.overrides ?? scene.overrides,
    );
    const transcript = detail.run.processingSnapshot.transcript as
      | { transcriptId: string; revision: number }
      | null
      | undefined;
    if (override.captions.enabled && !transcript)
      throw new WorkspaceRunError('TRANSCRIPT_REQUIRED', 'transcript');
    if (request.overrides !== undefined) {
      await this.linkMaterials(
        actorId,
        detail.run.sourceWorkId,
        override.layers,
      );
      if (override.audioMix?.music)
        await this.mediaCatalog.linkToWork({
          actorId,
          workId: detail.run.sourceWorkId,
          artifactId: override.audioMix.music.artifactId,
          role: 'audio',
          catalogKind: 'material',
          materialRole: 'audio',
        });
    }
    const preset: RenderPreset = {
      ...snapshot.preset,
      layers: override.layers,
      workspace: override.workspace,
      captions: override.captions,
      audioMix: override.audioMix,
      renderProfile: 'vertical-360-preview',
    };
    const links = await this.artifacts.list(detail.run.sourceWorkId, actorId);
    const materials = new Map(
      links.map(({ artifact, link }) => {
        const probe = link.metadata.probe as NormalizedMediaProbe | undefined;
        return [
          artifact.id,
          {
            kind:
              link.role === 'image'
                ? ('image' as const)
                : link.role === 'audio'
                  ? ('audio' as const)
                  : ('video' as const),
            durationMs: probe?.durationMs ?? null,
            videoEndMs: videoTimelineEndMs(probe),
            sha256: artifact.sha256,
            hasAudio: Boolean(
              probe?.streams?.some((stream) => stream.kind === 'audio'),
            ),
            mediaType: artifact.mediaType ?? null,
          },
        ] as const;
      }),
    );
    const options = workspaceRenderOptions(preset, materials, {
      startMs,
      endMs,
    });
    const { captionStyle: previewCaptionStyle, ...previewOptions } = options;
    const untimedCaptionCues =
      previewCaptionStyle?.singleWord && preset.captions.enabled && transcript
        ? await this.transcripts.hasUntimedWords(
            detail.run.sourceWorkId,
            actorId,
            transcript.transcriptId,
            transcript.revision,
            { startMs, endMs },
          )
        : undefined;
    const accepted = await this.backgroundRenders.enqueue(
      detail.run.sourceWorkId,
      actorId,
      {
        sourceArtifactId: detail.run.sourceArtifactId,
        startMs,
        endMs,
        profile: 'vertical-360-preview',
        ...(preset.captions.enabled && transcript
          ? { captions: transcript }
          : {}),
        ...(previewCaptionStyle && transcript
          ? { captionStyle: previewCaptionStyle }
          : {}),
        ...previewOptions,
        ...playbackFilters(
          override.workspace,
          scene.id,
          Math.max(
            1,
            scene.renderGeneration +
              (scene.status === 'completed' &&
              (request.overrides !== undefined ||
                startMs !== scene.startMs ||
                endMs !== scene.endMs)
                ? 1
                : 0),
          ),
        ),
        idempotencyKey: `workspace-preview-${randomUUID()}`,
      },
      { workspacePreview: true },
    );
    return {
      ...accepted,
      ...(untimedCaptionCues ? { untimedCaptionCues } : {}),
    };
  }

  async selectionCompleted(
    pipelineRunId: string,
    _workId: string,
    actorId: string,
    selected: readonly HighlightScene[],
  ): Promise<boolean> {
    const owner = await this.repository.selectionOwner(pipelineRunId);
    if (!owner || owner.actorId !== actorId) return false;
    const autoRender = await this.repository.addSelectionScenes(
      owner.id,
      actorId,
      pipelineRunId,
      selected.map(sceneInput),
    );
    if (!autoRender) return true;
    const detail = await this.repository.detail(owner.id, actorId);
    if (!detail) return false;
    for (const scene of detail.scenes.filter((item) => item.selected)) {
      try {
        await this.enqueueScene(actorId, detail.run, scene, false);
      } catch (error) {
        const code =
          error instanceof Error && error.message.trim()
            ? error.message.slice(0, 120)
            : 'WORKSPACE_RENDER_ENQUEUE_FAILED';
        await this.repository.failScene(owner.id, scene.id, code);
      }
    }
    return true;
  }

  async renderAcceptedInTransaction(
    tx: TransactionSql,
    runId: string,
    sceneId: string,
    artifactId: string,
    versionId: string | null,
  ) {
    await this.repository.acceptedRenderInTransaction(
      tx,
      runId,
      sceneId,
      artifactId,
      versionId,
    );
  }

  async stop(actorId: string, runId: string) {
    if (!(await this.repository.stop(runId, actorId)))
      throw new WorkspaceRunError('RUN_NOT_STOPPABLE');
    return this.get(runId, actorId);
  }

  private async enqueueScene(
    actorId: string,
    run: WorkspaceRunRow,
    scene: WorkspaceRunSceneRow,
    retry: boolean,
  ) {
    return this.db.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${scene.id}, 0))`;
      const reservation = await this.repository.beginRender(
        run.id,
        actorId,
        scene.id,
        retry,
      );
      if (!reservation) throw new WorkspaceRunError('SCENE_NOT_RENDERABLE');
      return this.enqueueReservedScene(actorId, run, reservation);
    });
  }

  private async enqueueReservedScene(
    actorId: string,
    run: WorkspaceRunRow,
    reservation: WorkspaceRunSceneRow,
  ) {
    let accepted: Awaited<ReturnType<BackgroundRenderService['enqueue']>>;
    try {
      const snapshot = this.snapshot(run);
      const runSettings = settingsFrom(run.settings);
      const override = this.resolveOverrides(
        snapshot.preset,
        runSettings,
        reservation.overrides,
      );
      const effectivePreset: RenderPreset = {
        ...snapshot.preset,
        layers: override.layers,
        workspace: override.workspace,
        captions: override.captions,
        audioMix: override.audioMix,
        renderProfile:
          override.renderProfile === PASS_THROUGH_RENDER_PROFILE
            ? 'vertical-1080-v1'
            : override.renderProfile,
      };
      const links = await this.artifacts.list(run.sourceWorkId, actorId);
      const materials = new Map(
        links.map(({ artifact, link }) => {
          const probe = link.metadata.probe as NormalizedMediaProbe | undefined;
          return [
            artifact.id,
            {
              kind:
                link.role === 'image'
                  ? ('image' as const)
                  : link.role === 'audio'
                    ? ('audio' as const)
                    : ('video' as const),
              durationMs: probe?.durationMs ?? null,
              videoEndMs: videoTimelineEndMs(probe),
              sha256: artifact.sha256,
              hasAudio: Boolean(
                probe?.streams?.some((stream) => stream.kind === 'audio'),
              ),
              mediaType: artifact.mediaType ?? null,
            },
          ] as const;
        }),
      );
      const options = workspaceRenderOptions(
        effectivePreset,
        materials,
        reservation,
      );
      const { captionStyle: renderCaptionStyle, ...renderOptions } = options;
      const processing = run.processingSnapshot;
      const transcript = processing.transcript as
        | { transcriptId: string; revision: number }
        | null
        | undefined;
      if (effectivePreset.captions.enabled && !transcript)
        throw new WorkspaceRunError('TRANSCRIPT_REQUIRED', 'transcript');
      const renderBody = {
        sourceArtifactId: run.sourceArtifactId,
        startMs: reservation.startMs,
        endMs: reservation.endMs,
        profile: effectivePreset.renderProfile,
        ...(effectivePreset.captions.enabled && transcript
          ? { captions: transcript }
          : {}),
        ...(renderCaptionStyle && transcript
          ? { captionStyle: renderCaptionStyle }
          : {}),
        ...renderOptions,
        ...playbackFilters(
          override.workspace,
          reservation.id,
          reservation.renderGeneration,
        ),
        idempotencyKey: `workspace-render-${hash({
          runId: run.id,
          sceneId: reservation.id,
          generation: reservation.renderGeneration,
          settings: override,
          startMs: reservation.startMs,
          endMs: reservation.endMs,
        })}`,
      };
      accepted = await this.backgroundRenders.enqueue(
        run.sourceWorkId,
        actorId,
        renderBody,
        { workspaceRunId: run.id, workspaceRunSceneId: reservation.id },
      );
    } catch (error) {
      const code =
        error instanceof Error
          ? error.message.slice(0, 120)
          : 'WORKSPACE_RENDER_ENQUEUE_FAILED';
      await this.repository.failScene(run.id, reservation.id, code);
      throw error;
    }
    await this.repository.attachRenderRun(
      run.id,
      reservation.id,
      accepted.runId,
    );
    return {
      sceneId: reservation.id,
      runId: accepted.runId,
      status: accepted.status,
    };
  }

  private async registerDirectScene(
    actorId: string,
    run: WorkspaceRunRow,
    scene: WorkspaceRunSceneRow,
    retry: boolean,
  ) {
    return this.db.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${scene.id}, 0))`;
      const reservation = await this.repository.beginRender(
        run.id,
        actorId,
        scene.id,
        retry,
      );
      if (!reservation) throw new WorkspaceRunError('SCENE_NOT_RENDERABLE');
      const source = (
        await this.artifacts.list(run.sourceWorkId, actorId)
      ).find(({ artifact }) => artifact.id === run.sourceArtifactId);
      const durationMs = source ? parseProbe(source)?.durationMs : null;
      if (
        !source ||
        typeof durationMs !== 'number' ||
        reservation.startMs !== 0 ||
        reservation.endMs !== durationMs
      )
        return this.enqueueReservedScene(actorId, run, reservation);
      const clipId = `workspace-${run.id}-${scene.id}`;
      try {
        const result = await this.directClips.register({
          workId: run.sourceWorkId,
          actorId,
          artifactId: run.sourceArtifactId,
          clipId,
        });
        await this.repository.directRenderAccepted(
          run.id,
          scene.id,
          result.version.artifactId,
          result.version.id,
        );
        return {
          sceneId: scene.id,
          status: 'completed',
          artifactId: result.version.artifactId,
          versionId: result.version.id,
        };
      } catch (error) {
        if (
          error instanceof DirectClipError &&
          (error.code === 'INCOMPATIBLE_SOURCE' ||
            (error.code === 'REGISTRATION_CONFLICT' &&
              (await this.repository.sourceLinkHasDifferentClip(
                source.link.id,
                clipId,
              ))))
        )
          return this.enqueueReservedScene(actorId, run, reservation);
        const code =
          error instanceof Error && error.message.trim()
            ? error.message.slice(0, 120)
            : 'DIRECT_CLIP_FAILED';
        await this.repository.failScene(run.id, scene.id, code);
        throw error;
      }
    });
  }

  private resolveOverrides(
    preset: RenderPreset,
    base: ResolvedRunSettings,
    raw: unknown,
  ): ResolvedRunSettings & Pick<RenderPreset, 'audioMix' | 'renderProfile'> {
    const patch = sceneOverrides(raw);
    const workspace = patch.settings
      ? mergeSettings(base.workspace, patch.settings, preset.id)
      : base.workspace;
    const layers = parseLayers(patch.layers, base.layers, preset);
    const captions = this.parseCaptions(patch.captions, base.captions);
    const renderProfile = patch.renderProfile ?? preset.renderProfile;
    if (
      renderProfile !== PASS_THROUGH_RENDER_PROFILE &&
      !Object.hasOwn(RENDER_PROFILES, renderProfile)
    )
      throw new WorkspaceRunError(
        'UNSUPPORTED_RENDER_PROFILE',
        'renderProfile',
      );
    let audioMix = preset.audioMix;
    if (patch.audioMix !== undefined) {
      try {
        audioMix = parseRenderPreset({
          ...preset,
          audioMix: patch.audioMix,
        }).audioMix;
      } catch {
        throw new WorkspaceRunError('INVALID_REQUEST', 'overrides.audioMix');
      }
    }
    return { workspace, layers, captions, audioMix, renderProfile };
  }

  private usesDirectRegistration(
    run: WorkspaceRunRow,
    scene: WorkspaceRunSceneRow,
  ): boolean {
    const preset = this.snapshot(run).preset;
    const effective = this.resolveOverrides(
      preset,
      settingsFrom(run.settings),
      scene.overrides,
    );
    return workspaceDirectUsesPassThrough(
      {
        ...preset,
        audioMix: effective.audioMix,
        renderProfile: effective.renderProfile,
      },
      effective.workspace,
      effective.layers,
      effective.captions,
    );
  }

  private async linkMaterials(
    actorId: string,
    workId: string,
    layers: readonly RenderLayerRef[],
  ): Promise<void> {
    for (const layer of layers)
      await this.mediaCatalog.linkToWork({
        actorId,
        workId,
        artifactId: layer.artifactId,
        catalogKind: 'material',
        materialRole: layer.role === 'insert' ? 'midroll' : layer.role,
      });
  }

  private parseCaptions(
    value: unknown,
    fallback: RenderPreset['captions'],
  ): RenderPreset['captions'] {
    if (value === undefined) return fallback;
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).some((key) => !['enabled', 'styleId'].includes(key))
    )
      throw new WorkspaceRunError('INVALID_CAPTIONS', 'captions');
    const raw = value as Record<string, unknown>;
    if (
      typeof raw.enabled !== 'boolean' ||
      (raw.styleId !== null && typeof raw.styleId !== 'string')
    )
      throw new WorkspaceRunError('INVALID_CAPTIONS', 'captions');
    return { enabled: raw.enabled, styleId: raw.styleId as string | null };
  }

  private snapshot(run: WorkspaceRunRow): RenderPresetSnapshot {
    const value = run.presetSnapshot as unknown as RenderPresetSnapshot;
    if (
      !value?.preset ||
      value.id !== run.presetId ||
      value.version !== run.presetVersion
    )
      throw new WorkspaceRunError('INVALID_PRESET_SNAPSHOT');
    return value;
  }

  private summary(run: WorkspaceRunRow) {
    const settings = run.settings.workspace as WorkspacePresetSettings;
    const preset = this.snapshot(run).preset;
    return {
      id: run.id,
      sourceWorkId: run.sourceWorkId,
      sourceArtifactId: run.sourceArtifactId,
      sourceTitle: run.sourceTitle,
      presetWorkId: run.presetWorkId,
      presetId: run.presetId,
      presetVersion: run.presetVersion,
      presetName: preset.workspace?.title || preset.id,
      title: settings.title,
      status: run.status,
      autoRender: run.autoRender,
      sceneCount: run.sceneCount,
      completedSceneCount: run.completedSceneCount,
      failedSceneCount: run.failedSceneCount,
      progress: this.progress(run),
      selectionRunId: run.selectionRunId,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    };
  }

  private progress(run: WorkspaceRunRow) {
    const {
      status,
      asrTiming,
      asrStartedAt,
      renderStartedAt,
      renderRemainingMs,
    } = run;
    if (
      status !== 'recognizing' &&
      status !== 'selecting' &&
      status !== 'rendering'
    )
      return null;
    const now = Date.now();
    let remainingMs: number | null = null;
    if (
      status === 'recognizing' &&
      asrTiming &&
      asrStartedAt &&
      asrTiming.processedAudioMs > 0
    ) {
      const estimatedTotalMs =
        (asrTiming.elapsedMs * asrTiming.remainingAudioMs) /
        asrTiming.processedAudioMs;
      const left = estimatedTotalMs - (now - asrStartedAt.getTime());
      if (left > 0) remainingMs = left;
    } else if (status === 'rendering') {
      if (renderRemainingMs && renderRemainingMs > 0)
        remainingMs = renderRemainingMs;
    }
    return {
      elapsedMs: Math.max(
        0,
        now - (renderStartedAt ?? run.createdAt).getTime(),
      ),
      remainingMs,
    };
  }

  private sceneView(scene: WorkspaceRunSceneRow) {
    return {
      id: scene.id,
      ordinal: scene.ordinal,
      sourceHighlightId: scene.sourceHighlightId,
      sourceHighlightRevision: scene.sourceHighlightRevision,
      startMs: scene.startMs,
      endMs: scene.endMs,
      title: scene.title,
      selected: scene.selected,
      overrides: scene.overrides,
      status: scene.status,
      renderRunId: scene.renderRunId,
      artifactId: scene.artifactId,
      versionId: scene.versionId,
      errorCode: scene.errorCode,
      updatedAt: scene.updatedAt,
    };
  }
}
