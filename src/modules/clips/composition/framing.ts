export interface FramingBox {
  startMs: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FramingMap {
  mode: 'face' | 'center' | 'manual';
  sourceWidth: number;
  sourceHeight: number;
  boxes: FramingBox[];
}

export class FramingMapError extends Error {
  constructor(readonly field: string) {
    super(`INVALID_FRAMING: ${field}`);
  }
}

function fail(field: string): never {
  throw new FramingMapError(field);
}

function integer(value: unknown, field: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum)
    return fail(field);
  return value as number;
}

export function parseFramingMap(
  value: unknown,
  expected?: {
    durationMs?: number;
    sourceWidth?: number | null;
    sourceHeight?: number | null;
  },
): FramingMap {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return fail('framing');
  const input = value as Record<string, unknown>;
  if (
    input.mode !== 'face' &&
    input.mode !== 'center' &&
    input.mode !== 'manual'
  )
    return fail('mode');
  const sourceWidth = integer(input.sourceWidth, 'sourceWidth', 1);
  const sourceHeight = integer(input.sourceHeight, 'sourceHeight', 1);
  if (
    (expected?.sourceWidth != null && sourceWidth !== expected.sourceWidth) ||
    (expected?.sourceHeight != null && sourceHeight !== expected.sourceHeight)
  )
    return fail('source');
  if (!Array.isArray(input.boxes) || input.boxes.length === 0)
    return fail('boxes');
  const boxes: FramingBox[] = [];
  let previousStart = -1;
  for (const [index, item] of input.boxes.entries()) {
    const field = `boxes.${index}`;
    if (item === null || typeof item !== 'object' || Array.isArray(item))
      return fail(field);
    const box = item as Record<string, unknown>;
    const startMs = integer(box.startMs, `${field}.startMs`);
    const x = integer(box.x, `${field}.x`);
    const y = integer(box.y, `${field}.y`);
    const width = integer(box.width, `${field}.width`, 1);
    const height = integer(box.height, `${field}.height`, 1);
    if (expected?.durationMs !== undefined && startMs > expected.durationMs)
      return fail(`${field}.startMs`);
    if (
      startMs <= previousStart ||
      x + width > sourceWidth ||
      y + height > sourceHeight
    )
      return fail(field);
    boxes.push({ startMs, x, y, width, height });
    previousStart = startMs;
  }
  return { mode: input.mode, sourceWidth, sourceHeight, boxes };
}

export function framingBoxAt(
  framing: FramingMap,
  sourceMs: number,
): FramingBox {
  let selected = framing.boxes[0] as FramingBox;
  for (const box of framing.boxes) {
    if (box.startMs > sourceMs) break;
    selected = box;
  }
  return selected;
}
