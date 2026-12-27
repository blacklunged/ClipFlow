import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Sql, TransactionSql } from 'postgres';
import type {
  ArtifactWithLink,
  WorkArtifactRepository,
} from '../../sources/work-artifacts.js';
import type {
  Mp4QualityChecker,
  Mp4QualityReport,
} from '../quality/mp4-quality.js';
import { inspectExternal, verifyClipBytes } from './external.js';

const REVIEW_REASON_LIMIT = 2000;
const SEARCH_QUERY_LIMIT = 200;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UNSAFE_SNAPSHOT_KEY =
  /(?:secret|token|password|passwd|credential|authorization|cookie|api[_-]?key|access[_-]?key|private[_-]?key|storage[_-]?key|signed[_-]?url)/i;
const LOCAL_PATH_KEY = /^(?:path|filePath|tempPath|fetchUrl|url)$/i;
const SAFE_RENDER_KEYS = new Set([
  'sourceArtifactId',
  'sourceSha256',
  'startMs',
  'endMs',
  'durationMs',
  'profile',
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
  'provider',
  'cost',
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
  actorId: string;
  reportId: string;
  quality: Mp4QualityReport;
  createdAt: string;
}

export interface ClipReviewSnapshot {
  version: ClipReviewVersionSnapshot;
  provenance: ClipProvenance;
  render: Record<string, unknown>;
  captions: ClipReviewCaptions | null;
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

function safeSnapshotValue(value: unknown, depth = 0): unknown | undefined {
  if (depth > 12) return undefined;
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return value;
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
    if (UNSAFE_SNAPSHOT_KEY.test(key) || LOCAL_PATH_KEY.test(key)) continue;
    const safe = safeSnapshotValue(item, depth + 1);
    if (safe !== undefined) result[key] = safe;
  }
  return result;
}

function safeRecord(value: Record<string, unknown>): Record<string, unknown> {
  const safe = safeSnapshotValue(value);
  return isRecord(safe) ? safe : {};
}

function safeCaptions(value: unknown): ClipReviewCaptions | null {
  if (value == null) return null;
  if (
    !isRecord(value) ||
    Object.keys(value).some(
      (key) => !['transcriptId', 'revision'].includes(key),
    )
  )
    throw new LibraryError('INVALID_REVIEW');
  if (
    typeof value.transcriptId !== 'string' ||
    !value.transcriptId.trim() ||
    value.transcriptId.length > 256 ||
    hasControlCharacters(value.transcriptId) ||
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1
  )
    throw new LibraryError('INVALID_REVIEW');
  return {
    transcriptId: value.transcriptId,
    revision: value.revision,
  };
}

export function buildClipReviewSnapshot(
  version: ClipVersion,
  metadata: Record<string, unknown>,
): ClipReviewSnapshot {
  const render: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (!SAFE_RENDER_KEYS.has(key) || value === undefined) continue;
    const safe = safeSnapshotValue(value);
    if (safe !== undefined) render[key] = safe;
  }
  const provenance = safeRecord(version.provenance);
  const kind = version.provenance.kind;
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
      actorId: version.actorId,
      reportId: version.reportId,
      quality: version.quality,
      createdAt: version.createdAt.toISOString(),
    },
    provenance: { ...provenance, kind },
    render,
    captions: safeCaptions(metadata.captions),
  };
}

const selectVersions = (sql: Sql) => sql`
  select v.id, v.work_id as "workId", v.clip_id as "clipId", v.revision,
    v.link_id as "linkId", v.artifact_id as "artifactId", v.sha256,
    v.size_bytes::float8 as "sizeBytes", v.filename, v.actor_id as "actorId",
    v.provenance, v.report_id as "reportId", v.quality, v.created_at as "createdAt",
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
    createdAt: row.createdAt,
    review: reviewFromVersionRow(row),
  };
}

async function attach(
  tx: TransactionSql,
  media: ArtifactWithLink,
  provenance: ClipProvenance,
  report: Mp4QualityReport,
) {
  const { link, artifact } = media;
  const id = randomUUID();
  await tx`
    insert into clip_versions
      (id, work_id, clip_id, revision, link_id, artifact_id, sha256, size_bytes,
       filename, actor_id, provenance, report_id, quality)
    values (${id},${link.workId},${id},1,${link.id},${artifact.id},${artifact.sha256},
      ${artifact.sizeBytes},${link.filename},${link.actorId},${tx.json({ ...provenance })},
      ${randomUUID()},${tx.json({ ...report })})
    on conflict (link_id) do nothing`;
}

type RunMedia = <T>(
  task: () => Promise<T>,
  request: { path: string; signal?: AbortSignal },
) => Promise<T>;

export class ClipLibrary {
  constructor(
    private readonly db: Sql,
    private readonly links: WorkArtifactRepository,
    private readonly checker: Mp4QualityChecker,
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
                strpos(v.revision::text, ${query}) > 0
              )
            order by v.created_at desc, v.id desc`;
    return rows.map(toClipVersion);
  }

  async review(
    workId: string,
    actorId: string,
    id: string,
    body: unknown,
  ): Promise<ClipReview> {
    const input = parseClipReviewInput(body);
    const version = await this.get(workId, actorId, id);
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
    const snapshot = buildClipReviewSnapshot(version, media.link.metadata);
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
    const { linkId, provenance } = parseImport(body);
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
    await this.db.begin((tx) => attach(tx, media, provenance, report));
    const version = await existing();
    if (!version) throw new LibraryError('CLIP_NOT_FOUND');
    return version;
  }
}
