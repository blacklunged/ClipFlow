import type { Sql } from 'postgres';
import { CatalogError } from '../../modules/catalog/errors.js';
import type { Tag } from '../../modules/catalog/tags.js';
import { parseTag } from '../../modules/catalog/tags.js';

type TagRow = {
  artifactId: string;
  namespace: string;
  value: string;
  source: string;
  confidence: number | null;
  createdBy: string;
  createdAt: Date | string;
};

function toTag(row: TagRow): Tag {
  return parseTag({
    namespace: row.namespace,
    value: row.value,
    source: row.source,
    confidence: row.confidence,
    createdBy: row.createdBy,
    createdAt:
      row.createdAt instanceof Date
        ? row.createdAt.toISOString()
        : row.createdAt,
  });
}

export interface SavedTag {
  readonly artifactId: string;
  readonly tag: Tag;
  readonly reused: boolean;
}

export class SqlArtifactTagRepository {
  constructor(private readonly sql: Sql) {}

  async save(input: {
    workId: string;
    actorId: string;
    artifactId: string;
    tag: Tag;
  }): Promise<SavedTag> {
    const tag = parseTag(input.tag);
    const [linked] = await this.sql<{ id: string }[]>`
      select wa.id
      from work_artifacts wa
      join works w on w.id = wa.work_id
      where wa.work_id = ${input.workId}
        and wa.artifact_id = ${input.artifactId}
        and w.owner_id = ${input.actorId}
      limit 1`;
    if (!linked) throw new CatalogError('CATALOG_INVALID_INPUT', 'artifactId');
    const inserted = await this.sql<{ artifactId: string }[]>`
      insert into artifact_tags
        (work_id, artifact_id, namespace, value, source, confidence,
         created_by, created_at)
      values
        (${input.workId}, ${input.artifactId}, ${tag.namespace}, ${tag.value},
         ${tag.source}, ${tag.confidence}, ${tag.createdBy}, ${tag.createdAt})
      on conflict (work_id, artifact_id, namespace, value) do nothing
      returning artifact_id as "artifactId"`;
    if (inserted[0])
      return { artifactId: input.artifactId, tag, reused: false };
    const rows = await this.sql<TagRow[]>`
      select artifact_id as "artifactId", namespace, value, source,
             confidence, created_by as "createdBy", created_at as "createdAt"
      from artifact_tags
      where work_id = ${input.workId} and artifact_id = ${input.artifactId}
        and namespace = ${tag.namespace} and value = ${tag.value}`;
    if (!rows[0]) throw new CatalogError('CATALOG_IDEMPOTENCY_CONFLICT', 'tag');
    return { artifactId: input.artifactId, tag: toTag(rows[0]), reused: true };
  }

  async list(input: {
    workId: string;
    actorId: string;
    artifactId?: string | null;
  }): Promise<readonly SavedTag[]> {
    const rows = await this.sql<TagRow[]>`
      select t.artifact_id as "artifactId", t.namespace, t.value, t.source,
             t.confidence, t.created_by as "createdBy", t.created_at as "createdAt"
      from artifact_tags t
      join works w on w.id = t.work_id
      where t.work_id = ${input.workId} and w.owner_id = ${input.actorId}
        and (${input.artifactId ?? null}::text is null
             or t.artifact_id = ${input.artifactId ?? null})
      order by t.created_at, t.artifact_id, t.namespace, t.value`;
    return rows.map((row) => ({
      artifactId: row.artifactId,
      tag: toTag(row),
      reused: true,
    }));
  }
}
