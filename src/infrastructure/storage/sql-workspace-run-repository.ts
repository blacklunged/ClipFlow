import { randomUUID } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import { PipelineStepStateService } from '../../modules/pipeline/step-state.js';

export type WorkspaceRunStatus =
  | 'recognizing'
  | 'selecting'
  | 'ready'
  | 'rendering'
  | 'completed'
  | 'failed'
  | 'stopped';
export type WorkspaceSceneStatus =
  'selected' | 'queued' | 'rendering' | 'completed' | 'failed' | 'stopped';

export interface WorkspaceSceneInput {
  sourceHighlightId?: string | null;
  sourceHighlightRevision?: number | null;
  startMs: number;
  endMs: number;
  title?: string | null;
  selected?: boolean;
}

export interface WorkspaceRunRow {
  id: string;
  actorId: string;
  sourceWorkId: string;
  sourceTitle: string;
  sourceArtifactId: string;
  presetWorkId: string;
  presetId: string;
  presetVersion: number;
  presetSnapshot: Record<string, unknown>;
  processingSnapshot: Record<string, unknown>;
  settings: Record<string, unknown>;
  selectionRunId: string | null;
  selectionRequestKey: string | null;
  recognitionRunId: string | null;
  recognitionGeneration: number;
  recognitionErrorCode: string | null;
  autoRender: boolean;
  status: WorkspaceRunStatus;
  sceneCount: number;
  completedSceneCount: number;
  failedSceneCount: number;
  asrStartedAt?: Date | null;
  asrTiming?: {
    remainingAudioMs: number;
    processedAudioMs: number;
    elapsedMs: number;
  } | null;
  renderStartedAt?: Date | null;
  renderRemainingMs?: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface WorkspaceRunSceneRow extends WorkspaceSceneInput {
  id: string;
  runId: string;
  ordinal: number;
  sourceHighlightId: string | null;
  sourceHighlightRevision: number | null;
  title: string | null;
  selected: boolean;
  overrides: Record<string, unknown>;
  status: WorkspaceSceneStatus;
  renderRunId: string | null;
  renderGeneration: number;
  artifactId: string | null;
  versionId: string | null;
  errorCode: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface RunDbRow {
  id: string;
  actor_id: string;
  source_work_id: string;
  source_title: string;
  source_artifact_id: string;
  preset_work_id: string;
  preset_id: string;
  preset_version: number;
  preset_snapshot: unknown;
  processing_snapshot: unknown;
  settings: unknown;
  selection_run_id: string | null;
  selection_request_key: string | null;
  recognition_run_id: string | null;
  recognition_generation: number;
  recognition_error_code: string | null;
  auto_render: boolean;
  status: WorkspaceRunStatus;
  scene_count: number;
  completed_scene_count: number;
  failed_scene_count: number;
  asr_started_at: Date | null;
  asr_timing: WorkspaceRunRow['asrTiming'];
  render_started_at: Date | null;
  render_remaining_ms: number | null;
  created_at: Date;
  updated_at: Date;
}

interface SceneDbRow {
  id: string;
  run_id: string;
  ordinal: number;
  source_highlight_id: string | null;
  source_highlight_revision: number | null;
  start_ms: number;
  end_ms: number;
  title: string | null;
  selected: boolean;
  overrides: unknown;
  status: WorkspaceSceneStatus;
  render_run_id: string | null;
  render_generation: number;
  artifact_id: string | null;
  error_code: string | null;
  created_at: Date;
  updated_at: Date;
  pipeline_status?: string | null;
  pipeline_failure_code?: string | null;
  version_id?: string | null;
}

function jsonObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('INVALID_WORKSPACE_RUN_JSON');
  return value as Record<string, unknown>;
}

function toRun(row: RunDbRow): WorkspaceRunRow {
  return {
    id: row.id,
    actorId: row.actor_id,
    sourceWorkId: row.source_work_id,
    sourceTitle: row.source_title,
    sourceArtifactId: row.source_artifact_id,
    presetWorkId: row.preset_work_id,
    presetId: row.preset_id,
    presetVersion: row.preset_version,
    presetSnapshot: jsonObject(row.preset_snapshot),
    processingSnapshot: jsonObject(row.processing_snapshot),
    settings: jsonObject(row.settings),
    selectionRunId: row.selection_run_id,
    selectionRequestKey: row.selection_request_key,
    recognitionRunId: row.recognition_run_id,
    recognitionGeneration: row.recognition_generation,
    recognitionErrorCode: row.recognition_error_code,
    autoRender: row.auto_render,
    status: row.status,
    sceneCount: row.scene_count ?? 0,
    completedSceneCount: row.completed_scene_count ?? 0,
    failedSceneCount: row.failed_scene_count ?? 0,
    asrStartedAt: row.asr_started_at,
    asrTiming: row.asr_timing,
    renderStartedAt: row.render_started_at,
    renderRemainingMs: row.render_remaining_ms,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toScene(row: SceneDbRow): WorkspaceRunSceneRow {
  let status = row.status;
  let errorCode = row.error_code;
  if (row.pipeline_status === 'succeeded') status = 'completed';
  else if (row.pipeline_status === 'running') status = 'rendering';
  else if (
    row.pipeline_status === 'failed' ||
    row.pipeline_status === 'cancelled'
  ) {
    status = 'failed';
    errorCode =
      row.pipeline_status === 'cancelled'
        ? 'RENDER_CANCELLED'
        : (row.pipeline_failure_code ?? errorCode);
  } else if (
    row.pipeline_status === 'pending' ||
    row.pipeline_status === 'queued'
  ) {
    status = 'queued';
  }
  return {
    id: row.id,
    runId: row.run_id,
    ordinal: row.ordinal,
    sourceHighlightId: row.source_highlight_id,
    sourceHighlightRevision: row.source_highlight_revision,
    startMs: row.start_ms,
    endMs: row.end_ms,
    title: row.title,
    selected: row.selected,
    overrides: jsonObject(row.overrides),
    status,
    renderRunId: row.render_run_id,
    renderGeneration: row.render_generation,
    artifactId: row.artifact_id,
    errorCode,
    versionId: row.version_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const runSelect = (sql: Sql | TransactionSql) => sql`
  SELECT r.id, r.actor_id, r.source_work_id, w.title AS source_title,
         r.source_artifact_id, r.preset_work_id, r.preset_id, r.preset_version,
         r.preset_snapshot, r.processing_snapshot, r.settings,
         r.selection_run_id, r.selection_request_key,
         r.recognition_run_id, r.recognition_generation,
         r.recognition_error_code, r.auto_render,
         r.status, r.created_at, r.updated_at,
         (SELECT count(*)::int FROM workspace_run_scenes s
          WHERE s.run_id = r.id AND s.selected) AS scene_count,
         (SELECT count(*)::int FROM workspace_run_scenes s
          WHERE s.run_id = r.id AND s.selected AND
            (s.status = 'completed' OR EXISTS (
              SELECT 1 FROM pipeline_steps ps WHERE ps.run_id = s.render_run_id
                AND ps.status = 'succeeded'
            ))) AS completed_scene_count,
         (SELECT count(*)::int FROM workspace_run_scenes s
          WHERE s.run_id = r.id AND s.selected AND
            (s.status = 'failed' OR EXISTS (
              SELECT 1 FROM pipeline_steps ps WHERE ps.run_id = s.render_run_id
                AND ps.status IN ('failed', 'cancelled')
            ))) AS failed_scene_count,
         asr.started_at AS asr_started_at,
         asr.timing AS asr_timing,
         render.started_at AS render_started_at,
         render.remaining_ms AS render_remaining_ms
  FROM workspace_runs r JOIN works w ON w.id = r.source_work_id
  LEFT JOIN LATERAL (
    SELECT a.created_at AS started_at, a.progress->'recognitionTiming' AS timing
    FROM pipeline_steps s JOIN pipeline_attempts a ON a.id = s.active_attempt_id
    WHERE r.status = 'recognizing' AND s.run_id = r.recognition_run_id
      AND s.stage = 'transcribe'
  ) asr ON true
  LEFT JOIN LATERAL (
    SELECT min(p.created_at) AS started_at,
      ((avg(extract(epoch from done.updated_at - done.created_at))
        * count(*) FILTER (WHERE step.status IN ('pending', 'queued', 'running'))
        - coalesce(max(extract(epoch from now() - active.created_at)), 0))
        * 1000)::float8 AS remaining_ms
    FROM workspace_run_scenes sc
    JOIN pipeline_runs p ON p.id = sc.render_run_id
    JOIN pipeline_steps step ON step.run_id = p.id AND step.stage = 'render'
    LEFT JOIN pipeline_attempts active ON active.id = step.active_attempt_id
    LEFT JOIN LATERAL (
      SELECT a.created_at, a.updated_at FROM pipeline_attempts a
      WHERE a.step_id = step.id AND a.status = 'succeeded'
      ORDER BY a.attempt_no DESC LIMIT 1
    ) done ON true
    WHERE r.status = 'rendering' AND sc.run_id = r.id AND sc.selected
  ) render ON true`;

export class SqlWorkspaceRunRepository {
  constructor(private readonly sql: Sql) {}

  async create(input: {
    actorId: string;
    sourceWorkId: string;
    sourceArtifactId: string;
    presetWorkId: string;
    presetId: string;
    presetVersion: number;
    presetSnapshot: Record<string, unknown>;
    processingSnapshot: Record<string, unknown>;
    settings: Record<string, unknown>;
    selectionRequestKey?: string | null;
    autoRender: boolean;
    status: WorkspaceRunStatus;
    initialScenes?: readonly WorkspaceSceneInput[];
  }): Promise<WorkspaceRunRow> {
    const id = `workspace-run-${randomUUID()}`;
    const selectionRequestKey =
      input.selectionRequestKey ??
      (input.status === 'recognizing' || input.status === 'selecting'
        ? `workspace-selection-${id}`
        : null);
    await this.sql.begin(async (tx) => {
      await tx`
        INSERT INTO workspace_runs
          (id, actor_id, source_work_id, source_artifact_id, preset_work_id,
           preset_id, preset_version, preset_snapshot, processing_snapshot,
           settings, selection_request_key, auto_render, status)
        VALUES
          (${id}, ${input.actorId}, ${input.sourceWorkId},
           ${input.sourceArtifactId}, ${input.presetWorkId}, ${input.presetId},
           ${input.presetVersion}, ${tx.json(input.presetSnapshot)},
           ${tx.json(input.processingSnapshot)}, ${tx.json(input.settings)},
           ${selectionRequestKey}, ${input.autoRender}, ${input.status})`;
      if (input.initialScenes?.length)
        await this.insertScenes(tx, id, input.initialScenes);
    });
    const run = await this.get(id, input.actorId);
    if (!run) throw new Error('WORKSPACE_RUN_NOT_FOUND');
    return run;
  }

  async list(
    actorId: string,
    limit = 50,
    sourceArtifactId?: string,
  ): Promise<WorkspaceRunRow[]> {
    const count = Math.max(1, Math.min(100, limit));
    const query = () => this.sql<RunDbRow[]>`
      ${runSelect(this.sql)}
      WHERE r.actor_id = ${actorId}
        AND (${sourceArtifactId ?? null}::text IS NULL OR r.source_artifact_id = ${sourceArtifactId ?? null})
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT ${count}`;
    const rows = await query();
    const active = rows.filter(
      ({ status }) => status === 'selecting' || status === 'rendering',
    );
    if (!active.length) return rows.map(toRun);
    for (const row of active) await this.refreshStatus(row.id);
    return (await query()).map(toRun);
  }

  async get(id: string, actorId: string): Promise<WorkspaceRunRow | undefined> {
    const rows = await this.sql<RunDbRow[]>`
      ${runSelect(this.sql)}
      WHERE r.id = ${id} AND r.actor_id = ${actorId}`;
    return rows[0] ? toRun(rows[0]) : undefined;
  }

  async detail(
    id: string,
    actorId: string,
  ): Promise<
    { run: WorkspaceRunRow; scenes: WorkspaceRunSceneRow[] } | undefined
  > {
    const run = await this.get(id, actorId);
    if (!run) return undefined;
    const rows = await this.sql<SceneDbRow[]>`
      SELECT s.id, s.run_id, s.ordinal, s.source_highlight_id,
             s.source_highlight_revision, s.start_ms, s.end_ms, s.title,
             s.selected, s.overrides, s.status, s.render_run_id,
             s.render_generation, s.artifact_id, s.error_code,
             s.clip_version_id AS version_id,
             s.created_at, s.updated_at, p.pipeline_status,
             p.pipeline_failure_code
      FROM workspace_run_scenes s
      LEFT JOIN LATERAL (
        SELECT CASE
          WHEN bool_or(ps.status = 'failed') THEN 'failed'
          WHEN bool_or(ps.status = 'cancelled') THEN 'cancelled'
          WHEN bool_or(ps.status = 'running') THEN 'running'
          WHEN bool_or(ps.status IN ('pending', 'queued')) THEN 'queued'
          WHEN bool_and(ps.status = 'succeeded') THEN 'succeeded'
          ELSE NULL END AS pipeline_status,
          (SELECT pa.failure_code
           FROM pipeline_steps ps2
           LEFT JOIN LATERAL (
             SELECT failure_code FROM pipeline_attempts
             WHERE step_id = ps2.id ORDER BY attempt_no DESC LIMIT 1
           ) pa ON true
           WHERE ps2.run_id = p.id ORDER BY ps2.created_at DESC LIMIT 1)
             AS pipeline_failure_code
        FROM pipeline_runs p JOIN pipeline_steps ps ON ps.run_id = p.id
        WHERE p.id = s.render_run_id GROUP BY p.id
      ) p ON true
      WHERE s.run_id = ${id}
      ORDER BY s.ordinal, s.id`;
    return { run, scenes: rows.map(toScene) };
  }

  async setSelectionRun(
    id: string,
    actorId: string,
    selectionRunId: string,
    transcript?: { transcriptId: string; revision: number },
  ): Promise<void> {
    await this.sql.begin(async (tx) => {
      const rows = await tx<{ processing_snapshot: unknown }[]>`
        SELECT processing_snapshot FROM workspace_runs
        WHERE id = ${id} AND actor_id = ${actorId}
          AND (selection_run_id IS NULL OR selection_run_id = ${selectionRunId})
        FOR UPDATE`;
      const row = rows[0];
      if (!row) return;
      const processing = jsonObject(row.processing_snapshot);
      const processingSnapshot = transcript
        ? { ...processing, transcript }
        : processing;
      await tx`
        UPDATE workspace_runs
        SET selection_run_id = ${selectionRunId},
            processing_snapshot = ${tx.json(processingSnapshot)},
            status = CASE WHEN status = 'recognizing' THEN 'selecting' ELSE status END,
            updated_at = now()
        WHERE id = ${id} AND actor_id = ${actorId}`;
    });
  }

  async setDirectTranscript(
    id: string,
    actorId: string,
    transcript: { transcriptId: string; revision: number },
  ): Promise<boolean> {
    const rows = await this.sql`
      UPDATE workspace_runs
      SET processing_snapshot = jsonb_set(
            processing_snapshot, '{transcript}', ${this.sql.json(transcript)}, true
          ),
          status = 'ready', recognition_error_code = NULL,
          updated_at = now()
      WHERE id = ${id} AND actor_id = ${actorId}
        AND status = 'recognizing'
        AND (processing_snapshot->>'mode' = 'direct' OR processing_snapshot ? 'reusedFromRunId')
      RETURNING id`;
    return rows.length > 0;
  }

  async requireDirectRecognition(
    id: string,
    actorId: string,
  ): Promise<boolean> {
    const rows = await this.sql`
      UPDATE workspace_runs
      SET status = 'recognizing', recognition_run_id = NULL,
          recognition_generation = recognition_generation + 1,
          recognition_error_code = NULL, updated_at = now()
      WHERE id = ${id} AND actor_id = ${actorId}
        AND status IN ('ready', 'completed', 'failed')
        AND (processing_snapshot->>'mode' = 'direct' OR processing_snapshot ? 'reusedFromRunId')
        AND coalesce(processing_snapshot->'transcript', 'null'::jsonb) = 'null'::jsonb
      RETURNING id`;
    return rows.length > 0;
  }

  async selectionOwner(
    selectionRunId: string,
  ): Promise<{ id: string; actorId: string; autoRender: boolean } | undefined> {
    const rows = await this.sql<
      { id: string; actor_id: string; auto_render: boolean }[]
    >`
      SELECT id, actor_id, auto_render FROM workspace_runs
      WHERE selection_run_id = ${selectionRunId}
         OR selection_request_key = (
           SELECT request_key FROM pipeline_runs WHERE id = ${selectionRunId}
         )`;
    return rows[0]
      ? {
          id: rows[0].id,
          actorId: rows[0].actor_id,
          autoRender: rows[0].auto_render,
        }
      : undefined;
  }

  async pipelineStatus(
    pipelineRunId: string,
    actorId: string,
  ): Promise<{ status: string; errorCode: string | null } | undefined> {
    const rows = await this.sql<
      { status: string; error_code: string | null }[]
    >`
      SELECT CASE
        WHEN bool_or(ps.status = 'failed') THEN 'failed'
        WHEN bool_or(ps.status = 'cancelled') THEN 'cancelled'
        WHEN bool_or(ps.status = 'running') THEN 'running'
        WHEN bool_or(ps.status IN ('pending', 'queued')) THEN 'queued'
        WHEN bool_and(ps.status = 'succeeded') THEN 'succeeded'
        ELSE 'unknown' END AS status,
        (SELECT pa.failure_code
         FROM pipeline_steps ps2
         LEFT JOIN LATERAL (
           SELECT failure_code FROM pipeline_attempts
           WHERE step_id = ps2.id ORDER BY attempt_no DESC LIMIT 1
         ) pa ON true
         WHERE ps2.run_id = r.id ORDER BY ps2.created_at DESC LIMIT 1) AS error_code
      FROM pipeline_runs r JOIN works w ON w.id = r.work_id
      JOIN pipeline_steps ps ON ps.run_id = r.id
      WHERE r.id = ${pipelineRunId} AND w.owner_id = ${actorId}
      GROUP BY r.id`;
    return rows[0]
      ? { status: rows[0].status, errorCode: rows[0].error_code }
      : undefined;
  }

  async retryRecognition(runId: string, actorId: string): Promise<boolean> {
    const rows = await this.sql`
      UPDATE workspace_runs
      SET status = 'recognizing', recognition_run_id = NULL,
          recognition_generation = recognition_generation + 1,
          recognition_error_code = NULL, updated_at = now()
      WHERE id = ${runId} AND actor_id = ${actorId} AND (
        (status = 'failed' AND recognition_error_code IS NOT NULL)
        OR (status = 'stopped' AND (
          recognition_error_code = 'ASR_STOPPED'
          OR EXISTS (
            SELECT 1 FROM pipeline_steps
            WHERE run_id = recognition_run_id AND stage = 'transcribe'
              AND status = 'cancelled'
          )
        ))
      )
      RETURNING id`;
    return rows.length > 0;
  }

  async retrySelection(
    runId: string,
    actorId: string,
    requestKey: string,
  ): Promise<boolean> {
    const rows = await this.sql`
      UPDATE workspace_runs
      SET status = 'selecting', selection_run_id = NULL,
          selection_request_key = ${requestKey}, updated_at = now()
      WHERE id = ${runId} AND actor_id = ${actorId} AND status = 'failed'
      RETURNING id`;
    return rows.length > 0;
  }

  async addSelectionScenes(
    runId: string,
    actorId: string,
    selectionRunId: string,
    scenes: readonly WorkspaceSceneInput[],
  ): Promise<boolean> {
    return this.sql.begin(async (tx) => {
      const rows = await tx<
        { id: string; auto_render: boolean; status: WorkspaceRunStatus }[]
      >`
        SELECT id, auto_render, status FROM workspace_runs
        WHERE id = ${runId} AND actor_id = ${actorId}
          AND (selection_run_id = ${selectionRunId}
            OR selection_request_key = (
              SELECT request_key FROM pipeline_runs WHERE id = ${selectionRunId}
            ))
        FOR UPDATE`;
      const run = rows[0];
      if (!run) return false;
      await tx`
        UPDATE workspace_runs
        SET selection_run_id = ${selectionRunId}, updated_at = now()
        WHERE id = ${runId}`;
      const existing = await tx<{ count: number }[]>`
        SELECT count(*)::int AS count FROM workspace_run_scenes WHERE run_id = ${runId}`;
      if ((existing[0]?.count ?? 0) === 0)
        await this.insertScenes(tx, runId, scenes);
      await tx`
        UPDATE workspace_runs
        SET status = CASE WHEN status = 'stopped' THEN 'stopped'
          WHEN auto_render THEN 'rendering' ELSE 'ready' END,
            updated_at = now()
        WHERE id = ${runId}`;
      return run.auto_render && run.status !== 'stopped';
    });
  }

  async updateScene(
    runId: string,
    actorId: string,
    sceneId: string,
    patch: {
      selected?: boolean;
      startMs?: number;
      endMs?: number;
      title?: string | null;
      overrides?: Record<string, unknown>;
    },
    sql: Sql | TransactionSql = this.sql,
  ): Promise<boolean> {
    const renderChanged =
      patch.startMs !== undefined ||
      patch.endMs !== undefined ||
      patch.overrides !== undefined;
    const rows = await sql`
      UPDATE workspace_run_scenes s
      SET selected = COALESCE(${patch.selected ?? null}, s.selected),
          start_ms = COALESCE(${patch.startMs ?? null}, s.start_ms),
          end_ms = COALESCE(${patch.endMs ?? null}, s.end_ms),
          title = CASE WHEN ${patch.title !== undefined} THEN ${patch.title ?? null} ELSE s.title END,
          overrides = CASE WHEN ${patch.overrides !== undefined}
            THEN ${sql.json(patch.overrides ?? {})} ELSE s.overrides END,
          status = CASE WHEN s.status = 'failed' OR EXISTS (
            SELECT 1 FROM pipeline_steps ps WHERE ps.run_id = s.render_run_id
              AND ps.status IN ('failed', 'cancelled')
          ) OR (${renderChanged} AND s.status = 'completed')
            THEN 'selected' ELSE s.status END,
          render_run_id = CASE WHEN s.status = 'failed' OR EXISTS (
            SELECT 1 FROM pipeline_steps ps WHERE ps.run_id = s.render_run_id
              AND ps.status IN ('failed', 'cancelled')
          ) OR (${renderChanged} AND s.status = 'completed')
            THEN NULL ELSE s.render_run_id END,
          render_generation = CASE WHEN (${renderChanged} AND s.status = 'completed') OR EXISTS (
            SELECT 1 FROM pipeline_steps ps WHERE ps.run_id = s.render_run_id
              AND ps.status IN ('failed', 'cancelled')
          ) THEN s.render_generation + 1 ELSE s.render_generation END,
          error_code = CASE WHEN s.status = 'failed' OR EXISTS (
            SELECT 1 FROM pipeline_steps ps WHERE ps.run_id = s.render_run_id
              AND ps.status IN ('failed', 'cancelled')
          ) OR (${renderChanged} AND s.status = 'completed')
            THEN NULL ELSE s.error_code END,
          updated_at = now()
      FROM workspace_runs r
      WHERE s.id = ${sceneId} AND s.run_id = ${runId}
        AND r.id = s.run_id AND r.actor_id = ${actorId}
        AND (s.status NOT IN ('queued', 'rendering') OR EXISTS (
          SELECT 1 FROM pipeline_steps ps WHERE ps.run_id = s.render_run_id
            AND ps.status IN ('failed', 'cancelled')
        ))
      RETURNING s.id`;
    return rows.length > 0;
  }

  async updateScenes(
    runId: string,
    actorId: string,
    scenes: readonly {
      id: string;
      patch: Parameters<SqlWorkspaceRunRepository['updateScene']>[3];
    }[],
  ): Promise<boolean> {
    if (!scenes.length) return true;
    const unavailable = new Error('SCENE_NOT_EDITABLE');
    try {
      return await this.sql.begin(async (tx) => {
        for (const { id, patch } of [...scenes].sort((a, b) =>
          a.id.localeCompare(b.id),
        )) {
          if (!(await this.updateScene(runId, actorId, id, patch, tx)))
            throw unavailable;
        }
        return true;
      });
    } catch (error) {
      if (error === unavailable) return false;
      throw error;
    }
  }

  async updateSettings(
    runId: string,
    actorId: string,
    settings: Record<string, unknown>,
    rerenderScenes: boolean,
  ): Promise<boolean> {
    const workspace = settings.workspace;
    if (!workspace || typeof workspace !== 'object' || Array.isArray(workspace))
      throw new Error('INVALID_WORKSPACE_RUN_SETTINGS');
    return this.sql.begin(async (tx) => {
      const rows = await tx`
        UPDATE workspace_runs SET settings = ${tx.json(settings)},
          auto_render = ${Boolean((workspace as Record<string, unknown>).autoRender)},
          status = CASE WHEN status = 'completed' THEN 'ready' ELSE status END,
          updated_at = now()
        WHERE id = ${runId} AND actor_id = ${actorId}
          AND status IN ('ready', 'failed', 'stopped', 'completed')
        RETURNING id`;
      if (rows.length === 0) return false;
      if (rerenderScenes)
        await tx`
          UPDATE workspace_run_scenes
          SET status = 'selected', render_run_id = NULL,
              render_generation = render_generation + 1,
              error_code = NULL, updated_at = now()
          WHERE run_id = ${runId} AND selected AND status = 'completed'`;
      return true;
    });
  }

  async scene(
    runId: string,
    actorId: string,
    sceneId: string,
  ): Promise<WorkspaceRunSceneRow | undefined> {
    const rows = await this.sql<SceneDbRow[]>`
      SELECT s.id, s.run_id, s.ordinal, s.source_highlight_id,
             s.source_highlight_revision, s.start_ms, s.end_ms, s.title,
             s.selected, s.overrides, s.status, s.render_run_id,
             s.render_generation, s.artifact_id, s.error_code,
             s.clip_version_id AS version_id,
             s.created_at, s.updated_at, p.pipeline_status
      FROM workspace_run_scenes s
      JOIN workspace_runs r ON r.id = s.run_id AND r.actor_id = ${actorId}
      LEFT JOIN LATERAL (
        SELECT CASE
          WHEN bool_or(ps.status = 'failed') THEN 'failed'
          WHEN bool_or(ps.status = 'cancelled') THEN 'cancelled'
          WHEN bool_or(ps.status = 'running') THEN 'running'
          WHEN bool_or(ps.status IN ('pending', 'queued')) THEN 'queued'
          WHEN bool_and(ps.status = 'succeeded') THEN 'succeeded'
          ELSE NULL END AS pipeline_status
        FROM pipeline_runs p JOIN pipeline_steps ps ON ps.run_id = p.id
        WHERE p.id = s.render_run_id
      ) p ON true
      WHERE s.id = ${sceneId} AND s.run_id = ${runId}`;
    return rows[0] ? toScene(rows[0]) : undefined;
  }

  async beginRender(
    runId: string,
    actorId: string,
    sceneId: string,
    retry: boolean,
  ): Promise<WorkspaceRunSceneRow | undefined> {
    const rows = await this.sql<SceneDbRow[]>`
      UPDATE workspace_run_scenes s
      SET status = 'queued', error_code = NULL,
          render_run_id = CASE WHEN ${retry} THEN NULL ELSE s.render_run_id END,
          render_generation = CASE
            WHEN ${retry} OR EXISTS (
              SELECT 1 FROM pipeline_steps ps WHERE ps.run_id = s.render_run_id
                AND ps.status IN ('failed', 'cancelled')
            ) THEN s.render_generation + 1
            WHEN s.render_generation = 0 THEN 1 ELSE s.render_generation END,
          updated_at = now()
      FROM workspace_runs r
      WHERE s.id = ${sceneId} AND s.run_id = ${runId} AND r.id = s.run_id
        AND r.actor_id = ${actorId} AND r.status <> 'stopped'
        AND s.selected = true
        AND (s.status IN ('selected', 'failed') OR EXISTS (
          SELECT 1 FROM pipeline_steps ps WHERE ps.run_id = s.render_run_id
            AND ps.status IN ('failed', 'cancelled')
        ) OR
          (s.status = 'queued' AND s.render_run_id IS NULL))
        AND (${retry} = false OR s.status = 'failed' OR EXISTS (
          SELECT 1 FROM pipeline_steps ps WHERE ps.run_id = s.render_run_id
            AND ps.status IN ('failed', 'cancelled')
        ))
      RETURNING s.id, s.run_id, s.ordinal, s.source_highlight_id,
        s.source_highlight_revision, s.start_ms, s.end_ms, s.title,
        s.selected, s.overrides, s.status, s.render_run_id,
        s.render_generation, s.artifact_id, s.error_code,
        s.created_at, s.updated_at`;
    return rows[0] ? toScene(rows[0]) : undefined;
  }

  async attachRenderRun(
    runId: string,
    sceneId: string,
    renderRunId: string,
  ): Promise<void> {
    await this.sql`
      UPDATE workspace_run_scenes SET render_run_id = ${renderRunId}, updated_at = now()
      WHERE id = ${sceneId} AND run_id = ${runId}
        AND (render_run_id IS NULL OR render_run_id = ${renderRunId})`;
    await this.refreshStatus(runId);
  }

  async acceptedRenderInTransaction(
    tx: TransactionSql,
    runId: string,
    sceneId: string,
    artifactId: string,
    versionId: string | null,
  ): Promise<void> {
    await tx`
      UPDATE workspace_run_scenes
      SET status = 'completed', artifact_id = ${artifactId},
          clip_version_id = ${versionId}, error_code = NULL,
          updated_at = now()
      WHERE id = ${sceneId} AND run_id = ${runId}`;
    await tx`
      UPDATE workspace_runs r
      SET status = CASE WHEN r.status = 'stopped' THEN 'stopped'
        WHEN EXISTS (SELECT 1 FROM workspace_run_scenes s
          WHERE s.run_id = r.id AND s.selected AND s.status <> 'completed')
          THEN 'rendering' ELSE 'completed' END,
          updated_at = now()
      WHERE r.id = ${runId}`;
  }

  async directRenderAccepted(
    runId: string,
    sceneId: string,
    artifactId: string,
    versionId: string,
  ): Promise<void> {
    await this.sql.begin(async (tx) => {
      await tx`
        UPDATE workspace_run_scenes
        SET status = 'completed', artifact_id = ${artifactId},
            clip_version_id = ${versionId}, error_code = NULL, updated_at = now()
        WHERE run_id = ${runId} AND id = ${sceneId}`;
      await tx`
        UPDATE workspace_runs r
        SET status = CASE WHEN r.status = 'stopped' THEN 'stopped'
          WHEN EXISTS (SELECT 1 FROM workspace_run_scenes s
            WHERE s.run_id = r.id AND s.selected AND s.status IN ('queued', 'rendering'))
            THEN 'rendering'
          WHEN EXISTS (SELECT 1 FROM workspace_run_scenes s
            WHERE s.run_id = r.id AND s.selected AND (s.status = 'failed' OR EXISTS (
              SELECT 1 FROM pipeline_steps ps WHERE ps.run_id = s.render_run_id
                AND ps.status IN ('failed', 'cancelled')
            ))) THEN 'failed'
          WHEN EXISTS (SELECT 1 FROM workspace_run_scenes s
            WHERE s.run_id = r.id AND s.selected AND s.status <> 'completed')
            THEN 'ready' ELSE 'completed' END,
            updated_at = now()
        WHERE r.id = ${runId}`;
    });
  }

  async sourceLinkHasDifferentClip(linkId: string, clipId: string) {
    const [existing] = await this.sql<{ id: string }[]>`
      SELECT id FROM clip_versions
      WHERE link_id = ${linkId} AND clip_id <> ${clipId}`;
    return Boolean(existing);
  }

  async cancelUnattachedRender(
    scene: WorkspaceRunSceneRow,
    actorId: string,
  ): Promise<boolean> {
    const rows = await this.sql`
      UPDATE workspace_run_scenes s
      SET status = 'failed', error_code = 'RENDER_CANCELLED', updated_at = now()
      FROM workspace_runs r
      WHERE s.run_id = r.id AND r.actor_id = ${actorId}
        AND s.run_id = ${scene.runId} AND s.id = ${scene.id}
        AND s.status = 'queued' AND s.render_run_id IS NULL
        AND s.render_generation = ${scene.renderGeneration}
      RETURNING s.id`;
    return rows.length > 0;
  }

  async failScene(
    runId: string,
    sceneId: string,
    errorCode: string,
  ): Promise<void> {
    await this.sql`
      UPDATE workspace_run_scenes
      SET status = 'failed', error_code = ${errorCode}, updated_at = now()
      WHERE run_id = ${runId} AND id = ${sceneId} AND status NOT IN ('completed', 'failed')`;
    await this.refreshStatus(runId);
  }

  async refreshStatus(runId: string): Promise<void> {
    await this.sql`
      UPDATE workspace_runs r
      SET status = CASE
        WHEN r.status = 'stopped' THEN 'stopped'
        WHEN r.status = 'recognizing' THEN 'recognizing'
        WHEN r.status = 'failed' AND NOT EXISTS (
          SELECT 1 FROM workspace_run_scenes s WHERE s.run_id = r.id
        ) THEN 'failed'
        WHEN r.status = 'selecting' AND EXISTS (
          SELECT 1 FROM pipeline_runs pr
          JOIN pipeline_steps ps ON ps.run_id = pr.id
          WHERE (pr.id = r.selection_run_id OR
            (pr.work_id = r.source_work_id AND pr.request_key = r.selection_request_key))
            AND ps.status IN ('failed', 'cancelled')
        ) THEN 'failed'
        WHEN r.status = 'selecting' THEN 'selecting'
        WHEN EXISTS (SELECT 1 FROM workspace_run_scenes s
          WHERE s.run_id = r.id AND s.selected
            AND ((s.render_run_id IS NULL AND s.status IN ('queued', 'rendering')) OR EXISTS (
              SELECT 1 FROM pipeline_steps ps WHERE ps.run_id = s.render_run_id
                AND ps.status IN ('pending', 'queued', 'running')
            ))) THEN 'rendering'
        WHEN EXISTS (SELECT 1 FROM workspace_run_scenes s
          WHERE s.run_id = r.id AND s.selected AND (s.status = 'failed' OR EXISTS (
            SELECT 1 FROM pipeline_steps ps WHERE ps.run_id = s.render_run_id
              AND ps.status IN ('failed', 'cancelled')
          ))) THEN 'failed'
        WHEN EXISTS (SELECT 1 FROM workspace_run_scenes s
          WHERE s.run_id = r.id AND s.selected)
          AND NOT EXISTS (SELECT 1 FROM workspace_run_scenes s
            WHERE s.run_id = r.id AND s.selected AND s.status <> 'completed'
              AND NOT EXISTS (
                SELECT 1 FROM pipeline_steps ps WHERE ps.run_id = s.render_run_id
                  AND ps.status = 'succeeded'
              ))
          THEN 'completed'
        ELSE 'ready' END,
        updated_at = now()
      WHERE id = ${runId}`;
  }

  async stop(runId: string, actorId: string): Promise<boolean> {
    return this.sql.begin(async (tx) => {
      const [run] = await tx<{ recognition_run_id: string | null }[]>`
        UPDATE workspace_runs
        SET status = 'stopped', updated_at = now(),
            recognition_error_code = CASE WHEN status = 'recognizing'
              THEN 'ASR_STOPPED' ELSE recognition_error_code END
        WHERE id = ${runId} AND actor_id = ${actorId}
          AND status NOT IN ('completed', 'stopped')
        RETURNING recognition_run_id`;
      if (!run) return false;
      if (run.recognition_run_id) {
        const [step] = await tx<{ id: string }[]>`
          SELECT id FROM pipeline_steps
          WHERE run_id = ${run.recognition_run_id} AND stage = 'transcribe'
            AND status IN ('pending', 'queued', 'running', 'waiting_manual', 'waiting_review')
          FOR UPDATE`;
        if (step)
          await new PipelineStepStateService(this.sql).transitionInTransaction(
            tx,
            step.id,
            { type: 'cancel' },
          );
      }
      return true;
    });
  }

  private async insertScenes(
    sql: TransactionSql,
    runId: string,
    scenes: readonly WorkspaceSceneInput[],
  ): Promise<void> {
    for (const [index, scene] of scenes.entries()) {
      await sql`
        INSERT INTO workspace_run_scenes
          (id, run_id, ordinal, source_highlight_id,
           source_highlight_revision, start_ms, end_ms, title, selected, status)
        VALUES
          (${`workspace-scene-${randomUUID()}`}, ${runId}, ${index + 1},
           ${scene.sourceHighlightId ?? null},
           ${scene.sourceHighlightRevision ?? null}, ${scene.startMs},
           ${scene.endMs}, ${scene.title ?? null}, ${scene.selected ?? true},
           'selected')
        ON CONFLICT (run_id, source_highlight_id) DO NOTHING`;
    }
  }
}
