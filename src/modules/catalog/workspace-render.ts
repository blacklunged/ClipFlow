import type { CaptionStyleSettings } from '../clips/captions/caption-fonts.js';
import {
  BANNER_CANVAS,
  type BannerSettings,
  parseBannerSettings,
} from '../clips/composition/banner-settings.js';
import { resolveBannerInterval } from '../clips/composition/banner-timing.js';
import type { InsertSettings } from '../clips/composition/insert-settings.js';
import {
  type CompositionLayout,
  validateCompositionLayout,
} from '../clips/composition/layout.js';
import {
  type AudioMixSpec,
  audioMixRequiresRender,
  validateAudioMixSpec,
} from './audio-mix.js';
import { CatalogValidationError } from './errors.js';
import type { RenderLayerRef, RenderPreset } from './render-preset.js';
import { DEFAULT_WORKSPACE_SETTINGS } from './workspace-preset-settings.js';

export interface WorkspaceMaterial {
  kind: 'image' | 'video' | 'audio';
  durationMs: number | null;
  hasAudio?: boolean;
  mediaType?: string | null;
  sha256?: string;
}

export interface WorkspaceRenderOptions {
  layout: CompositionLayout;
  banner?: BannerSettings;
  insertion?: InsertSettings;
  captionStyle?: CaptionStyleSettings;
  audioMix?: AudioMixSpec;
}

function requireMaterial(
  layer: RenderLayerRef,
  materials: ReadonlyMap<string, WorkspaceMaterial>,
) {
  const material = materials.get(layer.artifactId);
  if (
    !material ||
    material.kind === 'audio' ||
    (material.sha256 !== undefined && material.sha256 !== layer.sha256)
  )
    throw new CatalogValidationError(`materials.${layer.role}`);
  return material;
}

export function workspaceRenderOptions(
  preset: RenderPreset,
  materials: ReadonlyMap<string, WorkspaceMaterial>,
  scene: { startMs: number; endMs: number },
): WorkspaceRenderOptions {
  const settings = preset.workspace ?? DEFAULT_WORKSPACE_SETTINGS;
  const { kind, focusX, focusY, zoom, centerX, centerY, sizeByWidth } =
    settings.layout;
  const background = preset.layers.find((layer) => layer.role === 'background');
  const banner = preset.layers.find((layer) => layer.role === 'banner');
  const insert = preset.layers.find((layer) => layer.role === 'insert');

  let audioMix: AudioMixSpec | undefined;
  if (audioMixRequiresRender(preset.audioMix)) {
    try {
      audioMix = validateAudioMixSpec(preset.audioMix);
    } catch (error) {
      if (error instanceof CatalogValidationError)
        throw new CatalogValidationError(
          `audioMix.${error.field ?? 'invalid'}`,
        );
      throw error;
    }
    if (audioMix.music) {
      const music = materials.get(audioMix.music.artifactId);
      if (
        music?.kind !== 'audio' ||
        !music.mediaType?.startsWith('audio/') ||
        music.sha256 !== audioMix.music.sha256
      )
        throw new CatalogValidationError('audioMix.music');
    }
  }
  if (banner && insert) throw new CatalogValidationError('layers.advertising');
  let layout: CompositionLayout = { kind: 'cover', focusX, focusY, zoom };
  if (kind === 'circle') {
    if (!background) throw new CatalogValidationError('materials.background');
    const material = requireMaterial(background, materials);
    const ref = {
      artifactId: background.artifactId,
      sha256: background.sha256,
      fit: 'cover',
      focusX: 0.5,
      focusY: 0.5,
    } as const;
    layout = validateCompositionLayout({
      kind,
      focusX,
      focusY,
      zoom,
      centerX,
      centerY,
      sizeByWidth,
      background:
        material.kind === 'video'
          ? { ...ref, kind: 'video', startMs: 0, loop: true }
          : { ...ref, kind: 'image' },
    });
  }
  const options: WorkspaceRenderOptions = { layout };
  if (audioMix) options.audioMix = audioMix;
  if (preset.captions.enabled && settings.captionStyle)
    options.captionStyle = settings.captionStyle;

  if (banner) {
    const media = requireMaterial(banner, materials);
    const { artifactId, startMs, endMs } = banner;
    if (
      media.kind === 'image' &&
      media.mediaType &&
      media.mediaType !== 'image/png'
    )
      throw new CatalogValidationError('materials.banner');
    options.banner = parseBannerSettings({
      material:
        media.kind === 'image'
          ? { kind: 'png', artifactId }
          : {
              kind: 'video',
              artifactId,
              startMs: 0,
              loop: true,
              key: {
                color: settings.bannerKeyColor ?? '#00ff00',
                similarity: 0.2,
                blend: 0.1,
              },
            },
      rect: settings.bannerRect ?? { ...BANNER_CANVAS, x: 0, y: 0 },
      timing:
        startMs === null || endMs === null
          ? { mode: 'all' }
          : { mode: 'interval', startMs, endMs },
      captionsOnTop: true,
    });
    try {
      resolveBannerInterval(options.banner.timing, scene);
    } catch {
      throw new CatalogValidationError('layers.banner.timing');
    }
  }
  if (insert) {
    const media = requireMaterial(insert, materials);
    const startMs = insert.startMs ?? 0;
    const endMs = insert.endMs ?? media.durationMs ?? 0;
    if (
      media.kind !== 'video' ||
      !media.durationMs ||
      endMs > media.durationMs ||
      endMs <= startMs
    )
      throw new CatalogValidationError('materials.insert');
    const offset = settings.insertAtMs;
    if (offset === null || offset <= 0 || offset >= scene.endMs - scene.startMs)
      throw new CatalogValidationError('workspace.insertAtMs');
    options.insertion = {
      artifactId: insert.artifactId,
      startMs,
      endMs,
      punchlineMs: scene.startMs + offset,
      leadMs: 0,
      audio: media.hasAudio ? 'source' : 'silence',
      captions: 'off',
    };
  }
  return options;
}
