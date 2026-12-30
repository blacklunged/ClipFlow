import { createHash, randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Sql, TransactionSql } from 'postgres';
import type { WorkArtifactRepository } from '../../sources/work-artifacts.js';
import type {
  Mp4QualityChecker,
  Mp4QualityReport,
} from '../quality/mp4-quality.js';
import { inspectExternal, verifyClipBytes } from './external.js';

const REVIEW_REASON_LIMIT = 2000;
const SEARCH_QUERY_LIMIT = 200;
const SNAPSHOT_VERSION = 1;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UNSAFE_SNAPSHOT_KEY =
  /(?:secret|token|password|passwd|credential|authorization|cookie|api[_-]?key|access[_-]?key|private[_-]?key|storage[_-]?key|signed[_-]?url)/i;
const LOCAL_PATH_KEY =
  /^(?:path|filePath|inputPath|outputPath|tempPath|fetchUrl|sourceUrl|url)$/i;
const SAFE_RENDER_KEYS = new Set([
  'sourceArtifactId',
  'sourceSha256',
  'startMs',
  'endMs',
  'durationMs',
  'profile',
  'assSha256',
  'banner',
  'insertion',
  'editSpec',
  'bannerInterval',
  'insertionInterval',
  'insertionVideoTiming',
  'boundaries',
  'engine',
  'runId',
  'requestedModel',
  'model',
  'fallbackModel',
  'options',
  'provider',
  'requestFingerprint',
  'cost',
  'title',
  'postTitle',
  'caption',
  'hashtags',
  'warnings',
]);
const SAFE_NESTED_KEYS = new Set([
  'schemaVersion',
  'kind',
  'sourceArtifactId',
  'outputDurationMs',
  'profileRef',
  'inputFiles',
  'timeMap',
  'inputFileId',
  'sourceStartMs',
  'sourceEndMs',
  'outputStartMs',
  'outputEndMs',
  'effects',
  'settings',
  'interval',
  'cutSourceMs',
  'punchlineOutputMs',
  'id',
  'sha256',
  'sizeBytes',
  'material',
  'rect',
  'timing',
  'punchlineMs',
  'leadMs',
  'x',
  'y',
  'width',
  'height',
  'startMs',
  'endMs',
  'durationMs',
  'mode',
  'artifactId',
  'key',
  'color',
  'similarity',
  'blend',
  'audio',
  'captions',
  'chromaKey',
  'transcriptId',
  'revision',
  'framesPerSecond',
  'entryFrame',
  'exitFrame',
  'outputFrames',
  'status',
  'usd',
  'count',
  'minSeconds',
  'maxSeconds',
  'aspect',
  'language',
  'whisperModel',
  'name',
  'version',
]);
const QUALITY_CODES = new Set([
  'NOT_MP4',
  'VIDEO_STREAM_MISSING',
  'UNSUPPORTED_VIDEO_PROFILE',
  'AUDIO_STREAM_MISSING',
  'AUDIO_SILENT',
  'DURATION_MISMATCH',
  'VIDEO_DURATION_MISMATCH',
  'AUDIO_DURATION_MISMATCH',
  'FULL_DECODE_FAILED',
  'PROBE_FAILED',
]);

export class LibraryError extends Error {
  constructor(
    readonly code:
      | 'CLIP_NOT_FOUND'
      | 'INVALID_IMPORT'
      | 'IMPORT_CONFLICT'
      | 'INVALID_REVIEW'
      | 'REVIEW_CONFLICT'
      | 'REVIEW_PREVIEW_NOT_FOUND'
      | 'INVALID_QUERY'
      | 'INVALID_REGISTRATION'
      | 'REGISTRATION_CONFLICT'
      | 'QC_FAILED'
      | 'FRAME_OUT_OF_RANGE',
  ) {
    super(code);
  }
}

export interface ClipProvenance {
  kind: string;
  [key: string]: unknown;
}

interface ExternalOrigin extends ClipProvenance {
  kind: 'external';
  author: string;
  source: string;
  changes: string | null;
}

export type ClipReviewDecision = 'approved' | 'rejected';

export interface ClipReviewCaptions {
  transcriptId: string;
  revision: number;
}

export interface ClipReviewVersionSnapshot {
  id: string;
  workId: string;
  clipId: string;
  revision: number;
  linkId: string;
  artifactId: string;
  sha256: string;
  sizeBytes: number;
  filename: string;
  profile: string | null;
  actorId: string;
  reportId: string;
  quality: Mp4QualityReport;
  createdAt: string;
}

export interface ClipSnapshotInputArtifact {
  artifactId: string;
  sha256: string;
  sizeBytes: number;
}

export interface ClipVersionSnapshot {
  version: ClipReviewVersionSnapshot;
  provenance: ClipProvenance;
  render: Record<string, unknown>;
  inputs: ClipSnapshotInputArtifact[];
  captions: ClipReviewCaptions | null;
}

export type ClipReviewSnapshot = ClipVersionSnapshot;

export interface ClipVersionSnapshotSource {
  profile?: string | null;
  render?: Record<string, unknown>;
  inputs?: readonly unknown[];
  captions?: ClipReviewCaptions | null;
}

export interface RegisterAcceptedClipVersionInput {
  workId: string;
  actorId: string;
  linkId: string;
  artifactId: string;
  sha256: string;
  sizeBytes: number;
  clipId?: string | null;
  producerStepId?: string | null;
  provenance: ClipProvenance;
  quality: Mp4QualityReport;
  snapshot: ClipVersionSnapshotSource;
}

export interface RegisterAcceptedClipVersionResult {
  version: ClipVersion;
  reused: boolean;
}

export interface ClipReview {
  id: string;
  versionId: string;
  artifactId: string;
  revision: number;
  sha256: string;
  actorId: string;
  decision: ClipReviewDecision;
  reason: string | null;
  previewId: string | null;
  decidedAt: Date;
  snapshot: ClipReviewSnapshot;
}

export interface ClipVersion {
  id: string;
  workId: string;
  clipId: string;
  revision: number;
  linkId: string;
  artifactId: string;
  sha256: string;
  sizeBytes: number;
  filename: string;
  actorId: string;
  provenance: ClipProvenance;
  reportId: string;
  quality: Mp4QualityReport;
  snapshotVersion: number;
  snapshot: ClipVersionSnapshot;
  inputFingerprint: string;
  producerStepId: string | null;
  createdAt: Date;
  review: ClipReview | null;
}

export interface ClipReviewInput {
  decision: ClipReviewDecision;
  reason: string | null;
  previewId: string | null;
}

interface ClipVersionRow {
  id: string;
  workId: string;
  clipId: string;
  revision: number;
  linkId: string;
  artifactId: string;
  sha256: string;
  sizeBytes: number;
  filename: string;
  actorId: string;
  provenance: ClipProvenance;
  reportId: string;
  quality: Mp4QualityReport;
  snapshotVersion: number;
  snapshot: ClipVersionSnapshot;
  inputFingerprint: string;
  producerStepId: string | null;
  createdAt: Date;
  reviewId: string | null;
  reviewVersionId: string | null;
  reviewArtifactId: string | null;
  reviewRevision: number | null;
  reviewSha256: string | null;
  reviewActorId: string | null;
  reviewDecision: ClipReviewDecision | null;
  reviewReason: string | null;
  reviewPreviewId: string | null;
  reviewDecidedAt: Date | null;
  reviewSnapshot: ClipReviewSnapshot | null;
}

interface ReviewInsertRow {
  id: string;
  versionId: string;
  artifactId: string;
  revision: number;
  sha256: string;
  actorId: string;
  decision: ClipReviewDecision;
  reason: string | null;
  previewId: string | null;
  decidedAt: Date;
  snapshot: ClipReviewSnapshot;
}

function text(value: unknown, limit: number) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > limit ||
    value.includes('\0')
  )
    throw new LibraryError('INVALID_IMPORT');
  return value.trim();
}

function parseImport(body: unknown) {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    !('linkId' in body) ||
    !('author' in body) ||
    !('source' in body) ||
    Object.keys(body).some(
      (k) => !['linkId', 'author', 'source', 'changes'].includes(k),
    )
  )
    throw new LibraryError('INVALID_IMPORT');
  const provenance: ExternalOrigin = {
    kind: 'external',
    author: text(body.author, 200),
    source: text(body.source, 500),
    changes:
      'changes' in body && body.changes != null
        ? text(body.changes, 2000)
        : null,
  };
  return { linkId: text(body.linkId, 200), provenance };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 31 || (code >= 127 && code <= 159)) return true;
  }
  return false;
}

export function parseClipReviewInput(body: unknown): ClipReviewInput {
  if (
    !isRecord(body) ||
    !('decision' in body) ||
    Object.keys(body).some(
      (key) => !['decision', 'reason', 'previewId'].includes(key),
    )
  )
    throw new LibraryError('INVALID_REVIEW');
  const decision = body.decision;
  if (decision !== 'approved' && decision !== 'rejected')
    throw new LibraryError('INVALID_REVIEW');
  let reason: string | null = null;
  if ('reason' in body && body.reason != null) {
    if (
      typeof body.reason !== 'string' ||
      body.reason.length > REVIEW_REASON_LIMIT ||
      hasControlCharacters(body.reason) ||
      !body.reason.trim()
    )
      throw new LibraryError('INVALID_REVIEW');
    reason = body.reason;
  }
  if (decision === 'rejected' && reason === null)
    throw new LibraryError('INVALID_REVIEW');
  let previewId: string | null = null;
  if ('previewId' in body && body.previewId != null) {
    if (
      typeof body.previewId !== 'string' ||
      !UUID_PATTERN.test(body.previewId)
    )
      throw new LibraryError('INVALID_REVIEW');
    previewId = body.previewId.toLowerCase();
  }
  return { decision, reason, previewId };
}

export function parseClipVersionQuery(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length > SEARCH_QUERY_LIMIT)
    throw new LibraryError('INVALID_QUERY');
  if (hasControlCharacters(value)) throw new LibraryError('INVALID_QUERY');
  const query = value.trim();
  return query || null;
}

function sanitizeSnapshotText(value: string): string {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization|cookie)(\s*[:=]\s*)([^\s,;]+)/gi,
      '$1$2[redacted]',
    )
    .replace(
      /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+|(?<![A-Za-z0-9])\/\/[^\s"'<>]+/gi,
      (url) => {
        const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(url);
        const parsedInput = withScheme ? url : `https:${url}`;
        try {
          const parsed = new URL(parsedInput);
          if (parsed.protocol === 'file:') return '[redacted-url]';
          return `${withScheme ? parsed.protocol : ''}//${parsed.host}${parsed.pathname}`;
        } catch {
          return '[redacted-url]';
        }
      },
    )
    .replace(
      /(^|[\s("'=:])((?:[A-Za-z]:\\|\\\\|(?:\.\.?[\\/])+|\/(?!\/))[^\s"'<>]*)/gi,
      '$1[redacted-path]',
    );
}

function registrationText(
  value: unknown,
  limit: number,
  allowControl = false,
): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > limit ||
    (!allowControl && hasControlCharacters(value))
  )
    throw new LibraryError('INVALID_REGISTRATION');
  return value.trim();
}

function snapshotIdentifier(value: unknown, limit = 256): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value !== value.trim() ||
    value.length > limit ||
    hasControlCharacters(value) ||
    value.includes('/') ||
    value.includes('\\')
  )
    throw new LibraryError('INVALID_REGISTRATION');
  return value;
}

function snapshotSha256(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value))
    throw new LibraryError('INVALID_REGISTRATION');
  return value;
}

function snapshotSize(value: unknown, positive: boolean): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    (positive ? value <= 0 : value < 0)
  )
    throw new LibraryError('INVALID_REGISTRATION');
  return value;
}

function snapshotFilename(value: string): string {
  const normalized = value.replaceAll('\\', '/');
  const name = basename(normalized);
  if (
    !name ||
    name !== normalized ||
    name.length > 255 ||
    hasControlCharacters(name)
  )
    throw new LibraryError('INVALID_REGISTRATION');
  return name;
}

function normalizeProfile(value: unknown): string | null {
  if (value === null) return null;
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(value)
  )
    throw new LibraryError('INVALID_REGISTRATION');
  return value;
}

function normalizeProvenance(value: unknown): ClipProvenance {
  if (!isRecord(value) || typeof value.kind !== 'string')
    throw new LibraryError('INVALID_REGISTRATION');
  if (!['external', 'render', 'clipyyy', 'direct'].includes(value.kind))
    throw new LibraryError('INVALID_REGISTRATION');
  if (value.kind !== 'external') return { kind: value.kind };
  return {
    kind: 'external',
    author: sanitizeSnapshotText(registrationText(value.author, 200)),
    source: sanitizeSnapshotText(registrationText(value.source, 500)),
    changes:
      value.changes == null
        ? null
        : sanitizeSnapshotText(registrationText(value.changes, 2000)),
  };
}

function nullableText(value: unknown, limit: number): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > limit)
    throw new LibraryError('INVALID_REGISTRATION');
  const sanitized = sanitizeSnapshotText(value);
  if (!hasControlCharacters(sanitized)) return sanitized;
  return [...sanitized]
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code > 31 && (code < 127 || code > 159);
    })
    .join('');
}

function nullableDuration(value: unknown): number | null {
  if (value === null) return null;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    !Number.isSafeInteger(value)
  )
    throw new LibraryError('INVALID_REGISTRATION');
  return value;
}

function normalizeQuality(value: unknown): Mp4QualityReport {
  if (
    !isRecord(value) ||
    typeof value.passed !== 'boolean' ||
    !isRecord(value.observed) ||
    !Array.isArray(value.findings)
  )
    throw new LibraryError('INVALID_REGISTRATION');
  const observed = value.observed;
  if (
    typeof observed.hasVideo !== 'boolean' ||
    typeof observed.hasAudio !== 'boolean'
  )
    throw new LibraryError('INVALID_REGISTRATION');
  if (
    observed.audioSilent !== null &&
    typeof observed.audioSilent !== 'boolean'
  )
    throw new LibraryError('INVALID_REGISTRATION');
  const findings = value.findings.map((finding) => {
    if (
      !isRecord(finding) ||
      typeof finding.code !== 'string' ||
      !QUALITY_CODES.has(finding.code) ||
      (finding.severity !== 'error' && finding.severity !== 'warning') ||
      typeof finding.message !== 'string' ||
      finding.message.length > 4000 ||
      finding.message.includes('\0')
    )
      throw new LibraryError('INVALID_REGISTRATION');
    const severity: 'error' | 'warning' = finding.severity;
    return {
      code: finding.code as Mp4QualityReport['findings'][number]['code'],
      severity,
      message: sanitizeSnapshotText(finding.message),
    };
  });
  return {
    passed: value.passed,
    observed: {
      formatName: nullableText(observed.formatName, 200),
      durationMs: nullableDuration(observed.durationMs),
      videoDurationMs: nullableDuration(observed.videoDurationMs),
      audioDurationMs: nullableDuration(observed.audioDurationMs),
      hasVideo: observed.hasVideo,
      hasAudio: observed.hasAudio,
      videoCodec: nullableText(observed.videoCodec, 100),
      audioCodec: nullableText(observed.audioCodec, 100),
      audioSilent: observed.audioSilent,
    },
    findings,
  };
}

function safeSnapshotValue(value: unknown, depth = 0): unknown | undefined {
  if (depth > 12) return undefined;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') return sanitizeSnapshotText(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value))
    return value
      .map((item) => safeSnapshotValue(item, depth + 1))
      .filter(
        (item): item is Exclude<typeof item, undefined> => item !== undefined,
      );
  if (!isRecord(value)) return undefined;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (
      UNSAFE_SNAPSHOT_KEY.test(key) ||
      LOCAL_PATH_KEY.test(key) ||
      !SAFE_NESTED_KEYS.has(key)
    )
      continue;
    if (key === 'inputFiles' && Array.isArray(item)) {
      const files: Record<string, unknown>[] = [];
      for (const file of item) {
        if (!isRecord(file)) throw new LibraryError('INVALID_REGISTRATION');
        files.push({
          id: snapshotIdentifier(file.id),
          sha256: snapshotSha256(file.sha256),
          sizeBytes: snapshotSize(file.sizeBytes, false),
        });
      }
      result.inputFiles = files;
      continue;
    }
    if (key === 'sha256' || key === 'sourceSha256' || key === 'assSha256') {
      result[key] = snapshotSha256(item);
      continue;
    }
    if (
      key === 'artifactId' ||
      key === 'sourceArtifactId' ||
      key === 'inputFileId' ||
      key === 'transcriptId'
    ) {
      result[key] = snapshotIdentifier(item);
      continue;
    }
    if (key === 'profileRef') {
      result[key] = normalizeProfile(item);
      continue;
    }
    const safe = safeSnapshotValue(item, depth + 1);
    if (safe !== undefined) result[key] = safe;
  }
  return result;
}

function sanitizeRender(
  value: Record<string, unknown>,
): Record<string, unknown> {
  const render: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (
      !SAFE_RENDER_KEYS.has(key) ||
      item === undefined ||
      UNSAFE_SNAPSHOT_KEY.test(key) ||
      LOCAL_PATH_KEY.test(key)
    )
      continue;
    if (
      key === 'sourceArtifactId' ||
      key === 'sourceSha256' ||
      key === 'assSha256'
    ) {
      render[key] =
        key === 'sourceSha256' || key === 'assSha256'
          ? snapshotSha256(item)
          : snapshotIdentifier(item);
      continue;
    }
    if (key === 'profile') {
      render.profile = normalizeProfile(item);
      continue;
    }
    const safe = safeSnapshotValue(item);
    if (safe !== undefined) render[key] = safe;
  }
  return render;
}

function safeCaptions(
  value: unknown,
  code: 'INVALID_REVIEW' | 'INVALID_REGISTRATION' = 'INVALID_REVIEW',
): ClipReviewCaptions | null {
  if (value == null) return null;
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => !['transcriptId', 'revision'].includes(key),
    )
  )
    throw new LibraryError(code);
  if (
    typeof value.transcriptId !== 'string' ||
    !value.transcriptId.trim() ||
    value.transcriptId !== value.transcriptId.trim() ||
    value.transcriptId.length > 256 ||
    hasControlCharacters(value.transcriptId) ||
    value.transcriptId.includes('/') ||
    value.transcriptId.includes('\\') ||
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1
  )
    throw new LibraryError(code);
  return {
    transcriptId: value.transcriptId,
    revision: value.revision,
  };
}

interface NormalizedSnapshotSource {
  profile: string | null;
  render: Record<string, unknown>;
  inputs: ClipSnapshotInputArtifact[];
  captions: ClipReviewCaptions | null;
}

interface VersionSnapshotIdentity {
  id: string;
  workId: string;
  clipId: string;
  revision: number;
  linkId: string;
  artifactId: string;
  sha256: string;
  sizeBytes: number;
  filename: string;
  actorId: string;
  reportId: string;
  createdAt: Date;
}

function normalizeSnapshotInputs(
  explicit: unknown,
  render: Record<string, unknown>,
): ClipSnapshotInputArtifact[] {
  const byArtifact = new Map<string, ClipSnapshotInputArtifact>();
  const add = (
    artifactId: unknown,
    sha256: unknown,
    sizeBytes: unknown,
  ): void => {
    const item: ClipSnapshotInputArtifact = {
      artifactId: snapshotIdentifier(artifactId),
      sha256: snapshotSha256(sha256),
      sizeBytes: snapshotSize(sizeBytes, false),
    };
    const prior = byArtifact.get(item.artifactId);
    if (prior && !isDeepStrictEqual(prior, item))
      throw new LibraryError('INVALID_REGISTRATION');
    byArtifact.set(item.artifactId, item);
  };
  if (explicit !== undefined) {
    if (!Array.isArray(explicit))
      throw new LibraryError('INVALID_REGISTRATION');
    for (const value of explicit) {
      if (!isRecord(value)) throw new LibraryError('INVALID_REGISTRATION');
      const artifactId = 'artifactId' in value ? value.artifactId : value.id;
      add(artifactId, value.sha256, value.sizeBytes);
    }
  }
  const editSpec = render.editSpec;
  if (isRecord(editSpec) && Array.isArray(editSpec.inputFiles)) {
    for (const file of editSpec.inputFiles) {
      if (!isRecord(file)) throw new LibraryError('INVALID_REGISTRATION');
      add(file.id, file.sha256, file.sizeBytes);
    }
  }
  const inputs = [...byArtifact.values()].sort((left, right) =>
    left.artifactId < right.artifactId
      ? -1
      : left.artifactId > right.artifactId
        ? 1
        : 0,
  );
  const sourceArtifactId = render.sourceArtifactId;
  if (typeof sourceArtifactId === 'string') {
    const source = inputs.find((item) => item.artifactId === sourceArtifactId);
    if (!source) throw new LibraryError('INVALID_REGISTRATION');
    if (
      typeof render.sourceSha256 === 'string' &&
      source.sha256 !== render.sourceSha256
    )
      throw new LibraryError('INVALID_REGISTRATION');
  }
  return inputs;
}

function normalizeSnapshotSource(value: unknown): NormalizedSnapshotSource {
  if (!isRecord(value)) throw new LibraryError('INVALID_REGISTRATION');
  const rawRender = value.render === undefined ? {} : value.render;
  if (!isRecord(rawRender)) throw new LibraryError('INVALID_REGISTRATION');
  const hasProfile = Object.hasOwn(value, 'profile');
  const snapshotProfile = hasProfile ? normalizeProfile(value.profile) : null;
  const renderProfile = Object.hasOwn(rawRender, 'profile')
    ? normalizeProfile(rawRender.profile)
    : null;
  if (hasProfile && snapshotProfile !== renderProfile)
    throw new LibraryError('INVALID_REGISTRATION');
  const profile = hasProfile ? snapshotProfile : renderProfile;
  const render = sanitizeRender(rawRender);
  const renderCaptions = Object.hasOwn(rawRender, 'captions')
    ? safeCaptions(rawRender.captions, 'INVALID_REGISTRATION')
    : null;
  const hasCaptions = Object.hasOwn(value, 'captions');
  const snapshotCaptions = hasCaptions
    ? safeCaptions(value.captions, 'INVALID_REGISTRATION')
    : null;
  if (hasCaptions && !isDeepStrictEqual(snapshotCaptions, renderCaptions))
    throw new LibraryError('INVALID_REGISTRATION');
  const captions = hasCaptions ? snapshotCaptions : renderCaptions;
  return {
    profile,
    render,
    inputs: normalizeSnapshotInputs(value.inputs, render),
    captions,
  };
}

function makeVersionSnapshot(
  version: VersionSnapshotIdentity,
  source: NormalizedSnapshotSource,
  provenance: ClipProvenance,
  quality: Mp4QualityReport,
): ClipVersionSnapshot {
  return {
    version: {
      id: version.id,
      workId: version.workId,
      clipId: version.clipId,
      revision: version.revision,
      linkId: version.linkId,
      artifactId: version.artifactId,
      sha256: version.sha256,
      sizeBytes: version.sizeBytes,
      filename: version.filename,
      profile: source.profile,
      actorId: version.actorId,
      reportId: version.reportId,
      quality,
      createdAt: version.createdAt.toISOString(),
    },
    provenance,
    render: source.render,
    inputs: source.inputs,
    captions: source.captions,
  };
}

export function buildClipReviewSnapshot(
  version: ClipVersion,
  metadata: Record<string, unknown>,
): ClipReviewSnapshot {
  const provenance = normalizeProvenance(version.provenance);
  const quality = normalizeQuality(version.quality);
  const source = normalizeSnapshotSource({
    ...(Object.hasOwn(metadata, 'profile')
      ? { profile: metadata.profile }
      : {}),
    render: metadata,
    ...(Object.hasOwn(metadata, 'inputs') ? { inputs: metadata.inputs } : {}),
    ...(Object.hasOwn(metadata, 'captions')
      ? { captions: metadata.captions }
      : {}),
  });
  return makeVersionSnapshot(version, source, provenance, quality);
}

function postgresJsonbText(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return `[${value.map(postgresJsonbText).join(', ')}]`;
  if (!isRecord(value)) return 'null';
  const keys = Object.keys(value).sort((left, right) => {
    const length = left.length - right.length;
    if (length !== 0) return length;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return `{${keys
    .map((key) => `${JSON.stringify(key)}: ${postgresJsonbText(value[key])}`)
    .join(', ')}}`;
}

function fingerprintRegistrationPayload(
  payload: Record<string, unknown>,
): string {
  return createHash('sha256')
    .update(postgresJsonbText(payload), 'utf8')
    .digest('hex');
}

const selectVersions = (sql: Sql | TransactionSql) => sql`
  select v.id, v.work_id as "workId", v.clip_id as "clipId", v.revision,
    v.link_id as "linkId", v.artifact_id as "artifactId", v.sha256,
    v.size_bytes::float8 as "sizeBytes", v.filename, v.actor_id as "actorId",
    v.provenance, v.report_id as "reportId", v.quality, v.created_at as "createdAt",
    v.snapshot_version as "snapshotVersion", v.snapshot,
    v.input_fingerprint as "inputFingerprint",
    v.producer_step_id as "producerStepId",
    r.id as "reviewId", r.version_id as "reviewVersionId",
    r.artifact_id as "reviewArtifactId", r.revision as "reviewRevision",
    r.sha256 as "reviewSha256", r.actor_id as "reviewActorId",
    r.decision as "reviewDecision", r.reason as "reviewReason",
    r.preview_id as "reviewPreviewId", r.decided_at as "reviewDecidedAt",
    r.snapshot as "reviewSnapshot"
  from clip_versions v
  join works w on w.id=v.work_id
  left join clip_reviews r on r.version_id=v.id
`;

function reviewFromVersionRow(row: ClipVersionRow): ClipReview | null {
  if (row.reviewId === null) return null;
  if (
    row.reviewVersionId === null ||
    row.reviewArtifactId === null ||
    row.reviewRevision === null ||
    row.reviewSha256 === null ||
    row.reviewActorId === null ||
    row.reviewDecision === null ||
    row.reviewDecidedAt === null ||
    row.reviewSnapshot === null
  )
    throw new Error('CLIP_REVIEW_ROW_INVALID');
  return {
    id: row.reviewId,
    versionId: row.reviewVersionId,
    artifactId: row.reviewArtifactId,
    revision: row.reviewRevision,
    sha256: row.reviewSha256,
    actorId: row.reviewActorId,
    decision: row.reviewDecision,
    reason: row.reviewReason,
    previewId: row.reviewPreviewId,
    decidedAt: row.reviewDecidedAt,
    snapshot: row.reviewSnapshot,
  };
}

function toClipVersion(row: ClipVersionRow): ClipVersion {
  return {
    id: row.id,
    workId: row.workId,
    clipId: row.clipId,
    revision: row.revision,
    linkId: row.linkId,
    artifactId: row.artifactId,
    sha256: row.sha256,
    sizeBytes: row.sizeBytes,
    filename: row.filename,
    actorId: row.actorId,
    provenance: row.provenance,
    reportId: row.reportId,
    quality: row.quality,
    snapshotVersion: row.snapshotVersion,
    snapshot: row.snapshot,
    inputFingerprint: row.inputFingerprint,
    producerStepId: row.producerStepId,
    createdAt: row.createdAt,
    review: reviewFromVersionRow(row),
  };
}

type RunMedia = <T>(
  task: () => Promise<T>,
  request: { path: string; signal?: AbortSignal },
) => Promise<T>;

export class ClipLibrary {
  constructor(
    private readonly db: Sql,
    private readonly links: WorkArtifactRepository,
    private readonly checker: Pick<Mp4QualityChecker, 'inspect'>,
    private readonly runMedia: RunMedia,
  ) {}

  async get(workId: string, actorId: string, id: string): Promise<ClipVersion> {
    const [row] = await this.db<ClipVersionRow[]>`
      ${selectVersions(this.db)}
      where v.work_id=${workId} and w.owner_id=${actorId} and v.id=${id}`;
    if (!row) throw new LibraryError('CLIP_NOT_FOUND');
    return toClipVersion(row);
  }

  async list(
    workId: string,
    actorId: string,
    rawQuery: unknown,
    options?: { searchSourceFilename?: boolean },
  ): Promise<ClipVersion[]> {
    const query = parseClipVersionQuery(rawQuery);
    const [work] = await this.db<{ id: string }[]>`
      select id from works where id=${workId} and owner_id=${actorId}`;
    if (!work) throw new LibraryError('CLIP_NOT_FOUND');
    const select = selectVersions(this.db);
    const rows =
      query === null
        ? await this.db<ClipVersionRow[]>`
            ${select}
            where v.work_id=${workId} and w.owner_id=${actorId}
            order by v.created_at desc, v.id desc`
        : await this.db<ClipVersionRow[]>`
            ${select}
            where v.work_id=${workId} and w.owner_id=${actorId}
              and (
                strpos(lower(v.filename), lower(${query})) > 0 or
                strpos(lower(coalesce(v.provenance->>'author', '')), lower(${query})) > 0 or
                strpos(lower(coalesce(v.provenance->>'source', '')), lower(${query})) > 0 or
                (${options?.searchSourceFilename === true} and exists (
                  select 1 from work_artifacts source
                  where source.work_id = v.work_id
                    and source.artifact_id = v.snapshot #>> '{render,sourceArtifactId}'
                    and strpos(lower(source.filename), lower(${query})) > 0
                )) or
                strpos(v.revision::text, ${query}) > 0
              )
            order by v.created_at desc, v.id desc`;
    return rows.map(toClipVersion);
  }

  async history(
    workId: string,
    actorId: string,
    id: string,
  ): Promise<ClipVersion[]> {
    const version = await this.get(workId, actorId, id);
    const rows = await this.db<ClipVersionRow[]>`
      ${selectVersions(this.db)}
      where v.work_id=${workId} and w.owner_id=${actorId}
        and v.clip_id=${version.clipId}
      order by v.revision desc, v.created_at desc, v.id desc`;
    return rows.map(toClipVersion);
  }

  async registerAccepted(
    input: RegisterAcceptedClipVersionInput,
  ): Promise<RegisterAcceptedClipVersionResult> {
    try {
      return await this.db.begin((tx) =>
        this.registerAcceptedInTransaction(tx, input),
      );
    } catch (error) {
      if (error instanceof LibraryError) throw error;
      if ((error as { code?: string }).code === '23505')
        throw new LibraryError('REGISTRATION_CONFLICT');
      throw error;
    }
  }

  async registerAcceptedInTransaction(
    tx: TransactionSql,
    input: RegisterAcceptedClipVersionInput,
  ): Promise<RegisterAcceptedClipVersionResult> {
    if (!isRecord(input)) throw new LibraryError('INVALID_REGISTRATION');
    const workId = snapshotIdentifier(input.workId);
    const actorId = snapshotIdentifier(input.actorId, 128);
    const linkId = snapshotIdentifier(input.linkId);
    const artifactId = snapshotIdentifier(input.artifactId);
    const sha256 = snapshotSha256(input.sha256);
    const sizeBytes = snapshotSize(input.sizeBytes, true);
    const clipId =
      input.clipId == null ? null : snapshotIdentifier(input.clipId);
    const producerStepId =
      input.producerStepId == null
        ? null
        : snapshotIdentifier(input.producerStepId);
    const provenance = normalizeProvenance(input.provenance);
    const quality = normalizeQuality(input.quality);
    const source = normalizeSnapshotSource(input.snapshot);
    const [media] = await tx<
      {
        artifactId: string;
        sha256: string;
        sizeBytes: number;
        filename: string;
        actorId: string;
        validationStatus: string;
      }[]
    >`
      select wa.artifact_id as "artifactId", a.sha256,
        a.size_bytes::float8 as "sizeBytes", wa.filename,
        wa.actor_id as "actorId",
        a.validation_status as "validationStatus"
      from work_artifacts wa
      join artifacts a on a.id = wa.artifact_id
      join works w on w.id = wa.work_id
      where wa.id = ${linkId} and wa.work_id = ${workId}
        and w.owner_id = ${actorId}`;
    if (!media) throw new LibraryError('CLIP_NOT_FOUND');
    if (
      media.artifactId !== artifactId ||
      media.sha256 !== sha256 ||
      media.sizeBytes !== sizeBytes
    )
      throw new LibraryError('REGISTRATION_CONFLICT');
    if (media.validationStatus !== 'accepted')
      throw new LibraryError('CLIP_NOT_FOUND');
    const filename = snapshotFilename(media.filename);
    const fingerprintPayload = {
      snapshotVersion: SNAPSHOT_VERSION,
      clipId,
      producerStepId,
      file: {
        linkId,
        artifactId,
        sha256,
        sizeBytes,
        filename,
        profile: source.profile,
      },
      provenance,
      render: source.render,
      inputs: source.inputs,
      captions: source.captions,
    };
    const inputFingerprint = fingerprintRegistrationPayload(fingerprintPayload);
    const locks = [
      `clip-version:link:${linkId}`,
      ...(producerStepId ? [`clip-version:producer:${producerStepId}`] : []),
      ...(clipId ? [`clip-version:clip:${workId}:${clipId}`] : []),
    ].sort();
    for (const key of locks)
      await tx`
        select pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    const [byLink] = await tx<ClipVersionRow[]>`
      ${selectVersions(tx)}
      where v.work_id=${workId} and w.owner_id=${actorId}
        and v.link_id=${linkId}`;
    let existing = byLink;
    if (!existing && producerStepId) {
      const [byStep] = await tx<ClipVersionRow[]>`
        ${selectVersions(tx)}
        where v.work_id=${workId} and w.owner_id=${actorId}
          and v.producer_step_id=${producerStepId}`;
      existing = byStep;
    }
    if (existing) {
      const expectedInputFingerprint =
        producerStepId === null && existing.producerStepId !== null
          ? fingerprintRegistrationPayload({
              ...fingerprintPayload,
              producerStepId: existing.producerStepId,
            })
          : inputFingerprint;
      if (
        existing.linkId !== linkId ||
        existing.snapshotVersion !== SNAPSHOT_VERSION ||
        existing.inputFingerprint !== expectedInputFingerprint ||
        !isDeepStrictEqual(
          normalizeQuality(existing.snapshot.version.quality),
          quality,
        )
      )
        throw new LibraryError('REGISTRATION_CONFLICT');
      return { version: toClipVersion(existing), reused: true };
    }

    const id = randomUUID();
    const reportId = randomUUID();
    const resolvedClipId = clipId ?? id;
    let revision = 1;
    if (clipId !== null) {
      const [current] = await tx<{ revision: number }[]>`
        select coalesce(max(revision), 0)::integer as revision
        from clip_versions
        where work_id=${workId} and clip_id=${clipId}`;
      revision = current.revision + 1;
    }
    const [clock] = await tx<{ createdAt: Date }[]>`
      select now() as "createdAt"`;
    const identity: VersionSnapshotIdentity = {
      id,
      workId,
      clipId: resolvedClipId,
      revision,
      linkId,
      artifactId,
      sha256,
      sizeBytes,
      filename,
      actorId: media.actorId,
      reportId,
      createdAt: clock.createdAt,
    };
    const snapshot = makeVersionSnapshot(identity, source, provenance, quality);
    await tx`
      insert into clip_versions
        (id, work_id, clip_id, revision, link_id, artifact_id, sha256,
         size_bytes, filename, actor_id, provenance, report_id, quality,
         snapshot_version, snapshot, input_fingerprint, producer_step_id,
         created_at)
      values
        (${id}, ${workId}, ${resolvedClipId}, ${revision}, ${linkId},
         ${artifactId}, ${sha256}, ${sizeBytes}, ${filename},
         ${media.actorId}, ${tx.json({ ...provenance })}, ${reportId},
         ${tx.json({ ...quality })}, ${SNAPSHOT_VERSION},
         ${tx.json({ ...snapshot })}, ${inputFingerprint},
         ${producerStepId}, ${clock.createdAt})`;
    const [row] = await tx<ClipVersionRow[]>`
      ${selectVersions(tx)}
      where v.work_id=${workId} and w.owner_id=${actorId}
        and v.id=${id}`;
    if (!row) throw new Error('CLIP_VERSION_INSERT_NOT_FOUND');
    return { version: toClipVersion(row), reused: false };
  }

  async review(
    workId: string,
    actorId: string,
    id: string,
    body: unknown,
  ): Promise<ClipReview> {
    const input = parseClipReviewInput(body);
    const version = await this.get(workId, actorId, id);
    const [removal] = await this.db`
      select 1 from clip_version_media_removals where version_id = ${id}`;
    if (removal) throw new LibraryError('CLIP_NOT_FOUND');
    const [existing] = await this.db<{ id: string }[]>`
      select id from clip_reviews where version_id=${version.id}`;
    if (existing) throw new LibraryError('REVIEW_CONFLICT');
    if (input.decision === 'approved' && version.quality.passed !== true)
      throw new LibraryError('QC_FAILED');
    if (input.previewId !== null) {
      const [preview] = await this.db<{ previewId: string }[]>`
        select preview_id as "previewId"
        from review_previews
        where preview_id=${input.previewId}::uuid
          and version_id=${version.id}
          and actor_id=${actorId}
          and report_id=${version.reportId}
          and sha256=${version.sha256}`;
      if (!preview) throw new LibraryError('REVIEW_PREVIEW_NOT_FOUND');
    }
    const media = await this.links.get(workId, version.linkId, actorId);
    if (
      !media ||
      media.artifact.id !== version.artifactId ||
      media.artifact.sha256 !== version.sha256 ||
      media.artifact.sizeBytes !== version.sizeBytes
    )
      throw new LibraryError('CLIP_NOT_FOUND');
    const snapshot = version.snapshot;
    try {
      const [created] = await this.db<ReviewInsertRow[]>`
        insert into clip_reviews
          (id, version_id, artifact_id, revision, sha256, actor_id, decision,
           reason, preview_id, snapshot)
        values
          (${randomUUID()}, ${version.id}, ${version.artifactId},
           ${version.revision}, ${version.sha256}, ${actorId}, ${input.decision},
           ${input.reason}, ${input.previewId}, ${this.db.json({ ...snapshot })})
        on conflict (version_id) do nothing
        returning id, version_id as "versionId", artifact_id as "artifactId",
          revision, sha256, actor_id as "actorId", decision, reason,
          preview_id as "previewId", decided_at as "decidedAt", snapshot`;
      if (!created) throw new LibraryError('REVIEW_CONFLICT');
      return {
        id: created.id,
        versionId: created.versionId,
        artifactId: created.artifactId,
        revision: created.revision,
        sha256: created.sha256,
        actorId: created.actorId,
        decision: created.decision,
        reason: created.reason,
        previewId: created.previewId,
        decidedAt: created.decidedAt,
        snapshot: created.snapshot,
      };
    } catch (error) {
      if (error instanceof LibraryError) throw error;
      const databaseError = error as {
        code?: string;
        constraint_name?: string;
      };
      if (databaseError.code === '23505')
        throw new LibraryError('REVIEW_CONFLICT');
      if (
        databaseError.code === '23503' &&
        databaseError.constraint_name === 'clip_reviews_preview_fk'
      )
        throw new LibraryError('REVIEW_PREVIEW_NOT_FOUND');
      if (
        databaseError.code === '23503' &&
        databaseError.constraint_name === 'clip_reviews_version_file_fk'
      )
        throw new LibraryError('CLIP_NOT_FOUND');
      throw error;
    }
  }

  async verified(
    workId: string,
    actorId: string,
    id: string,
    signal?: AbortSignal,
  ) {
    const version = await this.get(workId, actorId, id);
    const [removal] = await this.db`
      select 1 from clip_version_media_removals where version_id = ${id}`;
    if (removal) throw new LibraryError('CLIP_NOT_FOUND');
    if (!version.quality.passed) throw new LibraryError('QC_FAILED');
    const media = await this.links.get(workId, version.linkId, actorId);
    if (
      !media ||
      media.artifact.id !== version.artifactId ||
      media.artifact.sha256 !== version.sha256 ||
      media.artifact.sizeBytes !== version.sizeBytes
    )
      throw new LibraryError('CLIP_NOT_FOUND');
    await verifyClipBytes(media.artifact, signal);
    return { version, ...media };
  }

  async importExternal(
    workId: string,
    actorId: string,
    body: unknown,
    signal?: AbortSignal,
  ) {
    const parsed = parseImport(body);
    const linkId = parsed.linkId;
    const provenance = normalizeProvenance(parsed.provenance);
    const media = await this.links.get(workId, linkId, actorId);
    if (
      media?.link.role !== 'video' ||
      !['upload', 's3', 'remoteFile'].includes(media.link.origin)
    )
      throw new LibraryError('CLIP_NOT_FOUND');
    const existing = async () => {
      const [row] = await this.db<ClipVersionRow[]>`
        ${selectVersions(this.db)}
        where v.work_id=${workId} and w.owner_id=${actorId} and v.link_id=${linkId}`;
      const version = row ? toClipVersion(row) : undefined;
      if (version && !isDeepStrictEqual(version.provenance, provenance))
        throw new LibraryError('IMPORT_CONFLICT');
      return version;
    };
    const prior = await existing();
    if (prior) return prior;
    const report = await this.runMedia(
      () => inspectExternal(media, this.checker, signal),
      { path: media.artifact.storageKey, signal },
    );
    signal?.throwIfAborted();
    try {
      const registered = await this.registerAccepted({
        workId,
        actorId,
        linkId,
        artifactId: media.artifact.id,
        sha256: media.artifact.sha256,
        sizeBytes: media.artifact.sizeBytes,
        clipId: null,
        producerStepId: null,
        provenance,
        quality: report,
        snapshot: {
          profile: null,
          render: {},
          inputs: [],
          captions: null,
        },
      });
      return registered.version;
    } catch (error) {
      if (
        error instanceof LibraryError &&
        error.code === 'REGISTRATION_CONFLICT'
      )
        throw new LibraryError('IMPORT_CONFLICT');
      throw error;
    }
  }
}
