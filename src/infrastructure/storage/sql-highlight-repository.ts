import type { Sql } from 'postgres';
import {
  HighlightIdConflictError,
  HighlightNotFoundError,
  HighlightRevisionConflictError,
  type HighlightOrigin,
  type HighlightRepository,
  type HighlightRevisionInput,
  type HighlightScene,
} from '../../modules/highlights/repository.js';

type HighlightRow = {
  highlightId: string;
  revision: number;
  workId: string;
  sourceArtifactId: string | null;
  sourceDurationMs: number;
  startMs: number;
  punchlineMs: number | null;
  endMs: number;
  leadMs: number;
  origin: HighlightOrigin;
  actorId: string;
  createdAt: Date | string;
};

const columns = (sql: Sql) => sql`
  hr.highlight_id as "highlightId", hr.revision,
  hr.work_id as "workId", hr.source_artifact_id as "sourceArtifactId",
  hr.source_duration_ms as "sourceDurationMs", hr.start_ms as "startMs",
  hr.punchline_ms as "punchlineMs", hr.end_ms as "endMs",
  hr.lead_ms as "leadMs", hr.origin, hr.actor_id as "actorId",
  hr.created_at as "createdAt"
`;

function toScene(row: HighlightRow): HighlightScene {
  const createdAt =
    row.createdAt instanceof Date
      ? row.createdAt.toISOString()
      : new Date(row.createdAt).toISOString();
  return {
    id: row.highlightId,
    workId: row.workId,
    revision: Number(row.revision),
    sourceArtifactId: row.sourceArtifactId,
    timeBase: 'source',
    unit: 'ms',
    sourceDurationMs: Number(row.sourceDurationMs),
    startMs: Number(row.startMs),
    punchlineMs: row.punchlineMs === null ? null : Number(row.punchlineMs),
    endMs: Number(row.endMs),
    leadMs: Number(row.leadMs),
    draft: row.sourceArtifactId === null,
    origin: row.origin,
    actorId: row.actorId,
    createdAt,
  };
}

export class SqlHighlightRepository implements HighlightRepository {
  constructor(private readonly sql: Sql) {}

  async list(workId: string, actorId: string): Promise<HighlightScene[]> {
    const rows = await this.sql<HighlightRow[]>`
      select distinct on (hr.highlight_id) ${columns(this.sql)}
      from highlight_revisions hr
      join works w on w.id = hr.work_id
      where hr.work_id = ${workId} and w.owner_id = ${actorId}
      order by hr.highlight_id, hr.revision desc
    `;
    return rows
      .map(toScene)
      .sort(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) ||
          left.id.localeCompare(right.id),
      );
  }

  async findLatest(
    workId: string,
    highlightId: string,
    actorId: string,
  ): Promise<HighlightScene | undefined> {
    const rows = await this.sql<HighlightRow[]>`
      select ${columns(this.sql)}
      from highlight_revisions hr
      join works w on w.id = hr.work_id
      where hr.work_id = ${workId} and hr.highlight_id = ${highlightId}
        and w.owner_id = ${actorId}
      order by hr.revision desc
      limit 1
    `;
    return rows[0] ? toScene(rows[0]) : undefined;
  }

  async create(input: HighlightRevisionInput): Promise<HighlightScene> {
    try {
      await this.sql`
        insert into highlight_revisions
          (highlight_id, revision, work_id, source_artifact_id,
           source_duration_ms, start_ms, punchline_ms, end_ms, lead_ms,
           origin, actor_id)
        values
          (${input.id}, 1, ${input.workId}, ${input.sourceArtifactId},
           ${input.sourceDurationMs}, ${input.startMs}, ${input.punchlineMs},
           ${input.endMs}, ${input.leadMs}, ${input.origin}, ${input.actorId})
      `;
    } catch (error) {
      if ((error as { code?: string }).code === '23505')
        throw new HighlightIdConflictError();
      throw error;
    }
    const created = await this.findLatest(
      input.workId,
      input.id,
      input.actorId,
    );
    if (!created) throw new Error('HIGHLIGHT_NOT_FOUND_AFTER_CREATE');
    return created;
  }

  async append(
    input: HighlightRevisionInput,
    expectedRevision: number,
  ): Promise<HighlightScene> {
    try {
      return await this.sql.begin(async (tx) => {
        const currentRows = await tx<{ revision: number }[]>`
          select revision from highlight_revisions
          where work_id = ${input.workId} and highlight_id = ${input.id}
          order by revision desc
          limit 1
          for update
        `;
        if (!currentRows[0]) throw new HighlightNotFoundError();
        const currentRevision = Number(currentRows[0].revision);
        if (currentRevision !== expectedRevision)
          throw new HighlightRevisionConflictError(currentRevision);
        const nextRevision = currentRevision + 1;
        await tx`
          insert into highlight_revisions
            (highlight_id, revision, work_id, source_artifact_id,
             source_duration_ms, start_ms, punchline_ms, end_ms, lead_ms,
             origin, actor_id)
          values
            (${input.id}, ${nextRevision}, ${input.workId},
             ${input.sourceArtifactId}, ${input.sourceDurationMs},
             ${input.startMs}, ${input.punchlineMs}, ${input.endMs},
             ${input.leadMs}, ${input.origin}, ${input.actorId})
        `;
        const rows = await tx<HighlightRow[]>`
          select ${columns(tx as unknown as Sql)}
          from highlight_revisions hr
          where hr.work_id = ${input.workId} and hr.highlight_id = ${input.id}
            and hr.revision = ${nextRevision}
        `;
        if (!rows[0]) throw new Error('HIGHLIGHT_NOT_FOUND_AFTER_APPEND');
        return toScene(rows[0]);
      });
    } catch (error) {
      if (
        error instanceof HighlightNotFoundError ||
        error instanceof HighlightRevisionConflictError
      )
        throw error;
      if ((error as { code?: string }).code === '23505') {
        const latest = await this.findLatest(
          input.workId,
          input.id,
          input.actorId,
        );
        throw new HighlightRevisionConflictError(
          latest?.revision ?? expectedRevision + 1,
        );
      }
      throw error;
    }
  }
}
