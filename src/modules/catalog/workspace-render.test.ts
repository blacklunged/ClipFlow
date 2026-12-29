import assert from 'node:assert/strict';
import test from 'node:test';
import { CatalogValidationError } from './errors.js';
import {
  createRenderPresetSnapshot,
  parseRenderPreset,
  type RenderPreset,
} from './render-preset.js';
import { DEFAULT_WORKSPACE_SETTINGS } from './workspace-preset-settings.js';
import {
  type WorkspaceMaterial,
  workspaceRenderOptions,
} from './workspace-render.js';

const digest = 'a'.repeat(64);
const preset: RenderPreset = {
  id: 'standup',
  version: 1,
  processingPresetId: 'standup-highlights-v1',
  processingPresetVersion: 1,
  renderProfile: 'vertical-1080-v1',
  layers: [],
  captions: { enabled: false, styleId: null },
  audioMix: null,
};

test('workspace settings preserve the legacy snapshot and fingerprint changes', () => {
  const legacy = createRenderPresetSnapshot(parseRenderPreset(preset));
  assert.deepEqual(legacy.preset, preset);
  const workspace = { ...DEFAULT_WORKSPACE_SETTINGS, title: 'Монтаж стендапа' };
  const draft = createRenderPresetSnapshot(
    parseRenderPreset({ ...preset, workspace }),
  );
  assert.notEqual(draft.fingerprint, legacy.fingerprint);
  const edited = createRenderPresetSnapshot(
    parseRenderPreset({
      ...preset,
      workspace: { ...workspace, sceneCount: 6 },
    }),
  );
  assert.notEqual(edited.fingerprint, draft.fingerprint);
  assert.equal(draft.preset.workspace?.sceneCount, 5);
});

test('one composition produces the same circular layout and exact insertion point', () => {
  const draft = parseRenderPreset({
    ...preset,
    layers: [
      {
        role: 'background',
        artifactId: 'background',
        sha256: digest,
        startMs: null,
        endMs: null,
      },
      {
        role: 'insert',
        artifactId: 'insert',
        sha256: digest,
        startMs: 200,
        endMs: 900,
      },
    ],
    workspace: {
      ...DEFAULT_WORKSPACE_SETTINGS,
      title: 'Круг и вставка',
      insertAtMs: 3000,
      layout: { ...DEFAULT_WORKSPACE_SETTINGS.layout, kind: 'circle' },
    },
  });
  const scene = { startMs: 12_000, endMs: 30_000 };
  const materials = new Map<string, WorkspaceMaterial>([
    ['background', { kind: 'image' as const, durationMs: null }],
    ['insert', { kind: 'video' as const, durationMs: 1000, hasAudio: true }],
  ]);
  const options = workspaceRenderOptions(draft, materials, scene);
  assert.equal(options.layout.kind, 'circle');
  assert.equal(options.insertion?.punchlineMs, 15_000);
  assert.equal(options.insertion?.audio, 'source');
  assert.equal(options.insertion?.startMs, 200);
  assert.equal(options.insertion?.endMs, 900);
  assert.throws(
    () =>
      workspaceRenderOptions(draft, materials, {
        startMs: 12_000,
        endMs: 15_000,
      }),
    (error) =>
      error instanceof CatalogValidationError &&
      error.field === 'workspace.insertAtMs',
  );
  materials.delete('background');
  assert.throws(
    () => workspaceRenderOptions(draft, materials, scene),
    (error) =>
      error instanceof CatalogValidationError &&
      error.field === 'materials.background',
  );
});

test('workspace render options pass a digest-pinned audio material mix', () => {
  const musicMix = {
    source: {
      gainDb: -3,
      normalize: false,
      levelChanges: [],
      muteIntervals: [],
      fades: [],
    },
    music: {
      artifactId: 'music-1',
      sha256: digest,
      offsetMs: 200,
      loop: true,
      gainDb: -9,
      ducking: null,
    },
  };
  const draft = parseRenderPreset({ ...preset, audioMix: musicMix });
  const materials = new Map<string, WorkspaceMaterial>([
    [
      'music-1',
      {
        kind: 'audio' as const,
        durationMs: 8_000,
        mediaType: 'audio/mpeg',
        sha256: digest,
      },
    ],
  ]);
  const options = workspaceRenderOptions(draft, materials, {
    startMs: 0,
    endMs: 5_000,
  });
  assert.deepEqual(options.audioMix, musicMix);

  materials.set('music-1', {
    kind: 'video',
    durationMs: 8_000,
    mediaType: 'video/mp4',
    sha256: digest,
  });
  assert.throws(
    () =>
      workspaceRenderOptions(draft, materials, {
        startMs: 0,
        endMs: 5_000,
      }),
    (error) =>
      error instanceof CatalogValidationError &&
      error.field === 'audioMix.music',
  );
});
