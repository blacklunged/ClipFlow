import { resolve } from 'node:path';
import type {
  InsertRenderLayer,
  RenderProfile,
  RenderRequest,
} from '../../modules/clips/render/clip-renderer.js';
import type {
  MediaStreamSummary,
  NormalizedMediaProbe,
} from '../../modules/sources/media-probe.js';
import {
  buildInsertSegmentCfrFilter,
  buildInsertSegmentSpatialFilter,
} from './ffmpeg-insert-segment.js';
import { buildInsertKeyLayerFilter } from './ffmpeg-insert-key.js';

const FPS = 30;
const SAMPLE_RATE = 48_000;
const SAMPLES_PER_MS = SAMPLE_RATE / 1000;

export interface InsertJoinPlan {
  filterComplex: string;
  internal: boolean;
  outputFrames: number;
  entryFrame: number;
  exitFrame: number;
  outputBoundaries: readonly [number, number, number, number];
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
  for (const span of map.spans) {
    if (
      !integer(span.sourceStartMs) ||
      !integer(span.sourceEndMs, 1) ||
      span.sourceEndMs <= span.sourceStartMs ||
      !integer(span.outputStartMs) ||
      !integer(span.outputEndMs, 1) ||
      span.outputEndMs <= span.outputStartMs ||
      span.sourceEndMs - span.sourceStartMs !==
        span.outputEndMs - span.outputStartMs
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

function videoTrim(label: string, frames: FrameRange, output: string): string {
  return `[${label}]trim=start_frame=${frames.start}:end_frame=${frames.end},setpts=PTS-STARTPTS[${output}]`;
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
 * at absolute source-frame boundaries; each part is trimmed by frame number.
 * Audio is joined in a separate concat with durations tied to those same frame
 * boundaries, so an inserted audio tail cannot move the resumed main audio.
 */
export function buildInsertJoinPlan(
  request: RenderRequest,
  mainProbe: NormalizedMediaProbe,
  insertionProbe: NormalizedMediaProbe,
  profile: RenderProfile,
  subtitleFilename?: string,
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
  const sameArtifactPath =
    resolve(request.inputPath) === resolve(insertion.inputPath);
  const internal = sameArtifactPath && insertVideo.index === mainVideo.index;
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
  const insertOutputFrames = outputFrames - mainBefore.count - mainAfter.count;
  if (
    insertOutputFrames < 1 ||
    Math.abs(insertOutputFrames - insertFrames.count) > 2
  )
    invalid('frameAlignment');
  if (!Number.isSafeInteger(outputFrames) || outputFrames < 1)
    invalid('outputFrames');

  const outputBoundaries = [
    0,
    mainBefore.count,
    mainBefore.count + insertOutputFrames,
    outputFrames,
  ] as const;
  const insertVideoAlignment =
    insertOutputFrames > insertFrames.count
      ? `tpad=stop_mode=clone:stop=${insertOutputFrames - insertFrames.count}`
      : insertOutputFrames < insertFrames.count
        ? `trim=end_frame=${insertOutputFrames}`
        : 'null';
  const keyedInsertion = insertion.chromaKey
    ? buildInsertKeyLayerFilter(
        'insertCfr',
        insertVideo,
        profile,
        insertion.chromaKey,
      )
    : undefined;
  const graph = [
    buildInsertSegmentCfrFilter(0, mainVideo, 'mainNormalized'),
    internal
      ? '[mainNormalized]split=3[mainBeforeSource][insertSource][mainAfterSource]'
      : '[mainNormalized]split=2[mainBeforeSource][mainAfterSource]',
    ...(!internal
      ? [
          buildInsertSegmentCfrFilter(1, insertVideo, 'insertNormalized'),
          '[insertNormalized]null[insertSource]',
        ]
      : []),
    videoTrim('mainBeforeSource', mainBefore, 'mainBeforeCfr'),
    videoTrim('insertSource', insertFrames, 'insertSourceCfr'),
    `[insertSourceCfr]${insertVideoAlignment},setpts=N/(30*TB)[insertCfr]`,
    videoTrim('mainAfterSource', mainAfter, 'mainAfterCfr'),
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
    ...(keyedInsertion
      ? [
          '[mainBefore]split=2[mainBeforeConcat][pauseSource]',
          `[pauseSource]trim=start_frame=${mainBefore.count - 1}:end_frame=${mainBefore.count},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop=${insertOutputFrames - 1},setpts=N/(30*TB),format=yuv444p[pause]`,
          keyedInsertion.filter,
          `[pause][insertKey]overlay=x=${keyedInsertion.rect.x}:y=${keyedInsertion.rect.y}:format=yuv444:alpha=straight:shortest=1:eof_action=pass[insertComposite]`,
          '[mainBeforeConcat][insertComposite][mainAfter]concat=n=3:v=1:a=0[videoConcat]',
        ]
      : [
          buildInsertSegmentSpatialFilter(
            'insertCfr',
            insertVideo,
            profile,
            'insertVideo',
          ),
          '[mainBefore][insertVideo][mainAfter]concat=n=3:v=1:a=0[videoConcat]',
        ]),
    '[videoConcat]setpts=N/(30*TB)[videoJoined]',
  ];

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
      internal && insertion.audio === 'source'
        ? '[mainAudioTimeline]asplit=3[mainBeforeAudioSource][insertAudioSource][mainAfterAudioSource]'
        : '[mainAudioTimeline]asplit=2[mainBeforeAudioSource][mainAfterAudioSource]',
      `[mainBeforeAudioSource]atrim=start_sample=${mainStartSample}:end_sample=${mainCutSample},asetpts=PTS-STARTPTS[mainBeforeAudio]`,
      `[mainAfterAudioSource]atrim=start_sample=${mainCutSample}:end_sample=${mainEndSample},asetpts=PTS-STARTPTS[mainAfterAudio]`,
    );
  } else {
    graph.push(
      silence(mainCutSample - mainStartSample, 'mainBeforeAudio'),
      silence(mainEndSample - mainCutSample, 'mainAfterAudio'),
    );
  }

  if (insertion.audio === 'silence') {
    graph.push(silence(insertOutputSamples, 'insertAudio'));
  } else {
    if (!insertAudio) invalid('insertAudioMissing');
    if (internal) {
      graph.push(
        `[insertAudioSource]atrim=start_sample=${insertStartSample}:end_sample=${insertEndSample},asetpts=PTS-STARTPTS,apad=whole_len=${insertOutputSamples},atrim=end_sample=${insertOutputSamples}[insertAudio]`,
      );
    } else {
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
  }
  graph.push(
    '[mainBeforeAudio][insertAudio][mainAfterAudio]concat=n=3:v=0:a=1[a]',
    `[videoJoined]${subtitleFilename ? `ass=${subtitleFilename},` : ''}format=yuv420p[v]`,
  );

  return {
    filterComplex: graph.join(';'),
    internal,
    outputFrames,
    entryFrame: outputBoundaries[1],
    exitFrame: outputBoundaries[2],
    outputBoundaries,
  };
}
