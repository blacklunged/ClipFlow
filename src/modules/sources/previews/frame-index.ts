export const FRAME_INDEX_FORMAT_VERSION = 1;
export const DEFAULT_MAX_FRAME_INDEX_FRAMES = 1_000_000;
export const DEFAULT_MAX_RAW_FRAME_TIMELINE_BYTES = 64 * 1024 * 1024;

const FRAME_INDEX_MAGIC = Buffer.from('CFVFR01\0', 'ascii');
const FRAME_INDEX_HEADER_BYTES = 24;
const FRAME_INDEX_TIMESTAMP_BYTES = 8;

export type FrameIndexErrorCode =
  'FRAME_INDEX_EMPTY' | 'FRAME_INDEX_INVALID' | 'FRAME_INDEX_LIMIT_EXCEEDED';

export class FrameIndexError extends Error {
  constructor(
    readonly code: FrameIndexErrorCode,
    message: string = code,
  ) {
    super(message);
  }
}

export interface FrameIndex {
  readonly firstRawTimestampUs: number;
  readonly timestampsMs: readonly number[];
}

export interface IndexedFrame {
  readonly frameIndex: number;
  readonly timestampMs: number;
  readonly rawTimestampUs: number;
}

function normalizeTimestampMs(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const rawUs = Math.round(value * 1_000_000);
  if (!Number.isSafeInteger(rawUs)) return null;
  return rawUs;
}

export class FrameTimelineAccumulator {
  private firstRawTimestampUs: number | null = null;
  private readonly timestamps: number[] = [];

  constructor(private readonly maxFrames = DEFAULT_MAX_FRAME_INDEX_FRAMES) {
    if (!Number.isSafeInteger(maxFrames) || maxFrames <= 0)
      throw new RangeError('maxFrames must be a positive safe integer');
  }

  addSeconds(value: number): void {
    const rawTimestampUs = normalizeTimestampMs(value);
    if (rawTimestampUs === null) return;
    if (this.firstRawTimestampUs === null)
      this.firstRawTimestampUs = rawTimestampUs;
    const timestampMs = Math.max(
      0,
      Math.round((rawTimestampUs - this.firstRawTimestampUs) / 1000),
    );
    if (!Number.isSafeInteger(timestampMs)) return;
    if (this.timestamps.length >= this.maxFrames)
      throw new FrameIndexError(
        'FRAME_INDEX_LIMIT_EXCEEDED',
        `frame count exceeds ${this.maxFrames}`,
      );
    this.timestamps.push(timestampMs);
  }

  finish(): FrameIndex {
    if (this.firstRawTimestampUs === null || this.timestamps.length === 0)
      throw new FrameIndexError('FRAME_INDEX_EMPTY');
    const unique = [...new Set(this.timestamps)].sort(
      (left, right) => left - right,
    );
    return {
      firstRawTimestampUs: this.firstRawTimestampUs,
      timestampsMs: unique,
    };
  }
}

export function parseFrameTimestampLine(line: string): number | null {
  const match = /^\s*(-?\d+(?:\.\d+)?)/.exec(line);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

export function encodeFrameIndex(
  index: FrameIndex,
  maxFrames = DEFAULT_MAX_FRAME_INDEX_FRAMES,
): Buffer {
  if (!Number.isSafeInteger(index.firstRawTimestampUs))
    throw new FrameIndexError('FRAME_INDEX_INVALID', 'invalid first timestamp');
  if (index.timestampsMs.length === 0)
    throw new FrameIndexError('FRAME_INDEX_EMPTY');
  if (index.timestampsMs.length > maxFrames)
    throw new FrameIndexError(
      'FRAME_INDEX_LIMIT_EXCEEDED',
      `frame count exceeds ${maxFrames}`,
    );
  let previous = -1;
  for (const timestampMs of index.timestampsMs) {
    if (
      !Number.isSafeInteger(timestampMs) ||
      timestampMs < 0 ||
      timestampMs <= previous
    )
      throw new FrameIndexError(
        'FRAME_INDEX_INVALID',
        'timestamps must be strictly increasing nonnegative integers',
      );
    previous = timestampMs;
  }
  const output = Buffer.alloc(
    FRAME_INDEX_HEADER_BYTES +
      index.timestampsMs.length * FRAME_INDEX_TIMESTAMP_BYTES,
  );
  FRAME_INDEX_MAGIC.copy(output, 0);
  output.writeUInt32BE(FRAME_INDEX_FORMAT_VERSION, 8);
  output.writeUInt32BE(index.timestampsMs.length, 12);
  output.writeBigInt64BE(BigInt(index.firstRawTimestampUs), 16);
  index.timestampsMs.forEach((timestampMs, position) => {
    output.writeBigUInt64BE(
      BigInt(timestampMs),
      FRAME_INDEX_HEADER_BYTES + position * FRAME_INDEX_TIMESTAMP_BYTES,
    );
  });
  return output;
}

export function decodeFrameIndex(
  bytes: Uint8Array,
  maxFrames = DEFAULT_MAX_FRAME_INDEX_FRAMES,
): FrameIndex {
  const buffer = Buffer.from(bytes);
  if (
    buffer.length < FRAME_INDEX_HEADER_BYTES ||
    !buffer.subarray(0, FRAME_INDEX_MAGIC.length).equals(FRAME_INDEX_MAGIC)
  )
    throw new FrameIndexError('FRAME_INDEX_INVALID', 'invalid frame index');
  if (buffer.readUInt32BE(8) !== FRAME_INDEX_FORMAT_VERSION)
    throw new FrameIndexError('FRAME_INDEX_INVALID', 'unsupported version');
  const count = buffer.readUInt32BE(12);
  if (count === 0) throw new FrameIndexError('FRAME_INDEX_EMPTY');
  if (count > maxFrames)
    throw new FrameIndexError(
      'FRAME_INDEX_LIMIT_EXCEEDED',
      `frame count exceeds ${maxFrames}`,
    );
  if (
    buffer.length !==
    FRAME_INDEX_HEADER_BYTES + count * FRAME_INDEX_TIMESTAMP_BYTES
  )
    throw new FrameIndexError(
      'FRAME_INDEX_INVALID',
      'invalid frame index size',
    );
  const firstRawBig = buffer.readBigInt64BE(16);
  const firstRawTimestampUs = Number(firstRawBig);
  if (!Number.isSafeInteger(firstRawTimestampUs))
    throw new FrameIndexError('FRAME_INDEX_INVALID', 'invalid first timestamp');
  const timestampsMs: number[] = [];
  let previous = -1;
  for (let position = 0; position < count; position += 1) {
    const timestampBig = buffer.readBigUInt64BE(
      FRAME_INDEX_HEADER_BYTES + position * FRAME_INDEX_TIMESTAMP_BYTES,
    );
    const timestampMs = Number(timestampBig);
    if (
      !Number.isSafeInteger(timestampMs) ||
      timestampMs <= previous ||
      timestampMs < 0
    )
      throw new FrameIndexError(
        'FRAME_INDEX_INVALID',
        'invalid timestamp ordering',
      );
    timestampsMs.push(timestampMs);
    previous = timestampMs;
  }
  return { firstRawTimestampUs, timestampsMs };
}

function lowerBound(
  timestampsMs: readonly number[],
  positionMs: number,
): number {
  let low = 0;
  let high = timestampsMs.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((timestampsMs[middle] as number) < positionMs) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function selectIndexedFrame(
  index: FrameIndex,
  positionMs: number,
  direction: 'previous' | 'next',
): IndexedFrame | null {
  const timestampsMs = index.timestampsMs;
  if (timestampsMs.length === 0) return null;
  const found = lowerBound(timestampsMs, positionMs);
  let frameIndex: number;
  if (direction === 'previous') {
    if (found < timestampsMs.length && timestampsMs[found] === positionMs)
      frameIndex = found - 1;
    else frameIndex = found - 1;
  } else if (found < timestampsMs.length && timestampsMs[found] === positionMs)
    frameIndex = found + 1;
  else frameIndex = found;
  if (frameIndex < 0 || frameIndex >= timestampsMs.length) return null;
  const timestampMs = timestampsMs[frameIndex] as number;
  return {
    frameIndex,
    timestampMs,
    rawTimestampUs: index.firstRawTimestampUs + timestampMs * 1000,
  };
}

export function selectThumbnailFrame(
  index: FrameIndex,
  positionMs: number,
): IndexedFrame | null {
  const timestampsMs = index.timestampsMs;
  if (timestampsMs.length === 0) return null;
  const found = lowerBound(timestampsMs, positionMs);
  const frameIndex =
    found < timestampsMs.length ? found : timestampsMs.length - 1;
  const timestampMs = timestampsMs[frameIndex] as number;
  return {
    frameIndex,
    timestampMs,
    rawTimestampUs: index.firstRawTimestampUs + timestampMs * 1000,
  };
}
