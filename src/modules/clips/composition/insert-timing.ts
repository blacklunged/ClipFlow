import { EditSpecValidationError } from './edit-spec-error.js';
import { scalePlaybackTimeMs } from './playback.js';

export interface InsertSpan {
  occurrence: number;
  role: 'main' | 'insert';
  inputFileId: string;
  sourceStartMs: number;
  sourceEndMs: number;
  outputStartMs: number;
  outputEndMs: number;
}

export interface InsertMap {
  spans: readonly [InsertSpan, InsertSpan, InsertSpan];
  cutSourceMs: number;
  punchlineOutputMs: number;
  outputDurationMs: number;
  playbackSpeed?: number;
}

export function buildInsertMap(
  scene: {
    artifactId: string;
    startMs: number;
    endMs: number;
    punchlineMs: number;
  },
  insert: {
    artifactId: string;
    startMs: number;
    endMs: number;
    leadMs: number;
  },
): InsertMap {
  const { startMs: start, endMs: end, punchlineMs: punchline } = scene;
  if (
    ![start, end, punchline].every(Number.isSafeInteger) ||
    start < 0 ||
    start >= punchline ||
    punchline >= end
  )
    throw new EditSpecValidationError('scene.punchlineMs');
  if (
    !Number.isSafeInteger(insert.leadMs) ||
    insert.leadMs < 0 ||
    insert.leadMs >= punchline - start
  )
    throw new EditSpecValidationError('insert.leadMs');
  if (
    ![insert.startMs, insert.endMs].every(Number.isSafeInteger) ||
    insert.startMs < 0 ||
    insert.startMs >= insert.endMs
  )
    throw new EditSpecValidationError('insert.endMs');
  const cut = punchline - insert.leadMs;
  const join = cut - start;
  const duration = insert.endMs - insert.startMs;
  const outputDurationMs = end - start + duration;
  if (!Number.isSafeInteger(outputDurationMs))
    throw new EditSpecValidationError('insert.endMs');
  return {
    cutSourceMs: cut,
    punchlineOutputMs: punchline - start + duration,
    outputDurationMs,
    spans: [
      {
        occurrence: 0,
        role: 'main',
        inputFileId: scene.artifactId,
        sourceStartMs: start,
        sourceEndMs: cut,
        outputStartMs: 0,
        outputEndMs: join,
      },
      {
        occurrence: 1,
        role: 'insert',
        inputFileId: insert.artifactId,
        sourceStartMs: insert.startMs,
        sourceEndMs: insert.endMs,
        outputStartMs: join,
        outputEndMs: join + duration,
      },
      {
        occurrence: 2,
        role: 'main',
        inputFileId: scene.artifactId,
        sourceStartMs: cut,
        sourceEndMs: end,
        outputStartMs: join + duration,
        outputEndMs: outputDurationMs,
      },
    ],
  };
}

export function retimeInsertMap(map: InsertMap, speed: number): InsertMap {
  if (speed === 1) return map;
  const [before, inserted, after] = map.spans;
  const insertionDurationMs = inserted.sourceEndMs - inserted.sourceStartMs;
  const mainOffset = (sourceMs: number) =>
    scalePlaybackTimeMs(sourceMs - before.sourceStartMs, speed);
  const entryMs = mainOffset(map.cutSourceMs);
  const exitMs = entryMs + insertionDurationMs;
  const outputDurationMs = mainOffset(after.sourceEndMs) + insertionDurationMs;
  return {
    ...map,
    playbackSpeed: speed,
    punchlineOutputMs:
      scalePlaybackTimeMs(map.punchlineOutputMs - insertionDurationMs, speed) +
      insertionDurationMs,
    outputDurationMs,
    spans: [
      { ...before, outputEndMs: entryMs },
      { ...inserted, outputStartMs: entryMs, outputEndMs: exitMs },
      { ...after, outputStartMs: exitMs, outputEndMs: outputDurationMs },
    ],
  };
}

export function projectInsertSpanTime(
  map: InsertMap,
  span: InsertSpan,
  sourceMs: number,
  speed = map.playbackSpeed ?? 1,
): number {
  if (span.role === 'insert')
    return span.outputStartMs + sourceMs - span.sourceStartMs;
  const offset = scalePlaybackTimeMs(
    sourceMs - map.spans[0].sourceStartMs,
    speed,
  );
  return span.occurrence === 0
    ? offset
    : offset + map.spans[1].sourceEndMs - map.spans[1].sourceStartMs;
}

export function locateInsertSource(
  map: InsertMap,
  artifactId: string,
  sourceMs: number,
): { occurrence: number; role: InsertSpan['role']; outputMs: number }[] {
  return map.spans
    .filter(
      (span) =>
        span.inputFileId === artifactId &&
        span.sourceStartMs <= sourceMs &&
        sourceMs < span.sourceEndMs,
    )
    .map((span) => ({
      occurrence: span.occurrence,
      role: span.role,
      outputMs: projectInsertSpanTime(map, span, sourceMs),
    }));
}

export function locateInsertOutput(map: InsertMap, outputMs: number) {
  const span = map.spans.find(
    (item) => item.outputStartMs <= outputMs && outputMs < item.outputEndMs,
  );
  if (!span) return undefined;
  const insertDurationMs =
    map.spans[1].sourceEndMs - map.spans[1].sourceStartMs;
  const mainOutputMs =
    outputMs - (span.occurrence === 2 ? insertDurationMs : 0);
  const sourceMs =
    span.role === 'insert'
      ? span.sourceStartMs + outputMs - span.outputStartMs
      : map.spans[0].sourceStartMs +
        Math.round(mainOutputMs * (map.playbackSpeed ?? 1));
  return {
    occurrence: span.occurrence,
    role: span.role,
    inputFileId: span.inputFileId,
    sourceMs: Math.max(
      span.sourceStartMs,
      Math.min(sourceMs, span.sourceEndMs - 1),
    ),
  };
}
