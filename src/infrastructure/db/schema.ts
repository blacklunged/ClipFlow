import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  char,
  check,
  customType,
  foreignKey,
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

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
});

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
    storageBackend: text('storage_backend').notNull().default('local'),
    storageVersion: text('storage_version'),
    storageEtag: text('storage_etag'),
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
    check(
      'artifacts_storage_backend',
      sql`${table.storageBackend} IN ('local', 's3')`,
    ),
    index('artifacts_storage_backend_idx').on(table.storageBackend),
  ],
);

export const artifactStorageMigrations = pgTable(
  'artifact_storage_migrations',
  {
    artifactId: text('artifact_id')
      .primaryKey()
      .references(() => artifacts.id, { onDelete: 'restrict' }),
    fromBackend: text('from_backend').notNull(),
    fromKey: text('from_key').notNull(),
    fromVersion: text('from_version'),
    fromEtag: text('from_etag'),
    toBackend: text('to_backend').notNull(),
    toKey: text('to_key').notNull(),
    toVersion: text('to_version'),
    toEtag: text('to_etag'),
    migratedAt: timestamp('migrated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    revertedAt: timestamp('reverted_at', { withTimezone: true }),
  },
  (table) => [
    check(
      'artifact_storage_migrations_from_backend',
      sql`${table.fromBackend} IN ('local', 's3')`,
    ),
    check(
      'artifact_storage_migrations_to_backend',
      sql`${table.toBackend} IN ('local', 's3')`,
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
      sql`${table.origin} IN ('upload', 's3', 'clipyyy', 'render', 'remoteFile', 'extractedAudio')`,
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

export const budgets = pgTable(
  'budgets',
  {
    id: text('id').primaryKey(),
    scope: text('scope').notNull(),
    periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
    periodEnd: timestamp('period_end', { withTimezone: true }).notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    limitMicros: bigint('limit_micros', { mode: 'bigint' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique('budgets_scope_period_currency_unique').on(
      table.scope,
      table.periodStart,
      table.periodEnd,
      table.currency,
    ),
    check('budgets_id_length', sql`length(${table.id}) between 1 and 128`),
    check(
      'budgets_scope_valid',
      sql`length(${table.scope}) between 1 and 128 and length(btrim(${table.scope})) > 0 and ${table.scope} !~ '[[:cntrl:]]'`,
    ),
    check(
      'budgets_period_valid',
      sql`${table.periodStart} < ${table.periodEnd}`,
    ),
    check('budgets_currency_valid', sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check(
      'budgets_limit_micros_range',
      sql`${table.limitMicros} between 0 and 9223372036854775807`,
    ),
  ],
);

export const costEntries = pgTable(
  'cost_entries',
  {
    id: text('id').primaryKey(),
    operationId: text('operation_id').notNull(),
    kind: text('kind').notNull(),
    status: text('status').notNull(),
    actorId: text('actor_id').notNull(),
    workId: text('work_id').references(() => works.id, {
      onDelete: 'restrict',
    }),
    pipelineAttemptId: text('pipeline_attempt_id').references(
      () => pipelineAttempts.id,
      { onDelete: 'restrict' },
    ),
    budgetId: text('budget_id').references(() => budgets.id, {
      onDelete: 'restrict',
    }),
    currency: char('currency', { length: 3 }).notNull(),
    amountMicros: bigint('amount_micros', { mode: 'bigint' }).notNull(),
    requestFingerprint: char('request_fingerprint', { length: 64 }).notNull(),
    evidence: jsonb('evidence').notNull().default({}),
    metadata: jsonb('metadata').notNull().default({}),
    reserveId: text('reserve_id').references(
      (): AnyPgColumn => costEntries.id,
      {
        onDelete: 'restrict',
      },
    ),
    releaseActorId: text('release_actor_id'),
    releaseReason: text('release_reason'),
    releaseFingerprint: char('release_fingerprint', { length: 64 }),
    releaseEvidence: jsonb('release_evidence'),
    releaseMetadata: jsonb('release_metadata'),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique('cost_entries_operation_kind_unique').on(
      table.operationId,
      table.kind,
    ),
    uniqueIndex('cost_entries_one_settlement_per_reserve_idx')
      .on(table.reserveId)
      .where(sql`${table.reserveId} is not null`),
    index('cost_entries_work_created_idx')
      .on(table.workId, table.createdAt, table.id)
      .where(sql`${table.workId} is not null`),
    index('cost_entries_attempt_created_idx')
      .on(table.pipelineAttemptId, table.createdAt, table.id)
      .where(sql`${table.pipelineAttemptId} is not null`),
    index('cost_entries_currency_usage_idx').on(
      table.currency,
      table.kind,
      table.status,
    ),
    index('cost_entries_budget_usage_idx')
      .on(table.budgetId, table.kind, table.status)
      .where(sql`${table.budgetId} is not null`),
    check('cost_entries_id_length', sql`length(${table.id}) between 1 and 128`),
    check(
      'cost_entries_operation_id_valid',
      sql`length(${table.operationId}) between 1 and 128 and ${table.operationId} !~ '[[:cntrl:]]'`,
    ),
    check(
      'cost_entries_kind_valid',
      sql`${table.kind} in ('estimate', 'reserve', 'actual')`,
    ),
    check(
      'cost_entries_actor_id_valid',
      sql`length(${table.actorId}) between 1 and 128 and ${table.actorId} !~ '[[:cntrl:]]'`,
    ),
    check('cost_entries_currency_valid', sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check(
      'cost_entries_amount_micros_range',
      sql`${table.amountMicros} between 0 and 9223372036854775807`,
    ),
    check(
      'cost_entries_request_fingerprint_valid',
      sql`${table.requestFingerprint} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      'cost_entries_evidence_object',
      sql`jsonb_typeof(${table.evidence}) = 'object'`,
    ),
    check(
      'cost_entries_metadata_object',
      sql`jsonb_typeof(${table.metadata}) = 'object'`,
    ),
    check(
      'cost_entries_kind_status_valid',
      sql`(${table.kind} in ('estimate', 'actual') and ${table.status} = 'recorded') or (${table.kind} = 'reserve' and ${table.status} in ('active', 'settled', 'released'))`,
    ),
    check(
      'cost_entries_budget_kind_valid',
      sql`${table.budgetId} is null or ${table.kind} in ('reserve', 'actual')`,
    ),
    check(
      'cost_entries_reserve_link_valid',
      sql`${table.reserveId} is null or (${table.kind} = 'actual' and ${table.reserveId} <> ${table.id})`,
    ),
    check(
      'cost_entries_release_actor_valid',
      sql`${table.releaseActorId} is null or (length(${table.releaseActorId}) between 1 and 128 and ${table.releaseActorId} !~ '[[:cntrl:]]')`,
    ),
    check(
      'cost_entries_release_reason_valid',
      sql`${table.releaseReason} is null or (length(${table.releaseReason}) between 1 and 512 and length(btrim(${table.releaseReason})) > 0)`,
    ),
    check(
      'cost_entries_release_fingerprint_valid',
      sql`${table.releaseFingerprint} is null or ${table.releaseFingerprint} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      'cost_entries_release_evidence_object',
      sql`${table.releaseEvidence} is null or jsonb_typeof(${table.releaseEvidence}) = 'object'`,
    ),
    check(
      'cost_entries_release_metadata_object',
      sql`${table.releaseMetadata} is null or jsonb_typeof(${table.releaseMetadata}) = 'object'`,
    ),
    check(
      'cost_entries_release_fields_valid',
      sql`(${table.status} = 'released' and ${table.releaseActorId} is not null and ${table.releaseReason} is not null and ${table.releaseFingerprint} is not null and ${table.releaseEvidence} is not null and ${table.releaseMetadata} is not null) or (${table.status} <> 'released' and ${table.releaseActorId} is null and ${table.releaseReason} is null and ${table.releaseFingerprint} is null and ${table.releaseEvidence} is null and ${table.releaseMetadata} is null)`,
    ),
    check(
      'cost_entries_closed_at_valid',
      sql`(${table.kind} = 'reserve' and ${table.status} in ('settled', 'released') and ${table.closedAt} is not null) or ((${table.kind} <> 'reserve' or ${table.status} = 'active') and ${table.closedAt} is null)`,
    ),
  ],
);

export const recognitionOperations = pgTable(
  'recognition_operations',
  {
    id: text('id').primaryKey(),
    actorId: text('actor_id').notNull(),
    workId: text('work_id').references(() => works.id, {
      onDelete: 'restrict',
    }),
    pipelineStepId: text('pipeline_step_id').references(
      () => pipelineSteps.id,
      { onDelete: 'restrict' },
    ),
    pipelineAttemptId: text('pipeline_attempt_id').references(
      () => pipelineAttempts.id,
      { onDelete: 'restrict' },
    ),
    requestKey: text('request_key').notNull(),
    requestFingerprint: char('request_fingerprint', { length: 64 }).notNull(),
    budgetId: text('budget_id')
      .notNull()
      .references(() => budgets.id, { onDelete: 'restrict' }),
    requestPayload: jsonb('request_payload').notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    estimatedMicros: bigint('estimated_micros', { mode: 'bigint' }).notNull(),
    state: text('state').notNull(),
    reconciliationStatus: text('reconciliation_status').notNull(),
    providerRequestId: text('provider_request_id'),
    actualMicros: bigint('actual_micros', { mode: 'bigint' }),
    resultRef: jsonb('result_ref'),
    errorCode: text('error_code'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
    reconciledAt: timestamp('reconciled_at', { withTimezone: true }),
  },
  (table) => [
    unique('recognition_operations_actor_request_unique').on(
      table.actorId,
      table.requestKey,
    ),
    index('recognition_operations_actor_created_idx').on(
      table.actorId,
      table.createdAt.desc(),
      table.id,
    ),
    index('recognition_operations_state_updated_idx').on(
      table.state,
      table.reconciliationStatus,
      table.updatedAt,
      table.id,
    ),
    index('recognition_operations_attempt_idx')
      .on(table.pipelineAttemptId, table.createdAt, table.id)
      .where(sql`${table.pipelineAttemptId} is not null`),
    index('recognition_operations_step_idx')
      .on(table.pipelineStepId, table.createdAt, table.id)
      .where(sql`${table.pipelineStepId} is not null`),
    check(
      'recognition_operations_id_valid',
      sql`length(${table.id}) BETWEEN 1 AND 128 AND ${table.id} !~ '[[:cntrl:]]'`,
    ),
    check(
      'recognition_operations_actor_valid',
      sql`length(${table.actorId}) BETWEEN 1 AND 128 AND ${table.actorId} !~ '[[:cntrl:]]'`,
    ),
    check(
      'recognition_operations_request_key_valid',
      sql`length(${table.requestKey}) BETWEEN 1 AND 128 AND ${table.requestKey} !~ '[[:cntrl:]]'`,
    ),
    check(
      'recognition_operations_fingerprint_valid',
      sql`${table.requestFingerprint} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      'recognition_operations_budget_id_valid',
      sql`length(${table.budgetId}) BETWEEN 1 AND 128 AND ${table.budgetId} !~ '[[:cntrl:]]'`,
    ),
    check(
      'recognition_operations_request_object',
      sql`jsonb_typeof(${table.requestPayload}) = 'object'`,
    ),
    check(
      'recognition_operations_currency_valid',
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      'recognition_operations_estimate_range',
      sql`${table.estimatedMicros} between 0 and 9223372036854775807`,
    ),
    check(
      'recognition_operations_state_valid',
      sql`${table.state} IN ('prepared', 'dispatched', 'uncertain', 'succeeded', 'not_charged', 'failed')`,
    ),
    check(
      'recognition_operations_reconciliation_valid',
      sql`${table.reconciliationStatus} IN ('not_required', 'pending', 'completed', 'no_charge')`,
    ),
    check(
      'recognition_operations_state_reconciliation_valid',
      sql`(${table.state} = 'prepared' AND ${table.reconciliationStatus} = 'not_required') OR (${table.state} = 'dispatched' AND ${table.reconciliationStatus} IN ('not_required', 'pending')) OR (${table.state} = 'uncertain' AND ${table.reconciliationStatus} = 'pending') OR (${table.state} = 'succeeded' AND ${table.reconciliationStatus} IN ('pending', 'completed')) OR (${table.state} = 'not_charged' AND ${table.reconciliationStatus} = 'no_charge') OR (${table.state} = 'failed' AND ${table.reconciliationStatus} = 'not_required')`,
    ),
    check(
      'recognition_operations_provider_request_valid',
      sql`${table.providerRequestId} IS NULL OR (length(${table.providerRequestId}) BETWEEN 1 AND 256 AND ${table.providerRequestId} !~ '[[:cntrl:]]')`,
    ),
    check(
      'recognition_operations_actual_range',
      sql`${table.actualMicros} is null or ${table.actualMicros} between 0 and 9223372036854775807`,
    ),
    check(
      'recognition_operations_result_ref_object',
      sql`${table.resultRef} IS NULL OR jsonb_typeof(${table.resultRef}) = 'object'`,
    ),
    check(
      'recognition_operations_error_code_valid',
      sql`${table.errorCode} IS NULL OR ${table.errorCode} ~ '^[A-Z][A-Z0-9_]{0,63}$'`,
    ),
    check(
      'recognition_operations_dispatch_time_valid',
      sql`(${table.state} = 'prepared' AND ${table.dispatchedAt} IS NULL) OR (${table.state} <> 'prepared' AND ${table.dispatchedAt} IS NOT NULL)`,
    ),
    check(
      'recognition_operations_reconciled_time_valid',
      sql`(${table.reconciliationStatus} IN ('completed', 'no_charge') AND ${table.reconciledAt} IS NOT NULL) OR (${table.reconciliationStatus} IN ('not_required', 'pending') AND ${table.reconciledAt} IS NULL)`,
    ),
  ],
);

// B05.02 publication model. The source of truth is migrations/0023_publications.sql.
// clip_version_id references clip_versions(id) in SQL; that table is owned by
// the library module and is not mirrored here.
export const socialAccounts = pgTable(
  'social_accounts',
  {
    id: text('id').primaryKey(),
    platform: text('platform').notNull(),
    externalChannelId: text('external_channel_id').notNull(),
    displayName: text('display_name').notNull(),
    status: text('status').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique('social_accounts_platform_channel_unique').on(
      table.platform,
      table.externalChannelId,
    ),
    check(
      'social_accounts_id_valid',
      sql`char_length(${table.id}) BETWEEN 1 AND 128 AND ${table.id} !~ '[[:cntrl:]]'`,
    ),
    check(
      'social_accounts_platform_valid',
      sql`${table.platform} IN ('youtube')`,
    ),
    check(
      'social_accounts_external_channel_valid',
      sql`char_length(${table.externalChannelId}) BETWEEN 1 AND 128 AND ${table.externalChannelId} !~ '[[:cntrl:]]'`,
    ),
    check(
      'social_accounts_display_name_valid',
      sql`char_length(btrim(${table.displayName})) BETWEEN 1 AND 200`,
    ),
    check(
      'social_accounts_status_valid',
      sql`${table.status} IN ('active', 'authorization_required', 'restricted', 'revoked')`,
    ),
  ],
);

export const publicationOverrides = pgTable(
  'publication_overrides',
  {
    id: text('id').primaryKey(),
    clipVersionId: text('clip_version_id').notNull(),
    actorId: text('actor_id').notNull(),
    reason: text('reason').notNull(),
    confirmedRisk: boolean('confirmed_risk').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      'publication_overrides_id_valid',
      sql`char_length(${table.id}) BETWEEN 1 AND 128 AND ${table.id} !~ '[[:cntrl:]]'`,
    ),
    check(
      'publication_overrides_actor_valid',
      sql`char_length(${table.actorId}) BETWEEN 1 AND 128 AND ${table.actorId} !~ '[[:cntrl:]]'`,
    ),
    check(
      'publication_overrides_reason_valid',
      sql`char_length(${table.reason}) BETWEEN 1 AND 2000 AND btrim(${table.reason}) <> '' AND ${table.reason} !~ '[[:cntrl:]]'`,
    ),
  ],
);

export const publicationOverrideChannels = pgTable(
  'publication_override_channels',
  {
    overrideId: text('override_id')
      .notNull()
      .references(() => publicationOverrides.id, { onDelete: 'cascade' }),
    accountId: text('account_id')
      .notNull()
      .references(() => socialAccounts.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.overrideId, table.accountId] })],
);

export const publications = pgTable(
  'publications',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id')
      .notNull()
      .references(() => socialAccounts.id, { onDelete: 'restrict' }),
    clipVersionId: text('clip_version_id').notNull(),
    overrideId: text('override_id'),
    state: text('state').notNull(),
    scheduledAt: timestamp('scheduled_at', { withTimezone: true }).notNull(),
    publishAt: timestamp('publish_at', { withTimezone: true }),
    timezone: text('timezone').notNull(),
    privacyStatus: text('privacy_status').notNull(),
    selfDeclaredMadeForKids: boolean('self_declared_made_for_kids').notNull(),
    containsSyntheticMedia: boolean('contains_synthetic_media').notNull(),
    notifySubscribers: boolean('notify_subscribers').notNull().default(true),
    title: text('title').notNull(),
    description: text('description'),
    tags: jsonb('tags').notNull().default([]),
    categoryId: text('category_id'),
    defaultLanguage: text('default_language'),
    defaultAudioLanguage: text('default_audio_language'),
    externalVideoId: text('external_video_id'),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    failureCode: text('failure_code'),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.overrideId, table.accountId],
      foreignColumns: [
        publicationOverrideChannels.overrideId,
        publicationOverrideChannels.accountId,
      ],
      name: 'publications_override_channel_fk',
    }).onDelete('restrict'),
    uniqueIndex('publications_active_pair_unique')
      .on(table.clipVersionId, table.accountId)
      .where(
        sql`${table.state} IN ('scheduled', 'uploading', 'processing', 'published', 'reconcile_required')`,
      ),
    uniqueIndex('publications_default_channel_unique')
      .on(table.clipVersionId)
      .where(
        sql`${table.overrideId} IS NULL AND ${table.state} IN ('scheduled', 'uploading', 'processing', 'published', 'reconcile_required')`,
      ),
    index('publications_account_created_idx').on(
      table.accountId,
      table.createdAt.desc(),
      table.id,
    ),
    index('publications_due_idx')
      .on(table.scheduledAt, table.id)
      .where(sql`${table.state} = 'scheduled'`),
    check(
      'publications_id_valid',
      sql`char_length(${table.id}) BETWEEN 1 AND 128 AND ${table.id} !~ '[[:cntrl:]]'`,
    ),
    check(
      'publications_state_valid',
      sql`${table.state} IN ('scheduled', 'uploading', 'processing', 'published', 'failed', 'reconcile_required', 'restricted')`,
    ),
    check(
      'publications_privacy_status_valid',
      sql`${table.privacyStatus} IN ('public', 'private', 'unlisted')`,
    ),
    check(
      'publications_timezone_valid',
      sql`char_length(${table.timezone}) BETWEEN 1 AND 64 AND ${table.timezone} !~ '[[:cntrl:]]'`,
    ),
    check(
      'publications_title_valid',
      sql`char_length(${table.title}) BETWEEN 1 AND 100 AND btrim(${table.title}) <> ''`,
    ),
    check(
      'publications_tags_array',
      sql`jsonb_typeof(${table.tags}) = 'array'`,
    ),
    check(
      'publications_created_by_valid',
      sql`char_length(${table.createdBy}) BETWEEN 1 AND 128 AND ${table.createdBy} !~ '[[:cntrl:]]'`,
    ),
    check(
      'publications_failure_code_valid',
      sql`${table.failureCode} IS NULL OR ${table.failureCode} ~ '^[A-Z][A-Z0-9_]{0,63}$'`,
    ),
    check(
      'publications_external_video_valid',
      sql`${table.externalVideoId} IS NULL OR (char_length(${table.externalVideoId}) BETWEEN 1 AND 64 AND ${table.externalVideoId} !~ '[[:cntrl:]]')`,
    ),
    check(
      'publications_published_external_video',
      sql`${table.state} <> 'published' OR ${table.externalVideoId} IS NOT NULL`,
    ),
    check(
      'publications_publish_at_after_schedule',
      sql`${table.publishAt} IS NULL OR ${table.publishAt} > ${table.scheduledAt}`,
    ),
  ],
);

export const publicationScheduleRevisions = pgTable(
  'publication_schedule_revisions',
  {
    publicationId: text('publication_id')
      .notNull()
      .references(() => publications.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    scheduledAt: timestamp('scheduled_at', { withTimezone: true }).notNull(),
    publishAt: timestamp('publish_at', { withTimezone: true }),
    timezone: text('timezone').notNull(),
    actorId: text('actor_id').notNull(),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.publicationId, table.revision] }),
    check(
      'publication_schedule_revisions_revision_positive',
      sql`${table.revision} > 0`,
    ),
    check(
      'publication_schedule_revisions_timezone_valid',
      sql`char_length(${table.timezone}) BETWEEN 1 AND 64 AND ${table.timezone} !~ '[[:cntrl:]]'`,
    ),
    check(
      'publication_schedule_revisions_actor_valid',
      sql`char_length(${table.actorId}) BETWEEN 1 AND 128 AND ${table.actorId} !~ '[[:cntrl:]]'`,
    ),
    check(
      'publication_schedule_revisions_reason_valid',
      sql`${table.reason} IS NULL OR (char_length(${table.reason}) BETWEEN 1 AND 2000 AND btrim(${table.reason}) <> '' AND ${table.reason} !~ '[[:cntrl:]]')`,
    ),
  ],
);

export const publicationAttempts = pgTable(
  'publication_attempts',
  {
    id: text('id').primaryKey(),
    publicationId: text('publication_id')
      .notNull()
      .references(() => publications.id, { onDelete: 'cascade' }),
    attemptNo: integer('attempt_no').notNull(),
    state: text('state').notNull(),
    workerId: text('worker_id'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
    externalVideoId: text('external_video_id'),
    failureCode: text('failure_code'),
    startedAt: timestamp('started_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique('publication_attempts_number_unique').on(
      table.publicationId,
      table.attemptNo,
    ),
    uniqueIndex('publication_attempts_one_active_unique')
      .on(table.publicationId)
      .where(sql`${table.state} = 'started'`),
    check(
      'publication_attempts_id_valid',
      sql`char_length(${table.id}) BETWEEN 1 AND 128 AND ${table.id} !~ '[[:cntrl:]]'`,
    ),
    check('publication_attempts_number_positive', sql`${table.attemptNo} > 0`),
    check(
      'publication_attempts_state_valid',
      sql`${table.state} IN ('started', 'succeeded', 'failed', 'cancelled', 'reconcile_required')`,
    ),
    check(
      'publication_attempts_worker_valid',
      sql`${table.workerId} IS NULL OR (char_length(${table.workerId}) BETWEEN 1 AND 128 AND ${table.workerId} !~ '[[:cntrl:]]')`,
    ),
    check(
      'publication_attempts_failure_code_valid',
      sql`${table.failureCode} IS NULL OR ${table.failureCode} ~ '^[A-Z][A-Z0-9_]{0,63}$'`,
    ),
    check(
      'publication_attempts_state_fields',
      sql`(${table.state} = 'started' AND ${table.workerId} IS NOT NULL AND ${table.leaseUntil} IS NOT NULL AND ${table.finishedAt} IS NULL) OR (${table.state} <> 'started' AND ${table.finishedAt} IS NOT NULL)`,
    ),
  ],
);

export const publicationEvents = pgTable(
  'publication_events',
  {
    id: text('id').primaryKey(),
    publicationId: text('publication_id')
      .notNull()
      .references(() => publications.id, { onDelete: 'cascade' }),
    attemptId: text('attempt_id').references(() => publicationAttempts.id, {
      onDelete: 'set null',
    }),
    eventType: text('event_type').notNull(),
    fromState: text('from_state'),
    toState: text('to_state'),
    actorId: text('actor_id'),
    payload: jsonb('payload').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('publication_events_publication_created_idx').on(
      table.publicationId,
      table.createdAt,
      table.id,
    ),
    check(
      'publication_events_id_valid',
      sql`char_length(${table.id}) BETWEEN 1 AND 128 AND ${table.id} !~ '[[:cntrl:]]'`,
    ),
    check(
      'publication_events_type_valid',
      sql`${table.eventType} ~ '^[a-z][a-z0-9_]{0,63}$'`,
    ),
    check(
      'publication_events_actor_valid',
      sql`${table.actorId} IS NULL OR (char_length(${table.actorId}) BETWEEN 1 AND 128 AND ${table.actorId} !~ '[[:cntrl:]]')`,
    ),
    check(
      'publication_events_payload_object',
      sql`jsonb_typeof(${table.payload}) = 'object'`,
    ),
    check(
      'publication_events_payload_no_secret',
      sql`${table.payload}::text !~* '"(access_token|refresh_token|client_secret|authorization|upload_uri|uploadurl|sessionuri|code_verifier)"'`,
    ),
  ],
);

// B05.04 resumable upload sessions. The source of truth is
// migrations/0026_publication_upload_sessions.sql. The session URI is a
// temporary secret stored only as AES-GCM ciphertext.
export const publicationUploadSessions = pgTable(
  'publication_upload_sessions',
  {
    attemptId: text('attempt_id')
      .primaryKey()
      .references(() => publicationAttempts.id, { onDelete: 'cascade' }),
    publicationId: text('publication_id')
      .notNull()
      .references(() => publications.id, { onDelete: 'cascade' }),
    keyId: text('key_id').notNull(),
    nonce: bytea('nonce').notNull(),
    ciphertext: bytea('ciphertext').notNull(),
    bytesUploaded: bigint('bytes_uploaded', { mode: 'number' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('publication_upload_sessions_publication_idx').on(
      table.publicationId,
    ),
    check(
      'publication_upload_sessions_key_valid',
      sql`char_length(${table.keyId}) BETWEEN 1 AND 64 AND ${table.keyId} !~ '[[:cntrl:]]'`,
    ),
    check(
      'publication_upload_sessions_nonce_valid',
      sql`octet_length(${table.nonce}) = 12`,
    ),
    check(
      'publication_upload_sessions_ciphertext_valid',
      sql`octet_length(${table.ciphertext}) > 16`,
    ),
    check(
      'publication_upload_sessions_bytes_valid',
      sql`${table.bytesUploaded} >= 0 AND ${table.bytesUploaded} <= 281474976710656`,
    ),
  ],
);

// B05.03 OAuth credentials. The source of truth is
// migrations/0025_oauth_credentials.sql. Raw state, PKCE verifier, access token
// and refresh token are stored only as AES-GCM ciphertext.
export const oauthAuthorizationStates = pgTable(
  'oauth_authorization_states',
  {
    stateHash: char('state_hash', { length: 64 }).primaryKey(),
    accountId: text('account_id')
      .notNull()
      .references(() => socialAccounts.id, { onDelete: 'cascade' }),
    keyId: text('key_id').notNull(),
    nonce: bytea('nonce').notNull(),
    ciphertext: bytea('ciphertext').notNull(),
    scopes: jsonb('scopes').notNull(),
    redirectUri: text('redirect_uri').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (table) => [
    index('oauth_authorization_states_account_idx').on(
      table.accountId,
      table.createdAt.desc(),
    ),
    index('oauth_authorization_states_expiry_idx')
      .on(table.expiresAt)
      .where(sql`${table.consumedAt} IS NULL`),
    check(
      'oauth_authorization_states_hash_valid',
      sql`${table.stateHash} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      'oauth_authorization_states_key_valid',
      sql`char_length(${table.keyId}) BETWEEN 1 AND 64 AND ${table.keyId} !~ '[[:cntrl:]]'`,
    ),
    check(
      'oauth_authorization_states_nonce_valid',
      sql`octet_length(${table.nonce}) = 12`,
    ),
    check(
      'oauth_authorization_states_ciphertext_valid',
      sql`octet_length(${table.ciphertext}) > 16`,
    ),
    check(
      'oauth_authorization_states_scopes_array',
      sql`jsonb_typeof(${table.scopes}) = 'array' AND jsonb_array_length(${table.scopes}) > 0`,
    ),
    check(
      'oauth_authorization_states_redirect_valid',
      sql`char_length(${table.redirectUri}) BETWEEN 1 AND 2048 AND ${table.redirectUri} !~ '[[:cntrl:]]'`,
    ),
    check(
      'oauth_authorization_states_expiry_valid',
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
  ],
);

export const oauthCredentials = pgTable(
  'oauth_credentials',
  {
    accountId: text('account_id')
      .primaryKey()
      .references(() => socialAccounts.id, { onDelete: 'cascade' }),
    keyId: text('key_id').notNull(),
    nonce: bytea('nonce').notNull(),
    ciphertext: bytea('ciphertext').notNull(),
    scopes: jsonb('scopes').notNull(),
    tokenType: text('token_type').notNull(),
    accessTokenExpiresAt: timestamp('access_token_expires_at', {
      withTimezone: true,
    }).notNull(),
    refreshTokenPresent: boolean('refresh_token_present').notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      'oauth_credentials_key_valid',
      sql`char_length(${table.keyId}) BETWEEN 1 AND 64 AND ${table.keyId} !~ '[[:cntrl:]]'`,
    ),
    check(
      'oauth_credentials_nonce_valid',
      sql`octet_length(${table.nonce}) = 12`,
    ),
    check(
      'oauth_credentials_ciphertext_valid',
      sql`octet_length(${table.ciphertext}) > 16`,
    ),
    check(
      'oauth_credentials_scopes_array',
      sql`jsonb_typeof(${table.scopes}) = 'array' AND jsonb_array_length(${table.scopes}) > 0`,
    ),
    check(
      'oauth_credentials_token_type_valid',
      sql`char_length(${table.tokenType}) BETWEEN 1 AND 64 AND ${table.tokenType} !~ '[[:cntrl:]]'`,
    ),
    check(
      'oauth_credentials_refresh_present',
      sql`${table.refreshTokenPresent} OR ${table.revokedAt} IS NOT NULL`,
    ),
  ],
);
