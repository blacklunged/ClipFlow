import { HighlightTimingError, validateHighlightBounds } from './timing.js';

export class HighlightCollectionError extends Error {
  constructor(readonly field: string) {
    super(`INVALID_HIGHLIGHT_COLLECTION: ${field}`);
  }
}

export type PortableHighlightSelection = Readonly<{
  id?: string;
  startMs: number;
  endMs: number;
  punchlineMs: number | null;
  leadMs: number;
  sourceArtifactId?: string | null;
  durationMs?: number;
}>;

export type PortableHighlightCollection = Readonly<{
  schemaVersion: 1;
  kind: 'highlights';
  timeBase: 'source';
  mediaRef: string | null;
  durationMs: number;
  selections: readonly PortableHighlightSelection[];
}>;

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new HighlightCollectionError(field);
  return value as Record<string, unknown>;
}

function exact(
  value: Record<string, unknown>,
  keys: readonly string[],
  field: string,
): void {
  for (const key of Object.keys(value))
    if (!keys.includes(key))
      throw new HighlightCollectionError(`${field}.${key}`);
  for (const key of keys)
    if (!(key in value)) throw new HighlightCollectionError(`${field}.${key}`);
}

function integer(value: unknown, field: string, min = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < min)
    throw new HighlightCollectionError(field);
  return value as number;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0)
    throw new HighlightCollectionError(field);
  const normalized = value.trim();
  if (/^(?:file:\/\/|\.{1,2}[\\/]|[\\/]|[a-zA-Z]:[\\/])/.test(normalized))
    throw new HighlightCollectionError(field);
  return normalized;
}

function mediaRef(value: unknown): string | null {
  if (value === null) return null;
  return text(value, 'mediaRef');
}

function selection(
  value: unknown,
  index: number,
  collectionDurationMs: number,
): PortableHighlightSelection {
  const field = `selections.${index}`;
  const input = record(value, field);
  for (const key of Object.keys(input))
    if (
      ![
        'id',
        'startMs',
        'endMs',
        'punchlineMs',
        'leadMs',
        'sourceArtifactId',
        'durationMs',
      ].includes(key)
    )
      throw new HighlightCollectionError(`${field}.${key}`);
  if (!('startMs' in input))
    throw new HighlightCollectionError(`${field}.startMs`);
  if (!('endMs' in input)) throw new HighlightCollectionError(`${field}.endMs`);
  const durationMs =
    input.durationMs === undefined
      ? collectionDurationMs
      : integer(input.durationMs, `${field}.durationMs`, 1);
  let punchlineMs: number | null = null;
  if (input.punchlineMs !== undefined && input.punchlineMs !== null)
    punchlineMs = integer(input.punchlineMs, `${field}.punchlineMs`);
  const leadMs =
    input.leadMs === undefined ? 0 : integer(input.leadMs, `${field}.leadMs`);
  let sourceArtifactId: string | null | undefined;
  if (input.sourceArtifactId !== undefined)
    sourceArtifactId =
      input.sourceArtifactId === null
        ? null
        : text(input.sourceArtifactId, `${field}.sourceArtifactId`);
  try {
    validateHighlightBounds({
      sourceDurationMs: durationMs,
      startMs: input.startMs,
      punchlineMs,
      endMs: input.endMs,
      leadMs,
    });
  } catch (error) {
    if (error instanceof HighlightTimingError)
      throw new HighlightCollectionError(`${field}.${error.field}`);
    throw error;
  }
  return {
    ...(input.id === undefined ? {} : { id: text(input.id, `${field}.id`) }),
    startMs: input.startMs as number,
    endMs: input.endMs as number,
    punchlineMs,
    leadMs,
    ...(sourceArtifactId === undefined ? {} : { sourceArtifactId }),
    ...(input.durationMs === undefined ? {} : { durationMs }),
  };
}

export function parseHighlightCollection(
  value: unknown,
): PortableHighlightCollection {
  const input = record(value, 'highlights');
  exact(
    input,
    [
      'schemaVersion',
      'kind',
      'timeBase',
      'mediaRef',
      'durationMs',
      'selections',
    ],
    'highlights',
  );
  if (input.schemaVersion !== 1)
    throw new HighlightCollectionError('highlights.schemaVersion');
  if (input.kind !== 'highlights')
    throw new HighlightCollectionError('highlights.kind');
  if (input.timeBase !== 'source')
    throw new HighlightCollectionError('highlights.timeBase');
  const durationMs = integer(input.durationMs, 'highlights.durationMs', 1);
  if (!Array.isArray(input.selections))
    throw new HighlightCollectionError('highlights.selections');
  const selections = input.selections.map((item, index) =>
    selection(item, index, durationMs),
  );
  return {
    schemaVersion: 1,
    kind: 'highlights',
    timeBase: 'source',
    mediaRef: mediaRef(input.mediaRef),
    durationMs,
    selections,
  };
}
