import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { Sql } from 'postgres';
import {
  PASS_THROUGH_RENDER_PROFILE,
  parseRenderPreset,
} from '../../modules/catalog/render-preset.js';
import { DEFAULT_WORKSPACE_SETTINGS } from '../../modules/catalog/workspace-preset-settings.js';
import { DirectClipError } from '../../modules/clips/direct/direct-clip.js';
import type {
  WorkspaceRunRow,
  WorkspaceRunSceneRow,
} from '../storage/sql-workspace-run-repository.js';
import { playbackFilters } from './render-effects.js';
import {
  WorkspaceRunsService,
  workspaceDirectUsesPassThrough,
  workspaceProcessingSnapshot,
} from './runs.js';

const directPreset = parseRenderPreset({
  id: 'funny-default',
  version: 1,
  processingPresetId: 'funny-direct-v1',
  processingPresetVersion: 1,
  renderProfile: PASS_THROUGH_RENDER_PROFILE,
  layers: [],
  captions: { enabled: false, styleId: null },
  audioMix: null,
});
const styledDirectPreset = parseRenderPreset({
  id: 'funny-styled',
  version: 1,
  processingPresetId: 'funny-direct-v1',
  processingPresetVersion: 1,
  renderProfile: PASS_THROUGH_RENDER_PROFILE,
  layers: [
    {
      role: 'background',
      artifactId: 'background-1',
      sha256: 'a'.repeat(64),
      startMs: null,
      endMs: null,
    },
  ],
  captions: { enabled: true, styleId: 'default' },
  audioMix: {
    source: {
      gainDb: 0,
      normalize: false,
      levelChanges: [],
      muteIntervals: [],
      fades: [],
    },
    music: {
      artifactId: 'music-1',
      sha256: 'b'.repeat(64),
      offsetMs: 0,
      loop: true,
      gainDb: -6,
      ducking: null,
    },
  },
});

test('samples a nonzero pitch for every render generation with or without picture variation', () => {
  const sceneId = 'de4c1511-ec0a-4183-8edf-7440e13b5dd4';
  const settings = {
    ...DEFAULT_WORKSPACE_SETTINGS,
    varyVideo: true,
    playback: { speed: 0.95, pitchSemitones: 1 },
  };
  const samples = Array.from({ length: 100 }, (_, index) => {
    const generation = index + 1;
    const { playback, videoVariation } = playbackFilters(
      undefined,
      sceneId,
      generation,
    );
    assert.equal(playback.speed, 1);
    assert.equal(playback.audioProfile, 'room-v1');
    assert.equal(videoVariation, undefined);
    const magnitude = Math.abs(playback.pitchSemitones);
    assert.ok(magnitude >= 0.4 && magnitude <= 0.7);

    const styled = playbackFilters(settings, sceneId, generation);
    assert.deepEqual(styled.playback, { ...playback, speed: 0.95 });
    assert.deepEqual(styled, playbackFilters(settings, sceneId, generation));
    return playback.pitchSemitones;
  });
  assert.ok(samples.some((pitch) => pitch > 0));
  assert.ok(samples.some((pitch) => pitch < 0));
  assert.ok(new Set(samples).size > 2);
});

test('direct workspace pass-through is limited to the unstyled pass-through profile', () => {
  assert.equal(
    workspaceDirectUsesPassThrough(
      directPreset,
      DEFAULT_WORKSPACE_SETTINGS,
      [],
      directPreset.captions,
    ),
    true,
  );

  assert.equal(
    workspaceDirectUsesPassThrough(
      directPreset,
      DEFAULT_WORKSPACE_SETTINGS,
      [],
      { enabled: true, styleId: null },
    ),
    false,
  );
  assert.equal(
    workspaceDirectUsesPassThrough(
      styledDirectPreset,
      DEFAULT_WORKSPACE_SETTINGS,
      styledDirectPreset.layers,
      styledDirectPreset.captions,
    ),
    false,
  );
  assert.equal(
    workspaceDirectUsesPassThrough(
      directPreset,
      {
        ...DEFAULT_WORKSPACE_SETTINGS,
        layout: { ...DEFAULT_WORKSPACE_SETTINGS.layout, kind: 'circle' },
      },
      [],
      directPreset.captions,
    ),
    false,
  );
  assert.equal(
    workspaceDirectUsesPassThrough(
      { ...directPreset, renderProfile: 'vertical-1080-v1' },
      DEFAULT_WORKSPACE_SETTINGS,
      [],
      directPreset.captions,
    ),
    false,
  );
});

test('workspace recipe snapshot records its validated prompt fingerprint', () => {
  const reality = parseRenderPreset({
    id: 'reality-highlights-v1',
    version: 1,
    processingPresetId: 'reality-highlights-v1',
    processingPresetVersion: 1,
    renderProfile: 'vertical-1080-v1',
    layers: [],
    captions: { enabled: false, styleId: null },
    audioMix: null,
  });
  const snapshot = workspaceProcessingSnapshot(reality);
  const recipe = snapshot.recipe as {
    recipeId: string;
    presetVersion: number;
    promptFingerprint: string;
  };
  assert.equal(recipe.recipeId, 'reality-highlights-v1');
  assert.equal(recipe.presetVersion, 1);
  assert.match(recipe.promptFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(
    recipe.promptFingerprint,
    createHash('sha256')
      .update(
        JSON.stringify(
          'Select self-contained moments from a reality show or talk format in Russian. Keep the setup, the reaction, and a short dramatic beat. Long service pauses and announcements may be trimmed; never cut in the middle of a replica without a proven boundary. Do not mix unrelated scenes into one highlight.',
        ),
      )
      .digest('hex'),
  );
});

const directDurationMs = 166_000;

function makeArtifactLink(
  artifactId: string,
  role: 'video' | 'image' | 'audio',
  mediaType: string,
  sha256: string,
) {
  return {
    artifact: {
      id: artifactId,
      storageKey: `/objects/${artifactId}`,
      sizeBytes: 100,
      sha256,
      kind: role,
      mediaType,
    },
    link: {
      id: `link-${artifactId}`,
      workId: 'direct-work',
      artifactId,
      role,
      origin: 'upload' as const,
      originRef: null,
      filename: `${artifactId}.${role === 'video' ? 'mp4' : role === 'image' ? 'png' : 'mp3'}`,
      actorId: 'direct-actor',
      metadata:
        role === 'video'
          ? {
              probe: {
                durationMs: directDurationMs,
                streams: [{ kind: 'video' }, { kind: 'audio' }],
              },
            }
          : { probe: { durationMs: role === 'audio' ? 45_000 : null } },
      createdAt: new Date().toISOString(),
    },
  };
}

async function dispatchDirectRun(
  preset: typeof directPreset,
  directError?: DirectClipError,
  overrides?: WorkspaceRunSceneRow['overrides'],
) {
  const scene: WorkspaceRunSceneRow = {
    id: 'scene-direct',
    runId: 'run-direct',
    ordinal: 1,
    sourceHighlightId: null,
    sourceHighlightRevision: null,
    startMs: 0,
    endMs: directDurationMs,
    title: null,
    selected: true,
    overrides: overrides ?? {},
    status: 'selected',
    renderRunId: null,
    renderGeneration: 0,
    artifactId: null,
    versionId: null,
    errorCode: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const run: WorkspaceRunRow = {
    id: 'run-direct',
    actorId: 'direct-actor',
    sourceWorkId: 'direct-work',
    sourceTitle: 'Ready comedy video',
    sourceArtifactId: 'source-video',
    presetWorkId: 'direct-work',
    presetId: preset.id,
    presetVersion: preset.version,
    presetSnapshot: {
      id: preset.id,
      version: preset.version,
      fingerprint: 'f'.repeat(64),
      preset,
    },
    processingSnapshot: {
      mode: 'direct',
      transcript: { transcriptId: 'transcript-direct', revision: 1 },
    },
    settings: {
      workspace: {
        ...(preset.workspace ?? DEFAULT_WORKSPACE_SETTINGS),
        title: preset.workspace?.title || 'Direct run',
      },
      layers: preset.layers,
      captions: preset.captions,
    },
    selectionRunId: null,
    selectionRequestKey: null,
    recognitionRunId: null,
    recognitionGeneration: 1,
    recognitionErrorCode: null,
    autoRender: false,
    status: 'ready',
    sceneCount: 1,
    completedSceneCount: 0,
    failedSceneCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const calls: Record<string, unknown>[] = [];
  let directCalls = 0;
  const repository = {
    currentScene: scene,
    async detail() {
      return {
        run,
        scenes: overrides
          ? [this.currentScene, { ...scene, id: 'other-scene', overrides: {} }]
          : [this.currentScene],
      };
    },
    async beginRender() {
      return {
        ...this.currentScene,
        status: 'queued' as const,
        renderGeneration: 1,
      };
    },
    async attachRenderRun() {},
    async failScene(_runId: string, _sceneId: string, errorCode: string) {
      this.currentScene = { ...scene, status: 'failed', errorCode };
    },
    async scene() {
      return this.currentScene;
    },
    async directRenderAccepted() {},
  };
  const artifacts = [
    makeArtifactLink('source-video', 'video', 'video/mp4', 'a'.repeat(64)),
    makeArtifactLink('background-image', 'image', 'image/png', 'b'.repeat(64)),
    makeArtifactLink('music-track', 'audio', 'audio/mpeg', 'c'.repeat(64)),
  ];
  const service = new WorkspaceRunsService(
    {
      begin: (operation: (tx: () => Promise<unknown[]>) => unknown) =>
        operation(async () => []),
    } as unknown as Sql,
    {
      async hasWork() {
        return true;
      },
    } as never,
    {
      async list() {
        return artifacts;
      },
    } as never,
    {
      async get() {
        return null;
      },
    } as never,
    {
      async linkToWork() {
        return artifacts[0];
      },
    } as never,
    {
      async enqueue() {
        throw new Error('unexpected episode selection');
      },
    } as never,
    {
      async enqueue(_workId: string, _actorId: string, body: unknown) {
        calls.push(body as Record<string, unknown>);
        return {
          runId: 'render-run',
          stepId: 'render-step',
          status: 'queued',
          statusUrl: '/status',
        };
      },
    } as never,
    {
      async register() {
        directCalls += 1;
        if (directError) throw directError;
        throw new Error('unexpected direct registration');
      },
    } as never,
    { list: async () => [], hasUntimedWords: async () => false },
  );
  (service as unknown as { repository: typeof repository }).repository =
    repository;

  await service.renderSelected(
    'direct-actor',
    run.id,
    overrides ? [scene.id] : undefined,
  );
  return { body: calls[0], directCalls, enqueued: calls.length };
}

test('rendering a single scene applies its new profile and mix without enqueueing siblings', async () => {
  const { body, directCalls, enqueued } = await dispatchDirectRun(
    directPreset,
    undefined,
    {
      renderProfile: 'vertical-1080-v1',
      captions: { enabled: false, styleId: null },
      audioMix: {
        source: {
          gainDb: -6,
          normalize: false,
          levelChanges: [],
          muteIntervals: [],
          fades: [],
        },
        music: null,
      },
    },
  );
  assert.equal(directCalls, 0);
  assert.equal(enqueued, 1);
  assert.ok(body);
  assert.equal(body.profile, 'vertical-1080-v1');
  assert.equal(body.captions, undefined);
  assert.equal(
    (body.audioMix as { source: { gainDb: number } }).source.gainDb,
    -6,
  );
});

test('styled direct run with captions, circle background and music dispatches a vertical render', async () => {
  const preset = parseRenderPreset({
    ...directPreset,
    workspace: {
      ...DEFAULT_WORKSPACE_SETTINGS,
      title: 'Styled direct',
      layout: { ...DEFAULT_WORKSPACE_SETTINGS.layout, kind: 'circle' },
    },
    layers: [
      {
        role: 'background',
        artifactId: 'background-image',
        sha256: 'b'.repeat(64),
        startMs: null,
        endMs: null,
      },
    ],
    captions: { enabled: true, styleId: null },
    audioMix: {
      source: {
        gainDb: 0,
        normalize: false,
        levelChanges: [],
        muteIntervals: [],
        fades: [],
      },
      music: {
        artifactId: 'music-track',
        sha256: 'c'.repeat(64),
        offsetMs: 0,
        loop: true,
        gainDb: -6,
        ducking: null,
      },
    },
  });
  const { body, directCalls } = await dispatchDirectRun(preset);
  assert.equal(directCalls, 0);
  assert.equal(body?.profile, 'vertical-1080-v1');
  assert.equal(body?.startMs, 0);
  assert.equal(body?.endMs, directDurationMs);
  assert.deepEqual(body?.captions, {
    transcriptId: 'transcript-direct',
    revision: 1,
  });
  assert.equal(body?.audioMix !== undefined, true);
  assert.equal((body?.layout as { kind?: string } | undefined)?.kind, 'circle');
});

test('pass-through incompatibility falls back to rendering the same range', async () => {
  const { body, directCalls } = await dispatchDirectRun(
    directPreset,
    new DirectClipError('INCOMPATIBLE_SOURCE'),
  );
  assert.equal(directCalls, 1);
  assert.equal(body?.profile, 'vertical-1080-v1');
  assert.equal(body?.startMs, 0);
  assert.equal(body?.endMs, directDurationMs);
});

test('direct preset with vertical profile is rendered', async () => {
  const preset = { ...directPreset, renderProfile: 'vertical-1080-v1' };
  const { body, directCalls } = await dispatchDirectRun(preset);
  assert.equal(directCalls, 0);
  assert.equal(body?.profile, 'vertical-1080-v1');
  assert.equal(body?.startMs, 0);
  assert.equal(body?.endMs, directDurationMs);
});
