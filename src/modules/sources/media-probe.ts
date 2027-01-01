export type MediaStreamKind =
  'video' | 'audio' | 'subtitle' | 'data' | 'attachment' | 'unknown';

export interface MediaStreamSummary {
  index: number;
  kind: MediaStreamKind;
  codec: string | null;
  startTimeMs: number | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  frameRate: number | null;
  averageFrameRate: number | null;
  variableFrameRate: boolean;
  sampleAspectRatio: string | null;
  displayAspectRatio: string | null;
  rotationDegrees: number | null;
  channels: number | null;
  sampleRate: number | null;
  attachedPicture: boolean;
}

export interface NormalizedMediaProbe {
  formatName: string | null;
  durationMs: number | null;
  startTimeMs: number | null;
  sizeBytes: number | null;
  bitRate: number | null;
  streams: MediaStreamSummary[];
}

export interface MediaProbe {
  probe(filePath: string, signal?: AbortSignal): Promise<NormalizedMediaProbe>;
}

export function primaryVideo(probe: NormalizedMediaProbe | undefined) {
  return probe?.streams?.find(
    (stream) => stream.kind === 'video' && !stream.attachedPicture,
  );
}

export function videoTimelineEndMs(
  probe: NormalizedMediaProbe | undefined,
): number | null {
  const video = primaryVideo(probe);
  if (!probe || !video) return null;
  if (video.durationMs == null) return probe.durationMs ?? null;
  const startOffsetMs = Math.max(
    0,
    (video.startTimeMs ?? 0) - (probe.startTimeMs ?? 0),
  );
  return Math.min(
    probe.durationMs ?? Number.MAX_SAFE_INTEGER,
    startOffsetMs + video.durationMs,
  );
}

export function displayVideoGeometry(stream: MediaStreamSummary) {
  const rotation = stream.rotationDegrees ?? 0;
  if (rotation % 90 !== 0 || !stream.width || !stream.height) return undefined;
  const [numerator, denominator] =
    stream.sampleAspectRatio?.split(/[:/]/).map(Number) ?? [];
  const sar = numerator > 0 && denominator > 0 ? numerator / denominator : 1;
  const squarePixelWidth = Math.ceil(stream.width * sar);
  if (!Number.isSafeInteger(squarePixelWidth) || squarePixelWidth < 1)
    return undefined;
  const quarterTurn = rotation === 90 || rotation === 270;
  return {
    width: quarterTurn ? stream.height : squarePixelWidth,
    height: quarterTurn ? squarePixelWidth : stream.height,
    squarePixelWidth,
    rotation,
  };
}

export type MediaProbeErrorCode =
  | 'FFPROBE_UNAVAILABLE'
  | 'CORRUPT_MEDIA'
  | 'INVALID_OUTPUT'
  | 'TIMEOUT'
  | 'ABORTED';

export class MediaProbeError extends Error {
  constructor(
    readonly code: MediaProbeErrorCode,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function optionalInteger(value: unknown): number | null {
  const parsed = finiteNumber(value);
  if (parsed === null) return null;
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed;
}

function timeToMs(value: unknown): number | null {
  const seconds = finiteNumber(value);
  if (seconds === null) return null;
  const milliseconds = Math.round(seconds * 1000);
  return Number.isSafeInteger(milliseconds) ? milliseconds : null;
}

function rate(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const [numeratorText, denominatorText = '1'] = value.split('/');
  const numerator = finiteNumber(numeratorText);
  const denominator = finiteNumber(denominatorText);
  if (numerator === null || denominator === null || denominator === 0)
    return null;
  const result = numerator / denominator;
  return Number.isFinite(result) && result > 0 ? result : null;
}

function streamKind(value: unknown): MediaStreamKind {
  if (value === 'video') return 'video';
  if (value === 'audio') return 'audio';
  if (value === 'subtitle') return 'subtitle';
  if (value === 'data') return 'data';
  if (value === 'attachment') return 'attachment';
  return 'unknown';
}

function normalizeRotation(value: unknown): number | null {
  const degrees = finiteNumber(value);
  if (degrees === null) return null;
  const normalized = ((degrees % 360) + 360) % 360;
  return Object.is(normalized, -0) || normalized === 360 ? 0 : normalized;
}

function rotationFrom(stream: UnknownRecord): number | null {
  const sideData = Array.isArray(stream.side_data_list)
    ? stream.side_data_list
    : [];
  for (const item of sideData) {
    const data = record(item);
    if (!data) continue;
    const rotation = normalizeRotation(data.rotation);
    if (rotation !== null) return rotation;
  }
  const tags = record(stream.tags);
  return tags ? normalizeRotation(tags.rotate) : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function variableFrameRate(
  frameRate: number | null,
  averageFrameRate: number | null,
): boolean {
  if (frameRate === null || averageFrameRate === null) return false;
  const difference = Math.abs(frameRate - averageFrameRate);
  return difference / Math.max(frameRate, averageFrameRate) > 0.01;
}

export function normalizeFfprobe(value: unknown): NormalizedMediaProbe {
  const root = record(value);
  if (!root) throw new MediaProbeError('INVALID_OUTPUT', 'root object missing');
  const format = record(root.format) ?? {};
  const rawStreams = Array.isArray(root.streams) ? root.streams : null;
  if (!rawStreams)
    throw new MediaProbeError('INVALID_OUTPUT', 'streams array missing');

  const streams = rawStreams.map((item, position): MediaStreamSummary => {
    const stream = record(item);
    if (!stream)
      throw new MediaProbeError(
        'INVALID_OUTPUT',
        `stream ${position} is not an object`,
      );
    const index = optionalInteger(stream.index) ?? position;
    const kind = streamKind(stream.codec_type);
    const frameRate = kind === 'video' ? rate(stream.r_frame_rate) : null;
    const averageFrameRate =
      kind === 'video' ? rate(stream.avg_frame_rate) : null;
    const disposition = record(stream.disposition);
    return {
      index,
      kind,
      codec: text(stream.codec_name),
      startTimeMs: timeToMs(stream.start_time),
      durationMs: timeToMs(stream.duration),
      width: optionalInteger(stream.width),
      height: optionalInteger(stream.height),
      frameRate,
      averageFrameRate,
      variableFrameRate: variableFrameRate(frameRate, averageFrameRate),
      sampleAspectRatio: text(stream.sample_aspect_ratio),
      displayAspectRatio: text(stream.display_aspect_ratio),
      rotationDegrees: kind === 'video' ? rotationFrom(stream) : null,
      channels: optionalInteger(stream.channels),
      sampleRate: optionalInteger(stream.sample_rate),
      attachedPicture: disposition?.attached_pic === 1,
    };
  });

  const streamDurations = streams
    .map((stream) => stream.durationMs)
    .filter((duration): duration is number => duration !== null);
  const streamStarts = streams
    .map((stream) => stream.startTimeMs)
    .filter((start): start is number => start !== null);

  return {
    formatName: text(format.format_name),
    durationMs:
      timeToMs(format.duration) ??
      (streamDurations.length ? Math.max(...streamDurations) : null),
    startTimeMs:
      timeToMs(format.start_time) ??
      (streamStarts.length ? Math.min(...streamStarts) : null),
    sizeBytes: optionalInteger(format.size),
    bitRate: optionalInteger(format.bit_rate),
    streams,
  };
}
