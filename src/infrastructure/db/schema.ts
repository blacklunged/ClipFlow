import { sql } from 'drizzle-orm';
import {
  bigint,
  char,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const works = pgTable(
  'works',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    title: text('title').notNull(),
    currentRevision: integer('current_revision').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('works_owner_updated_idx').on(
      table.ownerId,
      table.updatedAt.desc(),
      table.id,
    ),
    check('works_title_nonempty', sql`length(${table.title}) > 0`),
    check('works_revision_positive', sql`${table.currentRevision} > 0`),
  ],
);

export const workRevisions = pgTable(
  'work_revisions',
  {
    workId: text('work_id')
      .notNull()
      .references(() => works.id, { onDelete: 'restrict' }),
    revision: integer('revision').notNull(),
    title: text('title').notNull(),
    actorId: text('actor_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workId, table.revision] }),
    check('work_revisions_revision_positive', sql`${table.revision} > 0`),
    check('work_revisions_title_nonempty', sql`length(${table.title}) > 0`),
  ],
);

export const artifacts = pgTable(
  'artifacts',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    schemaVersion: integer('schema_version').notNull(),
    storageKey: text('storage_key').notNull(),
    sha256: char('sha256', { length: 64 }).notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    mediaType: text('media_type').notNull(),
    validationStatus: text('validation_status').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique('artifacts_storage_key_unique').on(table.storageKey),
    index('artifacts_checksum_size_idx').on(table.sha256, table.sizeBytes),
    check('artifacts_schema_version_positive', sql`${table.schemaVersion} > 0`),
    check('artifacts_sha256_valid', sql`${table.sha256} ~ '^[a-f0-9]{64}$'`),
    check('artifacts_size_nonnegative', sql`${table.sizeBytes} >= 0`),
    check(
      'artifacts_validation_status',
      sql`${table.validationStatus} IN ('candidate', 'accepted', 'rejected')`,
    ),
  ],
);

export const workArtifacts = pgTable(
  'work_artifacts',
  {
    id: text('id').primaryKey(),
    workId: text('work_id')
      .notNull()
      .references(() => works.id, { onDelete: 'restrict' }),
    artifactId: text('artifact_id')
      .notNull()
      .references(() => artifacts.id, { onDelete: 'restrict' }),
    role: text('role').notNull(),
    origin: text('origin').notNull(),
    originRef: text('origin_ref'),
    filename: text('filename').notNull(),
    actorId: text('actor_id').notNull(),
    metadata: jsonb('metadata').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('work_artifacts_origin_ref_unique')
      .on(table.workId, table.origin, table.originRef)
      .where(sql`${table.originRef} is not null`),
    index('work_artifacts_work_created_idx').on(
      table.workId,
      table.createdAt,
      table.id,
    ),
    check(
      'work_artifacts_role_valid',
      sql`${table.role} IN ('video', 'audio', 'image', 'clip')`,
    ),
    check(
      'work_artifacts_origin_valid',
      sql`${table.origin} IN ('upload', 's3', 'clipyyy', 'render')`,
    ),
    check(
      'work_artifacts_filename_nonempty',
      sql`length(${table.filename}) > 0`,
    ),
  ],
);

export const highlightRevisions = pgTable(
  'highlight_revisions',
  {
    highlightId: text('highlight_id').notNull(),
    revision: integer('revision').notNull(),
    workId: text('work_id')
      .notNull()
      .references(() => works.id, { onDelete: 'restrict' }),
    sourceArtifactId: text('source_artifact_id').references(
      () => artifacts.id,
      { onDelete: 'restrict' },
    ),
    sourceDurationMs: integer('source_duration_ms').notNull(),
    startMs: integer('start_ms').notNull(),
    punchlineMs: integer('punchline_ms'),
    endMs: integer('end_ms').notNull(),
    leadMs: integer('lead_ms').notNull().default(0),
    origin: text('origin').notNull(),
    actorId: text('actor_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.highlightId, table.revision] }),
    index('highlight_revisions_work_latest_idx').on(
      table.workId,
      table.highlightId,
      table.revision.desc(),
    ),
    index('highlight_revisions_source_idx')
      .on(table.sourceArtifactId)
      .where(sql`${table.sourceArtifactId} is not null`),
    check(
      'highlight_revisions_id_nonempty',
      sql`length(${table.highlightId}) > 0`,
    ),
    check('highlight_revisions_revision_positive', sql`${table.revision} > 0`),
    check(
      'highlight_revisions_source_duration_positive',
      sql`${table.sourceDurationMs} > 0`,
    ),
    check('highlight_revisions_start_nonnegative', sql`${table.startMs} >= 0`),
    check('highlight_revisions_lead_nonnegative', sql`${table.leadMs} >= 0`),
    check(
      'highlight_revisions_range',
      sql`${table.startMs} < ${table.endMs} AND ${table.endMs} <= ${table.sourceDurationMs}`,
    ),
    check(
      'highlight_revisions_punchline_range',
      sql`${table.punchlineMs} is null OR (${table.punchlineMs} > ${table.startMs} AND ${table.punchlineMs} < ${table.endMs})`,
    ),
    check(
      'highlight_revisions_origin_valid',
      sql`${table.origin} in ('manual', 'import')`,
    ),
    check(
      'highlight_revisions_actor_nonempty',
      sql`length(${table.actorId}) > 0`,
    ),
  ],
);

export const uploadSessions = pgTable(
  'upload_sessions',
  {
    id: text('id').primaryKey(),
    workId: text('work_id')
      .notNull()
      .references(() => works.id, { onDelete: 'restrict' }),
    actorId: text('actor_id').notNull(),
    filename: text('filename').notNull(),
    role: text('role').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    chunkSizeBytes: integer('chunk_size_bytes').notNull(),
    status: text('status').notNull(),
    artifactId: text('artifact_id').references(() => artifacts.id, {
      onDelete: 'restrict',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('upload_sessions_work_idx').on(
      table.workId,
      table.actorId,
      table.createdAt,
      table.id,
    ),
    check(
      'upload_sessions_role_valid',
      sql`${table.role} IN ('video', 'audio', 'image')`,
    ),
    check('upload_sessions_size_positive', sql`${table.sizeBytes} > 0`),
    check(
      'upload_sessions_chunk_size_positive',
      sql`${table.chunkSizeBytes} > 0`,
    ),
    check(
      'upload_sessions_status_valid',
      sql`${table.status} IN ('uploading', 'completed')`,
    ),
    check(
      'upload_sessions_artifact_state',
      sql`(${table.status} = 'uploading' AND ${table.artifactId} IS NULL) OR (${table.status} = 'completed' AND ${table.artifactId} IS NOT NULL)`,
    ),
    check(
      'upload_sessions_filename_nonempty',
      sql`length(${table.filename}) > 0`,
    ),
  ],
);

export const uploadChunks = pgTable(
  'upload_chunks',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => uploadSessions.id, { onDelete: 'cascade' }),
    chunkIndex: integer('chunk_index').notNull(),
    offsetBytes: bigint('offset_bytes', { mode: 'number' }).notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: char('sha256', { length: 64 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.chunkIndex] }),
    check('upload_chunks_index_nonnegative', sql`${table.chunkIndex} >= 0`),
    check('upload_chunks_offset_nonnegative', sql`${table.offsetBytes} >= 0`),
    check('upload_chunks_size_positive', sql`${table.sizeBytes} > 0`),
    check(
      'upload_chunks_sha256_valid',
      sql`${table.sha256} ~ '^[a-f0-9]{64}$'`,
    ),
  ],
);

export const pipelineRuns = pgTable(
  'pipeline_runs',
  {
    id: text('id').primaryKey(),
    workId: text('work_id')
      .notNull()
      .references(() => works.id, { onDelete: 'restrict' }),
    operation: text('operation').notNull(),
    requestKey: text('request_key'),
    requestFingerprint: text('request_fingerprint').notNull(),
    requestPayload: jsonb('request_payload').notNull().default({}),
    initiatorId: text('initiator_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('pipeline_runs_request_unique')
      .on(table.workId, table.operation, table.initiatorId, table.requestKey)
      .where(sql`${table.requestKey} is not null`),
    index('pipeline_runs_work_created_idx').on(
      table.workId,
      table.createdAt,
      table.id,
    ),
    check(
      'pipeline_runs_operation_nonempty',
      sql`length(${table.operation}) > 0`,
    ),
    check(
      'pipeline_runs_fingerprint_nonempty',
      sql`length(${table.requestFingerprint}) > 0`,
    ),
    check(
      'pipeline_runs_request_payload_object',
      sql`jsonb_typeof(${table.requestPayload}) = 'object'`,
    ),
    check(
      'pipeline_runs_initiator_nonempty',
      sql`length(${table.initiatorId}) > 0`,
    ),
    check(
      'pipeline_runs_request_key_nonempty',
      sql`${table.requestKey} is null or length(${table.requestKey}) > 0`,
    ),
  ],
);

export const pipelineSteps = pgTable(
  'pipeline_steps',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => pipelineRuns.id, { onDelete: 'cascade' }),
    stage: text('stage').notNull(),
    inputRefs: jsonb('input_refs').notNull().default([]),
    mode: text('mode').notNull(),
    status: text('status').notNull(),
    activeAttemptId: text('active_attempt_id'),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    acceptedResultRef: jsonb('accepted_result_ref'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('pipeline_steps_dispatch_idx').on(
      table.status,
      table.nextAttemptAt,
      table.createdAt,
      table.id,
    ),
    index('pipeline_steps_run_created_idx').on(
      table.runId,
      table.createdAt,
      table.id,
    ),
    check('pipeline_steps_stage_nonempty', sql`length(${table.stage}) > 0`),
    check(
      'pipeline_steps_input_refs_array',
      sql`jsonb_typeof(${table.inputRefs}) = 'array'`,
    ),
    check(
      'pipeline_steps_mode_valid',
      sql`${table.mode} IN ('automatic', 'manual')`,
    ),
    check(
      'pipeline_steps_status_valid',
      sql`${table.status} IN ('pending', 'queued', 'running', 'waiting_manual', 'waiting_review', 'succeeded', 'failed', 'skipped', 'cancelled')`,
    ),
    check(
      'pipeline_steps_accepted_result_object',
      sql`${table.acceptedResultRef} is null or jsonb_typeof(${table.acceptedResultRef}) = 'object'`,
    ),
    check(
      'pipeline_steps_success_result',
      sql`(${table.status} = 'succeeded') = (${table.acceptedResultRef} is not null)`,
    ),
    check(
      'pipeline_steps_running_attempt',
      sql`(${table.status} = 'running') = (${table.activeAttemptId} is not null)`,
    ),
  ],
);

export const pipelineAttempts = pgTable(
  'pipeline_attempts',
  {
    id: text('id').primaryKey(),
    stepId: text('step_id')
      .notNull()
      .references(() => pipelineSteps.id, { onDelete: 'cascade' }),
    attemptNo: integer('attempt_no').notNull(),
    status: text('status').notNull(),
    workerId: text('worker_id'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
    progress: jsonb('progress').notNull().default({}),
    failureCode: text('failure_code'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique('pipeline_attempts_step_attempt_unique').on(
      table.stepId,
      table.attemptNo,
    ),
    uniqueIndex('pipeline_attempts_one_running_idx')
      .on(table.stepId)
      .where(sql`${table.status} = 'running'`),
    index('pipeline_attempts_expired_idx').on(
      table.status,
      table.leaseUntil,
      table.id,
    ),
    check('pipeline_attempts_number_positive', sql`${table.attemptNo} > 0`),
    check(
      'pipeline_attempts_status_valid',
      sql`${table.status} IN ('running', 'succeeded', 'failed', 'cancelled', 'expired')`,
    ),
    check(
      'pipeline_attempts_worker_nonempty',
      sql`${table.workerId} is null or length(${table.workerId}) > 0`,
    ),
    check(
      'pipeline_attempts_progress_object',
      sql`jsonb_typeof(${table.progress}) = 'object'`,
    ),
    check(
      'pipeline_attempts_failure_nonempty',
      sql`${table.failureCode} is null or length(${table.failureCode}) > 0`,
    ),
    check(
      'pipeline_attempts_running_lease',
      sql`${table.status} <> 'running' or (${table.workerId} is not null and ${table.leaseUntil} is not null)`,
    ),
  ],
);
