import {
  bigint,
  char,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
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
