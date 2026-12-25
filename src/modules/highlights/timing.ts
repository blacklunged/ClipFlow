export class HighlightTimingError extends Error {
  constructor(readonly field: string) {
    super(`INVALID_HIGHLIGHT: ${field}`);
  }
}

export type HighlightBounds = Readonly<{
  sourceDurationMs: number;
  startMs: number;
  punchlineMs: number | null;
  endMs: number;
  leadMs: number;
}>;

export type InsertionBlockReason = 'PUNCHLINE_REQUIRED' | 'NON_POSITIVE_BREAK';

export type HighlightTiming = Readonly<{
  baseDurationMs: number;
  leadMs: number;
  breakMs: number | null;
  insertionAllowed: boolean;
  insertionBlockReason: InsertionBlockReason | null;
}>;

function integer(value: unknown, field: string, min = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < min)
    throw new HighlightTimingError(field);
  return value as number;
}

export function validateHighlightBounds(value: unknown): HighlightBounds {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new HighlightTimingError('highlight');
  const input = value as Record<string, unknown>;
  const sourceDurationMs = integer(
    input.sourceDurationMs,
    'sourceDurationMs',
    1,
  );
  const startMs = integer(input.startMs, 'startMs');
  const endMs = integer(input.endMs, 'endMs');
  if (endMs <= startMs) throw new HighlightTimingError('endMs');
  if (endMs > sourceDurationMs)
    throw new HighlightTimingError('sourceDurationMs');
  let punchlineMs: number | null = null;
  if (input.punchlineMs !== undefined && input.punchlineMs !== null) {
    punchlineMs = integer(input.punchlineMs, 'punchlineMs');
    if (punchlineMs <= startMs || punchlineMs >= endMs)
      throw new HighlightTimingError('punchlineMs');
  }
  const leadMs =
    input.leadMs === undefined ? 0 : integer(input.leadMs, 'leadMs');
  return { sourceDurationMs, startMs, punchlineMs, endMs, leadMs };
}

export function calculateHighlightTiming(value: unknown): HighlightTiming {
  const bounds = validateHighlightBounds(value);
  const baseDurationMs = bounds.endMs - bounds.startMs;
  if (bounds.punchlineMs === null)
    return {
      baseDurationMs,
      leadMs: bounds.leadMs,
      breakMs: null,
      insertionAllowed: false,
      insertionBlockReason: 'PUNCHLINE_REQUIRED',
    };
  const breakMs = bounds.punchlineMs - bounds.startMs - bounds.leadMs;
  return {
    baseDurationMs,
    leadMs: bounds.leadMs,
    breakMs,
    insertionAllowed: breakMs > 0,
    insertionBlockReason: breakMs > 0 ? null : 'NON_POSITIVE_BREAK',
  };
}

export type HighlightBoundaryPatch = Readonly<{
  sourceDurationMs?: number;
  startMs?: number;
  punchlineMs?: number | null;
  endMs?: number;
  leadMs?: number;
}>;

export type HighlightBoundaryChange = Readonly<{
  bounds: HighlightBounds;
  lostPunchlineMs: number | null;
}>;

export function applyHighlightBoundaryChange(
  current: HighlightBounds,
  patch: HighlightBoundaryPatch,
): HighlightBoundaryChange {
  const base = validateHighlightBounds(current);
  const nextStartMs = patch.startMs ?? base.startMs;
  const nextEndMs = patch.endMs ?? base.endMs;
  let nextPunchlineMs =
    patch.punchlineMs === undefined ? base.punchlineMs : patch.punchlineMs;
  let lostPunchlineMs: number | null = null;
  if (
    patch.punchlineMs === undefined &&
    nextPunchlineMs !== null &&
    (nextPunchlineMs <= nextStartMs || nextPunchlineMs >= nextEndMs)
  ) {
    lostPunchlineMs = nextPunchlineMs;
    nextPunchlineMs = null;
  }
  const bounds = validateHighlightBounds({
    sourceDurationMs: patch.sourceDurationMs ?? base.sourceDurationMs,
    startMs: nextStartMs,
    punchlineMs: nextPunchlineMs,
    endMs: nextEndMs,
    leadMs: patch.leadMs ?? base.leadMs,
  });
  return { bounds, lostPunchlineMs };
}
