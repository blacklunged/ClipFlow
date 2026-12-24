export class HighlightValidationError extends Error {
  constructor(readonly field: string) {
    super(`INVALID_HIGHLIGHT: ${field}`);
  }
}

export type HighlightRange = Readonly<{
  startMs: number;
  endMs: number;
}>;

export function validateHighlightRange(
  value: unknown,
  durationMs: number,
  field = 'highlight',
): HighlightRange {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0)
    throw new HighlightValidationError(`${field}.durationMs`);
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new HighlightValidationError(field);
  const range = value as Record<string, unknown>;
  const startMs = range.startMs;
  const endMs = range.endMs;
  if (!Number.isSafeInteger(startMs))
    throw new HighlightValidationError(`${field}.startMs`);
  if (!Number.isSafeInteger(endMs))
    throw new HighlightValidationError(`${field}.endMs`);
  if ((startMs as number) < 0)
    throw new HighlightValidationError(`${field}.startMs`);
  if ((endMs as number) <= (startMs as number))
    throw new HighlightValidationError(`${field}.endMs`);
  if ((endMs as number) > durationMs)
    throw new HighlightValidationError(`${field}.endMs`);
  return { startMs: startMs as number, endMs: endMs as number };
}
