import type { Sql, TransactionSql } from 'postgres';
import {
  parseArtifact,
  parseEditSpec,
  parseHighlight,
  parsePipelineStep,
  parseTranscript,
} from '../../contracts/index.js';

export class RevisionConflict extends Error {
  constructor(readonly currentRevision: number) {
    super('REVISION_CONFLICT');
  }
}

export interface ManualResult {
  id: string;
  revision: number;
  kind: string;
  schemaVersion: number;
  actorId: string;
  inputRefs: unknown[];
  validationStatus: 'candidate' | 'accepted' | 'rejected';
  payload: Record<string, unknown>;
}

export interface WorkView {
  id: string;
  title: string;
  ownerId: string;
  revision: number;
  results: ManualResult[];
}

function requireText(value: string, field: string): void {
  if (!value) throw new Error(`INVALID_${field.toUpperCase()}`);
}

const parsers: Record<string, (value: unknown) => unknown> = {
  artifact: parseArtifact,
  highlight: parseHighlight,
  transcript: parseTranscript,
  editSpec: parseEditSpec,
  pipelineStep: parsePipelineStep,
};

export function validateResult(result: ManualResult): void {
  const parse = parsers[result.kind];
  if (!parse) throw new Error('UNSUPPORTED_RESULT_KIND');
  parse(result.payload);
  if (
    result.payload.kind !== result.kind ||
    result.payload.schemaVersion !== result.schemaVersion
  )
    throw new Error('RESULT_METADATA_MISMATCH');
  const payloadId =
    result.kind === 'highlight'
      ? (result.payload.highlight as Record<string, unknown>).id
      : result.payload.id;
  if (payloadId !== result.id) throw new Error('RESULT_ID_MISMATCH');
  if (
    (result.kind === 'highlight' || result.kind === 'transcript') &&
    (result.kind === 'highlight'
      ? (result.payload.highlight as Record<string, unknown>).revision
      : result.payload.revision) !== result.revision
  )
    throw new Error('RESULT_REVISION_MISMATCH');
}

export class WorkRepository {
  constructor(private readonly db: Sql) {}

  async create(id: string, title: string, ownerId: string): Promise<WorkView> {
    requireText(id, 'id');
    requireText(title, 'title');
    requireText(ownerId, 'owner');
    await this.db.begin(async (tx) => {
      await tx`INSERT INTO works (id, title, owner_id) VALUES (${id}, ${title}, ${ownerId})`;
      await tx`INSERT INTO work_revisions (work_id, revision, title, actor_id) VALUES (${id}, 1, ${title}, ${ownerId})`;
    });
    return { id, title, ownerId, revision: 1, results: [] };
  }

  async createWithResults(
    id: string,
    title: string,
    ownerId: string,
    results: ManualResult[],
  ): Promise<WorkView> {
    requireText(id, 'id');
    requireText(title, 'title');
    requireText(ownerId, 'owner');
    for (const result of results) {
      if (result.actorId !== ownerId) throw new Error('ACTOR_MISMATCH');
      validateResult(result);
    }
    await this.db.begin(async (tx) => {
      await tx`INSERT INTO works (id, title, owner_id) VALUES (${id}, ${title}, ${ownerId})`;
      await tx`INSERT INTO work_revisions (work_id, revision, title, actor_id)
        VALUES (${id}, 1, ${title}, ${ownerId})`;
      let revision = 1;
      for (const result of results) {
        revision += 1;
        await tx`INSERT INTO work_revisions (work_id, revision, title, actor_id)
          VALUES (${id}, ${revision}, ${title}, ${ownerId})`;
        await tx`INSERT INTO manual_results
          (result_id, revision, work_id, work_revision, kind, schema_version,
           actor_id, origin, input_refs, validation_status, payload)
          VALUES (${result.id}, ${result.revision}, ${id}, ${revision},
                  ${result.kind}, ${result.schemaVersion}, ${ownerId},
                  'manual', ${this.db.json(result.inputRefs)},
                  ${result.validationStatus}, ${this.db.json(result.payload)})`;
      }
      await tx`UPDATE works SET current_revision = ${revision}, updated_at = now()
        WHERE id = ${id}`;
    });
    return (await this.get(id, ownerId)) as WorkView;
  }

  async get(id: string, actorId: string): Promise<WorkView | null> {
    const works = await this
      .db`SELECT id, title, owner_id, current_revision FROM works WHERE id = ${id} AND owner_id = ${actorId}`;
    if (!works[0]) return null;
    const rows = await this.db`
      SELECT result_id, revision, kind, schema_version, actor_id, input_refs,
             validation_status, payload
      FROM manual_results WHERE work_id = ${id}
      ORDER BY work_revision, result_id`;
    return {
      id: works[0].id,
      title: works[0].title,
      ownerId: works[0].owner_id,
      revision: works[0].current_revision,
      results: rows.map((row) => ({
        id: row.result_id,
        revision: row.revision,
        kind: row.kind,
        schemaVersion: row.schema_version,
        actorId: row.actor_id,
        inputRefs: row.input_refs,
        validationStatus: row.validation_status,
        payload: row.payload,
      })),
    };
  }

  async hasWork(id: string, actorId: string): Promise<boolean> {
    const rows = await this.db`
      SELECT 1 FROM works WHERE id = ${id} AND owner_id = ${actorId}`;
    return Boolean(rows[0]);
  }

  async hasArtifactReference(
    actorId: string,
    artifactId: string,
  ): Promise<boolean> {
    const rows = await this.db`
      SELECT 1 FROM manual_results r JOIN works w ON w.id = r.work_id
      WHERE w.owner_id = ${actorId} AND (
        (r.kind = 'artifact' AND r.result_id = ${artifactId}) OR
        r.input_refs @> ${this.db.json([{ kind: 'artifact', id: artifactId }])}
      )
      UNION ALL
      SELECT 1 FROM work_artifacts wa JOIN works w ON w.id = wa.work_id
      WHERE w.owner_id = ${actorId} AND wa.artifact_id = ${artifactId}
      LIMIT 1`;
    return Boolean(rows[0]);
  }

  async addManualResult(
    workId: string,
    actorId: string,
    expectedRevision: number,
    result: ManualResult,
  ): Promise<number> {
    return this.db.begin((tx) =>
      this.appendResult(
        tx,
        workId,
        actorId,
        result,
        'manual',
        expectedRevision,
      ),
    );
  }

  async appendAutomaticResult(
    tx: TransactionSql,
    workId: string,
    actorId: string,
    result: ManualResult,
  ): Promise<number> {
    return this.appendResult(tx, workId, actorId, result, 'automatic');
  }

  private async appendResult(
    tx: TransactionSql,
    workId: string,
    actorId: string,
    result: ManualResult,
    origin: 'manual' | 'automatic',
    expectedRevision?: number,
  ): Promise<number> {
    requireText(result.id, 'result_id');
    requireText(result.actorId, 'actor');
    if (result.actorId !== actorId) throw new Error('ACTOR_MISMATCH');
    if (!Number.isSafeInteger(result.revision) || result.revision < 1)
      throw new Error('INVALID_RESULT_REVISION');
    if (!Number.isSafeInteger(result.schemaVersion) || result.schemaVersion < 1)
      throw new Error('INVALID_SCHEMA_VERSION');
    validateResult(result);
    const current = await tx`
        SELECT title, current_revision FROM works
        WHERE id = ${workId} AND owner_id = ${actorId} FOR UPDATE`;
    if (!current[0]) throw new Error('WORK_NOT_FOUND');
    const actual = current[0].current_revision as number;
    if (expectedRevision !== undefined && actual !== expectedRevision)
      throw new RevisionConflict(actual);
    const next = actual + 1;
    await tx`INSERT INTO work_revisions (work_id, revision, title, actor_id)
        VALUES (${workId}, ${next}, ${current[0].title}, ${result.actorId})`;
    await tx`INSERT INTO manual_results
        (result_id, revision, work_id, work_revision, kind, schema_version,
         actor_id, origin, input_refs, validation_status, payload)
        VALUES (${result.id}, ${result.revision}, ${workId}, ${next},
                ${result.kind}, ${result.schemaVersion}, ${result.actorId},
                ${origin}, ${tx.json(result.inputRefs)},
                ${result.validationStatus}, ${tx.json(result.payload)})`;
    await tx`UPDATE works SET current_revision = ${next}, updated_at = now()
        WHERE id = ${workId}`;
    return next;
  }
}
