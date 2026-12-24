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
import { sql } from 'drizzle-orm';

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
