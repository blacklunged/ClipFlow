import { createDefaultLayout } from '../../src/modules/clips/composition/layout.js';
import { BANNER_CANVAS } from '../../src/modules/clips/composition/banner-settings.js';
import {
  type NormalizedMediaProbe,
  primaryVideo,
} from '../../src/modules/sources/media-probe.js';
import type {
  CaptionStyleSettings,
  HighlightSceneView,
  InsertSettings,
  TranscriptSegmentView,
  RenderInput,
  UploadRole,
  WorkArtifactView,
} from './api.js';

export const AD_MODES = {
  none: { label: 'Без рекламы' },
  png: { label: 'Баннер PNG', accept: '.png,image/png', role: 'image' },
  video: {
    label: 'Видеобаннер с хромакеем',
    accept: 'video/*',
    role: 'video',
  },
  insert: { label: 'Отдельная видеовставка', accept: 'video/*', role: 'video' },
} as const satisfies Record<
  string,
  { label: string; accept?: string; role?: UploadRole }
>;

export type AdMode = keyof typeof AD_MODES;

export type MontageAd =
  | { kind: 'none' }
  | { kind: 'png'; media: WorkArtifactView }
  | { kind: 'video'; media: WorkArtifactView; keyColor: string }
  | { kind: 'insert'; media: WorkArtifactView; positionMs: number };

export interface MontageInputs {
  source: WorkArtifactView;
  background: WorkArtifactView;
  ad: MontageAd;
}

interface MontagePreset {
  id: string;
  title: string;
  buildRender(input: MontageInputs): RenderInput;
  captionStyle: CaptionStyleSettings;
}

function readProbe(media: WorkArtifactView): NormalizedMediaProbe | undefined {
  return media.link.metadata.probe as NormalizedMediaProbe | undefined;
}

export function montageHasAudio(media: WorkArtifactView): boolean {
  return (
    readProbe(media)?.streams.some(({ kind }) => kind === 'audio') ?? false
  );
}

function requireDuration(durationMs: number | null | undefined, label: string) {
  if (
    typeof durationMs !== 'number' ||
    !Number.isSafeInteger(durationMs) ||
    durationMs <= 0
  )
    throw new Error(`Не удалось определить длительность файла «${label}».`);
  return durationMs;
}

export function buildCircleLayout(
  background: WorkArtifactView,
): NonNullable<RenderInput['layout']> {
  const imageOrVideo = {
    artifactId: background.artifact.id,
    sha256: background.artifact.sha256,
    fit: 'cover',
    focusX: 0.5,
    focusY: 0.5,
  } as const;
  return {
    kind: 'circle',
    centerX: 0.5,
    centerY: 0.453125,
    sizeByWidth: 5 / 6,
    focusX: 0.5,
    focusY: 0.5,
    zoom: 1,
    background:
      background.link.role === 'video'
        ? { ...imageOrVideo, kind: 'video', startMs: 0, loop: true }
        : { ...imageOrVideo, kind: 'image' },
  };
}

function buildFunnyVideoRender({
  source,
  background,
  ad,
}: MontageInputs): RenderInput {
  const endMs = requireDuration(
    readProbe(source)?.durationMs,
    source.link.filename,
  );
  const input: RenderInput = {
    sourceArtifactId: source.artifact.id,
    startMs: 0,
    endMs,
    profile: 'vertical-1080-v1',
    layout: buildCircleLayout(background),
  };
  if (ad.kind === 'none') return input;

  const artifactId = ad.media.artifact.id;
  const rect = { x: 0, y: 0, ...BANNER_CANVAS };
  if (ad.kind === 'png') {
    input.banner = {
      material: { kind: 'png', artifactId },
      captionsOnTop: true,
      rect,
      timing: { mode: 'all' },
    };
  } else if (ad.kind === 'video') {
    input.banner = {
      material: {
        kind: 'video',
        artifactId,
        startMs: 0,
        loop: true,
        key: { color: ad.keyColor, similarity: 0.2, blend: 0.1 },
      },
      rect,
      captionsOnTop: true,
      timing: { mode: 'all' },
    };
  } else {
    if (
      !Number.isSafeInteger(ad.positionMs) ||
      ad.positionMs <= 0 ||
      ad.positionMs >= endMs
    )
      throw new Error('Время вставки должно быть внутри исходного ролика.');
    const probe = readProbe(ad.media);
    const video = primaryVideo(probe);
    const durationMs = requireDuration(
      Math.min(probe?.durationMs ?? Infinity, video?.durationMs ?? Infinity),
      ad.media.link.filename,
    );
    input.insertion = {
      artifactId,
      startMs: 0,
      endMs: durationMs,
      punchlineMs: ad.positionMs,
      leadMs: 0,
      audio: montageHasAudio(ad.media) ? 'source' : 'silence',
      captions: 'off',
    };
  }
  return input;
}

export const MONTAGE_PRESETS: readonly MontagePreset[] = [
  {
    id: 'funny-video-v1',
    title: 'Смешные видео',
    buildRender: buildFunnyVideoRender,
    captionStyle: {
      fontId: 'dejavu-sans',
      fontSize: 84,
      wordHighlight: true,
      singleLine: true,
      splitLongCues: true,
    },
  },
];

export const EPISODE_MONTAGE_PRESET = {
  id: 'episode-scenes-v1',
  title: 'Сериалы и стендап',
  framing: 'center',
  layout: createDefaultLayout('cover'),
  captionStyle: MONTAGE_PRESETS[0].captionStyle,
  defaults: {
    series: { count: 5, minSeconds: 20, maxSeconds: 60 },
    standup: { count: 5, minSeconds: 15, maxSeconds: 60 },
  },
} as const;

export function episodeMidrollPoint(
  scene: Pick<HighlightSceneView, 'startMs' | 'endMs'>,
  cues: readonly TranscriptSegmentView[],
): number {
  const { startMs, endMs } = scene;
  const middle = Math.round((startMs + endMs) / 2);
  const interior = (endMs - startMs) * 0.15;
  const points = cues
    .flatMap(({ startMs, endMs }) => [startMs, endMs])
    .filter((point) => point > startMs + interior && point < endMs - interior);
  return points.reduce(
    (best, point) =>
      Math.abs(point - middle) < Math.abs(best - middle) ? point : best,
    points[0] ?? middle,
  );
}

export function buildEpisodeMidroll(
  material: WorkArtifactView,
  scene: Pick<HighlightSceneView, 'startMs' | 'endMs'>,
  pointMs: number,
): InsertSettings {
  if (
    !Number.isSafeInteger(pointMs) ||
    pointMs <= scene.startMs ||
    pointMs >= scene.endMs
  )
    throw new Error('Укажите точку мидролла внутри сцены.');
  const probe = readProbe(material);
  const video = primaryVideo(probe);
  return {
    artifactId: material.artifact.id,
    startMs: 0,
    endMs: requireDuration(
      Math.min(probe?.durationMs ?? Infinity, video?.durationMs ?? Infinity),
      material.link.filename,
    ),
    punchlineMs: pointMs,
    leadMs: 0,
    audio: montageHasAudio(material) ? 'source' : 'silence',
    captions: 'off',
  };
}
