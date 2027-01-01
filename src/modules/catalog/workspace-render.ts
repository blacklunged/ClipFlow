import type { CaptionStyleSettings } from '../clips/captions/caption-fonts.js';
import {
  BANNER_CANVAS,
  type BannerSettings,
  parseBannerSettings,
} from '../clips/composition/banner-settings.js';
import { resolveBannerInterval } from '../clips/composition/banner-timing.js';
import {
  DEFAULT_INSERT_FREEZE_BLUR,
  type InsertSettings,
} from '../clips/composition/insert-settings.js';
import {
  type CompositionLayout,
  type LayoutBackground,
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
  videoEndMs?: number | null;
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
  let layout: CompositionLayout = { kind: 'cover', focusX, focusY, zoom };
  if (kind !== 'cover') {
    let backdrop: LayoutBackground = { kind: 'blur' };
    const backgroundKind =
      settings.layout.backgroundKind ?? (background ? 'asset' : 'blur');
    if (backgroundKind === 'solid')
      backdrop = {
        kind: 'solid',
        color: settings.layout.backgroundColor ?? '#000000',
      };
    if (backgroundKind === 'asset') {
      if (!background) throw new CatalogValidationError('materials.background');
      const material = requireMaterial(background, materials);
      const ref = {
        artifactId: background.artifactId,
        sha256: background.sha256,
        fit: 'cover',
        focusX: 0.5,
        focusY: 0.5,
      } as const;
      backdrop =
        material.kind === 'video'
          ? { ...ref, kind: 'video', startMs: 0, loop: true }
          : { ...ref, kind: 'image' };
    }
    layout = validateCompositionLayout(
      kind === 'contain'
        ? {
            kind,
            centerX,
            centerY,
            widthByWidth: settings.layout.widthByWidth ?? 1,
            heightByHeight: settings.layout.heightByHeight ?? 1,
            background: backdrop,
          }
        : {
            kind,
            focusX,
            focusY,
            zoom,
            centerX,
            centerY,
            sizeByWidth,
            background: backdrop,
          },
    );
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
          ? {
              kind: 'png',
              artifactId,
              ...(settings.bannerKeyColor
                ? {
                    key: {
                      color: settings.bannerKeyColor.slice(1),
                      similarity: 0.2,
                      blend: 0.1,
                    },
                  }
                : {}),
            }
          : {
              kind: 'video',
              artifactId,
              startMs: 0,
              loop: true,
              ...(settings.bannerKeyColor === null
                ? {}
                : {
                    key: {
                      color: settings.bannerKeyColor?.slice(1) ?? '00ff00',
                      similarity: 0.2,
                      blend: 0.1,
                    },
                  }),
            },
      rect: settings.bannerRect ?? { ...BANNER_CANVAS, x: 0, y: 0 },
      timing:
        startMs === null || endMs === null
          ? { mode: 'all' }
          : { mode: 'interval', startMs, endMs },
      captionsOnTop: true,
    });
  }
  if (insert) {
    const media = requireMaterial(insert, materials);
    const startMs = insert.startMs ?? 0;
    const videoEndMs = media.videoEndMs ?? media.durationMs;
    const endMs = insert.endMs ?? videoEndMs ?? 0;
    if (
      media.kind !== 'video' ||
      !videoEndMs ||
      endMs > videoEndMs ||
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
      fit: 'contain',
      freezeBlur: settings.insertFreezeBlur ?? DEFAULT_INSERT_FREEZE_BLUR,
      ...(settings.insertKeyColor
        ? {
            chromaKey: {
              rect: settings.insertRect ?? { x: 0, y: 0, ...BANNER_CANVAS },
              key: {
                color: settings.insertKeyColor.slice(1),
                similarity: 0.2,
                blend: 0.1,
              },
            },
          }
        : {
            overlayRect: settings.insertRect ?? {
              x: 0,
              y: 0,
              ...BANNER_CANVAS,
            },
          }),
    };
  }
  if (options.banner) {
    try {
      const extra = options.insertion
        ? options.insertion.endMs - options.insertion.startMs
        : 0;
      resolveBannerInterval(options.banner.timing, {
        startMs: scene.startMs,
        endMs: Math.min(Number.MAX_SAFE_INTEGER, scene.endMs + extra),
      });
    } catch {
      throw new CatalogValidationError('layers.banner.timing');
    }
  }
  return options;
}
