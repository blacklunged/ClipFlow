import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { AcceptedObject } from '../../sources/accepted-object.js';
import type { NormalizedMediaProbe } from '../../sources/media-probe.js';
import { displayVideoGeometry } from '../../sources/media-probe.js';
import type { ArtifactWithLink } from '../../sources/work-artifacts.js';
import type {
  Mp4QualityChecker,
  Mp4QualityReport,
  QualityFinding,
} from '../quality/mp4-quality.js';

export class ClipBytesError extends Error {
  constructor(readonly code: 'UNAVAILABLE' | 'INTEGRITY_MISMATCH' | 'ABORTED') {
    super(`CLIP_BYTES_${code}`);
    this.name = 'ClipBytesError';
  }
}

export async function verifyClipBytes(
  artifact: AcceptedObject,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw new ClipBytesError('ABORTED');
  let stream: ReturnType<typeof createReadStream>;
  try {
    stream = createReadStream(artifact.storageKey, { signal });
  } catch {
    throw new ClipBytesError('UNAVAILABLE');
  }
  const hash = createHash('sha256');
  let sizeBytes = 0;
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) throw new ClipBytesError('ABORTED');
      const bytes = chunk as Buffer;
      sizeBytes += bytes.length;
      hash.update(bytes);
    }
  } catch (error) {
    if (error instanceof ClipBytesError) throw error;
    if (signal?.aborted) throw new ClipBytesError('ABORTED');
    throw new ClipBytesError('UNAVAILABLE');
  }
  if (
    sizeBytes !== artifact.sizeBytes ||
    hash.digest('hex') !== artifact.sha256
  )
    throw new ClipBytesError('INTEGRITY_MISMATCH');
}

function finding(
  code: QualityFinding['code'],
  severity: QualityFinding['severity'],
  message: string,
): QualityFinding {
  return { code, severity, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNormalizedProbe(value: unknown): value is NormalizedMediaProbe {
  if (!isRecord(value) || !Array.isArray(value.streams)) return false;
  return value.streams.every(
    (stream) =>
      isRecord(stream) &&
      typeof stream.kind === 'string' &&
      typeof stream.attachedPicture === 'boolean' &&
      (stream.width === null || typeof stream.width === 'number') &&
      (stream.height === null || typeof stream.height === 'number') &&
      (stream.rotationDegrees === null ||
        typeof stream.rotationDegrees === 'number') &&
      (stream.sampleAspectRatio === null ||
        typeof stream.sampleAspectRatio === 'string') &&
      (stream.codec === null || typeof stream.codec === 'string'),
  );
}

function metadataProbe(media: ArtifactWithLink): NormalizedMediaProbe | null {
  const value = media.link.metadata.probe;
  return isNormalizedProbe(value) ? value : null;
}

async function hasMp4FileType(
  storageKey: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const header: Buffer[] = [];
  let length = 0;
  for await (const chunk of createReadStream(storageKey, {
    start: 0,
    end: 63,
    signal,
  })) {
    const bytes = chunk as Buffer;
    header.push(bytes);
    length += bytes.length;
  }
  if (length < 12) return false;
  const bytes = Buffer.concat(header, length);
  if (bytes.toString('ascii', 4, 8) !== 'ftyp') return false;
  const boxSize = bytes.readUInt32BE(0);
  const major = bytes.toString('ascii', 8, 12);
  if (boxSize < 16 || major === 'qt  ') return false;
  const brands = [major];
  for (let offset = 16; offset + 4 <= Math.min(length, boxSize); offset += 4)
    brands.push(bytes.toString('ascii', offset, offset + 4));
  return brands.some((brand) =>
    /^(?:iso[m2-9]|mp4[12]|avc1|M4V )$/.test(brand),
  );
}

export async function inspectExternal(
  media: ArtifactWithLink,
  checker: Pick<Mp4QualityChecker, 'inspect'>,
  signal?: AbortSignal,
): Promise<Mp4QualityReport> {
  await verifyClipBytes(media.artifact, signal);

  const report = await checker.inspect(
    media.artifact.storageKey,
    { allowedVideoCodecs: ['h264'] },
    signal,
  );
  const findings = report.findings.map((item) => {
    let message = 'Media quality check failed.';
    switch (item.code) {
      case 'AUDIO_SILENT':
        message = 'Audio track is silent.';
        break;
      case 'NOT_MP4':
        message = 'Container is not a supported MP4.';
        break;
      case 'VIDEO_STREAM_MISSING':
        message = 'Video stream is missing.';
        break;
      case 'AUDIO_STREAM_MISSING':
        message = 'AAC audio stream is required.';
        break;
      case 'UNSUPPORTED_VIDEO_PROFILE':
        message = 'Video or audio codec is unsupported.';
        break;
      case 'FULL_DECODE_FAILED':
        message = 'Full media decode failed.';
        break;
      case 'PROBE_FAILED':
        message = 'Media probing failed.';
        break;
    }
    return finding(item.code, item.severity, message);
  });
  if (!(await hasMp4FileType(media.artifact.storageKey, signal)))
    findings.push(
      finding('NOT_MP4', 'error', 'Container is not a supported MP4.'),
    );
  const probe = metadataProbe(media);
  const video = probe?.streams.find(
    (stream) => stream.kind === 'video' && !stream.attachedPicture,
  );
  const audio = probe?.streams.find((stream) => stream.kind === 'audio');
  if (!probe || !video) {
    findings.push(
      finding('PROBE_FAILED', 'error', 'Media probe metadata is missing.'),
    );
  } else {
    if (report.observed.durationMs === null || report.observed.durationMs <= 0)
      findings.push(
        finding(
          'DURATION_MISMATCH',
          'error',
          'Clip duration must be positive.',
        ),
      );
    const geometry = displayVideoGeometry(video);
    if (!geometry || geometry.width * 16 !== geometry.height * 9)
      findings.push(
        finding(
          'UNSUPPORTED_VIDEO_PROFILE',
          'error',
          'Video must use vertical 9:16 geometry.',
        ),
      );
    if (!audio || report.observed.audioCodec !== 'aac') {
      findings.push(
        finding(
          'UNSUPPORTED_VIDEO_PROFILE',
          'error',
          'AAC audio stream is required.',
        ),
      );
    }
  }
  return {
    ...report,
    passed:
      report.passed && !findings.some((item) => item.severity === 'error'),
    findings,
  };
}
