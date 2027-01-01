import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  type AudioMixSpec,
  audioMixRequiresRender,
  validateAudioMixSpec,
} from '../../catalog/audio-mix.js';
import {
  type AcceptedMedia,
  type MediaIntake,
  MediaIntakeError,
} from '../../sources/media-intake.js';
import {
  displayVideoGeometry,
  type NormalizedMediaProbe,
  primaryVideo,
  videoTimelineEndMs,
} from '../../sources/media-probe.js';
import { stageObject } from '../../sources/stage-object.js';
import type {
  ArtifactWithLink,
  WorkArtifactRepository,
} from '../../sources/work-artifacts.js';
import type { TrustedCaptionWord } from '../../transcription/caption-words.js';
import { TranscriptionError } from '../../transcription/errors.js';
import type { TranscriptSegment } from '../../transcription/importers.js';
import type { TranscriptionService } from '../../transcription/service.js';
import {
  CaptionLayoutError,
  generateAss,
  hasUntimedCaptionCues,
  prepareCaptionCues,
} from '../captions/ass.js';
import {
  type BannerCaptionConflict,
  findBannerCaptionOverlap,
} from '../captions/banner-overlap.js';
import {
  CaptionFontError,
  parseCaptionStyle,
  type ResolvedCaptionStyle,
} from '../captions/caption-fonts.js';
import {
  firstCaptionGap,
  type InsertCaptionConflict,
  projectInsertCaptions,
} from '../captions/insert-projection.js';
import {
  type BannerSettings,
  BannerSettingsError,
  parseBannerSettings,
} from '../composition/banner-settings.js';
import { resolvePlaybackBannerInterval } from '../composition/banner-timing.js';
import {
  EditSpecValidationError,
  validateEditSpecSnapshot,
} from '../composition/edit-spec.js';
import {
  type FramingMap,
  FramingMapError,
  parseFramingMap,
} from '../composition/framing.js';
import {
  type InsertSettings,
  InsertSettingsError,
  parseInsertSettings,
  resolveInsertTiming,
} from '../composition/insert-settings.js';
import {
  type CompositionLayout,
  CompositionLayoutError,
  resolveLayoutWindow,
  validateCompositionLayout,
} from '../composition/layout.js';
import { retimeInsertMap } from '../composition/insert-timing.js';
import {
  type RenderPlayback,
  type RenderVideoVariation,
  parseRenderPlayback,
  parseRenderVideoVariation,
  PLAYBACK_FILTER_VERSION,
  VIDEO_VARIATION_FILTER_VERSION,
  scenePlaybackDurationMs,
} from '../composition/playback.js';
import {
  type ClipLibrary,
  type ClipVersion,
  LibraryError,
  type RegisterAcceptedClipVersionInput,
} from '../library/library.js';
import type {
  Mp4QualityChecker,
  Mp4QualityReport,
} from '../quality/mp4-quality.js';
import {
  type BackgroundRenderLayer,
  type BannerRenderLayer,
  type ClipRenderAdapter,
  type InsertRenderLayer,
  type InsertRenderTiming,
  RENDER_PROFILES,
  type RenderProfileName,
} from './clip-renderer.js';
import type { WorkRenderAudioMixer } from './work-render-audio.js';

export interface RenderParameters {
  sourceArtifactId: string;
  startMs: number;
  endMs: number;
  profile: RenderProfileName;
  captions?: RenderCaptionReference;
  captionStyle?: ResolvedCaptionStyle;
  layout?: CompositionLayout;
  framing?: FramingMap;
  banner?: BannerSettings;
  insertion?: InsertSettings;
  audioMix?: AudioMixSpec;
  playback?: RenderPlayback;
  videoVariation?: RenderVideoVariation;
}

export interface RenderCaptionReference {
  transcriptId: string;
  revision: number;
}

export interface PreparedRenderRequest {
  parameters: RenderParameters;
  idempotencyKey: string | null;
}

interface ResolvedRenderRequest extends PreparedRenderRequest {
  source: ArtifactWithLink | null;
  prior: ArtifactWithLink | null;
  background?: { layer: BackgroundRenderLayer; asset: ArtifactWithLink };
  banner?: { layer: BannerRenderLayer; asset: ArtifactWithLink };
  insertion?: {
    layer: InsertRenderLayer;
    asset: ArtifactWithLink;
    repeatsScene: boolean;
    captions: InsertSettings['captions'];
    sourceMap: InsertRenderLayer['map'];
  };
  audioMixAsset?: ArtifactWithLink;
  checkedCaptions?: { content: string; untimedCues?: boolean };
}

export interface WorkRenderResult extends AcceptedMedia {
  profile: RenderProfileName;
  quality: Mp4QualityReport;
  version?: ClipVersion;
}

export interface WorkRenderPendingResult {
  result: WorkRenderResult;
  registration: RegisterAcceptedClipVersionInput;
}

type ErrorCode =
  | 'NOT_FOUND'
  | 'INVALID_REQUEST'
  | 'INVALID_SOURCE'
  | 'INVALID_RANGE'
  | 'INVALID_PROFILE'
  | 'INVALID_LAYOUT'
  | 'INVALID_FRAMING'
  | 'INVALID_CAPTION_STYLE'
  | 'INVALID_IDEMPOTENCY_KEY'
  | 'INVALID_AUDIO_MIX'
  | 'IDEMPOTENCY_CONFLICT'
  | 'RENDER_BUSY'
  | 'PLAYBACK_FILTER_UNAVAILABLE'
  | 'RENDER_FAILED'
  | 'QUALITY_CHECK_FAILED';

export class WorkRenderError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly quality?: Mp4QualityReport,
    options?: ErrorOptions,
  ) {
    super(code, options);
  }
}

export class BannerCaptionOverlapError extends Error {
  readonly code = 'CAPTION_BANNER_OVERLAP';

  constructor(readonly conflict: BannerCaptionConflict) {
    super('CAPTION_BANNER_OVERLAP');
  }
}

export class InsertCaptionBoundaryError extends Error {
  readonly code = 'CAPTION_INSERT_BOUNDARY';

  constructor(readonly conflict: InsertCaptionConflict) {
    super('CAPTION_INSERT_BOUNDARY');
  }
}

export interface WorkRenderResources {
  run<T>(
    operation: () => Promise<T>,
    options: { path: string; signal?: AbortSignal },
  ): Promise<T>;
  cleanup(rootDirectory: string): Promise<unknown>;
  markActive(path: string): () => void;
}

export function parseRenderLayout(
  value: unknown,
  profile: RenderProfileName,
): CompositionLayout | undefined {
  if (value === undefined) return undefined;
  try {
    const layout = validateCompositionLayout(value);
    const { width, height } = RENDER_PROFILES[profile];
    resolveLayoutWindow(layout, width, height);
    return layout;
  } catch (error) {
    if (error instanceof CompositionLayoutError)
      throw new WorkRenderError('INVALID_LAYOUT', undefined, { cause: error });
    throw error;
  }
}

function parseRequest(body: unknown) {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).some(
      (key) =>
        ![
          'sourceArtifactId',
          'startMs',
          'endMs',
          'profile',
          'captions',
          'captionStyle',
          'layout',
          'framing',
          'banner',
          'insertion',
          'audioMix',
          'playback',
          'videoVariation',
          'idempotencyKey',
        ].includes(key),
    )
  )
    throw new WorkRenderError('INVALID_REQUEST');
  const {
    sourceArtifactId,
    startMs,
    endMs,
    profile,
    captions: rawCaptions,
    captionStyle: rawCaptionStyle,
    layout: rawLayout,
    framing: rawFraming,
    banner: rawBanner,
    insertion: rawInsertion,
    audioMix: rawAudioMix,
    playback: rawPlayback,
    videoVariation: rawVideoVariation,
    idempotencyKey,
  } = body as Record<string, unknown>;
  if (typeof sourceArtifactId !== 'string' || !sourceArtifactId.trim())
    throw new WorkRenderError('INVALID_SOURCE');
  if (
    typeof startMs !== 'number' ||
    typeof endMs !== 'number' ||
    !Number.isSafeInteger(startMs) ||
    !Number.isSafeInteger(endMs) ||
    startMs < 0 ||
    endMs <= startMs
  )
    throw new WorkRenderError('INVALID_RANGE');
  if (
    profile !== undefined &&
    (typeof profile !== 'string' || !Object.hasOwn(RENDER_PROFILES, profile))
  )
    throw new WorkRenderError('INVALID_PROFILE');
  let captions: RenderCaptionReference | undefined;
  if (rawCaptions !== undefined && rawCaptions !== null) {
    if (
      typeof rawCaptions !== 'object' ||
      Array.isArray(rawCaptions) ||
      Object.keys(rawCaptions).some(
        (key) => !['transcriptId', 'revision'].includes(key),
      )
    )
      throw new WorkRenderError('INVALID_REQUEST');
    const reference = rawCaptions as Record<string, unknown>;
    if (
      typeof reference.transcriptId !== 'string' ||
      !reference.transcriptId.trim() ||
      typeof reference.revision !== 'number' ||
      !Number.isSafeInteger(reference.revision) ||
      reference.revision < 1
    )
      throw new WorkRenderError('INVALID_REQUEST');
    captions = {
      transcriptId: reference.transcriptId.trim(),
      revision: reference.revision,
    };
  }
  if (rawCaptionStyle != null && !captions)
    throw new WorkRenderError('INVALID_REQUEST');
  let captionStyle: ResolvedCaptionStyle | undefined;
  if (captions) {
    if (
      rawCaptionStyle !== undefined &&
      (rawCaptionStyle === null ||
        typeof rawCaptionStyle !== 'object' ||
        Array.isArray(rawCaptionStyle))
    )
      throw new WorkRenderError('INVALID_CAPTION_STYLE');
    try {
      captionStyle = parseCaptionStyle(rawCaptionStyle);
    } catch (error) {
      if (error instanceof CaptionFontError)
        throw new WorkRenderError('INVALID_CAPTION_STYLE', undefined, {
          cause: error,
        });
      throw error;
    }
  }
  if (
    idempotencyKey !== undefined &&
    (typeof idempotencyKey !== 'string' ||
      !idempotencyKey.trim() ||
      idempotencyKey.length > 128 ||
      Array.from(idempotencyKey).some(
        (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
      ))
  )
    throw new WorkRenderError('INVALID_IDEMPOTENCY_KEY');
  const profileName =
    (profile as RenderProfileName | undefined) ?? 'vertical-1080-v1';
  const layout = parseRenderLayout(rawLayout, profileName);
  let framing: FramingMap | undefined;
  if (rawFraming !== undefined && rawFraming !== null) {
    try {
      framing = parseFramingMap(rawFraming);
    } catch (error) {
      if (error instanceof FramingMapError)
        throw new WorkRenderError('INVALID_FRAMING', undefined, {
          cause: error,
        });
      throw error;
    }
  }
  let audioMix: AudioMixSpec | undefined;
  if (rawAudioMix !== undefined && rawAudioMix !== null) {
    try {
      audioMix = validateAudioMixSpec(rawAudioMix);
    } catch (error) {
      throw new WorkRenderError('INVALID_AUDIO_MIX', undefined, {
        cause: error,
      });
    }
  }
  let playback: RenderPlayback | undefined;
  let videoVariation: RenderVideoVariation | undefined;
  try {
    playback = parseRenderPlayback(rawPlayback);
    videoVariation = parseRenderVideoVariation(rawVideoVariation);
  } catch (error) {
    throw new WorkRenderError('INVALID_REQUEST', undefined, { cause: error });
  }
  const parameters: RenderParameters = {
    sourceArtifactId,
    startMs,
    endMs,
    profile: profileName,
    ...(captions ? { captions } : {}),
    ...(captionStyle ? { captionStyle } : {}),
    ...(layout ? { layout } : {}),
    ...(framing ? { framing } : {}),
    ...(rawBanner != null ? { banner: parseBannerSettings(rawBanner) } : {}),
    ...(rawInsertion != null
      ? { insertion: parseInsertSettings(rawInsertion) }
      : {}),
    ...(audioMix ? { audioMix } : {}),
    ...(playback ? { playback } : {}),
    ...(videoVariation ? { videoVariation } : {}),
  };
  return { parameters, idempotencyKey: idempotencyKey?.trim() };
}

function assertSameParameters(
  previous: Partial<Record<keyof RenderParameters, unknown>>,
  requested: RenderParameters,
): void {
  if (
    previous.sourceArtifactId !== requested.sourceArtifactId ||
    previous.startMs !== requested.startMs ||
    previous.endMs !== requested.endMs ||
    previous.profile !== requested.profile ||
    !sameCaptionReference(previous.captions, requested.captions) ||
    !sameCaptionStyle(previous.captionStyle, requested.captionStyle) ||
    !sameLayout(previous.layout, requested.layout) ||
    !isDeepStrictEqual(previous.framing ?? undefined, requested.framing) ||
    !isDeepStrictEqual(previous.banner ?? undefined, requested.banner) ||
    !isDeepStrictEqual(previous.insertion ?? undefined, requested.insertion) ||
    !isDeepStrictEqual(previous.audioMix ?? undefined, requested.audioMix) ||
    !isDeepStrictEqual(previous.playback ?? undefined, requested.playback) ||
    !isDeepStrictEqual(
      previous.videoVariation ?? undefined,
      requested.videoVariation,
    )
  )
    throw new WorkRenderError('IDEMPOTENCY_CONFLICT');
}

function sameCaptionStyle(
  previous: unknown,
  requested: ResolvedCaptionStyle | undefined,
): boolean {
  if (!requested) return previous === undefined || previous === null;
  if (previous === undefined || previous === null)
    return isDeepStrictEqual(requested, parseCaptionStyle(undefined));
  return isDeepStrictEqual(previous, requested);
}

function sameLayout(
  previous: unknown,
  requested: CompositionLayout | undefined,
): boolean {
  if (previous === undefined || requested === undefined)
    return previous === requested;
  try {
    return (
      JSON.stringify(validateCompositionLayout(previous)) ===
      JSON.stringify(requested)
    );
  } catch (error) {
    if (error instanceof CompositionLayoutError) return false;
    throw error;
  }
}

function sameCaptionReference(
  previous: unknown,
  requested: RenderCaptionReference | undefined,
): boolean {
  if (previous === undefined || previous === null) return !requested;
  if (!requested || typeof previous !== 'object' || Array.isArray(previous))
    return false;
  const value = previous as Record<string, unknown>;
  return (
    value.transcriptId === requested.transcriptId &&
    value.revision === requested.revision
  );
}

export interface RenderCaptionSource {
  loadInsertCaptionSource?: TranscriptionService['loadInsertCaptionSource'];
  export(
    workId: string,
    actorId: string,
    transcriptId: string,
    format: 'ass',
    options: {
      revision: number;
      startMs: number;
      endMs: number;
      style?: ResolvedCaptionStyle;
      playbackSpeed?: number;
    },
  ): Promise<{
    content: string;
    cues: readonly TranscriptSegment[];
    cueWords?: readonly (readonly TrustedCaptionWord[] | undefined)[];
    untimedCues?: boolean;
  }>;
}

export interface CaptionFontVerifier {
  verify(fontId: string): Promise<void>;
}

function resolveBanner(
  settings: BannerSettings,
  parameters: RenderParameters,
  links: readonly ArtifactWithLink[],
  outputDurationMs: number,
  insertion?: InsertRenderLayer['map'],
): NonNullable<ResolvedRenderRequest['banner']> {
  const { material, rect } = settings;
  const asset = links.find(({ artifact, link }) => {
    if (artifact.id !== material.artifactId) return false;
    if (material.kind === 'video')
      return link.role === 'video' && artifact.mediaType?.startsWith('video/');
    return (
      link.role === 'image' &&
      artifact.mediaType === 'image/png' &&
      (material.kind === 'png' ||
        (link.origin === 'render' && Boolean(link.metadata.bannerFrame)))
    );
  });
  if (!asset) throw new WorkRenderError('NOT_FOUND');
  const video = primaryVideo(
    asset.link.metadata.probe as NormalizedMediaProbe | undefined,
  );
  if (!video) throw new BannerSettingsError('banner.material.artifactId');
  let interval: BannerRenderLayer['interval'];
  try {
    interval = resolvePlaybackBannerInterval(
      settings.timing,
      {
        startMs: parameters.startMs,
        endMs: parameters.endMs,
        punchlineMs: settings.punchlineMs,
      },
      outputDurationMs,
      parameters.playback?.speed ?? 1,
      insertion,
    );
  } catch (error) {
    if (error instanceof EditSpecValidationError)
      throw new BannerSettingsError(
        `banner.${error.field.replace(/^scene\./, '')}`,
      );
    throw error;
  }
  const layer: BannerRenderLayer = {
    inputPath: asset.artifact.storageKey,
    streamIndex: video.index,
    rect,
    interval,
    ...(material.kind !== 'video' && material.key ? { key: material.key } : {}),
  };
  if (material.kind === 'video') {
    const length = material.loop ? 1 : interval.endMs - interval.startMs;
    if (!video.durationMs || length > video.durationMs - material.startMs)
      throw new BannerSettingsError(
        'banner.material.startMs',
        'BANNER_VIDEO_TOO_SHORT',
      );
    layer.video = {
      startMs: material.startMs,
      ...(material.key ? { key: material.key } : {}),
      ...(material.loop ? { loop: true } : {}),
    };
  }
  return { layer, asset };
}

function resolveInsertion(
  settings: InsertSettings,
  parameters: RenderParameters,
  links: readonly ArtifactWithLink[],
): NonNullable<ResolvedRenderRequest['insertion']> {
  const asset = links.find(
    ({ artifact, link }) =>
      artifact.id === settings.artifactId &&
      link.role === 'video' &&
      artifact.mediaType?.startsWith('video/'),
  );
  if (!asset) throw new InsertSettingsError('insertion.artifactId');
  const probe = asset.link.metadata.probe as NormalizedMediaProbe | undefined;
  const video = primaryVideo(probe);
  if (!probe || !video) throw new InsertSettingsError('insertion.artifactId');
  if (settings.captions === 'source' && !parameters.captions)
    throw new InsertSettingsError('insertion.captions');
  const { map, repeatsScene } = resolveInsertTiming(
    settings,
    {
      artifactId: parameters.sourceArtifactId,
      startMs: parameters.startMs,
      endMs: parameters.endMs,
    },
    {
      durationMs: videoTimelineEndMs(probe) ?? 0,
      hasAudio: probe.streams.some(({ kind }) => kind === 'audio'),
    },
  );
  return {
    asset,
    repeatsScene,
    sourceMap: map,
    captions: settings.captions,
    layer: {
      inputPath: asset.artifact.storageKey,
      streamIndex: video.index,
      audio: settings.audio,
      map: retimeInsertMap(map, parameters.playback?.speed ?? 1),
      ...(settings.chromaKey ? { chromaKey: settings.chromaKey } : {}),
      ...(settings.overlayRect ? { overlayRect: settings.overlayRect } : {}),
      ...(settings.freezeBlur === undefined
        ? {}
        : { freezeBlur: settings.freezeBlur }),
      ...(settings.fit ? { fit: settings.fit } : {}),
    },
  };
}

function resolveLayoutBackground(
  layout: CompositionLayout | undefined,
  links: readonly ArtifactWithLink[],
  outputDurationMs: number,
): ResolvedRenderRequest['background'] {
  if (!layout || layout.kind === 'cover') return undefined;
  const background = layout.background;
  if (background.kind !== 'image' && background.kind !== 'video')
    return undefined;
  const expectedRole = background.kind === 'image' ? 'image' : 'video';
  const asset = links.find(
    ({ artifact, link }) =>
      artifact.id === background.artifactId &&
      artifact.sha256 === background.sha256 &&
      link.role === expectedRole &&
      artifact.mediaType?.startsWith(`${expectedRole}/`),
  );
  if (!asset) throw new WorkRenderError('INVALID_LAYOUT');
  const probe = asset.link.metadata.probe as NormalizedMediaProbe | undefined;
  const video = primaryVideo(probe);
  if (!probe || !video) throw new WorkRenderError('INVALID_LAYOUT');
  if (background.kind === 'image') {
    if (!video.width || !video.height)
      throw new WorkRenderError('INVALID_LAYOUT');
    return {
      asset,
      layer: {
        inputPath: asset.artifact.storageKey,
        streamIndex: video.index,
        kind: 'image',
        fit: background.fit,
        focusX: background.focusX,
        focusY: background.focusY,
      },
    };
  }

  const durationMs = video.durationMs ?? probe.durationMs;
  if (
    durationMs === null ||
    !Number.isSafeInteger(durationMs) ||
    durationMs <= 0 ||
    background.startMs >= durationMs ||
    (!background.loop && background.startMs + outputDurationMs > durationMs)
  )
    throw new WorkRenderError('INVALID_LAYOUT');
  return {
    asset,
    layer: {
      inputPath: asset.artifact.storageKey,
      streamIndex: video.index,
      kind: 'video',
      fit: background.fit,
      focusX: background.focusX,
      focusY: background.focusY,
      startMs: background.startMs,
      loop: background.loop,
    },
  };
}

function editSpecInputFiles(
  source: ArtifactWithLink,
  ...assets: Array<ArtifactWithLink | undefined>
) {
  const byId = new Map<string, ArtifactWithLink>();
  for (const asset of [source, ...assets]) {
    if (asset) byId.set(asset.artifact.id, asset);
  }
  return [...byId.values()].map(({ artifact }) => ({
    id: artifact.id,
    sha256: artifact.sha256,
    sizeBytes: artifact.sizeBytes,
  }));
}

function framingEffect(parameters: RenderParameters) {
  return parameters.framing
    ? [{ kind: 'crop' as const, framing: parameters.framing }]
    : [];
}

function captionsEffect(parameters: RenderParameters) {
  return parameters.captions
    ? [
        {
          kind: 'captions' as const,
          ...parameters.captions,
          style: parameters.captionStyle,
        },
      ]
    : [];
}

function renderEffectSettings(parameters: RenderParameters) {
  return {
    ...(parameters.playback
      ? {
          playback: parameters.playback,
          playbackFilterVersion: PLAYBACK_FILTER_VERSION,
        }
      : {}),
    ...(parameters.videoVariation
      ? {
          videoVariation: parameters.videoVariation,
          videoVariationFilterVersion: VIDEO_VARIATION_FILTER_VERSION,
        }
      : {}),
  };
}

function insertionEditSpec(
  parameters: RenderParameters,
  source: ArtifactWithLink,
  insertion: NonNullable<ResolvedRenderRequest['insertion']>,
  background: ResolvedRenderRequest['background'],
  banner: ResolvedRenderRequest['banner'],
) {
  const { map } = insertion.layer;
  return validateEditSpecSnapshot({
    schemaVersion: 1,
    kind: 'editSpec',
    ...renderEffectSettings(parameters),
    sourceArtifactId: source.artifact.id,
    outputDurationMs: map.outputDurationMs,
    profileRef: parameters.profile,
    inputFiles: editSpecInputFiles(
      source,
      insertion.asset,
      background?.asset,
      banner?.asset,
    ),
    ...(parameters.layout ? { layout: parameters.layout } : {}),
    timeMap: map.spans,
    effects: [
      ...framingEffect(parameters),
      {
        kind: 'insert',
        settings: parameters.insertion,
        cutSourceMs: map.cutSourceMs,
        punchlineOutputMs: map.punchlineOutputMs,
      },
      ...(banner
        ? [
            {
              kind: 'banner',
              settings: parameters.banner,
              interval: banner.layer.interval,
            },
          ]
        : []),
      ...captionsEffect(parameters),
    ],
  });
}

function bannerEditSpec(
  parameters: RenderParameters,
  source: ArtifactWithLink,
  banner: NonNullable<ResolvedRenderRequest['banner']>,
  background: ResolvedRenderRequest['background'],
) {
  const { startMs, endMs, profile } = parameters;
  const outputDurationMs = scenePlaybackDurationMs(
    startMs,
    endMs,
    parameters.playback,
  );
  const sourceArtifactId = source.artifact.id;
  return validateEditSpecSnapshot({
    schemaVersion: 1,
    kind: 'editSpec',
    ...renderEffectSettings(parameters),
    sourceArtifactId,
    outputDurationMs,
    profileRef: profile,
    inputFiles: editSpecInputFiles(source, banner.asset, background?.asset),
    ...(parameters.layout ? { layout: parameters.layout } : {}),
    timeMap: [
      {
        inputFileId: sourceArtifactId,
        sourceStartMs: startMs,
        sourceEndMs: endMs,
        outputStartMs: 0,
        outputEndMs: outputDurationMs,
      },
    ],
    effects: [
      ...framingEffect(parameters),
      {
        kind: 'banner',
        settings: parameters.banner,
        interval: banner.layer.interval,
      },
      ...captionsEffect(parameters),
    ],
  });
}

function basicEditSpec(
  parameters: RenderParameters,
  source: ArtifactWithLink,
  background: ResolvedRenderRequest['background'],
) {
  const { startMs, endMs, profile } = parameters;
  const outputDurationMs = scenePlaybackDurationMs(
    startMs,
    endMs,
    parameters.playback,
  );
  return validateEditSpecSnapshot({
    schemaVersion: 1,
    kind: 'editSpec',
    ...renderEffectSettings(parameters),
    sourceArtifactId: source.artifact.id,
    outputDurationMs,
    profileRef: profile,
    inputFiles: editSpecInputFiles(source, background?.asset),
    ...(parameters.layout ? { layout: parameters.layout } : {}),
    timeMap: [
      {
        inputFileId: source.artifact.id,
        sourceStartMs: startMs,
        sourceEndMs: endMs,
        outputStartMs: 0,
        outputEndMs: outputDurationMs,
      },
    ],
    effects: [...framingEffect(parameters), ...captionsEffect(parameters)],
  });
}

function snapshotInputs(metadata: Record<string, unknown>) {
  const editSpec = metadata.editSpec;
  if (!editSpec || typeof editSpec !== 'object' || Array.isArray(editSpec))
    return [];
  const files = (editSpec as Record<string, unknown>).inputFiles;
  if (!Array.isArray(files)) return [];
  return files.flatMap((file) => {
    if (!file || typeof file !== 'object' || Array.isArray(file)) return [];
    const value = file as Record<string, unknown>;
    if (
      typeof value.id !== 'string' ||
      typeof value.sha256 !== 'string' ||
      typeof value.sizeBytes !== 'number'
    )
      return [];
    return [
      {
        artifactId: value.id,
        sha256: value.sha256,
        sizeBytes: value.sizeBytes,
      },
    ];
  });
}

function captionReference(value: unknown): RenderCaptionReference | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const captions = value as Record<string, unknown>;
  if (
    typeof captions.transcriptId !== 'string' ||
    typeof captions.revision !== 'number'
  )
    return null;
  return {
    transcriptId: captions.transcriptId,
    revision: captions.revision,
  };
}

export class WorkRenderService {
  private readonly active = new Map<
    string,
    {
      parameters: RenderParameters;
      result: Promise<WorkRenderPendingResult>;
    }
  >();

  constructor(
    private readonly renderer: ClipRenderAdapter,
    private readonly qualityChecker: Pick<Mp4QualityChecker, 'inspect'>,
    private readonly works: {
      hasWork(workId: string, actorId: string): Promise<boolean>;
    },
    private readonly links: WorkArtifactRepository,
    private readonly intake: MediaIntake,
    private readonly stagingDirectory: string,
    private readonly resources: WorkRenderResources,
    private readonly captions?: RenderCaptionSource,
    private readonly registrar?: Pick<ClipLibrary, 'registerAccepted'>,
    private readonly fontVerifier?: CaptionFontVerifier,
    private readonly audioMixer?: WorkRenderAudioMixer,
  ) {}

  async prepare(
    workId: string,
    actorId: string,
    body: unknown,
    findCaptionGap = false,
  ): Promise<PreparedRenderRequest> {
    const { parameters, idempotencyKey } = await this.resolveRequest(
      workId,
      actorId,
      body,
      findCaptionGap,
    );
    return { parameters, idempotencyKey };
  }

  async render(
    workId: string,
    actorId: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<WorkRenderResult> {
    const pending = await this.renderPending(workId, actorId, body, signal);
    return this.register(pending);
  }

  async renderPending(
    workId: string,
    actorId: string,
    body: unknown,
    signal?: AbortSignal,
    options: { producerStepId?: string | null } = {},
  ): Promise<WorkRenderPendingResult> {
    const {
      source,
      parameters,
      idempotencyKey,
      prior,
      banner,
      insertion,
      background,
      audioMixAsset,
      checkedCaptions,
    } = await this.resolveRequest(workId, actorId, body);
    const producerStepId = options.producerStepId ?? null;
    if (prior)
      return this.pendingFromMedia(
        workId,
        actorId,
        prior,
        parameters,
        producerStepId,
      );
    if (!source) throw new WorkRenderError('NOT_FOUND');
    if (audioMixRequiresRender(parameters.audioMix ?? null) && !this.audioMixer)
      throw new WorkRenderError('RENDER_FAILED', undefined, {
        cause: new Error('audio mix stage is not configured'),
      });

    const originRef = idempotencyKey
      ? `render:key:${idempotencyKey}`
      : `render:run:${randomUUID()}`;
    const activeKey = `${workId}\0${originRef}`;
    const active = this.active.get(activeKey);
    if (active) {
      assertSameParameters(active.parameters, parameters);
      const pending = await active.result;
      return {
        ...pending,
        result: { ...pending.result, reused: true },
      };
    }
    const result = this.renderAndAccept(
      workId,
      actorId,
      source,
      originRef,
      parameters,
      banner,
      insertion,
      background,
      audioMixAsset,
      checkedCaptions,
      signal,
      producerStepId,
    );
    this.active.set(activeKey, { parameters, result });
    try {
      return await result;
    } finally {
      this.active.delete(activeKey);
    }
  }

  private async register(
    pending: WorkRenderPendingResult,
  ): Promise<WorkRenderResult> {
    if (!this.registrar) return pending.result;
    try {
      const registered = await this.registrar.registerAccepted(
        pending.registration,
      );
      return { ...pending.result, version: registered.version };
    } catch (error) {
      if (
        error instanceof LibraryError &&
        error.code === 'REGISTRATION_CONFLICT'
      )
        throw new WorkRenderError('IDEMPOTENCY_CONFLICT');
      throw error;
    }
  }

  private async resolveRequest(
    workId: string,
    actorId: string,
    body: unknown,
    findCaptionGap = false,
  ): Promise<ResolvedRenderRequest> {
    if (!(await this.works.hasWork(workId, actorId)))
      throw new WorkRenderError('NOT_FOUND');

    const parsed = parseRequest(body);
    const { parameters } = parsed;
    const idempotencyKey = parsed.idempotencyKey ?? null;
    const originRef = idempotencyKey ? `render:key:${idempotencyKey}` : null;
    const adjustInsertion =
      findCaptionGap && Boolean(parameters.insertion && parameters.captions);
    if (originRef && !adjustInsertion) {
      const prior = await this.links.findByOrigin(workId, 'render', originRef);
      if (prior) {
        assertSameParameters(prior.link.metadata, parameters);
        return { parameters, idempotencyKey, source: null, prior };
      }
    }

    const links = await this.links.list(workId, actorId);
    const linked = links.filter(
      (item) => item.artifact.id === parameters.sourceArtifactId,
    );
    if (!linked.length) throw new WorkRenderError('NOT_FOUND');
    const source = linked.find((item) => item.link.role === 'video');
    if (!source) throw new WorkRenderError('INVALID_SOURCE');
    const probe = source.link.metadata.probe;
    const duration =
      probe && typeof probe === 'object' && 'durationMs' in probe
        ? probe.durationMs
        : null;
    if (
      typeof duration !== 'number' ||
      !Number.isSafeInteger(duration) ||
      parameters.endMs > duration
    )
      throw new WorkRenderError('INVALID_RANGE');
    if (parameters.framing) {
      const normalizedProbe =
        probe !== null && typeof probe === 'object' && !Array.isArray(probe)
          ? (probe as NormalizedMediaProbe)
          : undefined;
      const stream = primaryVideo(normalizedProbe);
      const geometry = stream ? displayVideoGeometry(stream) : undefined;
      if (!geometry)
        throw new WorkRenderError('INVALID_FRAMING', undefined, {
          cause: new FramingMapError('source'),
        });
      try {
        parameters.framing = parseFramingMap(parameters.framing, {
          durationMs: duration,
          sourceWidth: geometry.width,
          sourceHeight: geometry.height,
        });
      } catch (error) {
        if (error instanceof FramingMapError)
          throw new WorkRenderError('INVALID_FRAMING', undefined, {
            cause: error,
          });
        throw error;
      }
    }

    const insertCaptionSource =
      adjustInsertion && parameters.insertion && parameters.captions
        ? await this.loadInsertCaptions(
            workId,
            actorId,
            parameters.captions,
            source,
            links,
          )
        : undefined;
    if (insertCaptionSource && parameters.insertion) {
      const { punchlineMs, leadMs } = parameters.insertion;
      const cut = firstCaptionGap(
        insertCaptionSource.transcript.segments,
        punchlineMs - leadMs,
        parameters.endMs - leadMs,
      );
      if (cut === null)
        throw new InsertSettingsError(
          'workspace.insertAtMs',
          'INSERT_CAPTION_GAP_NOT_FOUND',
        );
      parameters.insertion = {
        ...parameters.insertion,
        punchlineMs: cut + leadMs,
      };
    }
    if (originRef) {
      const prior = await this.links.findByOrigin(workId, 'render', originRef);
      if (prior) {
        assertSameParameters(prior.link.metadata, parameters);
        return { parameters, idempotencyKey, source: null, prior };
      }
    }
    const insertion = parameters.insertion
      ? resolveInsertion(parameters.insertion, parameters, links)
      : undefined;
    const outputDurationMs =
      insertion?.layer.map.outputDurationMs ??
      scenePlaybackDurationMs(
        parameters.startMs,
        parameters.endMs,
        parameters.playback,
      );
    const banner = parameters.banner
      ? resolveBanner(
          parameters.banner,
          parameters,
          links,
          outputDurationMs,
          insertion?.layer.map,
        )
      : undefined;
    const background = resolveLayoutBackground(
      parameters.layout,
      links,
      outputDurationMs,
    );
    let audioMixAsset: ArtifactWithLink | undefined;
    if (parameters.audioMix) {
      try {
        parameters.audioMix = validateAudioMixSpec(parameters.audioMix, {
          outputDurationMs,
        });
      } catch (error) {
        throw new WorkRenderError('INVALID_AUDIO_MIX', undefined, {
          cause: error,
        });
      }
      const music = parameters.audioMix.music;
      if (music) {
        audioMixAsset = links.find(
          ({ artifact, link }) =>
            artifact.id === music.artifactId &&
            artifact.sha256 === music.sha256 &&
            link.role === 'audio' &&
            artifact.mediaType?.startsWith('audio/'),
        );
        if (!audioMixAsset) throw new WorkRenderError('INVALID_AUDIO_MIX');
      }
    }
    let checkedCaptions: ResolvedRenderRequest['checkedCaptions'];
    if (banner && parameters.captions && !insertion) {
      const exported = await this.exportCaptions(
        workId,
        actorId,
        parameters,
        parameters.captions,
      );
      const conflict = parameters.banner?.captionsOnTop
        ? undefined
        : findBannerCaptionOverlap(
            banner.layer.rect,
            banner.layer.interval,
            exported.cues,
            parameters.captionStyle ?? parseCaptionStyle(undefined),
            exported.cueWords,
          );
      if (conflict) throw new BannerCaptionOverlapError(conflict);
      checkedCaptions = exported;
    }
    if (insertion && parameters.captions) {
      checkedCaptions = this.exportInsertCaptions(
        insertCaptionSource ??
          (await this.loadInsertCaptions(
            workId,
            actorId,
            parameters.captions,
            source,
            links,
          )),
        insertion,
        parameters.captionStyle,
        parameters.banner?.captionsOnTop ? undefined : banner?.layer,
        parameters.playback?.speed,
      );
    }
    return {
      parameters,
      idempotencyKey,
      source,
      prior: null,
      banner,
      insertion,
      background,
      ...(audioMixAsset ? { audioMixAsset } : {}),
      checkedCaptions,
    };
  }

  private async pendingFromMedia(
    workId: string,
    actorId: string,
    media: ArtifactWithLink,
    parameters: RenderParameters,
    producerStepId: string | null,
  ): Promise<WorkRenderPendingResult> {
    const metadata = media.link.metadata;
    assertSameParameters(metadata, parameters);
    const quality = metadata.quality as Mp4QualityReport | undefined;
    if (!quality) throw new WorkRenderError('INVALID_REQUEST');
    let renderMetadata = metadata;
    if (typeof renderMetadata.profile !== 'string')
      renderMetadata = { ...renderMetadata, profile: parameters.profile };
    if (
      !renderMetadata.editSpec ||
      typeof renderMetadata.editSpec !== 'object' ||
      Array.isArray(renderMetadata.editSpec)
    ) {
      const links = await this.links.list(workId, actorId);
      const source = links.find(
        ({ artifact, link }) =>
          artifact.id === parameters.sourceArtifactId && link.role === 'video',
      );
      if (!source) throw new WorkRenderError('NOT_FOUND');
      const background = resolveLayoutBackground(
        parameters.layout,
        links,
        scenePlaybackDurationMs(
          parameters.startMs,
          parameters.endMs,
          parameters.playback,
        ),
      );
      renderMetadata = {
        ...renderMetadata,
        editSpec: basicEditSpec(parameters, source, background),
      };
    }
    return {
      result: {
        ...media,
        reused: 'reused' in media ? Boolean(media.reused) : true,
        metadata,
        profile: parameters.profile,
        quality,
      },
      registration: {
        workId,
        actorId,
        linkId: media.link.id,
        artifactId: media.artifact.id,
        sha256: media.artifact.sha256,
        sizeBytes: media.artifact.sizeBytes,
        clipId: null,
        producerStepId,
        provenance: { kind: 'render' },
        quality,
        snapshot: {
          profile: parameters.profile,
          render: renderMetadata,
          inputs: snapshotInputs(renderMetadata),
          captions:
            captionReference(metadata.captions) ?? parameters.captions ?? null,
        },
      },
    };
  }

  private async exportCaptions(
    workId: string,
    actorId: string,
    parameters: RenderParameters,
    captions: RenderCaptionReference,
  ) {
    if (!this.captions) throw new WorkRenderError('INVALID_REQUEST');
    const exported = await this.captions.export(
      workId,
      actorId,
      captions.transcriptId,
      'ass',
      {
        revision: captions.revision,
        startMs: parameters.startMs,
        endMs: parameters.endMs,
        ...(parameters.captionStyle ? { style: parameters.captionStyle } : {}),
        ...(parameters.playback && parameters.playback.speed !== 1
          ? { playbackSpeed: parameters.playback.speed }
          : {}),
      },
    );
    if (exported.cues.length === 0 && !parameters.captionStyle?.singleWord)
      throw new TranscriptionError('CAPTIONS_EMPTY_IN_RANGE', 'captions');
    return exported;
  }

  private async loadInsertCaptions(
    workId: string,
    actorId: string,
    captions: RenderCaptionReference,
    source: ArtifactWithLink,
    links: readonly ArtifactWithLink[],
  ) {
    if (!this.captions?.loadInsertCaptionSource)
      throw new WorkRenderError('INVALID_REQUEST');
    const { transcript, trustedWords } =
      await this.captions.loadInsertCaptionSource(
        workId,
        actorId,
        captions.transcriptId,
        captions.revision,
      );
    const sameSource =
      transcript.audioArtifactId === source.artifact.id ||
      links.some(
        ({ artifact, link }) =>
          artifact.id === transcript.audioArtifactId &&
          link.origin === 'extractedAudio' &&
          link.metadata.sourceArtifactId === source.artifact.id &&
          link.metadata.sourceSha256 === source.artifact.sha256,
      );
    if (!sameSource) throw new InsertSettingsError('captions.transcriptId');
    return { transcript, trustedWords };
  }

  private exportInsertCaptions(
    {
      transcript,
      trustedWords,
    }: Awaited<ReturnType<TranscriptionService['loadInsertCaptionSource']>>,
    insertion: NonNullable<ResolvedRenderRequest['insertion']>,
    captionStyle: ResolvedCaptionStyle | undefined,
    banner?: BannerRenderLayer,
    speed = 1,
  ): { content: string; untimedCues?: boolean } {
    const { cues, cueWords, conflicts } = projectInsertCaptions(
      transcript.segments,
      insertion.sourceMap,
      insertion.captions === 'source',
      trustedWords,
      { speed, clipKnownWords: captionStyle?.singleWord },
    );
    const conflict = conflicts[0];
    if (conflict) throw new InsertCaptionBoundaryError(conflict);
    if (!cues.length && !captionStyle?.singleWord)
      throw new TranscriptionError('CAPTIONS_EMPTY_IN_RANGE', 'captions');
    if (banner) {
      const overlap = findBannerCaptionOverlap(
        banner.rect,
        banner.interval,
        cues,
        captionStyle ?? parseCaptionStyle(undefined),
        cueWords,
      );
      if (overlap) throw new BannerCaptionOverlapError(overlap);
    }
    const untimedCues =
      captionStyle?.singleWord && hasUntimedCaptionCues(cues, cueWords);
    try {
      if (captionStyle?.splitLongCues) {
        const prepared = prepareCaptionCues(cues, cueWords, captionStyle);
        return {
          content: generateAss(prepared.segments, captionStyle, prepared.words),
          untimedCues,
        };
      }
      return {
        content: generateAss(cues, captionStyle, cueWords),
        untimedCues,
      };
    } catch (error) {
      if (!(error instanceof CaptionLayoutError)) throw error;
      throw new TranscriptionError(
        'CAPTION_TOO_WIDE',
        'segments',
        { segmentIndex: error.segmentIndex },
        { cause: error },
      );
    }
  }

  private async renderAndAccept(
    workId: string,
    actorId: string,
    source: ArtifactWithLink,
    originRef: string,
    parameters: RenderParameters,
    banner: ResolvedRenderRequest['banner'],
    insertion: ResolvedRenderRequest['insertion'],
    background: ResolvedRenderRequest['background'],
    audioMixAsset: ArtifactWithLink | undefined,
    checkedCaptions: ResolvedRenderRequest['checkedCaptions'],
    signal?: AbortSignal,
    producerStepId: string | null = null,
  ): Promise<WorkRenderPendingResult> {
    return this.resources.run(
      async () => {
        await mkdir(this.stagingDirectory, { recursive: true, mode: 0o700 });
        await this.resources.cleanup(this.stagingDirectory);
        const directory = await mkdtemp(join(this.stagingDirectory, 'render-'));
        const releaseActive = this.resources.markActive(directory);
        const filename = 'render.mp4';
        const outputPath = join(directory, filename);
        const { startMs, endMs, profile, captions } = parameters;
        const mixAudio = audioMixRequiresRender(parameters.audioMix ?? null);
        const renderVideoPath = mixAudio
          ? join(directory, 'render-video.mp4')
          : outputPath;
        try {
          let subtitlePath: string | undefined;
          let assSha256: string | undefined;
          let untimedCaptionCues = false;
          if (captions) {
            if (!parameters.captionStyle)
              throw new WorkRenderError('INVALID_CAPTION_STYLE');
            await this.fontVerifier?.verify(parameters.captionStyle.fontId);
            const { content, untimedCues } =
              checkedCaptions ??
              (await this.exportCaptions(
                workId,
                actorId,
                parameters,
                captions,
              ));
            untimedCaptionCues = Boolean(untimedCues);
            assSha256 = createHash('sha256')
              .update(content, 'utf8')
              .digest('hex');
            subtitlePath = join(directory, 'captions.ass');
            await writeFile(subtitlePath, content, {
              encoding: 'utf8',
              mode: 0o600,
            });
          }
          let editSpec = insertion
            ? insertionEditSpec(
                parameters,
                source,
                insertion,
                background,
                banner,
              )
            : banner
              ? bannerEditSpec(parameters, source, banner, background)
              : basicEditSpec(parameters, source, background);
          if (audioMixAsset) {
            const priorInputs = editSpec.inputFiles;
            if (!Array.isArray(priorInputs))
              throw new WorkRenderError('INVALID_REQUEST');
            editSpec = validateEditSpecSnapshot({
              ...editSpec,
              inputFiles: [
                ...priorInputs,
                {
                  id: audioMixAsset.artifact.id,
                  sha256: audioMixAsset.artifact.sha256,
                  sizeBytes: audioMixAsset.artifact.sizeBytes,
                },
              ],
            });
          }
          let timing: InsertRenderTiming | undefined;
          try {
            const observed = await this.renderer.render({
              inputPath: source.artifact.storageKey,
              outputPath: renderVideoPath,
              startMs,
              endMs,
              profile,
              ...(parameters.layout ? { layout: parameters.layout } : {}),
              ...(parameters.framing ? { framing: parameters.framing } : {}),
              ...(background ? { background: background.layer } : {}),
              ...(subtitlePath ? { subtitlePath } : {}),
              ...(banner ? { banner: banner.layer } : {}),
              ...(insertion ? { insertion: insertion.layer } : {}),
              ...(parameters.playback ? { playback: parameters.playback } : {}),
              ...(parameters.videoVariation
                ? { videoVariation: parameters.videoVariation }
                : {}),
              signal,
            });
            if (observed) timing = observed;
          } catch (error) {
            throw new WorkRenderError(
              error instanceof Error &&
                error.message === 'PLAYBACK_FILTER_UNAVAILABLE'
                ? 'PLAYBACK_FILTER_UNAVAILABLE'
                : 'RENDER_FAILED',
              undefined,
              { cause: error },
            );
          }
          const durationMs =
            insertion?.layer.map.outputDurationMs ??
            scenePlaybackDurationMs(startMs, endMs, parameters.playback);
          const insertSpan = insertion?.layer.map.spans[1];
          const insertionInterval = insertSpan
            ? {
                startMs: insertSpan.outputStartMs,
                endMs: insertSpan.outputEndMs,
              }
            : undefined;
          if (mixAudio) {
            if (!parameters.audioMix || !this.audioMixer)
              throw new WorkRenderError('RENDER_FAILED');
            try {
              await this.audioMixer.apply({
                inputPath: renderVideoPath,
                outputPath,
                ...(audioMixAsset
                  ? { musicPath: audioMixAsset.artifact.storageKey }
                  : {}),
                ...(audioMixAsset && insertionInterval
                  ? { musicPause: insertionInterval }
                  : {}),
                spec: parameters.audioMix,
                durationMs,
                ...(signal ? { signal } : {}),
              });
            } catch (error) {
              throw new WorkRenderError('RENDER_FAILED', undefined, {
                cause: error,
              });
            }
          }
          const quality = await this.qualityChecker.inspect(
            outputPath,
            {
              allowedVideoCodecs: ['h264'],
              durationMs,
              ...(insertion || parameters.playback
                ? { durationToleranceMs: Math.ceil(1000 / 30) }
                : {}),
            },
            signal,
          );
          if (!quality.passed) {
            const findings = quality.findings.map((finding) =>
              finding.code === 'PROBE_FAILED' ||
              finding.code === 'FULL_DECODE_FAILED'
                ? { ...finding, message: finding.code }
                : finding,
            );
            throw new WorkRenderError('QUALITY_CHECK_FAILED', {
              ...quality,
              findings,
            });
          }
          const staged = await stageObject(
            createReadStream(outputPath),
            directory,
            {
              signal,
            },
          );
          try {
            const media = await this.intake.accept({
              workId,
              actorId,
              role: 'clip',
              origin: 'render',
              originRef,
              filename,
              staged,
              metadata: {
                ...parameters,
                editSpec,
                ...(assSha256 ? { assSha256 } : {}),
                ...(banner ? { bannerInterval: banner.layer.interval } : {}),
                ...(insertionInterval
                  ? {
                      ...(timing ? { insertionVideoTiming: timing } : {}),
                      insertionInterval,
                    }
                  : {}),
                sourceSha256: source.artifact.sha256,
                boundaries: { startMs, endMs, durationMs },
                quality,
                warnings: [
                  ...(untimedCaptionCues ? ['SINGLE_WORD_UNTIMED_CUES'] : []),
                  ...(insertion?.repeatsScene ? ['INSERT_REPEATS_SCENE'] : []),
                  ...quality.findings
                    .filter(({ severity }) => severity === 'warning')
                    .map(({ code }) => code),
                ],
              },
              signal,
            });
            return this.pendingFromMedia(
              workId,
              actorId,
              media,
              parameters,
              producerStepId ?? null,
            );
          } catch (error) {
            if (
              error instanceof MediaIntakeError &&
              error.code === 'IDEMPOTENCY_CONFLICT'
            ) {
              const prior = await this.links.findByOrigin(
                workId,
                'render',
                originRef,
              );
              if (prior)
                return this.pendingFromMedia(
                  workId,
                  actorId,
                  prior,
                  parameters,
                  producerStepId ?? null,
                );
            }
            throw error;
          }
        } finally {
          releaseActive();
          await rm(directory, { recursive: true, force: true });
        }
      },
      { path: this.stagingDirectory, signal },
    );
  }
}
