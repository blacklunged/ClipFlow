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

export class LibraryError extends Error {
  constructor(
    readonly code:
      | 'CLIP_NOT_FOUND'
      | 'INVALID_IMPORT'
      | 'IMPORT_CONFLICT'
      | 'QC_FAILED'
      | 'FRAME_OUT_OF_RANGE',
  ) {
    super(code);
  }
}

interface ExternalOrigin {
  kind: 'external';
  author: string;
  source: string;
  changes: string | null;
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
  provenance: ExternalOrigin;
  reportId: string;
  quality: Mp4QualityReport;
  createdAt: Date;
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

const selectVersions = (sql: Sql) => sql`
  select v.id, v.work_id as "workId", v.clip_id as "clipId", v.revision,
    v.link_id as "linkId", v.artifact_id as "artifactId", v.sha256,
    v.size_bytes::float8 as "sizeBytes", v.filename, v.actor_id as "actorId",
    v.provenance, v.report_id as "reportId", v.quality, v.created_at as "createdAt"
  from clip_versions v join works w on w.id=v.work_id
`;

async function attach(
  tx: TransactionSql,
  media: ArtifactWithLink,
  provenance: ClipVersion['provenance'],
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
    const [version] = await this.db<ClipVersion[]>`
      ${selectVersions(this.db)}
      where v.work_id=${workId} and w.owner_id=${actorId} and v.id=${id}`;
    if (!version) throw new LibraryError('CLIP_NOT_FOUND');
    return version;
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
      const [version] = await this.db<ClipVersion[]>`
        ${selectVersions(this.db)}
        where v.work_id=${workId} and w.owner_id=${actorId} and v.link_id=${linkId}`;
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
