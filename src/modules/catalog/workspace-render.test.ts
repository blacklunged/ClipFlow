import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeFfprobe,
  videoTimelineEndMs,
} from '../sources/media-probe.js';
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

test('a full midroll ends with its video stream when audio runs longer', () => {
  const probe = normalizeFfprobe({
    format: { duration: '8.512', start_time: '0' },
    streams: [
      { codec_type: 'video', duration: '8.500', start_time: '0' },
      { codec_type: 'audio', duration: '8.512', start_time: '0' },
    ],
  });
  const layer: RenderPreset['layers'][number] = {
    role: 'insert',
    artifactId: 'insert',
    sha256: digest,
    startMs: null,
    endMs: null,
  };
  const draft: RenderPreset = {
    ...preset,
    layers: [layer],
    workspace: { ...DEFAULT_WORKSPACE_SETTINGS, insertAtMs: 3000 },
  };
  const materials = new Map<string, WorkspaceMaterial>([
    [
      'insert',
      {
        kind: 'video',
        durationMs: probe.durationMs,
        videoEndMs: videoTimelineEndMs(probe),
        hasAudio: true,
      },
    ],
  ]);
  const scene = { startMs: 0, endMs: 7000 };
  assert.equal(
    workspaceRenderOptions(draft, materials, scene).insertion?.endMs,
    8500,
  );
  assert.throws(
    () =>
      workspaceRenderOptions(
        { ...draft, layers: [{ ...layer, endMs: 8512 }] },
        materials,
        scene,
      ),
    { field: 'materials.insert' },
  );
});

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
  assert.equal(options.insertion?.fit, 'contain');
  assert.equal(options.insertion?.freezeBlur, 18);
  assert.equal(options.insertion?.chromaKey, undefined);
  const keyed = workspaceRenderOptions(
    parseRenderPreset({
      ...draft,
      workspace: {
        ...draft.workspace,
        insertKeyColor: '#da00dd',
        insertFreezeBlur: 0,
      },
    }),
    materials,
    scene,
  );
  assert.deepEqual(keyed.insertion?.chromaKey, {
    rect: { x: 0, y: 0, width: 1080, height: 1920 },
    key: { color: 'da00dd', similarity: 0.2, blend: 0.1 },
  });
  assert.equal(keyed.insertion?.freezeBlur, 0);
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

test('video banners convert preset colors to the renderer format', () => {
  const materials = new Map<string, WorkspaceMaterial>([
    ['banner', { kind: 'video', durationMs: 2000, sha256: digest }],
  ]);
  for (const [bannerKeyColor, expected] of [
    [undefined, '00ff00'],
    ['#AB12CD', 'ab12cd'],
  ] as const) {
    const draft = parseRenderPreset({
      ...preset,
      layers: [
        {
          role: 'banner',
          artifactId: 'banner',
          sha256: digest,
          startMs: null,
          endMs: null,
        },
      ],
      workspace: {
        ...DEFAULT_WORKSPACE_SETTINGS,
        title: 'Видеобаннер',
        ...(bannerKeyColor === undefined ? {} : { bannerKeyColor }),
      },
    });
    const { banner } = workspaceRenderOptions(draft, materials, {
      startMs: 0,
      endMs: 5000,
    });
    assert.equal(banner?.material.kind, 'video');
    assert.equal(banner.material.key?.color, expected);
  }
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
