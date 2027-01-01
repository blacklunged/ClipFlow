import { resolve } from 'node:path';
import { BANNER_CANVAS } from '../../modules/clips/composition/banner-settings.js';
import type { FramingMap } from '../../modules/clips/composition/framing.js';
import { scalePlaybackTimeMs } from '../../modules/clips/composition/playback.js';
import type { CompositionLayout } from '../../modules/clips/composition/layout.js';
import type {
  BackgroundRenderLayer,
  InsertRenderLayer,
  RenderProfile,
  RenderRequest,
} from '../../modules/clips/render/clip-renderer.js';
import {
  buildAudioPlaybackSuffix,
  rotationFilter,
} from '../../modules/clips/render/clip-renderer.js';
import type {
  MediaStreamSummary,
  NormalizedMediaProbe,
} from '../../modules/sources/media-probe.js';
import { buildBannerOverlayFromLabel } from './ffmpeg-banner-overlay.js';
import {
  buildBackgroundSegments,
  buildCanvasSegmentFilters,
} from './ffmpeg-composition.js';
import { buildInsertKeyLayerFilter } from './ffmpeg-insert-key.js';
import {
  buildInsertSegmentCfrFilter,
  buildInsertSegmentSpatialFilter,
} from './ffmpeg-insert-segment.js';
import { buildVideoVariationFilter } from './ffmpeg-video-variation.js';

const FPS = 30;
const SAMPLE_RATE = 48_000;
const SAMPLES_PER_MS = SAMPLE_RATE / 1000;

export interface InsertJoinPlan {
  filterComplex: string;
  outputFrames: number;
  entryFrame: number;
  exitFrame: number;
  outputBoundaries: readonly [number, number, number, number];
}

export interface InsertJoinComposition {
  layout?: CompositionLayout;
  framing?: FramingMap;
  background?: BackgroundRenderLayer;
  backgroundInputIndex?: number;
  backgroundStream?: MediaStreamSummary;
}

interface FrameRange {
  start: number;
  end: number;
  count: number;
}

function invalid(field: string): never {
  throw new Error(`INVALID_INSERTION: ${field}`);
}

function integer(value: number, minimum = 0): boolean {
  return Number.isSafeInteger(value) && value >= minimum;
}

function frameAt(sourceMs: number, streamOriginMs: number): number {
  const frame = Math.ceil(((sourceMs - streamOriginMs) * FPS) / 1000 - 1e-9);
  if (!Number.isSafeInteger(frame)) invalid('frameBoundary');
  return frame;
}

function sampleAt(sourceMs: number, streamOriginMs: number): number {
  const sample = Math.round((sourceMs - streamOriginMs) * SAMPLES_PER_MS);
  if (!Number.isSafeInteger(sample) || sample < 0) invalid('audioBoundary');
  return sample;
}

function range(
  startMs: number,
  endMs: number,
  probe: NormalizedMediaProbe,
  stream: MediaStreamSummary,
): FrameRange {
  const originMs =
    (stream.startTimeMs ?? probe.startTimeMs ?? 0) - (probe.startTimeMs ?? 0);
  const start = frameAt(startMs, originMs);
  const end = frameAt(endMs, originMs);
  if (start < 0 || end <= start) invalid('frameRange');
  return { start, end, count: end - start };
}

function streamDurationEndMs(
  probe: NormalizedMediaProbe,
  stream: MediaStreamSummary,
): number {
  const originMs =
    (stream.startTimeMs ?? probe.startTimeMs ?? 0) - (probe.startTimeMs ?? 0);
  if (stream.durationMs !== null && Number.isFinite(stream.durationMs))
    return originMs + stream.durationMs;
  if (probe.durationMs !== null && Number.isFinite(probe.durationMs))
    return probe.durationMs;
  invalid('duration');
}

function validateMap(
  request: RenderRequest,
  insertion: InsertRenderLayer,
): void {
  const map = insertion.map;
  if (!map || !Array.isArray(map.spans) || map.spans.length !== 3)
    invalid('map.spans');
  const [before, inserted, after] = map.spans;
  if (!before || !inserted || !after) invalid('map.spans');
  if (
    before.occurrence !== 0 ||
    before.role !== 'main' ||
    inserted.occurrence !== 1 ||
    inserted.role !== 'insert' ||
    after.occurrence !== 2 ||
    after.role !== 'main'
  )
    invalid('map.roles');
  if (
    !before.inputFileId ||
    before.inputFileId !== after.inputFileId ||
    !inserted.inputFileId
  )
    invalid('map.inputFileId');
  const speed = request.playback?.speed ?? 1;
  for (const span of map.spans) {
    const expectedDuration =
      span.role === 'insert'
        ? span.sourceEndMs - span.sourceStartMs
        : scalePlaybackTimeMs(span.sourceEndMs - before.sourceStartMs, speed) -
          scalePlaybackTimeMs(span.sourceStartMs - before.sourceStartMs, speed);
    if (
      !integer(span.sourceStartMs) ||
      !integer(span.sourceEndMs, 1) ||
      span.sourceEndMs <= span.sourceStartMs ||
      !integer(span.outputStartMs) ||
      !integer(span.outputEndMs, 1) ||
      span.outputEndMs <= span.outputStartMs ||
      expectedDuration !== span.outputEndMs - span.outputStartMs
    )
      invalid('map.interval');
  }
  if (
    before.sourceStartMs !== request.startMs ||
    after.sourceEndMs !== request.endMs ||
    before.sourceEndMs !== map.cutSourceMs ||
    after.sourceStartMs !== map.cutSourceMs ||
    before.outputStartMs !== 0 ||
    before.outputEndMs !== inserted.outputStartMs ||
    inserted.outputEndMs !== after.outputStartMs ||
    after.outputEndMs !== map.outputDurationMs ||
    !integer(map.punchlineOutputMs, 0) ||
    map.punchlineOutputMs > map.outputDurationMs
  )
    invalid('map.boundaries');

  const samePath = resolve(request.inputPath) === resolve(insertion.inputPath);
  if (samePath !== (before.inputFileId === inserted.inputFileId))
    invalid('map.path');
}

function selectedVideo(
  probe: NormalizedMediaProbe,
  streamIndex?: number,
): MediaStreamSummary {
  const stream = probe.streams.find(
    (candidate) =>
      candidate.kind === 'video' &&
      !candidate.attachedPicture &&
      (streamIndex === undefined || candidate.index === streamIndex),
  );
  if (!stream) invalid(streamIndex === undefined ? 'mainVideo' : 'streamIndex');
  return stream;
}

function selectedAudio(
  probe: NormalizedMediaProbe,
): MediaStreamSummary | undefined {
  return probe.streams.find((stream) => stream.kind === 'audio');
}

function validateSourceRange(
  probe: NormalizedMediaProbe,
  stream: MediaStreamSummary,
  startMs: number,
  endMs: number,
  field: string,
): void {
  const durationEndMs = streamDurationEndMs(probe, stream);
  const originMs =
    (stream.startTimeMs ?? probe.startTimeMs ?? 0) - (probe.startTimeMs ?? 0);
  if (startMs < originMs || endMs > durationEndMs) invalid(field);
}

function videoTrim(
  label: string,
  frames: FrameRange,
  output: string,
  speed = 1,
  outputFrames = frames.count,
): string {
  const trim = `[${label}]trim=start_frame=${frames.start}:end_frame=${frames.end}`;
  if (speed === 1) return `${trim},setpts=PTS-STARTPTS[${output}]`;
  return `${trim},settb=AVTB,setpts=(PTS-STARTPTS)/${speed},fps=30,tpad=stop_mode=clone:stop=2,trim=end_frame=${outputFrames},setpts=N/(30*TB)[${output}]`;
}

function audioBase(
  inputIndex: number,
  probe: NormalizedMediaProbe,
  stream: MediaStreamSummary,
  timelineOriginMs: number,
  outputSamples: number,
  label: string,
): string {
  const streamOriginMs =
    (stream.startTimeMs ?? probe.startTimeMs ?? 0) - (probe.startTimeMs ?? 0);
  const startOffsetSeconds = (streamOriginMs - timelineOriginMs) / 1000;
  return `[${inputIndex}:${stream.index}]asetpts=PTS-STARTPTS+${startOffsetSeconds}/TB,aresample=${SAMPLE_RATE}:async=0:first_pts=0,aformat=sample_rates=${SAMPLE_RATE}:channel_layouts=stereo,apad=whole_len=${outputSamples}[${label}]`;
}

function silence(samples: number, label: string): string {
  return `anullsrc=r=${SAMPLE_RATE}:cl=stereo,atrim=end_sample=${samples},asetpts=PTS-STARTPTS[${label}]`;
}

/**
 * Creates one continuous-CFR graph. Main media is normalized once, then split
 * at absolute source-frame boundaries. The insert reads independently so a
 * range earlier in the same file cannot queue frames while the main scene is decoded.
 * Audio is joined at exact sample boundaries on the source timeline.
 */
export function buildInsertJoinPlan(
  request: RenderRequest,
  mainProbe: NormalizedMediaProbe,
  insertionProbe: NormalizedMediaProbe,
  profile: RenderProfile,
  subtitleFilename?: string,
  composition?: InsertJoinComposition,
): InsertJoinPlan {
  const insertion = request.insertion;
  if (!insertion) invalid('missing');
  validateMap(request, insertion);

  const mainVideo = selectedVideo(mainProbe);
  const insertVideo = selectedVideo(insertionProbe, insertion.streamIndex);
  const [before, inserted, after] = insertion.map.spans;
  validateSourceRange(
    mainProbe,
    mainVideo,
    before.sourceStartMs,
    after.sourceEndMs,
    'mainRange',
  );
  validateSourceRange(
    insertionProbe,
    insertVideo,
    inserted.sourceStartMs,
    inserted.sourceEndMs,
    'insertRange',
  );
  const mainBefore = range(
    before.sourceStartMs,
    before.sourceEndMs,
    mainProbe,
    mainVideo,
  );
  const mainAfter = range(
    after.sourceStartMs,
    after.sourceEndMs,
    mainProbe,
    mainVideo,
  );
  const insertFrames = range(
    inserted.sourceStartMs,
    inserted.sourceEndMs,
    insertionProbe,
    insertVideo,
  );
  if (mainBefore.count < 1 || mainAfter.count < 1 || insertFrames.count < 1)
    invalid('tooShortFor30Fps');
  const outputFrames = frameAt(insertion.map.outputDurationMs, 0);
  const speed = request.playback?.speed ?? 1;
  const beforeOutputFrames =
    speed === 1 ? mainBefore.count : frameAt(before.outputEndMs, 0);
  const insertOutputFrames =
    speed === 1
      ? outputFrames - mainBefore.count - mainAfter.count
      : frameAt(inserted.outputEndMs, 0) - beforeOutputFrames;
  const afterOutputFrames =
    outputFrames - beforeOutputFrames - insertOutputFrames;
  if (
    beforeOutputFrames < 1 ||
    afterOutputFrames < 1 ||
    insertOutputFrames < 1 ||
    Math.abs(insertOutputFrames - insertFrames.count) > 2
  )
    invalid('frameAlignment');
  if (!Number.isSafeInteger(outputFrames) || outputFrames < 1)
    invalid('outputFrames');

  const outputBoundaries = [
    0,
    beforeOutputFrames,
    beforeOutputFrames + insertOutputFrames,
    outputFrames,
  ] as const;
  const insertVideoAlignment =
    insertOutputFrames > insertFrames.count
      ? `tpad=stop_mode=clone:stop=${insertOutputFrames - insertFrames.count}`
      : insertOutputFrames < insertFrames.count
        ? `trim=end_frame=${insertOutputFrames}`
        : 'null';
  const blur = insertion.freezeBlur
    ? `gblur=sigma=${(insertion.freezeBlur * profile.width) / BANNER_CANVAS.width}:steps=2`
    : undefined;
  const overlay =
    insertion.chromaKey ??
    (insertion.overlayRect
      ? { rect: insertion.overlayRect }
      : blur
        ? { rect: { x: 0, y: 0, ...BANNER_CANVAS } }
        : undefined);
  const insertionOverlay = overlay
    ? buildInsertKeyLayerFilter('insertCfr', insertVideo, profile, overlay)
    : undefined;
  const variation = buildVideoVariationFilter(request.videoVariation, {
    start: mainBefore.start,
    end: mainAfter.end,
  });
  const graph = [
    ...(variation
      ? [
          buildInsertSegmentCfrFilter(0, mainVideo, 'mainCfr'),
          `[mainCfr]${variation}[mainNormalized]`,
        ]
      : [buildInsertSegmentCfrFilter(0, mainVideo, 'mainNormalized')]),
    '[mainNormalized]split=2[mainBeforeSource][mainAfterSource]',
    buildInsertSegmentCfrFilter(1, insertVideo, 'insertSource'),
    videoTrim(
      'mainBeforeSource',
      mainBefore,
      'mainBeforeCfr',
      speed,
      beforeOutputFrames,
    ),
    videoTrim('insertSource', insertFrames, 'insertSourceCfr'),
    `[insertSourceCfr]${insertVideoAlignment},setpts=N/(30*TB)[insertCfr]`,
    videoTrim(
      'mainAfterSource',
      mainAfter,
      'mainAfterCfr',
      speed,
      afterOutputFrames,
    ),
  ];

  if (composition?.layout) {
    const layout = composition.layout;
    let backgroundLabels: Array<string | undefined> = [
      undefined,
      undefined,
      undefined,
    ];
    if (
      layout.kind !== 'cover' &&
      (layout.background.kind === 'image' || layout.background.kind === 'video')
    ) {
      if (
        !composition.background ||
        !composition.backgroundStream ||
        composition.backgroundInputIndex === undefined
      )
        invalid('background');
      const prepared = buildBackgroundSegments(
        composition.backgroundInputIndex,
        composition.backgroundStream,
        composition.background,
        profile,
        insertion.map.outputDurationMs,
        [beforeOutputFrames, insertOutputFrames, afterOutputFrames],
      );
      graph.push(...prepared.filters);
      backgroundLabels = prepared.labels;
    }
    const normalizedMain: MediaStreamSummary = {
      ...mainVideo,
      rotationDegrees: null,
      sampleAspectRatio: '1:1',
    };
    if (insertionOverlay) {
      graph.push(
        `[mainBeforeCfr]scale=iw*sar:ih:flags=lanczos,setsar=1,${rotationFilter(mainVideo.rotationDegrees)}[mainBeforeSpatial]`,
        '[mainBeforeSpatial]split=2[mainBeforeCanvasSource][mainBeforePauseSource]',
      );
      graph.push(
        ...buildCanvasSegmentFilters({
          contentLabel: 'mainBeforeCanvasSource',
          stream: normalizedMain,
          profile,
          outputLabel: 'mainBefore',
          layout,
          backgroundLabel: backgroundLabels[0],
          ...(composition.framing ? { framing: composition.framing } : {}),
          framingStartMs: before.sourceStartMs,
          framingSpeed: speed,
        }),
      );
      graph.push(
        `[mainBeforePauseSource]trim=start_frame=${beforeOutputFrames - 1}:end_frame=${beforeOutputFrames},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop=${insertOutputFrames - 1},setpts=N/(30*TB)[pauseRaw]`,
        ...buildCanvasSegmentFilters({
          contentLabel: 'pauseRaw',
          stream: normalizedMain,
          profile,
          outputLabel: 'insertCompositeBase',
          layout,
          backgroundLabel: backgroundLabels[1],
          ...(composition.framing ? { framing: composition.framing } : {}),
          framingStartMs: before.sourceEndMs,
        }),
      );
    } else {
      graph.push(
        ...buildCanvasSegmentFilters({
          contentLabel: 'mainBeforeCfr',
          stream: mainVideo,
          profile,
          outputLabel: 'mainBefore',
          layout,
          backgroundLabel: backgroundLabels[0],
          ...(composition.framing ? { framing: composition.framing } : {}),
          framingStartMs: before.sourceStartMs,
          framingSpeed: speed,
        }),
        ...(insertion.fit === 'contain'
          ? [
              ...(backgroundLabels[1]
                ? [`[${backgroundLabels[1]}]nullsink`]
                : []),
              buildInsertSegmentSpatialFilter(
                'insertCfr',
                insertVideo,
                profile,
                'insertVideo',
              ),
            ]
          : buildCanvasSegmentFilters({
              contentLabel: 'insertCfr',
              stream: insertVideo,
              profile,
              outputLabel: 'insertVideo',
              layout,
              backgroundLabel: backgroundLabels[1],
            })),
      );
    }
    graph.push(
      ...buildCanvasSegmentFilters({
        contentLabel: 'mainAfterCfr',
        stream: mainVideo,
        profile,
        outputLabel: 'mainAfter',
        layout,
        backgroundLabel: backgroundLabels[2],
        ...(composition.framing ? { framing: composition.framing } : {}),
        framingStartMs: after.sourceStartMs,
        framingSpeed: speed,
      }),
    );
    if (insertionOverlay) {
      graph.push(
        ...(blur
          ? [`[insertCompositeBase]${blur}[insertCompositeBlurred]`]
          : []),
        insertionOverlay.filter,
        `[${blur ? 'insertCompositeBlurred' : 'insertCompositeBase'}][insertKey]overlay=x=${insertionOverlay.rect.x}:y=${insertionOverlay.rect.y}:format=yuv444:alpha=straight:shortest=1:eof_action=pass[insertComposite]`,
        '[mainBefore][insertComposite][mainAfter]concat=n=3:v=1:a=0[videoConcat]',
      );
    } else {
      graph.push(
        '[mainBefore][insertVideo][mainAfter]concat=n=3:v=1:a=0[videoConcat]',
      );
    }
  } else {
    graph.push(
      ...(composition?.framing
        ? [
            ...buildCanvasSegmentFilters({
              contentLabel: 'mainBeforeCfr',
              stream: mainVideo,
              profile,
              outputLabel: 'mainBefore',
              framing: composition.framing,
              framingStartMs: before.sourceStartMs,
              framingSpeed: speed,
            }),
            ...buildCanvasSegmentFilters({
              contentLabel: 'mainAfterCfr',
              stream: mainVideo,
              profile,
              outputLabel: 'mainAfter',
              framing: composition.framing,
              framingStartMs: after.sourceStartMs,
              framingSpeed: speed,
            }),
          ]
        : [
            buildInsertSegmentSpatialFilter(
              'mainBeforeCfr',
              mainVideo,
              profile,
              'mainBefore',
            ),
            buildInsertSegmentSpatialFilter(
              'mainAfterCfr',
              mainVideo,
              profile,
              'mainAfter',
            ),
          ]),
    );
    if (insertionOverlay) {
      graph.push(
        '[mainBefore]split=2[mainBeforeConcat][pauseSource]',
        `[pauseSource]trim=start_frame=${beforeOutputFrames - 1}:end_frame=${beforeOutputFrames},setpts=PTS-STARTPTS,${blur ? `${blur},` : ''}tpad=stop_mode=clone:stop=${insertOutputFrames - 1},setpts=N/(30*TB),format=yuv444p[pause]`,
        insertionOverlay.filter,
        `[pause][insertKey]overlay=x=${insertionOverlay.rect.x}:y=${insertionOverlay.rect.y}:format=yuv444:alpha=straight:shortest=1:eof_action=pass[insertComposite]`,
        '[mainBeforeConcat][insertComposite][mainAfter]concat=n=3:v=1:a=0[videoConcat]',
      );
    } else {
      graph.push(
        buildInsertSegmentSpatialFilter(
          'insertCfr',
          insertVideo,
          profile,
          'insertVideo',
        ),
        '[mainBefore][insertVideo][mainAfter]concat=n=3:v=1:a=0[videoConcat]',
      );
    }
  }
  // Limit video in the graph so the muxer can drain the entire audio stream.
  graph.push(
    `[videoConcat]trim=end_frame=${outputFrames},setpts=N/(30*TB)[videoJoined]`,
  );

  const mainAudio = selectedAudio(mainProbe);
  const insertAudio = selectedAudio(insertionProbe);
  if (insertion.audio === 'source' && !insertAudio)
    invalid('insertAudioMissing');
  const mainTimelineOriginMs =
    (mainVideo.startTimeMs ?? mainProbe.startTimeMs ?? 0) -
    (mainProbe.startTimeMs ?? 0);
  const insertTimelineOriginMs =
    (insertVideo.startTimeMs ?? insertionProbe.startTimeMs ?? 0) -
    (insertionProbe.startTimeMs ?? 0);
  const mainStartSample = sampleAt(before.sourceStartMs, mainTimelineOriginMs);
  const mainCutSample = sampleAt(before.sourceEndMs, mainTimelineOriginMs);
  const mainEndSample = sampleAt(after.sourceEndMs, mainTimelineOriginMs);
  const insertStartSample = sampleAt(
    inserted.sourceStartMs,
    insertTimelineOriginMs,
  );
  const insertEndSample = sampleAt(
    inserted.sourceEndMs,
    insertTimelineOriginMs,
  );
  const insertOutputSamples =
    (inserted.outputEndMs - inserted.outputStartMs) * SAMPLES_PER_MS;

  const beforeDurationMs = before.outputEndMs - before.outputStartMs;
  const afterDurationMs = after.outputEndMs - after.outputStartMs;
  if (mainAudio) {
    graph.push(
      audioBase(
        0,
        mainProbe,
        mainAudio,
        mainTimelineOriginMs,
        mainEndSample,
        'mainAudioTimeline',
      ),
      '[mainAudioTimeline]asplit=2[mainBeforeAudioSource][mainAfterAudioSource]',
      `[mainBeforeAudioSource]atrim=start_sample=${mainStartSample}:end_sample=${mainCutSample},asetpts=PTS-STARTPTS${buildAudioPlaybackSuffix(request.playback, beforeDurationMs)}[mainBeforeAudio]`,
      `[mainAfterAudioSource]atrim=start_sample=${mainCutSample}:end_sample=${mainEndSample},asetpts=PTS-STARTPTS${buildAudioPlaybackSuffix(request.playback, afterDurationMs)}[mainAfterAudio]`,
    );
  } else {
    graph.push(
      silence(beforeDurationMs * SAMPLES_PER_MS, 'mainBeforeAudio'),
      silence(afterDurationMs * SAMPLES_PER_MS, 'mainAfterAudio'),
    );
  }

  if (insertion.audio === 'silence') {
    graph.push(silence(insertOutputSamples, 'insertAudio'));
  } else {
    if (!insertAudio) invalid('insertAudioMissing');
    graph.push(
      audioBase(
        1,
        insertionProbe,
        insertAudio,
        insertTimelineOriginMs,
        insertEndSample,
        'insertAudioTimeline',
      ),
      `[insertAudioTimeline]atrim=start_sample=${insertStartSample}:end_sample=${insertEndSample},asetpts=PTS-STARTPTS,apad=whole_len=${insertOutputSamples},atrim=end_sample=${insertOutputSamples}[insertAudio]`,
    );
  }
  graph.push(
    '[mainBeforeAudio][insertAudio][mainAfterAudio]concat=n=3:v=0:a=1[a]',
    request.banner
      ? buildBannerOverlayFromLabel(
          'videoJoined',
          request.banner,
          profile,
          subtitleFilename,
          2,
        )
      : `[videoJoined]${subtitleFilename ? `ass=${subtitleFilename},` : ''}format=yuv420p[v]`,
  );

  return {
    filterComplex: graph.join(';'),
    outputFrames,
    entryFrame: outputBoundaries[1],
    exitFrame: outputBoundaries[2],
    outputBoundaries,
  };
}
