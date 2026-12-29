import postgres from 'postgres';
import { artifactStorageConfig } from '../config.js';
import { s3ObjectStoreFromConfig } from '../infrastructure/storage/artifact-storage-runtime.js';
import { SqlArtifactStorageMigrationStore } from '../infrastructure/storage/sql-artifact-storage-migration.js';
import {
  LocalObjectMigrator,
  type MigrateOptions,
} from '../modules/sources/local-object-migration.js';

function batchOptions(): MigrateOptions {
  const raw = process.env.CLIPFLOW_MIGRATION_BATCH_SIZE;
  if (raw === undefined || raw.trim() === '') return {};
  const batchSize = Number(raw);
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000)
    throw new Error(
      'CLIPFLOW_MIGRATION_BATCH_SIZE must be an integer from 1 to 1000',
    );
  return { batchSize };
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const config = artifactStorageConfig(process.env);
  if (config.backend !== 's3')
    throw new Error(
      'CLIPFLOW_ARTIFACT_STORAGE_BACKEND must be s3 to run the artifact migration',
    );
  const rollback = process.argv.includes('--rollback');
  const db = postgres(databaseUrl);
  try {
    const migrator = new LocalObjectMigrator(
      s3ObjectStoreFromConfig(config),
      new SqlArtifactStorageMigrationStore(db),
      config.prefix,
    );
    const report = rollback
      ? await migrator.rollback(batchOptions())
      : await migrator.migrate(batchOptions());
    process.stdout.write(
      `${JSON.stringify({ operation: rollback ? 'rollback' : 'migrate', ...report }, null, 2)}\n`,
    );
    if (report.failed.length > 0) process.exitCode = 1;
  } finally {
    await db.end();
  }
}

void main();
