import { EditSpecValidationError } from './edit-spec-error.js';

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
      outputMs: span.outputStartMs + sourceMs - span.sourceStartMs,
    }));
}

export function locateInsertOutput(map: InsertMap, outputMs: number) {
  const span = map.spans.find(
    (item) => item.outputStartMs <= outputMs && outputMs < item.outputEndMs,
  );
  return span
    ? {
        occurrence: span.occurrence,
        role: span.role,
        inputFileId: span.inputFileId,
        sourceMs: span.sourceStartMs + outputMs - span.outputStartMs,
      }
    : undefined;
}
